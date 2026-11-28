using System;
using System.IO;
using System.Net;
using System.Security.Cryptography;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;

internal sealed class RelayEntry
{
    public string id { get; set; }
    public string name { get; set; }
    public bool folder { get; set; }
    public long size { get; set; }
}

internal sealed class RelayClient
{
    private readonly string root;
    private readonly string pin;
    private bool supportsQueue = true;
    private const long MaxMediaBytes = 30L * 1024 * 1024 * 1024;

    internal RelayClient(string link)
    {
        Uri uri;
        IPAddress address;
        if (!Uri.TryCreate(link.Trim(), UriKind.Absolute, out uri) || uri.Scheme != "https" ||
            uri.UserInfo.Length > 0 || uri.Query.Length > 0 || !IPAddress.TryParse(uri.Host, out address) ||
            !IsPrivate(address) || !Regex.IsMatch(uri.AbsolutePath, @"\A/[a-f0-9]{32}\z") ||
            !Regex.IsMatch(uri.Fragment, @"\A#[a-f0-9]{64}\z"))
            throw new ArgumentException("Paste the complete pairing link shown on your phone.");
        pin = uri.Fragment.Substring(1);
        root = uri.GetLeftPart(UriPartial.Path);
    }

    internal static bool IsPrivate(IPAddress ip)
    {
        byte[] b = ip.GetAddressBytes();
        return b.Length == 4 && (b[0] == 10 || (b[0] == 172 && b[1] >= 16 && b[1] <= 31) ||
            (b[0] == 192 && b[1] == 168));
    }

    private HttpWebRequest Request(string action, string item)
    {
        if (item != "root" && !(action == "list" && item == "queue") &&
            !Regex.IsMatch(item ?? "", @"\A[a-f0-9]{32}\z"))
            throw new ArgumentException("The phone returned an invalid file reference.");
        return PinnedRequest(root + "/" + action + "/" + item,pin);
    }

    private static HttpWebRequest PinnedRequest(string url, string fingerprint)
    {
        var request = (HttpWebRequest)WebRequest.Create(url);
        request.Proxy = null;
        request.AllowAutoRedirect = false;
        request.KeepAlive = false;
        request.ReadWriteTimeout = 20000;
        request.ServerCertificateValidationCallback = (sender, cert, chain, errors) =>
        {
            if (cert == null) return false;
            using (var hash = SHA256.Create())
                return string.Equals(RelayPairing.Hex(hash.ComputeHash(cert.GetRawCertData())),fingerprint,
                    StringComparison.OrdinalIgnoreCase);
        };
        return request;
    }

    internal static async Task CheckPair(RelayPairing phone, CancellationToken token)
    {
        var request = PinnedRequest(phone.Origin + "/pair/check",phone.Pin);
        using (var timeout = CancellationTokenSource.CreateLinkedTokenSource(token))
        {
            timeout.CancelAfter(TimeSpan.FromSeconds(8));
            try
            {
                using (timeout.Token.Register(request.Abort))
                using (var response = (HttpWebResponse)await request.GetResponseAsync()) { }
            }
            catch (WebException error)
            {
                token.ThrowIfCancellationRequested();
                using (var response = error.Response as HttpWebResponse)
                {
                    // Earlier versions reject the probe after completing TLS.
                    if (response != null && response.StatusCode == HttpStatusCode.Forbidden) return;
                }
                if (timeout.IsCancellationRequested)
                    throw new IOException("The phone did not answer the secure connection. Check that sharing is still active.",error);
                throw;
            }
        }
    }

    internal static string ConnectionError(WebException error)
    {
        switch (error.Status)
        {
            case WebExceptionStatus.TrustFailure:
                return "The phone’s certificate did not match. Restart sharing on the phone and pair again.";
            case WebExceptionStatus.SecureChannelFailure:
            case WebExceptionStatus.SendFailure:
            case WebExceptionStatus.ReceiveFailure:
            case WebExceptionStatus.ConnectionClosed:
                return "The phone closed the secure connection. Check that KinoPortal is updated and sharing is still active.";
            case WebExceptionStatus.ConnectFailure:
                return "KinoCut could not reach the phone’s sharing address. Check that both devices are on the same local network or connected by USB tethering.";
            default:
                return error.Message;
        }
    }

    internal static async Task<RelayClient> Pair(RelayPairing phone, string challenge, CancellationToken token)
    {
        var request = PinnedRequest(phone.Origin + "/pair/" + challenge,phone.Pin);
        using (var timeout = CancellationTokenSource.CreateLinkedTokenSource(token))
        {
            timeout.CancelAfter(TimeSpan.FromSeconds(45));
            try
            {
                using (timeout.Token.Register(request.Abort))
                using (var response = (HttpWebResponse)await request.GetResponseAsync())
                using (var body = response.GetResponseStream())
                {
                    if (response.ContentLength != 32) throw new IOException("Unexpected pairing response.");
                    var reply = new byte[32];
                    int offset = 0;
                    while (offset < reply.Length)
                    {
                        int read = await body.ReadAsync(reply,offset,reply.Length-offset,timeout.Token);
                        if (read == 0) throw new IOException("The phone ended pairing before it was complete.");
                        offset += read;
                    }
                    string credential = System.Text.Encoding.ASCII.GetString(reply);
                    return new RelayClient(phone.Origin + "/" + credential + "#" + phone.Pin);
                }
            }
            catch (WebException error)
            {
                using (var response = error.Response as HttpWebResponse)
                {
                    if (response != null && response.StatusCode == HttpStatusCode.Forbidden)
                        throw new IOException("Pairing was declined or timed out.");
                }
                if (timeout.IsCancellationRequested && !token.IsCancellationRequested)
                    throw new IOException("Pairing timed out. Find your phone again.");
                throw;
            }
        }
    }

