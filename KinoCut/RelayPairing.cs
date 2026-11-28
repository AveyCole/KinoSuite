using System;
using System.Collections.Generic;
using System.Linq;
using System.Net;
using System.Net.NetworkInformation;
using System.Net.Sockets;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;

internal sealed class RelayPairing
{
    private const int DiscoveryPort = 48763;
    private const string Protocol = "KINOCUT-RELAY/1";
    internal readonly string Origin;
    internal readonly string Pin;
    internal readonly string Name;

    private RelayPairing(IPEndPoint source, int port, string pin, string name)
    {
        Origin = new UriBuilder("https",source.Address.ToString(),port).Uri.GetLeftPart(UriPartial.Authority);
        Pin = pin;
        Name = name;
    }

    private static HashSet<IPAddress> Broadcasts()
    {
        var addresses = new HashSet<IPAddress> { IPAddress.Broadcast };
        foreach (var network in NetworkInterface.GetAllNetworkInterfaces())
        {
            if (network.OperationalStatus != OperationalStatus.Up) continue;
            foreach (var address in network.GetIPProperties().UnicastAddresses)
            {
                if (!RelayClient.IsPrivate(address.Address) || address.IPv4Mask == null) continue;
                byte[] bytes = address.Address.GetAddressBytes(), mask = address.IPv4Mask.GetAddressBytes();
                for (int i = 0; i < bytes.Length; i++) bytes[i] |= (byte)~mask[i];
                addresses.Add(new IPAddress(bytes));
            }
        }
        return addresses;
    }

    internal static async Task<RelayPairing[]> Discover(CancellationToken token)
    {
        using (var socket = new UdpClient(AddressFamily.InterNetwork) { EnableBroadcast = true })
        {
            socket.Client.Bind(new IPEndPoint(IPAddress.Any,0));
            string nonce = RandomId();
            byte[] packet = Encoding.ASCII.GetBytes(Protocol + " " + nonce);
            var addresses = Broadcasts();
            var collection = new Dictionary<string,RelayPairing>();
            Task<UdpReceiveResult> incoming = socket.ReceiveAsync();
            // Retry the probe once for networks that take a moment to wake.
            for (int pass = 0; pass < 2; pass++)
            {
                foreach (IPAddress destination in addresses)
                {
                    token.ThrowIfCancellationRequested();
                    try { await socket.SendAsync(packet,packet.Length,new IPEndPoint(destination,DiscoveryPort)); }
                    catch (SocketException) { continue; }
                }
                Task deadline = Task.Delay(800,token);
                while (!deadline.IsCompleted && collection.Count < 16 &&
                    await Task.WhenAny(incoming,deadline) == incoming)
                {
                    token.ThrowIfCancellationRequested();
                    UdpReceiveResult response = await incoming;
                    incoming = socket.ReceiveAsync();
                    if (response.Buffer.Length > 256) continue;
                    var remote = response.RemoteEndPoint;
                    string[] fields = Encoding.UTF8.GetString(response.Buffer).Split(' ');
                    int port;
                    if (RelayClient.IsPrivate(remote.Address) &&
                        fields.Length == 5 && fields[0] == Protocol && fields[1] == nonce &&
                        int.TryParse(fields[2],out port) && port > 0 && port <= 65535 &&
                        Regex.IsMatch(fields[3],@"\A[a-f0-9]{64}\z"))
                    {
                        try
                        {
                            string name = Encoding.UTF8.GetString(Convert.FromBase64String(fields[4]));
                            name = new string(name.Where(c => !char.IsControl(c)).Take(60).ToArray()).Trim();
                            var candidate = new RelayPairing(remote,port,fields[3],name.Length > 0 ? name : "Android phone");
                            collection[candidate.Origin + candidate.Pin] = candidate;
                        }
                        catch (FormatException) { }
                    }
                }
                if (collection.Count >= 16) break;
            }
            token.ThrowIfCancellationRequested();
            return collection.Values.ToArray();
        }
    }

    internal static string RandomId()
    {
        var bytes = new byte[16];
        using (var rng = RandomNumberGenerator.Create()) rng.GetBytes(bytes);
        return Hex(bytes);
    }

    internal string Comparison(string challenge)
    {
        using (var sha = SHA256.Create())
        {
            string value = Hex(sha.ComputeHash(Encoding.ASCII.GetBytes(Protocol + " " + Pin + " " + challenge)))
                .Substring(0,12).ToUpperInvariant();
            return value.Substring(0,4) + " " + value.Substring(4,4) + " " + value.Substring(8,4);
        }
    }

    internal static string Hex(byte[] bytes)
    {
        return BitConverter.ToString(bytes).Replace("-","").ToLowerInvariant();
    }
}
