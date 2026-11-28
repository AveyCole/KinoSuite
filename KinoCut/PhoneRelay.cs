using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using Microsoft.Web.WebView2.Core;

internal sealed class PhoneRelay : IDisposable
{
    private readonly string workspace;
    private readonly CoreWebView2 browser;
    private readonly JavaScriptSerializer json = new JavaScriptSerializer { MaxJsonLength = 16 * 1024 * 1024 };
    private readonly Dictionary<string,RelayEntry> entries = new Dictionary<string,RelayEntry>();
    private readonly System.Windows.Forms.Timer queueTimer;
    private RelayClient relay;
    private RelayPairing[] candidates = new RelayPairing[0];
    private CancellationTokenSource operation;
    private CancellationTokenSource queueCheck;
    private bool disposed;

    internal PhoneRelay(string workspace, CoreWebView2 browser)
    {
        this.workspace = workspace;
        this.browser = browser;
        System.Net.ServicePointManager.SecurityProtocol = System.Net.SecurityProtocolType.Tls12;
        queueTimer = new System.Windows.Forms.Timer { Interval = 1400 };
        queueTimer.Tick += PollQueue;
    }

    internal async void Handle(string action, Dictionary<string,object> message)
    {
        if (action == "phoneCancel") { if (operation != null) operation.Cancel(); return; }
        var request = Convert.ToInt32(message["request"]);
        if (operation != null)
        {
            Send(new { type = "phoneResult", request, error = "A phone operation is still running." });
            return;
        }
        var cancellation = new CancellationTokenSource();
        operation = cancellation;
        try
        {
            object result = null;
            switch (action)
            {
                case "phoneDiscover":
                    candidates = await RelayPairing.Discover(cancellation.Token);
                    result = candidates.Select((candidate,position) => new { index = position, name = candidate.Name }).ToArray();
                    break;
                case "phoneApprovePair":
                    int index = Convert.ToInt32(message["index"]);
                    if (index < 0 || index >= candidates.Length)
                        throw new InvalidOperationException("Find your phone again.");
                    RelayPairing phone = candidates[index];
                    string challenge = RelayPairing.RandomId();
                    await RelayClient.CheckPair(phone,cancellation.Token);
                    Send(new { type = "phonePairCode", request, code = phone.Comparison(challenge) });
                    result = await Connect(await RelayClient.Pair(phone,challenge,cancellation.Token),cancellation.Token);
                    break;
                case "phoneConnect":
                    var client = new RelayClient(Convert.ToString(message["link"]));
                    result = await Connect(client,cancellation.Token);
                    break;
                case "phoneList":
                    result = Remember(await Connected().List(Convert.ToString(message["id"]),cancellation.Token));
                    break;
                case "phoneAcknowledge":
                    await Connected().Acknowledge(Convert.ToString(message["id"]),cancellation.Token);
                    break;
                case "phoneImport":
                    var entry = entries[Convert.ToString(message["id"])];
                    if (entry.folder) throw new InvalidOperationException("Choose a video file to import.");
                    result = await Pull(entry,request,cancellation.Token);
                    break;
                case "phoneDisconnect":
                    queueTimer.Stop();
                    if (queueCheck != null) queueCheck.Cancel();
                    relay = null;
                    entries.Clear();
                    break;
                default:
                    throw new ArgumentException("Unknown phone operation.");
            }
            Send(new { type = "phoneResult", request, result });
        }
        catch (System.Net.WebException error)
        {
            Send(new { type = "phoneResult", request,
                error = cancellation.IsCancellationRequested ? "Transfer canceled." : RelayClient.ConnectionError(error) });
        }
        catch (Exception error)
        {
            Send(new { type = "phoneResult", request,
                error = cancellation.IsCancellationRequested ? "Transfer canceled." : error.Message });
        }
        finally
        {
            operation = null;
            cancellation.Dispose();
        }
    }

    private async Task<RelayEntry[]> Connect(RelayClient client, CancellationToken token)
    {
        var root = await client.List("root",token);
        relay = client;
        entries.Clear();
        queueTimer.Start();
        return Remember(root);
    }

    private async void PollQueue(object sender, EventArgs args)
    {
        var client = relay;
        if (disposed || client == null || queueCheck != null || operation != null) return;
        using (var check = new CancellationTokenSource(TimeSpan.FromSeconds(8)))
        {
            queueCheck = check;
            try
            {
                var items = await client.Queue(check.Token);
                if (!disposed && relay == client && items.Length > 0)
                    Send(new { type = "phoneIncoming", items = Remember(items) });
            }
            // A failed queue check can be retried without dropping the share.
            catch (System.Net.WebException) { }
            catch (IOException) { }
            catch (InvalidOperationException) { }
            catch (ArgumentException) { }
            catch (OperationCanceledException) { }
            finally { queueCheck = null; }
        }
    }

    private RelayClient Connected()
    {
        if (relay == null) throw new InvalidOperationException("Connect to KinoPortal first.");
        return relay;
    }

    private RelayEntry[] Remember(RelayEntry[] items)
    {
        foreach (var item in items) entries[item.id] = item;
        return items.OrderByDescending(item => item.folder)
            .ThenBy(item => item.name,StringComparer.CurrentCultureIgnoreCase).ToArray();
    }

    private async Task<object> Pull(RelayEntry entry, int request, CancellationToken token)
    {
        var id = Guid.NewGuid().ToString("N");
        var folder = Path.Combine(workspace,"phone-" + id);
        Directory.CreateDirectory(folder);
        try
        {
            var watch = Stopwatch.StartNew();
            var progress = new Progress<long>(bytes =>
            {
                if (watch.ElapsedMilliseconds < 150) return;
                watch.Restart();
                Send(new { type = "phoneProgress", request, bytes, total = entry.size });
            });
            await Connected().Copy(entry,folder,progress,token);
            return new { id };
        }
        catch
        {
            Directory.Delete(folder,true);
            throw;
        }
    }

    private void Send(object value)
    {
        if (!disposed) browser.PostWebMessageAsJson(json.Serialize(value));
    }

    public void Dispose()
    {
        disposed = true;
        queueTimer.Dispose();
        if (queueCheck != null) queueCheck.Cancel();
        if (operation != null) operation.Cancel();
    }
}
