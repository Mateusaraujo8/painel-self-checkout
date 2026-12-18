@echo off
cd /d "%~dp0..\.."
:loop
for %%F in (log\console.log) do if %%~zF GTR 20000000 move /y log\console.log log\console.anterior.log >nul
"C:\Program Files\nodejs\node.exe" --watch-path=server --watch-preserve-output  server\index.js >> log\console.log 2>&1
timeout /t 5 /nobreak >nul
goto loop
