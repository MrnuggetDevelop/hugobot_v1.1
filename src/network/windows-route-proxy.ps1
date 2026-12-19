param(
  [Parameter(Mandatory = $true)][string]$TargetHost,
  [Parameter(Mandatory = $true)][int]$TargetPort,
  [Parameter(Mandatory = $true)][int]$InterfaceIndex,
  [Parameter(Mandatory = $true)][int]$ParentPid,
  [ValidateSet('IPv4', 'IPv6')][string]$AddressFamily = 'IPv4'
)

$ErrorActionPreference = 'Stop'

Add-Type -TypeDefinition @'
using System;
using System.Diagnostics;
using System.Net;
using System.Net.Sockets;
using System.Runtime.InteropServices;
using System.Threading;
using System.Threading.Tasks;

public static class HugoSmpRouteProxy
{
    private const int IpProtoIp = 0;
    private const int IpUnicastIf = 31;
    private const int IpProtoIpv6 = 41;
    private const int Ipv6UnicastIf = 31;

    [DllImport("ws2_32.dll", SetLastError = true)]
    private static extern int setsockopt(IntPtr socket, int level, int option, ref int value, int valueLength);

    public static void Run(string host, int port, int interfaceIndex, int parentPid, string addressFamily)
    {
        var listener = new TcpListener(IPAddress.Loopback, 0);
        listener.Start();
        Console.WriteLine(((IPEndPoint)listener.LocalEndpoint).Port);
        Console.Out.Flush();

        try
        {
            while (ParentIsAlive(parentPid))
            {
                if (!listener.Pending())
                {
                    Thread.Sleep(40);
                    continue;
                }
                var accepted = listener.AcceptTcpClient();
                Task.Run(() => Relay(accepted, host, port, interfaceIndex, addressFamily));
            }
        }
        finally
        {
            listener.Stop();
        }
    }

    private static bool ParentIsAlive(int processId)
    {
        try { return !Process.GetProcessById(processId).HasExited; }
        catch { return false; }
    }

    private static void Relay(TcpClient client, string host, int port, int interfaceIndex, string addressFamily)
    {
        using (client)
        using (var upstream = new TcpClient(addressFamily == "IPv6" ? AddressFamily.InterNetworkV6 : AddressFamily.InterNetwork))
        {
            try
            {
                int selectedIndex = addressFamily == "IPv6" ? interfaceIndex : IPAddress.HostToNetworkOrder(interfaceIndex);
                int result = addressFamily == "IPv6"
                    ? setsockopt(upstream.Client.Handle, IpProtoIpv6, Ipv6UnicastIf, ref selectedIndex, sizeof(int))
                    : setsockopt(upstream.Client.Handle, IpProtoIp, IpUnicastIf, ref selectedIndex, sizeof(int));
                if (result == -1)
                    throw new SocketException(Marshal.GetLastWin32Error());

                var requiredFamily = addressFamily == "IPv6" ? AddressFamily.InterNetworkV6 : AddressFamily.InterNetwork;
                var address = Array.Find(Dns.GetHostAddresses(host), item => item.AddressFamily == requiredFamily);
                if (address == null) throw new SocketException((int)SocketError.HostNotFound);
                upstream.Connect(address, port);

                var downstream = client.GetStream();
                var upstreamStream = upstream.GetStream();
                var toServer = Copy(downstream, upstreamStream, upstream.Client);
                var toClient = Copy(upstreamStream, downstream, client.Client);
                Task.WaitAny(toServer, toClient);
            }
            catch { }
        }
    }

    private static async Task Copy(NetworkStream source, NetworkStream destination, Socket destinationSocket)
    {
        var buffer = new byte[16384];
        try
        {
            while (true)
            {
                int count = await source.ReadAsync(buffer, 0, buffer.Length).ConfigureAwait(false);
                if (count == 0) break;
                await destination.WriteAsync(buffer, 0, count).ConfigureAwait(false);
            }
        }
        catch { }
        finally
        {
            try { destinationSocket.Shutdown(SocketShutdown.Send); } catch { }
        }
    }
}
'@

[HugoSmpRouteProxy]::Run($TargetHost, $TargetPort, $InterfaceIndex, $ParentPid, $AddressFamily)
