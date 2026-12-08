@echo off
rem Developer tool: compile GuiShell.cs into the Windows GUI shell (TaskRecorder.exe by default).
rem The product name, company name and support text are read from branding.json at runtime.
rem To choose another file name:  set RECORDER_EXE_NAME=MyRecorder.exe  and then run this script.
rem Keep this file pure ASCII with CRLF line endings: cmd.exe parses batch files in the OEM code page.
cd /d "%~dp0"
set "CSC=C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe"
if not exist "%CSC%" (
  echo [ERROR] csc.exe not found. Use the copy under the Framework ^(32-bit^) directory instead.
  pause
  exit /b 1
)
set "EXE=%RECORDER_EXE_NAME%"
if not defined EXE set "EXE=TaskRecorder.exe"
"%CSC%" /nologo /target:winexe /codepage:65001 /win32icon:"app.ico" /out:"%EXE%" /r:System.dll /r:System.Core.dll /r:System.Drawing.dll /r:System.Net.Http.dll /r:System.Windows.Forms.dll /r:Microsoft.Web.WebView2.Core.dll /r:Microsoft.Web.WebView2.WinForms.dll GuiShell.cs
if errorlevel 1 (
  echo [ERROR] compile failed.
  pause
  exit /b 1
)
echo Done: %EXE%
pause
