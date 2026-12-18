# Liga o painel reserva NO SERVIDOR PRINCIPAL (192.0.2.36). Rodar uma vez, como Administrador:
#   powershell -ExecutionPolicy Bypass -File deploy\windows\configurar-reserva.ps1
# Grava em config.json: "reserva": { "endereco", "chave", "ips" } e reinicia o painel. Mostra a
# chave UMA vez: ela é digitada no instalar-reserva.ps1 do PC da reserva (não mande por chat/e-mail).
# Rodar de novo gera uma chave nova (a antiga deixa de valer).
param(
  [string]$Pasta = 'C:\Sistemas\PainelSelf',
  [string]$Endereco = 'http://192.0.2.129:8080'
)
$ErrorActionPreference = 'Stop'
$arq = Join-Path $Pasta 'config.json'
if (-not (Test-Path $arq)) { throw "Não achei $arq. Use -Pasta com a pasta do painel." }
$node = (Get-Command node -ErrorAction Stop).Source

# Edita com o node (mantém o JSON como está e as permissões do arquivo).
$js = @'
const fs = require('fs');
const crypto = require('crypto');
const [arq, endereco] = process.argv.slice(2);
const u = new URL(endereco);
const cfg = JSON.parse(fs.readFileSync(arq, 'utf8').replace(/^\uFEFF/, ''));
const chave = crypto.randomBytes(32).toString('hex');
cfg.reserva = { endereco: u.origin, chave, ips: [u.hostname] };
fs.writeFileSync(arq, JSON.stringify(cfg, null, 2) + '\n');
console.log(chave);
'@
$tmp = Join-Path $env:TEMP 'configurar-reserva.cjs'
Set-Content -Path $tmp -Value $js -Encoding ascii
try { $chave = & $node $tmp $arq $Endereco } finally { Remove-Item $tmp -Force }
if ($LASTEXITCODE -ne 0 -or -not $chave) { throw 'Não consegui gravar o config.json.' }

Write-Host ''
Write-Host "Reserva configurada: $Endereco" -ForegroundColor Green
Write-Host 'Chave da reserva (digite no instalar-reserva.ps1 do PC da reserva; não mande por chat/e-mail):'
Write-Host "  $chave" -ForegroundColor Yellow
Write-Host ''

$reiniciar = Join-Path $Pasta 'deploy\windows\reiniciar-painel.ps1'
if (Test-Path $reiniciar) {
  Write-Host 'Reiniciando o painel para valer...'
  & $reiniciar
} else {
  Write-Host 'Reinicie o painel (tarefa PainelSelf) para valer.' -ForegroundColor Yellow
}