    internal async Task Acknowledge(string id, CancellationToken token)
    {
        var request = Request("ack",id);
        request.Method = "POST";
        request.ContentLength = 0;
        try
        {
            using (token.Register(request.Abort))
            using (var response = (HttpWebResponse)await request.GetResponseAsync()) { }
        }
        catch (WebException failure)
        {
            using (var response = failure.Response as HttpWebResponse)
                if (response == null || (response.StatusCode != HttpStatusCode.MethodNotAllowed &&
                    response.StatusCode != HttpStatusCode.NotFound)) throw;
        }
    }

    internal async Task<RelayEntry[]> Queue(CancellationToken token)
    {
        if (!supportsQueue) return new RelayEntry[0];
        try { return await List("queue",token); }
        catch (WebException error)
        {
            using (var response = error.Response as HttpWebResponse)
            {
                if (response == null || response.StatusCode != HttpStatusCode.NotFound) throw;
            }
            supportsQueue = false;
            return new RelayEntry[0];
        }
    }

    internal async Task<RelayEntry[]> List(string id, CancellationToken token)
    {
        var request = Request("list",id);
        using (token.Register(request.Abort))
        using (var response = (HttpWebResponse)await request.GetResponseAsync())
        using (var data = new StreamReader(response.GetResponseStream()))
        {
            if (response.StatusCode != HttpStatusCode.OK) throw new IOException("The phone did not return this folder.");
            string document = await data.ReadToEndAsync();
            var serializer = new JavaScriptSerializer { MaxJsonLength = 16 * 1024 * 1024 };
            return serializer.Deserialize<RelayEntry[]>(document);
        }
    }

    internal async Task<string> Copy(RelayEntry item, string target, IProgress<long> progress, CancellationToken token)
    {
        if (item.size > MaxMediaBytes) throw new IOException("Each imported video must be under 30 GB.");
        string name = SafeName(item.name);
        string temp = Path.Combine(target, ".relay-" + Guid.NewGuid().ToString("N") + ".tmp");
        var request = Request("file",item.id);
        try
        {
            using (token.Register(request.Abort))
            using (var response = (HttpWebResponse)await request.GetResponseAsync())
            using (var input = response.GetResponseStream())
            using (var output = new FileStream(temp,FileMode.CreateNew,FileAccess.Write,FileShare.None,131072,true))
            {
                if (response.StatusCode != HttpStatusCode.OK) throw new IOException("The phone did not return this file.");
                if (response.ContentLength > MaxMediaBytes) throw new IOException("Each imported video must be under 30 GB.");
                var buffer = new byte[131072];
                long bytes = 0;
                int count;
                while ((count = await input.ReadAsync(buffer,0,buffer.Length,token)) > 0)
                {
                    bytes += count;
                    if (bytes > MaxMediaBytes) throw new IOException("Each imported video must be under 30 GB.");
                    await output.WriteAsync(buffer,0,count,token);
                    if (progress != null) progress.Report(bytes);
                }
                long expected = response.ContentLength >= 0 ? response.ContentLength : item.size;
                if (expected >= 0 && expected != bytes) throw new IOException("The transfer ended before all bytes arrived.");
            }
            for (int duplicate = 0; ; duplicate++)
            {
                token.ThrowIfCancellationRequested();
                string filename = duplicate == 0 ? name : Path.GetFileNameWithoutExtension(name) + " (" + duplicate + ")" + Path.GetExtension(name);
                var final = Path.Combine(target,filename);
                try { File.Move(temp,final); return final; }
                catch (IOException) { if (!File.Exists(final)) throw; }
            }
        }
        finally
        {
            File.Delete(temp);
        }
    }

    private static string SafeName(string filename)
    {
        foreach (char c in Path.GetInvalidFileNameChars()) filename = (filename ?? "").Replace(c,'_');
        filename = filename.Trim(' ','.');
        if (filename.Length == 0) filename = "Phone file";
        if (filename.Length > 150) filename = filename.Substring(0,150).TrimEnd(' ','.');
        if (Regex.IsMatch(filename,@"\A(?:CON|PRN|AUX|NUL|COM[0-9¹²³]|LPT[0-9¹²³])(?:\.|\z)",RegexOptions.IgnoreCase))
            filename = "_" + filename;
        return filename;
    }
}
