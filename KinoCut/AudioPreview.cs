using System;
using System.Collections.Generic;
using System.IO;
using System.Text.RegularExpressions;
using System.Web.Script.Serialization;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using NAudio.CoreAudioApi;
using NAudio.Wave;

internal sealed class AudioPreview : IDisposable
{
    private readonly string workspace;
    private readonly CoreWebView2 browser;
    private readonly Timer clock = new Timer { Interval = 40 };
    private readonly JavaScriptSerializer json = new JavaScriptSerializer();
    private MMDevice endpoint;
    private WasapiOut player;
    private WaveFileReader reader;
    private Stream prepared;
    private double offset;
    private bool looping;
    private int key;
    private string deviceId = "";
    private bool disposed;

    internal AudioPreview(string workspace, CoreWebView2 browser)
    {
        this.workspace = workspace;
        this.browser = browser;
        clock.Tick += (sender, args) => Report();
    }

    internal void OnMessage(string document)
    {
        var message = json.Deserialize<Dictionary<string, object>>(document);
        if (message == null || !message.ContainsKey("type")) return;
        string type = Convert.ToString(message["type"]);
        try
        {
            if (type == "audioDevices") SendDevices();
            else if (type == "audioOutput")
            {
                string next = Convert.ToString(message["id"]);
                if (next == deviceId) return;
                deviceId = next;
                Stop();
            }
            else if (type == "auditionPlay")
                Play(Convert.ToString(message["id"]), Convert.ToDouble(message["time"]), Convert.ToInt32(message["key"]), Convert.ToBoolean(message["loop"]));
            else if (type == "auditionStop" && Convert.ToInt32(message["key"]) == key)
                Stop();
        }
        catch (Exception error)
        {
            Stop();
            Send(new { type = "auditionError", key, message = error.Message });
        }
    }

    private static bool FloatSamples(WaveFormat format)
    {
        var extended = format as WaveFormatExtensible;
        return format.Encoding == WaveFormatEncoding.IeeeFloat ||
            (extended != null && extended.SubFormat == new Guid("00000003-0000-0010-8000-00aa00389b71"));
    }

    private static object DeviceInfo(MMDevice device, string id, string name)
    {
        using (var audio = device.AudioClient)
        {
            WaveFormat mix = audio.MixFormat;
            string codec = FloatSamples(mix) ? (mix.BitsPerSample == 64 ? "pcm_f64le" : "pcm_f32le") :
                (mix.BitsPerSample == 8 ? "pcm_u8" : "pcm_s" + mix.BitsPerSample + "le");
            return new { id, name, rate = mix.SampleRate, channels = mix.Channels, codec };
        }
    }

    private void SendDevices()
    {
        var rows = new List<object>();
        using (var devices = new MMDeviceEnumerator())
        {
            try
            {
                using (var standard = devices.GetDefaultAudioEndpoint(DataFlow.Render, Role.Multimedia))
                    rows.Add(DeviceInfo(standard, "", "Windows default"));
            }
            catch (Exception)
            {
                rows.Add(new { id = "", name = "Windows default", rate = 48000, channels = 2, codec = "pcm_s16le" });
            }
            foreach (var output in devices.EnumerateAudioEndPoints(DataFlow.Render, DeviceState.Active))
            {
                using (output)
                    rows.Add(DeviceInfo(output, output.ID, output.FriendlyName));
            }
        }
        Send(new { type = "audioDevices", devices = rows });
    }

