@echo off
rem Fallback only: run this when the GUI self-check reports playwright missing and the in-app
rem auto-install failed. Downloads dependencies (needs network, about 1-3 minutes).
rem Keep this file pure ASCII with CRLF line endings (cmd parses batch files in the OEM code page).
cd /d "%~dp0"
"%~dp0runtime\node.exe" -v
echo Installing playwright dependencies (needs network, about 1-3 minutes)...
"%~dp0runtime\node.exe" "%~dp0runtime\npm\bin\npm-cli.js" install --no-fund --no-audit
if errorlevel 1 (
  echo Install failed. Check your network connection and try again, or contact your administrator.
  pause
  exit /b 1
)
echo Dependencies installed. Double-click the GUI exe to start.
pause