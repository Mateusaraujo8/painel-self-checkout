# Passa o vigia da reserva para uma tarefa agendada do Windows (conta SYSTEM, liga com o PC,
# roda mesmo sem ninguém logado). Rodar UMA vez, como Administrador, depois do instalar-reserva.ps1:
#   powershell -ExecutionPolicy Bypass -File deploy\reserva\tarefa-reserva.ps1
# Tira o atalho da Inicialização (senão haveria dois vigias) e para o vigia que está rodando.
# Para voltar ao atalho: Unregister-ScheduledTask PainelSelf-Reserva e rodar o instalar-reserva.ps1.
param(
  [string]$Pasta = (Join-Path $env:USERPROFILE 'PainelSelf-reserva'),
  [string]$Nome = 'PainelSelf-Reserva'
)
$ErrorActionPreference = 'Stop'

$admin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $admin) { throw 'Rode este script no PowerShell como Administrador.' }

$cmd = Join-Path $Pasta 'vigia-reserva.cmd'
if (-not (Test-Path (Join-Path $Pasta 'reserva.json')) -or -not (Test-Path $cmd)) {
  throw "Reserva não instalada em $Pasta. Rode antes o deploy\reserva\instalar-reserva.ps1."
}

# Com a reserva no ar, parar o vigia derrubaria o painel que está atendendo: esperar o 36 voltar.
$estado = Join-Path $Pasta 'estado.json'
if ((Test-Path $estado) -and ((Get-Content $estado -Raw | ConvertFrom-Json).ativa)) {
  throw 'A reserva está ATIVA agora (o 36 está fora). Rode de novo quando ela devolver para o 36.'
}

# Vigia mais novo do projeto (mesma versão do pacote).
Copy-Item (Join-Path $PSScriptRoot 'vigia-reserva.mjs') $Pasta -Force

# 1) Tira o atalho da Inicialização.
$atalho = Join-Path ([Environment]::GetFolderPath('Startup')) 'Painel Self - vigia da reserva.lnk'
if (Test-Path $atalho) { Remove-Item $atalho -Force; Write-Host 'Atalho da Inicialização removido.' }

# 2) Para o vigia atual (o cmd em laço e o node dele).
Get-CimInstance Win32_Process -Filter "Name='cmd.exe'" | Where-Object { $_.CommandLine -like '*vigia-reserva.cmd*' } |
  ForEach-Object { taskkill /PID $_.ProcessId /T /F | Out-Null }
$trava = Join-Path $Pasta 'vigia.pid'
if (Test-Path $trava) {
  $pidVigia = (Get-Content $trava -Raw | ConvertFrom-Json).pid
  if ($pidVigia) { Stop-Process -Id $pidVigia -Force -ErrorAction SilentlyContinue }
}
Start-Sleep 2

# 3) Tarefa: liga 1 min depois do PC (dá tempo da rede subir), conta SYSTEM, sem limite de tempo.
$acao = New-ScheduledTaskAction -Execute 'cmd.exe' -Argument "/c `"$cmd`"" -WorkingDirectory $Pasta
$gatilho = New-ScheduledTaskTrigger -AtStartup
$gatilho.Delay = 'PT1M'
$conta = New-ScheduledTaskPrincipal -UserId 'SYSTEM' -LogonType ServiceAccount -RunLevel Highest
$ajustes = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable `
  -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -MultipleInstances IgnoreNew
Register-ScheduledTask -TaskName $Nome -Action $acao -Trigger $gatilho -Principal $conta -Settings $ajustes `
  -Description 'Painel Self: vigia do painel reserva (assume a porta 8080 quando o 36 cai).' -Force | Out-Null
Start-ScheduledTask -TaskName $Nome
Write-Host "Tarefa '$Nome' criada e ligada (conta SYSTEM, liga junto com o computador)." -ForegroundColor Green

Start-Sleep 15
Get-Content (Join-Path $Pasta 'vigia.log') -Tail 5 -ErrorAction SilentlyContinue
