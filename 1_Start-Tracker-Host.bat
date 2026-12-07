@echo off
setlocal
cd /d "%~dp0"
title P2P Swarm v4.0 - Tracker Host

rem Portable runtime first, PATH node.exe second. No install, no admin.
set "NODE=node"
if exist "runtime\node.exe" set "NODE=runtime\node.exe"

echo ============================================================
echo   P2P SWARM v4.0 - TRACKER HOST (PC #1)
echo ============================================================
echo.
echo This window prints the 6-digit Room PIN and the LAN IP.
echo Keep it open for the whole demo. Close it to stop the swarm.
echo.

"%NODE%" tracker\server.js --mode physical
if errorlevel 1 (
  echo.
  echo [ERROR] Tracker exited. Common causes:
  echo   - port 4000 already in use  ^(close the old tracker window^)
  echo   - Node.js is not installed and runtime\node.exe is missing
  echo.
  pause
)
