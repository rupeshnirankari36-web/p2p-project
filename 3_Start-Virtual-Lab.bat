@echo off
setlocal
cd /d "%~dp0"
title P2P Swarm v4.0 - Virtual Swarm Lab

set "NODE=node"
if exist "runtime\node.exe" set "NODE=runtime\node.exe"

echo ============================================================
echo   P2P SWARM v4.0 - VIRTUAL SWARM LAB (single laptop)
echo ============================================================
echo.
echo   Launches 1 tracker + 5 virtual peers + simulator supervisor.
echo   Peers 1-2 seed Dataset_v1.bin, peer 3 seeds the byte-shifted
echo   Dataset_v2.bin. Everything lives in .\virtual-lab\
echo.
echo   Room PIN and dashboard URL are printed at the end.
echo   Ctrl+C stops the whole lab.
echo.

"%NODE%" scripts\virtual-swarm.js --nodes 5 --dataset-mb 32 --open
if errorlevel 1 (
  echo.
  echo [ERROR] Virtual lab exited. Check the messages above.
  echo.
  pause
)
