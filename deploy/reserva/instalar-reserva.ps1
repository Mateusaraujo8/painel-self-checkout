# Instala o vigia do painel reserva NESTE PC (192.0.2.129). Rodar uma vez, sem Administrador:
#   powershell -ExecutionPolicy Bypass -File deploy\reserva\instalar-reserva.ps1
# Antes: no principal, deploy\windows\configurar-reserva.ps1 (mostra a chave pedida aqui).
# Cria a pasta da reserva (fora do projeto: terá cópia dos cadastros e do config de produção),
# copia o vigia, põe um atalho na Inicialização do Windows (sobe ao entrar no Windows) e liga.
param(
  [string]$Principal = 'http://192.0.2.36:8081',
  [string]$Pasta = (Join-Path $env:USERPROFILE 'PainelSelf-reserva'),
  [int]$Porta = 8080
)
$ErrorActionPreference = 'Stop'
$projeto = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$node = (Get-Command node -ErrorAction Stop).Source

$seguro = Read-Host 'Chave da reserva (mostrada pelo configurar-reserva.ps1 no principal)' -AsSecureString
$chave = [Runtime.InteropServices.Marshal]::PtrToStringBSTR([Runtime.InteropServices.Marshal]::SecureStringToBSTR($seguro)).Trim()
if ($chave -notmatch '^[0-9a-f]{64}$') { throw 'Chave inválida (são 64 caracteres 0-9 e a-f).' }

New-Item -ItemType Directory -Force $Pasta | Out-Null
# Só a conta atual lê a pasta (vai ter usuários, token dos agentes e senha VNC da produção).
icacls $Pasta /inheritance:r /grant:r "$($env:USERNAME):(OI)(CI)F" /grant:r "SYSTEM:(OI)(CI)F" | Out-Null

$cfg = [ordered]@{
  principal   = $Principal
  chave       = $chave
  porta       = $Porta
  painelTeste = (Join-Path $projeto 'deploy\windows\rodar-painel.cmd')
  dist        = (Join-Path $projeto 'dist')
}
[IO.File]::WriteAllText((Join-Path $Pasta 'reserva.json'), ($cfg | ConvertTo-Json))
Copy-Item (Join-Path $PSScriptRoot 'vigia-reserva.mjs') $Pasta -Force

$cmd = Join-Path $Pasta 'vigia-reserva.cmd'
@"
@echo off
cd /d "$Pasta"
:loop
"$node" vigia-reserva.mjs "$Pasta" >> vigia-console.log 2>&1
timeout /t 10 /nobreak >nul
goto loop
"@ | Set-Content $cmd -Encoding ascii

# Atalho na Inicialização: abre o vigia escondido ao entrar no Windows.
$atalho = Join-Path ([Environment]::GetFolderPath('Startup')) 'Painel Self - vigia da reserva.lnk'
$sh = New-Object -ComObject WScript.Shell
$lnk = $sh.CreateShortcut($atalho)
$lnk.TargetPath = 'powershell.exe'
$lnk.Arguments = "-NoProfile -WindowStyle Hidden -Command Start-Process cmd.exe -ArgumentList '/c','`"$cmd`"' -WindowStyle Hidden"
$lnk.WindowStyle = 7
$lnk.Save()

# Para um vigia anterior (reinstalação) e liga o novo.
Get-CimInstance Win32_Process -Filter "Name='cmd.exe'" | Where-Object { $_.CommandLine -like '*vigia-reserva.cmd*' } |
  ForEach-Object { taskkill /PID $_.ProcessId /T /F | Out-Null }
Start-Process cmd.exe -ArgumentList '/c', "`"$cmd`"" -WindowStyle Hidden
Start-Sleep 15
Write-Host ''
Write-Host "Vigia da reserva ligado. Pasta: $Pasta" -ForegroundColor Green
Get-Content (Join-Path $Pasta 'vigia.log') -Tail 5 -ErrorAction SilentlyContinue
