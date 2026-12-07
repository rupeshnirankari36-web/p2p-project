# P2P Swarm v4.0 - LAN room host (same Wi-Fi or Ethernet, no internet needed)
#
# Starts the room host (tracker) on this PC, joins it with this PC's own peer,
# opens the Windows Firewall for the room, then prints ONE link that every
# other PC on the same network pastes into 5_Join-Room.bat.
#
# No internet, no cloudflared, no account: the tracker is the room, and every
# peer talks to it directly over the lab network (Ethernet switch or the same
# Wi-Fi router), so transfers stay direct LAN instead of relay.
#
# Ctrl+C stops the tracker and the peer this script started.

param(
  [string]$Pin = '',
  [string]$Address = '',
  [int]$Port = 4000,
  [switch]$NoBrowser,
  [switch]$NoFirewall,
  [switch]$ExitWhenReady
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

$root = Split-Path -Parent $PSScriptRoot
Set-Location $root

$work = Join-Path $root 'workspace\lan'
New-Item -ItemType Directory -Force -Path $work | Out-Null

$trackerOut = Join-Path $work 'tracker.log'
$trackerErr = Join-Path $work 'tracker.err.log'
$peerOut = Join-Path $work 'host-peer.log'
$peerErr = Join-Path $work 'host-peer.err.log'
$peerPidFile = Join-Path $work 'host-peer.pid'
$inviteFile = Join-Path $work 'invite.txt'

# Same sandbox as the tunnel script on purpose: the library and the downloads
# folder carry over, so files dropped in an earlier session can be re-shared.
$hostSandbox = Join-Path $root 'workspace\host-peer'

$trackerProc = $null
$hostPeer = $null
$chosen = $null

$nodeExe = 'node'
if (Test-Path (Join-Path $root 'runtime\node.exe')) { $nodeExe = Join-Path $root 'runtime\node.exe' }

function Write-Title([string]$text) {
  Write-Host ''
  Write-Host ('=' * 64) -ForegroundColor DarkCyan
  Write-Host "  $text" -ForegroundColor Cyan
  Write-Host ('=' * 64) -ForegroundColor DarkCyan
}

function Read-Log([string]$path) {
  if (-not $path -or -not (Test-Path $path)) { return '' }
  try {
    $text = Get-Content -Path $path -Raw -ErrorAction Stop
  } catch {
    return ''
  }
  if ($null -eq $text) { return '' }
  return [string]$text
}

function Test-Tracker {
  try {
    $response = Invoke-WebRequest -UseBasicParsing -Uri "http://127.0.0.1:$Port/health" -TimeoutSec 2
    return ($response.StatusCode -eq 200)
  } catch {
    return $false
  }
}

function Test-Pin([string]$pin) {
  try {
    $response = Invoke-WebRequest -UseBasicParsing -Uri "http://127.0.0.1:$Port/api/state" `
      -Headers @{ 'x-room-pin' = $pin } -TimeoutSec 4
    return ($response.StatusCode -eq 200)
  } catch {
    return $false
  }
}

function Get-RoomState([string]$pin) {
  $response = Invoke-WebRequest -UseBasicParsing -Uri "http://127.0.0.1:$Port/api/state" `
    -Headers @{ 'x-room-pin' = $pin } -TimeoutSec 6
  if ($response.StatusCode -ne 200) { return $null }
  return ($response.Content | ConvertFrom-Json)
}

# Every IPv4 address on an interface that is actually up, with the two facts
# that decide which one other PCs can reach: is it wired, and does it own the
# default route (i.e. the network this PC is really using).
function Get-LanCandidates {
  $list = @()
  foreach ($nic in [System.Net.NetworkInformation.NetworkInterface]::GetAllNetworkInterfaces()) {
    if ($nic.OperationalStatus -ne [System.Net.NetworkInformation.OperationalStatus]::Up) { continue }
    if ($nic.NetworkInterfaceType -eq [System.Net.NetworkInformation.NetworkInterfaceType]::Loopback) { continue }
    $props = $null
    try { $props = $nic.GetIPProperties() } catch { continue }
    $hasGateway = $false
    foreach ($gw in $props.GatewayAddresses) {
      if ($gw.Address.AddressFamily -eq [System.Net.Sockets.AddressFamily]::InterNetwork) { $hasGateway = $true }
    }
    $type = $nic.NetworkInterfaceType.ToString()
    foreach ($unicast in $props.UnicastAddresses) {
      if ($unicast.Address.AddressFamily -ne [System.Net.Sockets.AddressFamily]::InterNetwork) { continue }
      $ip = $unicast.Address.ToString()
      if ($ip -like '127.*') { continue }
      $list += [pscustomobject]@{
        Interface = $nic.Name
        Type      = $type
        Address   = $ip
        Gateway   = $hasGateway
        Wired     = ($type -match 'Ethernet')
      }
    }
  }
  return $list
}

function Select-LanAddress($candidates, [string]$wanted) {
  if (-not $candidates -or $candidates.Count -eq 0) {
    throw 'This PC has no IPv4 address on any network. Plug in the Ethernet cable (or join the Wi-Fi) and run this again.'
  }
  if ($wanted) {
    $match = @($candidates | Where-Object { $_.Address -eq $wanted })
    if ($match.Count -eq 0) {
      $known = ($candidates | ForEach-Object { $_.Address }) -join ', '
      throw "Address $wanted is not on this PC. Use one of: $known"
    }
    return $match[0]
  }
  $scored = @()
  foreach ($candidate in $candidates) {
    $score = 0
    if ($candidate.Gateway) { $score += 40 }
    if ($candidate.Wired) { $score += 10 }
    if ($candidate.Address -like '192.168.*' -or $candidate.Address -like '10.*' -or
        $candidate.Address -match '^172\.(1[6-9]|2\d|3[01])\.') { $score += 20 }
    # 169.254/16 means DHCP never answered; usable on one switch, but fragile.
    if ($candidate.Address -like '169.254.*') { $score -= 15 }
    $scored += [pscustomobject]@{ Score = $score; Candidate = $candidate }
  }
  $best = $scored | Sort-Object Score -Descending | Select-Object -First 1
  return $best.Candidate
}

function Test-Admin {
  try {
    $identity = [System.Security.Principal.WindowsIdentity]::GetCurrent()
    $principal = New-Object System.Security.Principal.WindowsPrincipal($identity)
    return $principal.IsInRole([System.Security.Principal.WindowsBuiltInRole]::Administrator)
  } catch {
    return $false
  }
}

function Get-FirewallRule([string]$name) {
  try {
    return (Get-NetFirewallRule -DisplayName $name -ErrorAction Stop)
  } catch {
    return $null
  }
}

# Other PCs must be able to dial this one: 4000 for the room page/API and
# 5001-5099 for the chunks each peer serves. One UAC prompt, nothing else.
function Open-Firewall([int]$trackerPort) {
  $trackerRule = "P2P Swarm tracker (TCP $trackerPort)"
  $peerRule = 'P2P Swarm peers (TCP 5001-5099)'
  if ((Get-FirewallRule $trackerRule) -and (Get-FirewallRule $peerRule)) { return $true }

  $body = @"
`$ErrorActionPreference = 'SilentlyContinue'
`$rules = @(
  @{ Name = '$trackerRule'; Ports = '$trackerPort' },
  @{ Name = '$peerRule'; Ports = '5001-5099' }
)
foreach (`$r in `$rules) {
  if (-not (Get-NetFirewallRule -DisplayName `$r.Name)) {
    New-NetFirewallRule -DisplayName `$r.Name -Direction Inbound -Action Allow -Protocol TCP -LocalPort `$r.Ports -Profile Any | Out-Null
  }
}
"@
  $helper = Join-Path $work 'open-firewall.ps1'
  Set-Content -Path $helper -Value $body -Encoding ASCII

  if (Test-Admin) {
    & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $helper
  } else {
    Write-Host '      Windows asks for permission once (UAC) - click Yes.' -ForegroundColor Gray
    try {
      $null = Start-Process -FilePath 'powershell.exe' -Verb RunAs -Wait `
        -ArgumentList @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', "`"$helper`"")
    } catch {
      return $false
    }
  }
  return [bool](Get-FirewallRule $trackerRule)
}

try {
  Write-Title 'P2P SWARM v4.0 - LAN ROOM (no internet needed)'
  Write-Host 'Same Ethernet switch or same Wi-Fi. One link for every other PC.' -ForegroundColor Gray

  # ---- 1. this PC's address on the lab network ---------------------------
  Write-Host '[1/5] Finding this PC on the network...' -ForegroundColor Gray
  $candidates = Get-LanCandidates
  $chosen = Select-LanAddress $candidates $Address
  foreach ($candidate in $candidates) {
    $mark = '   '
    if ($candidate.Address -eq $chosen.Address) { $mark = '>>>' }
    Write-Host ("  $mark {0,-12} {1,-16} {2}" -f $candidate.Type, $candidate.Address, $candidate.Interface) -ForegroundColor DarkGray
  }
  $lanIp = $chosen.Address
  Write-Host "      Using $lanIp - other PCs open http://$lanIp`:$Port" -ForegroundColor White
  if ($lanIp -like '169.254.*') {
    Write-Host '      WARNING: no DHCP lease (169.254.x.x). Set a static IP on both PCs if the link does not open.' -ForegroundColor Yellow
  }
  if ($Address -eq '' -and @($candidates).Count -gt 1) {
    Write-Host '      Wrong network? Re-run as:  6_Start-LAN-Room.bat -Address <the other IP>' -ForegroundColor DarkGray
  }

  # ---- 2. room host ------------------------------------------------------
  $pin = $Pin
  if (Test-Tracker) {
    Write-Host '[2/5] A room host is already running on this PC - reusing it.' -ForegroundColor Gray
    if (-not $pin) {
      $found = [regex]::Match((Read-Log $trackerOut), 'Room PIN\s*:\s*(\d{3})-(\d{3})')
      if ($found.Success) { $pin = $found.Groups[1].Value + $found.Groups[2].Value }
    }
    if (-not $pin) {
      Write-Host '      Its room code is printed in that other window.' -ForegroundColor Yellow
      $pin = Read-Host '  Room code (6 digits)'
    }
    $pin = ($pin -replace '\D', '')
    if (-not (Test-Pin $pin)) {
      throw "The room running on port $Port does not answer for code $pin. Close it (or pass -Pin <its code>) and run this again."
    }
  } else {
    if (-not $pin) { $pin = [string](Get-Random -Minimum 100000 -Maximum 999999) }
    $pin = ($pin -replace '\D', '')
    if ($pin.Length -ne 6) { throw 'The room code must be exactly 6 digits.' }
    Write-Host '[2/5] Starting the room host (tracker)...' -ForegroundColor Gray
    Remove-Item $trackerOut, $trackerErr -Force -ErrorAction SilentlyContinue
    $trackerProc = Start-Process -FilePath $nodeExe `
      -ArgumentList 'tracker\server.js', '--mode', 'physical', '--port', "$Port", '--pin', $pin `
      -WorkingDirectory $root -PassThru -WindowStyle Hidden `
      -RedirectStandardOutput $trackerOut -RedirectStandardError $trackerErr
    $deadline = (Get-Date).AddSeconds(30)
    while ((Get-Date) -lt $deadline -and -not (Test-Tracker)) { Start-Sleep -Milliseconds 400 }
    if (-not (Test-Tracker)) {
      $tail = ((Read-Log $trackerErr) + "`n" + (Read-Log $trackerOut)) -split "`n"
      throw "The room host did not answer on port $Port within 30 s.`n$((($tail | Where-Object { $_ -match '\S' } | Select-Object -Last 12)) -join "`n")`nIs another program using port $Port?"
    }
  }
  $pin = ($pin -replace '\D', '')

  # ---- 3. this PC's own peer --------------------------------------------
  # A dropped file is stored on the peer it is dropped onto, and only a
  # download job assembles a file into somebody's downloads folder. Without a
  # peer here the room would have nothing to send FROM.
  if (Test-Path $peerPidFile) {
    $oldPeerPid = ((Read-Log $peerPidFile) -replace '\D', '')
    if ($oldPeerPid) {
      $oldPeer = Get-Process -Id $oldPeerPid -ErrorAction SilentlyContinue
      if ($oldPeer -and $oldPeer.ProcessName -eq 'node') {
        $cmdline = ''
        try {
          $cmdline = (Get-CimInstance Win32_Process -Filter "ProcessId=$oldPeerPid").CommandLine
        } catch {
          $cmdline = ''
        }
        if ($cmdline -and $cmdline -match 'peer\\daemon\.js') {
          Write-Host '      Closing the peer left over from the previous run.' -ForegroundColor Gray
          Stop-Process -Id $oldPeerPid -Force -ErrorAction SilentlyContinue
          Start-Sleep -Milliseconds 500
        }
      }
    }
    Remove-Item $peerPidFile -Force -ErrorAction SilentlyContinue
  }

  $hostLabel = ($env:USERNAME -replace '[^A-Za-z0-9 _-]', '').Trim()
  if (-not $hostLabel) { $hostLabel = 'Host' }
  $hostName = "$hostLabel (this PC)"
  New-Item -ItemType Directory -Force -Path $hostSandbox | Out-Null

  Write-Host "[3/5] This PC joins the room as '$hostName'..." -ForegroundColor Gray
  Remove-Item $peerOut, $peerErr -Force -ErrorAction SilentlyContinue
  # --announce pins the address other PCs dial, so a second adapter (an unused
  # Wi-Fi card next to the Ethernet cable) cannot be announced by mistake.
  $peerArgs = "peer\daemon.js --mode physical --pin $pin --tracker `"http://127.0.0.1:$Port`" " +
    "--name `"$hostName`" --sandbox `"$hostSandbox`" --announce $lanIp"
  $hostPeer = Start-Process -FilePath $nodeExe -ArgumentList $peerArgs `
    -WorkingDirectory $root -PassThru -WindowStyle Hidden `
    -RedirectStandardOutput $peerOut -RedirectStandardError $peerErr
  Set-Content -Path $peerPidFile -Value $hostPeer.Id -Encoding ASCII

  # ---- 4. firewall -------------------------------------------------------
  $firewallOpen = $false
  if ($NoFirewall) {
    Write-Host '[4/5] Firewall left alone (-NoFirewall).' -ForegroundColor Gray
  } else {
    Write-Host '[4/5] Opening the firewall for the room...' -ForegroundColor Gray
    $firewallOpen = Open-Firewall $Port
  }

  # ---- 5. prove the room answers on the address other PCs will use ------
  Write-Host "[5/5] Checking the room on http://$lanIp`:$Port ..." -ForegroundColor Gray
  $lanReachable = $false
  for ($attempt = 1; $attempt -le 20 -and -not $lanReachable; $attempt++) {
    try {
      $response = Invoke-WebRequest -UseBasicParsing -Uri "http://$lanIp`:$Port/health" -TimeoutSec 4
      $lanReachable = ($response.StatusCode -eq 200 -and $response.Content -match 'p2p-swarm-tracker')
    } catch {
      $lanReachable = $false
    }
    if (-not $lanReachable) { Start-Sleep -Milliseconds 500 }
  }
  if (-not $lanReachable) {
    # Not fatal: the room is already up, and some PCs (VPN clients, endpoint
    # security, locked-down lab images) refuse or rewrite their own LAN address.
    # Say exactly what to try instead of tearing the room down.
    Write-Host "      WARNING: http://$lanIp`:$Port did not answer from this PC." -ForegroundColor Yellow
    Write-Host '      The room itself is fine on 127.0.0.1, so the cause is network policy on' -ForegroundColor Yellow
    Write-Host '      this PC (VPN, security software) or the address picked above.' -ForegroundColor Yellow
    $others = @($candidates | Where-Object { $_.Address -ne $lanIp } | ForEach-Object { $_.Address })
    if ($others.Count -gt 0) {
      Write-Host "      Other addresses on this PC: $($others -join ', '). Retry with -Address <that IP>." -ForegroundColor Yellow
    }
    Write-Host '      Open the link below on another PC to see whether it reaches this one.' -ForegroundColor Yellow
  }

  $joined = $false
  $peerDeadline = (Get-Date).AddSeconds(30)
  while ((Get-Date) -lt $peerDeadline -and -not $joined) {
    if ($hostPeer.HasExited) { break }
    try {
      $room = Get-RoomState $pin
    } catch {
      $room = $null
    }
    if ($room -and $room.peers) {
      $joined = @($room.peers | Where-Object { $_.name -eq $hostName -and $_.status -eq 'online' }).Count -gt 0
    }
    if (-not $joined) { Start-Sleep -Milliseconds 600 }
  }
  if (-not $joined) {
    $tail = ((Read-Log $peerErr) + "`n" + (Read-Log $peerOut)) -split "`n"
    throw "This PC's peer did not join the room.`n$((($tail | Where-Object { $_ -match '\S' } | Select-Object -Last 10)) -join "`n")"
  }

  $dashboard = "http://$lanIp`:$Port/?pin=$pin"
  $code = $pin.Substring(0, 3) + '-' + $pin.Substring(3)
  $downloads = Join-Path $hostSandbox 'downloads'
  New-Item -ItemType Directory -Force -Path $downloads | Out-Null

  $message = "Join my P2P share room (same Wi-Fi / Ethernet, no internet needed):`n$dashboard`n`n" +
    "1. Double-click 5_Join-Room.bat`n" +
    "2. Paste this link`n`n" +
    "Files you receive land in P2P-Me\downloads. Keep the window open while sharing."
  $invite = @"
P2P Swarm LAN invite - $(Get-Date -Format 'yyyy-MM-dd HH:mm')

Network : $lanIp  (same Ethernet switch or same Wi-Fi as this PC)
Link    : $dashboard
Room    : $code

Every other PC:
  1. Double-click 5_Join-Room.bat
  2. Paste the link above (the room code is inside it)
  Received files land in P2P-Me\downloads

No internet is used. The tracker on this PC is the room; chunks travel
PC-to-PC over the local network (direct, not relay).
"@
  Set-Content -Path $inviteFile -Value $invite -Encoding UTF8
  try { Set-Clipboard -Value $message } catch { }

  if (-not $NoBrowser) { Start-Process $dashboard }

  Write-Title 'READY - SHARE THIS ONE LINK WITH THE OTHER PCs'
  Write-Host ''
  Write-Host "  $dashboard" -ForegroundColor Green
  Write-Host ''
  Write-Host "  Room code  : $code  (already inside the link)" -ForegroundColor White
  Write-Host "  This PC    : $hostName  - pick it in the drop-down before dropping" -ForegroundColor Gray
  Write-Host "  Network    : $lanIp (port $Port)" -ForegroundColor Gray
  if ($firewallOpen) {
    Write-Host '  Firewall   : open for 4000 + 5001-5099' -ForegroundColor Gray
  } else {
    Write-Host '  Firewall   : NOT opened - other PCs cannot connect until you run this in an' -ForegroundColor Yellow
    Write-Host "               admin PowerShell: New-NetFirewallRule -DisplayName 'P2P Swarm' -Direction Inbound -Action Allow -Protocol TCP -LocalPort $Port,5001-5099 -Profile Any" -ForegroundColor Yellow
  }
  Write-Host ''
  Write-Host "  Files you receive land in: $downloads" -ForegroundColor DarkGray
  Write-Host '  Files you drop are stored in: ' -NoNewline -ForegroundColor DarkGray
  Write-Host (Join-Path $hostSandbox 'library') -ForegroundColor DarkGray
  Write-Host ''
  Write-Host '  Other PCs: double-click 5_Join-Room.bat, paste the link.' -ForegroundColor Cyan
  Write-Host '  Then: Files panel -> Send to peer... -> pick the PC (or Send to all leechers).' -ForegroundColor Cyan
  Write-Host ''
  Write-Host "  Invite saved to $inviteFile" -ForegroundColor DarkGray
  Write-Host '  Keep this window open for the whole lab. Ctrl+C ends the room.' -ForegroundColor Yellow
  Write-Host ''

  if ($ExitWhenReady) { return }

  while ($true) { Start-Sleep -Seconds 1 }
} finally {
  if ($hostPeer -and -not $hostPeer.HasExited) {
    Write-Host 'Stopping this PC''s peer node.' -ForegroundColor DarkGray
    Stop-Process -Id $hostPeer.Id -Force -ErrorAction SilentlyContinue
  }
  Remove-Item $peerPidFile -Force -ErrorAction SilentlyContinue
  if ($trackerProc -and -not $trackerProc.HasExited) {
    Write-Host 'Stopping the room host this script started.' -ForegroundColor DarkGray
    Stop-Process -Id $trackerProc.Id -Force -ErrorAction SilentlyContinue
  }
}
