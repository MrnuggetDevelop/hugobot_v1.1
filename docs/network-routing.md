# Per-account network exits

## Current mode and future VPS mode

Bots no longer depend on a locally connected VPN. By default they use the device's normal Windows route. The dashboard can assign an optional WireGuard exit profile to each account; this assignment is stored separately from the legacy VPN assignment, which is retained for compatibility and is not used to start bots.

An assigned exit must exist, use WireGuard, be marked connected, and have an active adapter. Otherwise bot startup fails before creating a worker, with no fallback to the normal route. If a running exit loses its adapter, the Core stops the bot. This keeps future VPS exits fail-closed when their tunnel is absent.

When VPS access is available, import its WireGuard client config as a profile, connect it through the local Network Manager, and assign that profile to the relevant bot accounts. Multiple bots can be assigned independently. Server provisioning, WireGuard server installation, firewall rules, and tunnel setup are not implemented until a VPS is available. No VPS is purchased or contacted by this project.

The current profile manager is local and can also contain non-VPS profiles. Only explicitly assigned WireGuard profiles act as bot network exits. Existing Microsoft authentication, bot workers, legacy VPN profile data, and profile-management APIs remain intact.

## Windows route model

## Windows route model

Windows selects a route by destination prefix and route preference/metric. Two connected VPNs that both install a default route therefore do not automatically divide applications or Minecraft accounts between those tunnels. An account-to-profile database link alone is not enough.

This project keeps each bot in its existing child process and uses Mineflayer's supported custom `connect` callback. For an assigned account, a local PowerShell/C# TCP relay creates the Minecraft server socket and sets Winsock `IP_UNICAST_IF` to the chosen VPN adapter's interface index before connecting. The relay listens only on `127.0.0.1`; it has no remote control endpoint. The Core resolves the profile and interface, and the bot receives only the interface index and profile label.

Windows Filtering Platform can classify connections by application identity and can redirect selected TCP flows, but its documented connect-redirection path requires an ALE callout driver. The current design does not install a driver; it binds the one Minecraft TCP socket to the selected interface using Windows' per-socket option.

The adapter must be active and selected for the connected profile. Starting a bot with a missing/disconnected profile or adapter fails before the bot process starts. A profile cannot be disconnected while assigned bots are running; a profile cannot be removed while any account is assigned to it.

On Windows, the Core resolves OpenVPN from an absolute `openvpn.exe` path (`OPENVPN_EXE`, 64-bit Program Files, or 32-bit Program Files); it does not depend on PATH. The Network Manager lists installed OpenVPN adapters even while disconnected, allows an adapter to be reserved for a profile before connecting, and passes that adapter name to the process as `--dev-node`. A connection is marked connected only after its assigned or newly created adapter becomes active. OpenVPN 2.7 supports creating Windows adapters on demand for concurrent connections; the Core keeps each profile on a distinct adapter assignment.

While the Core is running, it checks assigned adapter presence every five seconds. If the selected adapter disappears or the profile is no longer marked connected, the Core clears the bot's desired-online state, stops that worker, and records an error. The worker's Minecraft socket is pinned to the adapter; this adapter-loss handling is a fail-closed safeguard for the Minecraft connection, not a machine-wide Windows Firewall kill switch. If an adapter remains present while its remote VPN peer is unreachable, the socket still targets that adapter and cannot select another outgoing interface, but the Core's periodic adapter check alone cannot prove peer health.

## Local profile import and exit IP checks

On Windows, the Network Manager's local WireGuard import folder is `%LOCALAPPDATA%\SpawnerBot\VPN`. The scan button imports only `.conf` files with WireGuard interface/peer fields, skips duplicate file contents, and returns filenames and generic skip reasons only. It ignores comments and never interprets config text as instructions. Imported copies are stored in the manager's local data folder with Windows ACLs for the current user, SYSTEM, and Administrators. `.conf` and `.ovpn` files are Git-ignored.

The Network Manager provides manual IPv4 and IPv6 checks for a connected profile. It opens the local relay and pins the HTTPS socket to that profile's adapter before requesting `api.ipify.org` or `api6.ipify.org`; the returned address and check time are shown in the dashboard. This sends a one-time IP lookup request to the selected external service. DNS resolution of the service hostname uses the Windows system resolver, so DNS itself is not currently pinned to the VPN. The check is per profile and does not infer a bot's address from an unrelated system-wide request.

Proton VPN Free permits one device connection at a time. Do not connect multiple profiles from the same Free account simultaneously; test them sequentially instead. See [Proton's Free plan details](https://protonvpn.com/support/proton-vpn-plans).

## Scope and limitations

- The per-account relay currently supports Windows and IPv4 Minecraft TCP connections. IPv6 and per-account routing on Linux/macOS are not implemented.
- The operating system's other traffic and Microsoft account authentication are outside this per-account Minecraft socket route.
- Microsoft device-code sign-in, token refresh, and Minecraft SRV DNS lookups use the normal Windows network path. The Minecraft server TCP socket is the traffic bound to the account's assigned VPN interface.
- A VPN profile only provides the exit address configured by its provider. Different profile assignments do not guarantee different public IPs if the provider routes both profiles through the same exit.
- Network profiles and assignments remain local in the Core SQLite database. The relay, tunnel processes, and copied configuration files run on this device.

## Verification

`test/windows-route-proxy.test.js` checks local TCP relay forwarding and Winsock interface selection on Windows. It does not prove that a provider tunnel is active or that two remote services observe different public IPs. That requires two working VPN profiles and an external or server-side observation during a practical run.
