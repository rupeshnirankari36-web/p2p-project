@echo off
setlocal
cd /d "%~dp0"
title P2P Swarm v4.0 - Join a Room

echo ============================================================
echo   P2P SWARM v4.0 - JOIN A ROOM (friend side)
echo ============================================================
echo.
echo   Paste the invite link your friend sent you.
echo   It already contains the room code - nothing else to type.
echo.
echo   Keep this window open while you share files.
echo.

rem Optional: 5_Join-Room.bat "http://192.168.1.39:4000/?pin=123456"
rem skips the paste dialog, which is handy when setting up several PCs.
if "%~1"=="" (
  powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\join-room.ps1"
) else (
  powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\join-room.ps1" -Invite "%~1"
)
if errorlevel 1 (
  echo.
  echo [ERROR] Could not join the room. Read the message above.
  echo.
  pause
)
