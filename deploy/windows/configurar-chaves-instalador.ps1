# Liga o botão "Instalar agente" da Saúde num servidor de produção (ex.: 192.0.2.36).
#
# Uso (PowerShell como Administrador, no servidor):
#   1. Copie para uma pasta do servidor (ex.: Documentos\chaves-instalador) as duas chaves
#      privadas do PC da TI: %USERPROFILE%\.ssh\painel_self_instalador_ed25519 e _rsa.
#   2. powershell -ExecutionPolicy Bypass -File deploy\windows\configurar-chaves-instalador.ps1 -Origem <essa pasta>
#
# O que faz:
#   - confere que as duas são chaves privadas e copia para C:\ProgramData\PainelSelf\chaves
#   - deixa a pasta e as chaves só para SYSTEM (o serviço) e Administradores
#   - grava "instalarAgente": { "chaves": [...] } no config.json do painel (cópia antes em config.json.antes-chaves)
#   - apaga as cópias da pasta de origem (use -ManterOrigem para não apagar)
#   - reinicia o painel (tarefa agendada "PainelSelf")
param(
  [Parameter(Mandatory = $true)][string]$Origem,
  [string]$Raiz = 'C:\Sistemas\PainelSelf',
  [string]$Destino = 'C:\ProgramData\PainelSelf\chaves',
  [switch]$ManterOrigem
)

$ErrorActionPreference = 'Stop'
$NOME = 'PainelSelf'
$ARQUIVOS = @('painel_self_instalador_ed25519', 'painel_self_instalador_rsa')

$admin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $admin) { throw 'Abra o PowerShell como Administrador.' }

$arqConfig = Join-Path $Raiz 'config.json'
if (-not (Test-Path $arqConfig)) { throw "Não achei $arqConfig (o painel está instalado nessa pasta? use -Raiz)." }
if (-not (Get-Command node -ErrorAction SilentlyContinue)) { throw 'Node.js não encontrado no PATH.' }

# 1. Conferir as chaves
$Origem = (Resolve-Path $Origem).Path
foreach ($a in $ARQUIVOS) {
  $f = Join-Path $Origem $a
  if (-not (Test-Path $f)) { throw "Falta $a em $Origem." }
  $primeira = (Get-Content $f -TotalCount 1)
  if ($primeira -notmatch '^-----BEGIN (OPENSSH|RSA) PRIVATE KEY-----') { throw "$a não parece uma chave privada (não use o .pub)." }
}

# 2. Copiar e travar as permissões
New-Item -ItemType Directory -Force $Destino | Out-Null
foreach ($a in $ARQUIVOS) { Copy-Item (Join-Path $Origem $a) (Join-Path $Destino $a) -Force }
& icacls $Destino /inheritance:r /grant:r '*S-1-5-18:(OI)(CI)F' '*S-1-5-32-544:(OI)(CI)F' /C /Q | Out-Null
& icacls (Join-Path $Destino '*') /reset /C /Q | Out-Null
Write-Host "Chaves em $Destino (só SYSTEM e Administradores)."

# 3. config.json (via node, para não estragar o resto do arquivo)
Copy-Item $arqConfig "$arqConfig.antes-chaves" -Force
$env:PS_CONFIG = $arqConfig
$env:PS_CHAVES = (($ARQUIVOS | ForEach-Object { Join-Path $Destino $_ }) -join '|')
$js = "const fs=require('fs');const f=process.env.PS_CONFIG;" +
  "const c=JSON.parse(fs.readFileSync(f,'utf8').replace(/^\uFEFF/,''));" +
  "c.instalarAgente=Object.assign({},c.instalarAgente,{chaves:process.env.PS_CHAVES.split('|')});" +
  "fs.writeFileSync(f,JSON.stringify(c,null,2)+'\n');console.log(JSON.stringify(c.instalarAgente));"
& node -e $js
if ($LASTEXITCODE -ne 0) { throw 'Falhou ao gravar o config.json (a cópia está em config.json.antes-chaves).' }
Write-Host "config.json atualizado (cópia anterior: config.json.antes-chaves)."

# 4. Apagar as cópias da origem
if (-not $ManterOrigem -and ((Resolve-Path $Destino).Path -ne $Origem)) {
  foreach ($a in $ARQUIVOS) { Remove-Item (Join-Path $Origem $a) -Force }
  Write-Host "Cópias apagadas de $Origem."
}

# 5. Reiniciar o painel (mesmo jeito do instalar-servidor.ps1)
$todos = Get-CimInstance Win32_Process
$cmds = $todos | Where-Object { $_.Name -eq 'cmd.exe' -and $_.CommandLine -match 'rodar-painel\.cmd' }
Stop-ScheduledTask -TaskName $NOME -ErrorAction SilentlyContinue
foreach ($c in $cmds) {
  $todos | Where-Object { $_.ParentProcessId -eq $c.ProcessId } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
  Stop-Process -Id $c.ProcessId -Force -ErrorAction SilentlyContinue
}
Start-Sleep 1
Start-ScheduledTask -TaskName $NOME
Write-Host ''
Write-Host 'Pronto. Painel reiniciado; o botão "Instalar agente" aparece na Saúde para caixa ligado sem agente.' -ForegroundColor Green
