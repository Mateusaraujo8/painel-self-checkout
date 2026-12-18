# Reinicia o Painel Self-Checkout (tarefa agendada "PainelSelf") e confere se voltou.
#
# Uso: dois cliques em deploy\windows\reiniciar-painel.cmd (pede permissão de Administrador),
# ou no PowerShell como Administrador:
#   powershell -ExecutionPolicy Bypass -File deploy\windows\reiniciar-painel.ps1
#
# Serve para o servidor ler de novo o config.json (ex.: depois de acrescentar "ambiente") ou
# para destravar o painel. Os painéis abertos caem por alguns segundos e reconectam sozinhos.
$ErrorActionPreference = 'Stop'
$NOME = 'PainelSelf'

$admin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $admin) { throw 'Abra o PowerShell como Administrador (ou use o reiniciar-painel.cmd).' }

$tarefa = Get-ScheduledTask -TaskName $NOME -ErrorAction SilentlyContinue
if (-not $tarefa) { throw "Tarefa agendada '$NOME' não encontrada. Instale com deploy\windows\instalar-servidor.ps1." }

# Pasta e porta do painel: a pasta é a de trabalho da tarefa; a porta vem do config.json de lá.
$raiz = $tarefa.Actions[0].WorkingDirectory
$porta = 8081
try {
  $cfg = Get-Content (Join-Path $raiz 'config.json') -Raw -Encoding UTF8 | ConvertFrom-Json
  if ($cfg.porta) { $porta = [int]$cfg.porta }
} catch {
  Write-Host "Não consegui ler $raiz\config.json; testando a porta $porta." -ForegroundColor Yellow
}
Write-Host "Painel em $raiz (porta $porta)"

# Para a tarefa e o node que ela iniciou (rodar-painel.cmd e os filhos dele), como no instalador.
Write-Host 'Parando...'
Stop-ScheduledTask -TaskName $NOME -ErrorAction SilentlyContinue
$todos = Get-CimInstance Win32_Process
$cmds = $todos | Where-Object { $_.Name -eq 'cmd.exe' -and $_.CommandLine -match 'rodar-painel\.cmd' }
foreach ($c in $cmds) {
  $todos | Where-Object { $_.ParentProcessId -eq $c.ProcessId } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
  Stop-Process -Id $c.ProcessId -Force -ErrorAction SilentlyContinue
}
# Espera a porta soltar (até 10 s) antes de subir de novo.
for ($i = 0; $i -lt 10; $i++) {
  $ainda = Get-NetTCPConnection -State Listen -LocalPort $porta -ErrorAction SilentlyContinue |
    Where-Object { (Get-Process -Id $_.OwningProcess -ErrorAction SilentlyContinue).ProcessName -eq 'node' }
  if (-not $ainda) { break }
  Start-Sleep 1
}

Write-Host 'Iniciando...'
Start-ScheduledTask -TaskName $NOME
$ok = $false
for ($i = 0; $i -lt 180 -and -not $ok; $i++) {  # até ~3 min: depois de religar o servidor o Node pode demorar a subir
  Start-Sleep 1
  try { Invoke-WebRequest "http://127.0.0.1:$porta/" -UseBasicParsing -TimeoutSec 2 | Out-Null; $ok = $true } catch {}
}
if ($ok) {
  Write-Host "Painel no ar de novo: http://127.0.0.1:$porta" -ForegroundColor Green
} else {
  Write-Host "O painel não respondeu na porta $porta. Veja $raiz\log\console.log" -ForegroundColor Yellow
  exit 1
}
