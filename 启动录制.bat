@echo off
rem Legacy command-line entry (debug only). For daily use double-click the GUI exe.
rem Starts the recorder.js interactive menu. Keep this file pure ASCII with CRLF line endings:
rem cmd.exe parses batch files in the OEM code page, so UTF-8 text and LF-only endings can corrupt it.
cd /d "%~dp0"
"%~dp0runtime\node.exe" "%~dp0recorder.js"
echo.
pause