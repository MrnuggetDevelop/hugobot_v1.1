$ErrorActionPreference = 'Continue'

$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$principal = [Security.Principal.WindowsPrincipal]::new($identity)
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    try {
        Start-Process -FilePath 'powershell.exe' -Verb RunAs -ArgumentList @(
            '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', "`"$PSCommandPath`""
        )
    } catch {
        Write-Host 'Administratorrechte wurden nicht erteilt. Es wurde nichts getrennt.' -ForegroundColor Red
        Read-Host 'Enter zum Schliessen'
    }
    exit
}

$stopped = [System.Collections.Generic.List[string]]::new()
$errors = [System.Collections.Generic.List[string]]::new()

Write-Host 'Trenne erkannte VPN-Verbindungen ...' -ForegroundColor Cyan

# Disconnect Windows built-in VPN/RAS connections, for current and all users.
if (Get-Command Get-VpnConnection -ErrorAction SilentlyContinue) {
    $connections = @()
    try { $connections += Get-VpnConnection -ErrorAction Stop } catch {}
    try { $connections += Get-VpnConnection -AllUserConnection -ErrorAction Stop } catch {}
    foreach ($connection in ($connections | Sort-Object Name -Unique)) {
        try {
            & "$env:SystemRoot\System32\rasdial.exe" $connection.Name /disconnect | Out-Null
            $stopped.Add("Windows VPN: $($connection.Name)")
        } catch { $errors.Add("Windows VPN $($connection.Name): $($_.Exception.Message)") }
    }
}

# Stop all WireGuard tunnel services. The manager service itself is left running.
$wgServices = Get-Service -ErrorAction SilentlyContinue | Where-Object {
    $_.Name -like 'WireGuardTunnel$*' -or $_.DisplayName -like 'WireGuard Tunnel*'
}
foreach ($service in $wgServices) {
    try {
        if ($service.Status -ne 'Stopped') { Stop-Service -Name $service.Name -Force -ErrorAction Stop }
        $stopped.Add("WireGuard: $($service.Name)")
    } catch { $errors.Add("WireGuard $($service.Name): $($_.Exception.Message)") }
}

# Terminate OpenVPN clients and stop their Windows services.
$openVpnProcesses = Get-Process -Name 'openvpn','openvpn-gui' -ErrorAction SilentlyContinue
foreach ($process in $openVpnProcesses) {
    try { Stop-Process -Id $process.Id -Force -ErrorAction Stop; $stopped.Add("OpenVPN-Prozess: $($process.ProcessName)") }
    catch { $errors.Add("OpenVPN-Prozess $($process.ProcessName): $($_.Exception.Message)") }
}
foreach ($serviceName in @('OpenVPNService','OpenVPNServiceInteractive')) {
    $service = Get-Service -Name $serviceName -ErrorAction SilentlyContinue
    if ($service) {
        try {
            if ($service.Status -ne 'Stopped') { Stop-Service -Name $serviceName -Force -ErrorAction Stop }
            $stopped.Add("OpenVPN-Dienst: $serviceName")
        } catch { $errors.Add("OpenVPN-Dienst ${serviceName}: $($_.Exception.Message)") }
    }
}

Write-Host ''
if ($stopped.Count -gt 0) {
    Write-Host 'Beendete Verbindungen/Dienste:' -ForegroundColor Green
    $stopped | Sort-Object -Unique | ForEach-Object { Write-Host "  - $_" }
} else {
    Write-Host 'Es wurden keine aktiven VPN-Verbindungen erkannt.' -ForegroundColor Yellow
}
if ($errors.Count -gt 0) {
    Write-Host ''
    Write-Host 'Nicht beendete Elemente:' -ForegroundColor Red
    $errors | ForEach-Object { Write-Host "  - $_" }
    exit 1
}
Write-Host ''
Write-Host 'VPN-Notfall-Stopp abgeschlossen. Netzwerkadapter wurden nicht deaktiviert.' -ForegroundColor Green
Read-Host 'Enter zum Schliessen'
