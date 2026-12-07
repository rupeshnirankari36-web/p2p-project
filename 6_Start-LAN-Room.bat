@echo off
setlocal
cd /d "%~dp0"
title P2P Swarm v4.0 - LAN Room (no internet)

echo ============================================================
echo   P2P SWARM v4.0 - LAN ROOM (no internet needed)
echo ============================================================
echo.
echo   Use this in the college lab: Ethernet switch or same Wi-Fi.
echo   This PC hosts the room and prints ONE link for every other PC.
echo.
echo   Optional:  6_Start-LAN-Room.bat -Address 192.168.1.39
echo              6_Start-LAN-Room.bat -Pin 849210
echo.
echo   Keep this window open while you share. Ctrl+C ends the room.
echo.

powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\start-lan.ps1" %*
if errorlevel 1 (
  echo.
  echo [ERROR] The LAN room script stopped. Read the message above.
  echo.
  pause
)
