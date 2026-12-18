@echo off
rem Reinicia o Painel Self-Checkout (tarefa "PainelSelf"). Dois cliques; pede permissao de Administrador.
net session >nul 2>&1
if errorlevel 1 (
  powershell -NoProfile -Command "Start-Process -FilePath '%~f0' -Verb RunAs"
  exit /b
)
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0reiniciar-painel.ps1"
echo.
pause
