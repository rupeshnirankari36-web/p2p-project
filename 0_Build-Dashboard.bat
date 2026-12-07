@echo off
setlocal
cd /d "%~dp0"
echo ============================================================
echo   P2P SWARM v4.0 - BUILD DASHBOARD BUNDLE
echo ============================================================
echo.
echo Requires Node.js on PATH (or runtime\node.exe + npm).
echo.
where npm >nul 2>nul
if errorlevel 1 (
  echo [ERROR] npm was not found on PATH.
  echo         Install Node.js LTS, or copy a portable node folder into runtime\
  echo         and add it to PATH for this session.
  pause
  exit /b 1
)
call npm --prefix dashboard install --no-audit --no-fund
if errorlevel 1 goto :failed
call npm --prefix dashboard run build
if errorlevel 1 goto :failed
echo.
echo [OK] dashboard\dist is ready. The tracker will serve it at http://HOST:4000/
pause
exit /b 0

:failed
echo.
echo [ERROR] Dashboard build failed. Scroll up for the first error.
pause
exit /b 1
