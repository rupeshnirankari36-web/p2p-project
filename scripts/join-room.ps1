# P2P Swarm v4.0 - join a room (friend side, one click)
#
# The friend double-clicks 5_Join-Room.bat, pastes the invite link once
# (https://xxxx.trycloudflare.com/?pin=123456), and everything else happens
# here: the link is checked, the room code is taken from the link, this PC's
# peer node starts in the background and the dashboard opens in the browser.
#
# Closing the window leaves the room (the peer node is stopped).

param(
  [string]$Invite = '',
  [switch]$NoBrowser
)

$ErrorActionPreference = 'Stop'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
# A tunnel host that was created seconds ago is not resolvable yet; without this
# .NET would cache the first failed lookup for two minutes.
[Net.ServicePointManager]::DnsRefreshTimeout = -1

Add-Type -AssemblyName Microsoft.VisualBasic
Add-Type -AssemblyName System.Windows.Forms

$root = Split-Path -Parent $PSScriptRoot
Set-Location $root

$work = Join-Path $root 'workspace\join'
New-Item -ItemType Directory -Force -Path $work | Out-Null
$peerOut = Join-Path $work 'peer.log'
$peerErr = Join-Path $work 'peer.err.log'
$pidFile = Join-Path $work 'peer.pid'

$sandbox = Join-Path $root 'P2P-Me'
$downloads = Join-Path $sandbox 'downloads'

$title = 'Join a P2P share room'
$peer = $null

