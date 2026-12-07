@echo off
setlocal
cd /d "%~dp0.."
title P2P Swarm v4.0 - Offline Node Runtime

echo ============================================================
echo   P2P SWARM v4.0 - MAKE THIS FOLDER WORK WITHOUT NODE.JS
echo ============================================================
echo.
echo   Run this ONCE on a PC that already has Node.js, then copy the
echo   whole folder to the lab PCs. They will use runtime\node.exe and
echo   need nothing installed and no internet.
echo.

if exist "runtime\node.exe" (
  echo [i] runtime\node.exe already exists - nothing to do.
  goto :verify
)

for %%I in (node.exe) do set "NODE=%%~$PATH:I"
if not defined NODE (
  echo [ERROR] node.exe was not found on PATH.
  echo         Install Node.js LTS on this PC first, or copy runtime\node.exe
  echo         from a PC that has it into this folder's runtime\ directory.
  pause
  exit /b 1
)

echo Copying "%NODE%" to runtime\node.exe ...
if not exist "runtime" mkdir "runtime"
copy /y "%NODE%" "runtime\node.exe" >nul
if errorlevel 1 (
  echo [ERROR] Copy failed.
  pause
  exit /b 1
)

:verify
"runtime\node.exe" -v
if errorlevel 1 (
  echo [ERROR] runtime\node.exe does not run on this PC.
  pause
  exit /b 1
)
echo.
echo [OK] This folder now runs on any Windows PC without Node.js installed.
echo      Copy the whole folder (or the zip) to the other PCs.
echo.
pause
