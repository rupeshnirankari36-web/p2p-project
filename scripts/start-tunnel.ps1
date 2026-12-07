# P2P Swarm v4.0 - internet tunnel (different networks)
#
# Starts the room host (if it is not already running), opens a public
# cloudflared quick tunnel to it, verifies the public URL answers, then prints
# the room code, the URL and the exact steps for the friend.
#
# Ctrl+C stops the tunnel and the tracker this script started.

param(
  [string]$Pin = '',
  [switch]$NoBrowser
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
# .NET caches failed DNS lookups for 2 minutes; a brand-new tunnel host is not
# resolvable yet, so without this the first probe would poison every retry.
[Net.ServicePointManager]::DnsRefreshTimeout = -1

$root = Split-Path -Parent $PSScriptRoot
Set-Location $root

$work = Join-Path $root 'workspace\tunnel'
New-Item -ItemType Directory -Force -Path $work | Out-Null

$trackerOut = Join-Path $work 'tracker.log'
$trackerErr = Join-Path $work 'tracker.err.log'
$tunnelOut = Join-Path $work 'cloudflared.log'
$tunnelErr = Join-Path $work 'cloudflared.err.log'
$inviteFile = Join-Path $work 'invite.txt'
$pidFile = Join-Path $work 'cloudflared.pid'
$peerOut = Join-Path $work 'host-peer.log'
$peerErr = Join-Path $work 'host-peer.err.log'
$peerPidFile = Join-Path $work 'host-peer.pid'

$port = 4000
$publicUrl = $null
$trackerProc = $null
$tunnelProc = $null
$hostPeer = $null

$nodeExe = 'node'
if (Test-Path (Join-Path $root 'runtime\node.exe')) { $nodeExe = Join-Path $root 'runtime\node.exe' }

function Write-Title([string]$text) {
  Write-Host ''
  Write-Host ('=' * 64) -ForegroundColor DarkCyan
  Write-Host "  $text" -ForegroundColor Cyan
  Write-Host ('=' * 64) -ForegroundColor DarkCyan
}

function Test-Tracker {
  try {
    $response = Invoke-WebRequest -UseBasicParsing -Uri "http://127.0.0.1:$port/health" -TimeoutSec 2
    return ($response.StatusCode -eq 200)
  } catch {
    return $false
  }
}

function Test-Pin([string]$pin) {
  try {
    $response = Invoke-WebRequest -UseBasicParsing -Uri "http://127.0.0.1:$port/api/state" `
      -Headers @{ 'x-room-pin' = $pin } -TimeoutSec 4
    return ($response.StatusCode -eq 200)
  } catch {
    return $false
  }
}

function Read-Log([string]$path) {
  if (-not $path -or -not (Test-Path $path)) { return '' }
  try {
    $text = Get-Content -Path $path -Raw -ErrorAction Stop
  } catch {
    return ''
  }
  # Get-Content -Raw yields $null for a file that is still empty.
  if ($null -eq $text) { return '' }
  return [string]$text
}

function Resolve-Cloudflared {
  foreach ($candidate in @((Join-Path $root 'cloudflared.exe'), (Join-Path $root 'tools\cloudflared.exe'))) {
    if (Test-Path $candidate) {
      Write-Host '[3/5] Using the cloudflared already downloaded.' -ForegroundColor Gray
      return $candidate
    }
  }
  $onPath = Get-Command cloudflared -ErrorAction SilentlyContinue
  if ($onPath) {
    Write-Host '[3/5] Using the cloudflared found on PATH.' -ForegroundColor Gray
    return $onPath.Source
  }

  $tools = Join-Path $root 'tools'
  New-Item -ItemType Directory -Force -Path $tools | Out-Null
  $dest = Join-Path $tools 'cloudflared.exe'
  $url = 'https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-windows-amd64.exe'
  Write-Host '[3/5] Downloading cloudflared (~55 MB, first run only)...' -ForegroundColor Gray
  if (Get-Command curl.exe -ErrorAction SilentlyContinue) {
    & curl.exe -L --fail --silent --show-error -o $dest $url
    if ($LASTEXITCODE -ne 0) {
      throw "cloudflared download failed (curl exit $LASTEXITCODE). Download it yourself from $url and save it as tools\cloudflared.exe"
    }
  } else {
    Invoke-WebRequest -UseBasicParsing -Uri $url -OutFile $dest
  }
  if (-not (Test-Path $dest)) {
    throw "cloudflared download failed. Download it yourself from $url and save it as tools\cloudflared.exe"
  }
  return $dest
}

try {
  Write-Title 'P2P SWARM v4.0 - SHARE OVER THE INTERNET'
  Write-Host 'Starts the room, opens a public tunnel, prints what to send your friend.' -ForegroundColor Gray

  # A window closed with X leaves cloudflared orphaned in its own console;
  # the PID file lets the next run replace it instead of piling tunnels up.
  if (Test-Path $pidFile) {
    $oldPid = (Read-Log $pidFile) -replace '\D', ''
    if ($oldPid) {
      $old = Get-Process -Id $oldPid -ErrorAction SilentlyContinue
      if ($old -and $old.ProcessName -eq 'cloudflared') {
        Write-Host '[1/5] Closing the tunnel left over from the previous run.' -ForegroundColor Gray
        Stop-Process -Id $oldPid -Force -ErrorAction SilentlyContinue
        Start-Sleep -Seconds 1
      }
    }
    Remove-Item $pidFile -Force -ErrorAction SilentlyContinue
  }

  # ---- 1. room host -------------------------------------------------------
  if (Test-Tracker) {
    Write-Host '[1/5] A tracker is already running on this PC - reusing it.' -ForegroundColor Gray
  } else {
    Write-Host '[1/5] Starting the room host (tracker)...' -ForegroundColor Gray
    Remove-Item $trackerOut, $trackerErr -Force -ErrorAction SilentlyContinue
    $trackerProc = Start-Process -FilePath $nodeExe `
      -ArgumentList 'tracker\server.js', '--mode', 'physical' `
      -WorkingDirectory $root -PassThru -WindowStyle Hidden `
      -RedirectStandardOutput $trackerOut -RedirectStandardError $trackerErr
    $deadline = (Get-Date).AddSeconds(30)
    while ((Get-Date) -lt $deadline -and -not (Test-Tracker)) { Start-Sleep -Milliseconds 400 }
    if (-not (Test-Tracker)) {
      $tail = (Read-Log $trackerErr) + "`n" + (Read-Log $trackerOut)
      throw "The tracker did not answer on port $port within 30 s.`n$(($tail -split "`n" | Select-Object -Last 12) -join "`n")`nIs another program using port 4000?"
    }
  }

  # ---- 2/3. room code + tunnel binary ------------------------------------
  $pin = $Pin
  if (-not $pin -and $trackerOut -and (Test-Path $trackerOut)) {
    # Explicit [regex] match: the automatic $Matches variable is shared by every
    # -match in the same scope, which silently returned the wrong capture here.
    $found = [regex]::Match((Read-Log $trackerOut), 'Room PIN\s*:\s*(\d{3})-(\d{3})')
    if ($found.Success) { $pin = $found.Groups[1].Value + $found.Groups[2].Value }
  }
  if (-not $pin) {
    Write-Host '  The room was already running, so its code is in that window.' -ForegroundColor Yellow
    $pin = Read-Host '  Room code (6 digits)'
  }
  $pin = ($pin -replace '\D', '')
  if ($pin.Length -ne 6) { throw 'The room code must be exactly 6 digits.' }
  if (-not (Test-Pin $pin)) { throw "Room $pin is not hosted on this PC - use the code printed in the tracker window." }

  # ---- 2. this PC's own peer ---------------------------------------------
  # A dropped file is stored on the peer it is dropped onto, and only a download
  # job assembles a file into somebody's downloads folder. Without a peer here
  # the room would have nothing to send FROM, so the host joins its own room.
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
  $hostSandbox = Join-Path $root 'workspace\host-peer'
  New-Item -ItemType Directory -Force -Path $hostSandbox | Out-Null

  Write-Host "[2/5] This PC joins the room as '$hostName'..." -ForegroundColor Gray
  Remove-Item $peerOut, $peerErr -Force -ErrorAction SilentlyContinue
  $peerArgs = "peer\daemon.js --mode physical --pin $pin --tracker `"http://127.0.0.1:$port`" " +
    "--name `"$hostName`" --sandbox `"$hostSandbox`""
  $hostPeer = Start-Process -FilePath $nodeExe -ArgumentList $peerArgs `
    -WorkingDirectory $root -PassThru -WindowStyle Hidden `
    -RedirectStandardOutput $peerOut -RedirectStandardError $peerErr
  Set-Content -Path $peerPidFile -Value $hostPeer.Id -Encoding ASCII

  $cloudflared = Resolve-Cloudflared

  Write-Host '[4/5] Opening the public tunnel...' -ForegroundColor Gray
  Remove-Item $tunnelOut, $tunnelErr -Force -ErrorAction SilentlyContinue
  $tunnelProc = Start-Process -FilePath $cloudflared `
    -ArgumentList 'tunnel', '--url', "http://127.0.0.1:$port", '--no-autoupdate' `
    -WorkingDirectory $root -PassThru -WindowStyle Hidden `
    -RedirectStandardOutput $tunnelOut -RedirectStandardError $tunnelErr

  Set-Content -Path $pidFile -Value $tunnelProc.Id -Encoding ASCII

  $deadline = (Get-Date).AddSeconds(75)
  while ((Get-Date) -lt $deadline -and -not $publicUrl) {
    if ($tunnelProc.HasExited) { break }
    foreach ($file in @($tunnelErr, $tunnelOut)) {
      if ($publicUrl) { break }
      $found = [regex]::Match((Read-Log $file), 'https://[a-z0-9-]+\.trycloudflare\.com')
      if ($found.Success) { $publicUrl = $found.Value }
    }
    if (-not $publicUrl) { Start-Sleep -Milliseconds 500 }
  }
  if (-not $publicUrl) {
    $tail = (Read-Log $tunnelErr) + "`n" + (Read-Log $tunnelOut)
    throw "cloudflared did not publish a URL within 75 s.`n$(($tail -split "`n" | Select-Object -Last 12) -join "`n")"
  }

  # ---- 4. prove the public URL actually serves the room ------------------
  # A fresh quick tunnel prints its URL before its DNS record and edge route
  # exist, so wait for DNS first, then poll until the room answers.
  Write-Host '[5/5] Waiting for the public URL to answer...' -ForegroundColor Gray
  $tunnelHost = ([Uri]$publicUrl).Host
  $dnsDeadline = (Get-Date).AddSeconds(60)
  while ((Get-Date) -lt $dnsDeadline) {
    try {
      $null = [System.Net.Dns]::GetHostAddresses($tunnelHost)
      break
    } catch {
      Start-Sleep -Seconds 1
    }
  }
  $reachable = $false
  for ($attempt = 1; $attempt -le 90 -and -not $reachable; $attempt++) {
    try {
      $response = Invoke-WebRequest -UseBasicParsing -Uri "$publicUrl/health" -TimeoutSec 5
      $reachable = ($response.StatusCode -eq 200 -and $response.Content -match 'p2p-swarm-tracker')
    } catch {
      $reachable = $false
    }
    if (-not $reachable) { Start-Sleep -Seconds 1 }
  }
  if (-not $reachable) { throw "The tunnel URL $publicUrl still does not answer after 90 s. Check your internet connection, then run the script again." }

  # The invite is only useful if this PC is really in the room, so prove it.
  $peerOnline = $false
  $peerDeadline = (Get-Date).AddSeconds(30)
  while ((Get-Date) -lt $peerDeadline -and -not $peerOnline) {
    if ($hostPeer.HasExited) { break }
    try {
      $stateReply = Invoke-WebRequest -UseBasicParsing -Uri "http://127.0.0.1:$port/api/state" `
        -Headers @{ 'x-room-pin' = $pin } -TimeoutSec 5
      if ($stateReply.StatusCode -eq 200) {
        $roomState = $stateReply.Content | ConvertFrom-Json
        $peerOnline = @($roomState.peers | Where-Object { $_.name -eq $hostName -and $_.status -eq 'online' }).Count -gt 0
      }
    } catch {
      $peerOnline = $false
    }
    if (-not $peerOnline) { Start-Sleep -Milliseconds 600 }
  }
  if (-not $peerOnline) {
    $tail = (Read-Log $peerErr) + "`n" + (Read-Log $peerOut)
    throw "This PC's peer node did not join the room.`n$(($tail -split "`n" | Where-Object { $_ -match '\S' } | Select-Object -Last 10) -join "`n")"
  }

  $dashboard = "$publicUrl/?pin=$pin"
  $code = $pin.Substring(0, 3) + '-' + $pin.Substring(3)
  $message = "Join my P2P share room: $dashboard`n`n" +
    "1. Unzip the folder I sent you and double-click 5_Join-Room.bat`n" +
    "2. Paste this link when it asks - the room code is inside it"
  $invite = @"
P2P Swarm invite - $(Get-Date -Format 'yyyy-MM-dd HH:mm')

Send this one link: $dashboard

Friend:
  1. Unzip the folder, double-click 5_Join-Room.bat
  2. Paste the link (the room code is inside it)
  Received files land in P2P-Me\downloads

A public https address means a different network, so the peer switches to
relay-only by itself; chunks travel through this PC. Same Wi-Fi stays direct.
"@
  Set-Content -Path $inviteFile -Value $invite -Encoding UTF8
  try { Set-Clipboard -Value $message } catch { }

  # The host opens the LOCAL address: the "+ Add virtual PC" controls only
  # exist there, because a public link is exactly what a friend would use.
  if (-not $NoBrowser) { Start-Process "http://127.0.0.1:$port/?pin=$pin" }

  Write-Title 'READY - SEND THIS ONE LINK TO YOUR FRIEND'
  Write-Host ''
  Write-Host "  $dashboard" -ForegroundColor Green
  Write-Host "  Host panel: http://127.0.0.1:$port/?pin=$pin  (virtual PCs live here)" -ForegroundColor DarkGray
  Write-Host ''
  Write-Host "  Room code : $code  (already inside the link)" -ForegroundColor White
  Write-Host "  This PC   : $hostName  - pick it in the drop-down before dropping" -ForegroundColor Gray
  Write-Host "  Receives  : $(Join-Path $hostSandbox 'downloads')" -ForegroundColor DarkGray
  Write-Host '  It is on your clipboard - just paste it in WhatsApp/Discord.' -ForegroundColor Gray
  Write-Host ''
  Write-Host '  Friend: unzip the folder, double-click 5_Join-Room.bat, paste the link.' -ForegroundColor Cyan
  Write-Host '  Nothing else to type: the peer turns on relay-only by itself.' -ForegroundColor DarkGray
  Write-Host ''
  Write-Host "  Invite saved to $inviteFile" -ForegroundColor DarkGray
  Write-Host '  The link is new every run - send the new one after a restart.' -ForegroundColor DarkGray
  Write-Host ''
  Write-Host '  Keep this window open. Press Ctrl+C to close the tunnel.' -ForegroundColor Yellow
  Write-Host ''

  while (-not $tunnelProc.HasExited) { Start-Sleep -Seconds 1 }
  Write-Host 'The tunnel closed. The room stays up until this window is closed.' -ForegroundColor Yellow
  while ($true) { Start-Sleep -Seconds 1 }
} finally {
  if ($hostPeer -and -not $hostPeer.HasExited) {
    Write-Host 'Stopping this PC''s peer node.' -ForegroundColor DarkGray
    Stop-Process -Id $hostPeer.Id -Force -ErrorAction SilentlyContinue
  }
  Remove-Item $peerPidFile -Force -ErrorAction SilentlyContinue
  if ($tunnelProc -and -not $tunnelProc.HasExited) {
    Stop-Process -Id $tunnelProc.Id -Force -ErrorAction SilentlyContinue
  }
  if ($trackerProc -and -not $trackerProc.HasExited) {
    Write-Host 'Stopping the room host this script started.' -ForegroundColor DarkGray
    Stop-Process -Id $trackerProc.Id -Force -ErrorAction SilentlyContinue
  }
  Remove-Item $pidFile -Force -ErrorAction SilentlyContinue
}
