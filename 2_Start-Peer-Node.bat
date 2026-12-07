@echo off
setlocal enabledelayedexpansion
cd /d "%~dp0"
title P2P Swarm v4.0 - Peer Node

set "NODE=node"
if exist "runtime\node.exe" set "NODE=runtime\node.exe"

echo ============================================================
echo   P2P SWARM v4.0 - PEER NODE (PC #2, #3, #4 ...)
echo ============================================================
echo.
echo Enter the data from the tracker banner on PC #1.
echo.

set "P2P_ROOM_PIN="
set /p P2P_ROOM_PIN=6-digit Room PIN (e.g. 849210):
if "%P2P_ROOM_PIN%"=="" (
  echo [ERROR] A Room PIN is required.
  pause
  exit /b 1
)

set "TRACKER_HOST="
set /p TRACKER_HOST=Tracker IP or URL (blank = auto-discover on this LAN):
if "%TRACKER_HOST%"=="" (
  set "TRACKER_ARG="
  echo [i] Auto-discovery enabled: mDNS, then parallel /24 probe.
) else (
  set "TRACKER_ARG=--tracker %TRACKER_HOST%"
  echo [i] Using tracker %TRACKER_HOST%
  echo [i] A public https URL means a different network - relay-only is automatic.
)

echo.
echo Starting peer... to send a file, drop it in workspace\peer-PORT\library\
echo.

"%NODE%" peer\daemon.js --mode physical --pin %P2P_ROOM_PIN% !TRACKER_ARG!
if errorlevel 1 (
  echo.
  echo [ERROR] Peer exited. Check the Room PIN and that the tracker is running.
  echo         If Windows Firewall blocks port 5001+, chunks automatically
  echo         fall back to the tracker WebSocket relay - no admin needed.
  echo.
  pause
)
