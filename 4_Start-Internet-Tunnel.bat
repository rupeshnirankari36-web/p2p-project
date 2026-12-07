@echo off
setlocal
cd /d "%~dp0"
title P2P Swarm v4.0 - Internet Tunnel

echo ============================================================
echo   P2P SWARM v4.0 - SHARE OVER THE INTERNET
echo ============================================================
echo.
echo   Starts the room (if needed), opens a public cloudflared
echo   tunnel and prints the URL + room code to send your friend.
echo   First run downloads cloudflared once (~55 MB).
echo.
echo   Keep this window open while you share. Ctrl+C stops it.
echo.

powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\start-tunnel.ps1"
if errorlevel 1 (
  echo.
  echo [ERROR] The tunnel script stopped. Read the message above.
  echo.
  pause
)