    private void Play(string file, double position, int playbackKey, bool loop)
    {
        Stop();
        key = playbackKey;
        if (!Regex.IsMatch(file, "\\A[0-9a-f]{24}\\z") || double.IsNaN(position) || double.IsInfinity(position))
            throw new ArgumentException("Invalid audition.");
        looping = loop;
        string path = Path.Combine(workspace, "audition-" + file, "preview.wav");
        // The audio worker reads memory for normal projects, including long phone clips.
        // A large read-ahead stream keeps very long projects from exhausting RAM.
        prepared = new FileInfo(path).Length <= 192L * 1024 * 1024 ?
            (Stream)new MemoryStream(File.ReadAllBytes(path), false) :
            new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.Read, 1024 * 1024, FileOptions.SequentialScan);
        reader = new WaveFileReader(prepared);
        position = Math.Max(0, Math.Min(position, reader.TotalTime.TotalSeconds - .001));
        long bytes = (long)(position * reader.WaveFormat.AverageBytesPerSecond);
        reader.Position = bytes - bytes % reader.WaveFormat.BlockAlign;
        offset = reader.CurrentTime.TotalSeconds;
        using (var devices = new MMDeviceEnumerator())
        {
            endpoint = deviceId == "" ? devices.GetDefaultAudioEndpoint(DataFlow.Render, Role.Multimedia) :
                devices.GetDevice(deviceId);
        }
        WaveFormat mix;
        using (var audio = endpoint.AudioClient) mix = audio.MixFormat;
        var fileFormat = reader.WaveFormat;
        if (fileFormat.SampleRate != mix.SampleRate || fileFormat.Channels != Math.Min(2, mix.Channels) ||
            fileFormat.BitsPerSample != mix.BitsPerSample || FloatSamples(fileFormat) != FloatSamples(mix))
            throw new InvalidOperationException("The audio format changed. Re-select your output and try again.");
        player = new WasapiOut(endpoint, AudioClientShareMode.Shared, true, 240);
        player.Init(new DeviceBuffer(reader, mix, looping));
        var output = player;
        output.PlaybackStopped += (sender, result) =>
        {
            if (player != output || disposed) return;
            Stop();
            if (result.Exception != null) Send(new { type = "auditionError", key, message = result.Exception.Message });
            else Send(new { type = "auditionEnd", key });
        };
        player.Play();
        clock.Start();
        Report();
    }

    private double Position()
    {
        double time = offset + player.GetPosition() / (double)player.OutputWaveFormat.AverageBytesPerSecond;
        return looping ? time % reader.TotalTime.TotalSeconds : time;
    }

    private void Report()
    {
        if (player != null) Send(new { type = "auditionTime", key, time = Position() });
    }

    private void Send(object value)
    {
        if (!disposed) browser.PostWebMessageAsJson(json.Serialize(value));
    }

    private void Stop()
    {
        clock.Stop();
        var output = player;
        player = null;
        if (output != null) output.Dispose();
        if (reader != null) reader.Dispose();
        if (prepared != null) prepared.Dispose();
        if (endpoint != null) endpoint.Dispose();
        reader = null;
        prepared = null;
        endpoint = null;
    }

    private sealed class DeviceBuffer : IWaveProvider
    {
        private readonly WaveFileReader source;
        private readonly WaveFormat format;
        private readonly bool loop;
        internal DeviceBuffer(WaveFileReader source, WaveFormat format, bool loop)
        {
            this.source = source;
            this.format = format;
            this.loop = loop;
        }
        public WaveFormat WaveFormat { get { return format; } }
        private byte[] stereo = new byte[0];

        public int Read(byte[] buffer, int start, int count)
        {
            if (source.WaveFormat.Channels == format.Channels)
                return ReadSource(buffer,start,count);

            // A Windows endpoint can expose a channel count with no named speaker
            // layout. Copy L/R into its first two channels and leave the rest silent.
            int frames = count / format.BlockAlign;
            int stereoFrameBytes = source.WaveFormat.BlockAlign;
            int stereoBytes = frames * stereoFrameBytes;
            if (stereo.Length < stereoBytes) stereo = new byte[stereoBytes];
            int got = ReadSource(stereo,0,stereoBytes) / stereoFrameBytes;
            int length = got * format.BlockAlign;
            Array.Clear(buffer,start,length);
            if (format.BitsPerSample == 8)
                for (int index = start; index < start + length; index++) buffer[index] = 128;
            for (int index = 0; index < got; index++)
                Buffer.BlockCopy(stereo,index*stereoFrameBytes,buffer,start+index*format.BlockAlign,stereoFrameBytes);
            return length;
        }

        private int ReadSource(byte[] buffer, int start, int count)
        {
            int total = 0;
            while (total < count)
            {
                int read = source.Read(buffer, start+total, count-total);
                if (read == 0)
                {
                    if (!loop || source.Position == 0) break;
                    source.Position = 0;
                }
                total += read;
            }
            return total;
        }
    }

    public void Dispose()
    {
        if (disposed) return;
        disposed = true;
        Stop();
        clock.Dispose();
    }
}