function Show-Warn([string]$text) {
  [void][System.Windows.Forms.MessageBox]::Show($text, $title, 'OK', 'Warning')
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

# Accepts a bare link, the whole invite message, or a link plus a 6-digit code.
function Parse-Invite([string]$text) {
  if (-not $text) { return $null }
  $found = [regex]::Match($text, 'https?://[^\s"''<>]+')
  if (-not $found.Success) { return $null }
  $raw = $found.Value
  $pin = ''
  $inLink = [regex]::Match($raw, '[?&]pin=(\d{6})')
  if ($inLink.Success) { $pin = $inLink.Groups[1].Value }
  $url = (($raw -split '\?')[0]).TrimEnd('/')
  if (-not $pin) {
    $code = [regex]::Match($text, '(?<!\d)(\d{6})(?!\d)')
    if ($code.Success) { $pin = $code.Groups[1].Value }
  }
  return [pscustomobject]@{ Url = $url; Pin = $pin }
}

function Test-Health([string]$url) {
  try {
    $response = Invoke-WebRequest -UseBasicParsing -Uri "$url/health" -TimeoutSec 12
    return ($response.StatusCode -eq 200 -and $response.Content -match 'p2p-swarm-tracker')
  } catch {
    return $false
  }
}

function Get-RoomState([string]$url, [string]$pin) {
  $response = Invoke-WebRequest -UseBasicParsing -Uri "$url/api/state" `
    -Headers @{ 'x-room-pin' = $pin } -TimeoutSec 15
  if ($response.StatusCode -ne 200) { return $null }
  return ($response.Content | ConvertFrom-Json)
}

try {
  Write-Host ''
  Write-Host '================================================================' -ForegroundColor DarkCyan
  Write-Host '  P2P SWARM v4.0 - JOIN A ROOM' -ForegroundColor Cyan
  Write-Host '================================================================' -ForegroundColor DarkCyan
  Write-Host ''

  # ---- node runtime ------------------------------------------------------
  $nodeExe = $null
  if (Test-Path (Join-Path $root 'runtime\node.exe')) {
    $nodeExe = Join-Path $root 'runtime\node.exe'
  } else {
    $onPath = Get-Command node -ErrorAction SilentlyContinue
    if ($onPath) { $nodeExe = $onPath.Source }
  }
  if (-not $nodeExe) {
    Show-Warn ("Node.js is needed once to run your side of the room.`n`n" +
      "The download page will open now: install the LTS version with all`n" +
      "defaults, then double-click 5_Join-Room.bat again.")
    if (-not $NoBrowser) { Start-Process 'https://nodejs.org/en/download' }
    exit 1
  }

  # ---- the invite link ---------------------------------------------------
  $draft = $Invite
  if (-not $draft) {
    try {
      $clip = [string](Get-Clipboard -Raw -ErrorAction Stop)
      if ($clip -and (Parse-Invite $clip)) { $draft = $clip.Trim() }
    } catch {
      $draft = ''
    }
  }

  # A link that is already here (passed in, or copied a second ago) is checked
  # straight away: the friend only sees a dialog when there is nothing to use.
  $parsed = $null
  if ($draft) {
    $candidate = Parse-Invite $draft
    if ($candidate -and (Test-Health $candidate.Url)) {
      Write-Host 'Using the invite link that was already provided.' -ForegroundColor Gray
      $parsed = $candidate
    }
  }

  for ($attempt = 1; $attempt -le 5 -and -not $parsed; $attempt++) {
    $text = [Microsoft.VisualBasic.Interaction]::InputBox(
      ("Paste the invite link your friend sent you.`n`n" +
       "It looks like:`nhttps://something.trycloudflare.com/?pin=123456`n`n" +
       "The link already contains the room code - nothing else to type."),
      $title, $draft)
    if (-not $text) {
      Write-Host 'Cancelled.' -ForegroundColor Yellow
      exit 1
    }
    $draft = $text.Trim()
    $candidate = Parse-Invite $draft
    if (-not $candidate) {
      Show-Warn ("That text does not contain a link.`n`n" +
        "Paste the whole invite, starting with https://")
      continue
    }
    Write-Host 'Checking the link...' -ForegroundColor Gray
    if (-not (Test-Health $candidate.Url)) {
      Show-Warn ("Could not reach that room:`n$($candidate.Url)`n`n" +
        "Check your internet connection. Ask your friend to keep their`n" +
        "tunnel window open - the link changes every time they restart it.")
      continue
    }
    $parsed = $candidate
  }
  if (-not $parsed) { exit 1 }

  # ---- room code ---------------------------------------------------------
  $pin = $parsed.Pin
  while ($true) {
    if (-not $pin) {
      $pin = [Microsoft.VisualBasic.Interaction]::InputBox(
        'Enter the 6-digit room code your friend sent.', $title, '')
      if (-not $pin) {
        Write-Host 'Cancelled.' -ForegroundColor Yellow
        exit 1
      }
    }
    $pin = ($pin -replace '\D', '')
    if ($pin.Length -ne 6) {
      Show-Warn 'The room code is exactly 6 digits.'
      $pin = ''
      continue
    }
    try {
      $room = Get-RoomState $parsed.Url $pin
    } catch {
      $room = $null
    }
    if ($room) { break }
    Show-Warn ("Room $pin is not the room behind that link.`n`n" +
      "Use the link your friend sent - the code is inside it.")
    $pin = ''
  }

  # ---- leftover peer from a closed window --------------------------------
  if (Test-Path $pidFile) {
    $oldPid = ((Read-Log $pidFile) -replace '\D', '')
    if ($oldPid) {
      $old = Get-Process -Id $oldPid -ErrorAction SilentlyContinue
      if ($old -and $old.ProcessName -eq 'node') {
        $cmdline = ''
        try {
          $cmdline = (Get-CimInstance Win32_Process -Filter "ProcessId=$oldPid").CommandLine
        } catch {
          $cmdline = ''
        }
        if ($cmdline -and $cmdline -match 'peer\\daemon\.js') {
          Write-Host '[1/3] Leaving the previous session...' -ForegroundColor Gray
          Stop-Process -Id $oldPid -Force -ErrorAction SilentlyContinue
          Start-Sleep -Milliseconds 500
        }
      }
    }
    Remove-Item $pidFile -Force -ErrorAction SilentlyContinue
  }

  # ---- start this PC's peer node ----------------------------------------
  $baseName = ($env:USERNAME -replace '[^A-Za-z0-9 _-]', '').Trim()
  if (-not $baseName) { $baseName = 'Friend' }
  # Two people can have the same Windows user name; the room must be able to
  # tell the PCs apart before this one joins.
  $name = $baseName
  $taken = @($room.peers | ForEach-Object { $_.name })
  $suffix = 2
  while ($taken -contains $name) {
    $name = "$baseName-$suffix"
    $suffix++
  }

  Write-Host '[2/3] Joining the room...' -ForegroundColor Gray
  Remove-Item $peerOut, $peerErr -Force -ErrorAction SilentlyContinue
  New-Item -ItemType Directory -Force -Path $downloads | Out-Null

  $peerArgs = "peer\daemon.js --mode physical --pin $pin --tracker `"$($parsed.Url)`" " +
    "--name `"$name`" --sandbox `"$sandbox`""
  $peer = Start-Process -FilePath $nodeExe -ArgumentList $peerArgs `
    -WorkingDirectory $root -PassThru -WindowStyle Hidden `
    -RedirectStandardOutput $peerOut -RedirectStandardError $peerErr
  Set-Content -Path $pidFile -Value $peer.Id -Encoding ASCII

  # ---- wait until this PC shows up in the room --------------------------
  Write-Host '[3/3] Waiting for the room to show this PC...' -ForegroundColor Gray
  $joined = $false
  $deadline = (Get-Date).AddSeconds(45)
  while ((Get-Date) -lt $deadline -and -not $joined) {
    if ($peer.HasExited) { break }
    try {
      $room = Get-RoomState $parsed.Url $pin
    } catch {
      $room = $null
    }
    if ($room -and $room.peers) {
      $mine = @($room.peers | Where-Object { $_.name -eq $name -and $_.status -eq 'online' })
      if ($mine.Count -gt 0) { $joined = $true }
    }
    if (-not $joined) { Start-Sleep -Seconds 1 }
  }

  if (-not $joined) {
    $tail = (Read-Log $peerErr) + "`n" + (Read-Log $peerOut)
    Show-Warn ("This PC could not join the room.`n`n" +
      (($tail -split "`n" | Where-Object { $_ -match '\S' } | Select-Object -Last 8) -join "`n"))
    exit 1
  }

  $link = "$($parsed.Url)/?pin=$pin"
  if (-not $NoBrowser) { Start-Process $link }

  Write-Host ''
  Write-Host '================================================================' -ForegroundColor Green
  Write-Host '  YOU ARE IN THE ROOM' -ForegroundColor Green
  Write-Host '================================================================' -ForegroundColor Green
  Write-Host ''
  Write-Host ("  Room code      : " + $pin.Substring(0, 3) + '-' + $pin.Substring(3)) -ForegroundColor White
  Write-Host ("  Room page      : " + $link) -ForegroundColor Cyan
  Write-Host ("  You appear as  : " + $name) -ForegroundColor Gray
  Write-Host ''
  Write-Host '  Drag a file onto the room page to send it.' -ForegroundColor Gray
  Write-Host '  Files you receive land in:' -ForegroundColor Gray
  Write-Host ("    " + $downloads) -ForegroundColor White
  Write-Host ''
  Write-Host '  Leave this window open while you share.' -ForegroundColor Yellow
  Write-Host '  Close it (or press Ctrl+C) to leave the room.' -ForegroundColor Yellow
  Write-Host ''
  if ($NoBrowser) {
    Write-Host ("  Open this link in your browser:" + " " + $link) -ForegroundColor Cyan
  }

  while (-not $peer.HasExited) { Start-Sleep -Seconds 2 }

  $tail = ((Read-Log $peerErr) + "`n" + (Read-Log $peerOut)) -split "`n"
  Write-Host ''
  Write-Host 'Your peer node stopped:' -ForegroundColor Yellow
  Write-Host ((($tail | Where-Object { $_ -match '\S' } | Select-Object -Last 6) -join "`n")) -ForegroundColor DarkGray
  exit 1
} finally {
  if ($peer -and -not $peer.HasExited) {
    Stop-Process -Id $peer.Id -Force -ErrorAction SilentlyContinue
  }
  Remove-Item $pidFile -Force -ErrorAction SilentlyContinue
}
