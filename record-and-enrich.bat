@echo off
rem record-and-enrich.bat - thin launcher. All orchestration lives in enrich-gui.js (Node).
rem
rem Usage:  record-and-enrich.bat [record/enrich/upload/check] [spec.js] [--check/--upload] [--yes]
rem         Double-click (no arguments) = record: start recording, then DOM enrich + upload --check.
rem
rem Keep this file PURE ASCII with CRLF line endings and without goto or parenthesized blocks.
rem cmd.exe parses batch files byte-by-byte in the OEM code page (936 = GBK on Chinese Windows);
rem UTF-8 Chinese text plus LF-only endings corrupt labels, parentheses and %errorlevel% expansion,
rem which is exactly how the previous version of this script broke.
setlocal
cd /d "%~dp0"

set "ARGS=%*"
if not defined ARGS set "ARGS=record"

"%~dp0runtime\node.exe" "%~dp0enrich-gui.js" %ARGS%
set "RC=%ERRORLEVEL%"
if not "%RC%"=="0" echo [exit code %RC%]
echo.
pause
exit /b %RC%