# Gera o pacote do Painel Self-Checkout para copiar a outro servidor Windows.
# Uso (nesta máquina, na pasta do projeto):
#   powershell -ExecutionPolicy Bypass -File deploy\gerar-pacote.ps1 -Nota "o que mudou"
#   powershell -ExecutionPolicy Bypass -File deploy\gerar-pacote.ps1 -Versao 1.1.0 -Nota "..."
# Resultado: dist\PainelSelf-vX.Y.Z-AAAA-MM-DD.zip (com node_modules: o servidor não precisa de internet).
#
# Versão: sem -Versao, soma 1 no último número da versão do package.json (1.0.3 -> 1.0.4).
# Use -Versao para mudança maior (ex.: 1.1.0). A versão nova é gravada no package.json, vai no
# pacote e aparece nas Configurações (ao lado do endereço do servidor). Cada pacote gerado é
# anotado em dist\versoes.txt (versão, data e a nota). Nunca sobrescreve um pacote que já existe.
#
# Vai junto: código e, na pasta inicial\, config.json (token dos agentes e senha VNC),
# estacoes.json, usuários (só hashes de senha) e a lista de caixas, usados só na primeira
# instalação. NÃO vai: sessões abertas, logs, o arquivo de senhas iniciais das lojas e as
# pastas do editor.
#
# Novidades: o que mudou para o usuário vai em novidades.json com "versao": "próxima". Aqui a
# entrada recebe a versão e a data do pacote; o painel mostra a cada usuário, uma vez, com um tour
# pela tela. Sem entrada "próxima" o pacote não sai; para só correções sem nada visível, use
# -SemNovidades.
#
# -TirarUsuarios claude-teste,outro: esses logins (ex.: de teste) não vão no usuarios.json do pacote.
#
# Testes: antes de tudo roda o "npm test" (test\, painel descartável numa pasta temporária). Se
# algum falhar o pacote não sai. -SemTestes pula (só em emergência).
param(
  [string]$Versao = '',
  [string]$Nota = '',
  [switch]$SemNovidades,
  [switch]$SemTestes,
  [string[]]$TirarUsuarios = @()
)
$ErrorActionPreference = 'Stop'
$raiz = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$dist = Join-Path $raiz 'dist'
New-Item -ItemType Directory -Force $dist | Out-Null

if (-not $SemTestes) {
  Write-Host 'Rodando os testes (npm test)...'
  Push-Location $raiz
  try { & node --test --test-concurrency=1 --test-reporter=dot test/ } finally { Pop-Location }
  if ($LASTEXITCODE -ne 0) { throw 'Algum teste falhou (veja acima). O pacote não foi gerado.' }
  Write-Host 'Testes OK.' -ForegroundColor Green
}

# Versão: a do package.json + 1 no último número, ou a passada em -Versao.
$arqPacote = Join-Path $raiz 'package.json'
$textoPacote = [IO.File]::ReadAllText($arqPacote)
$atual = [regex]::Match($textoPacote, '"version"\s*:\s*"(\d+)\.(\d+)\.(\d+)"')
if (-not $atual.Success) { throw 'Não achei "version": "X.Y.Z" no package.json.' }
if ($Versao) {
  if ($Versao -notmatch '^\d+\.\d+\.\d+$') { throw "Versão inválida: $Versao (use X.Y.Z, ex.: 1.1.0)." }
} else {
  $Versao = '{0}.{1}.{2}' -f $atual.Groups[1].Value, $atual.Groups[2].Value, ([int]$atual.Groups[3].Value + 1)
}
$zip = Join-Path $dist ('PainelSelf-v{0}-{1:yyyy-MM-dd}.zip' -f $Versao, (Get-Date))
$existente = Get-ChildItem $dist -Filter "PainelSelf-v$Versao-*.zip" -ErrorAction SilentlyContinue
if ($existente) { throw "Já existe pacote da versão $Versao ($($existente[0].Name)). Use outra -Versao." }

# Novidades da versão: troca "versao": "próxima" pela versão e data do pacote.
$arqNovidades = Join-Path $raiz 'novidades.json'
$textoNovidades = if (Test-Path $arqNovidades) { [IO.File]::ReadAllText($arqNovidades, [Text.Encoding]::UTF8) } else { '' }
$rxProxima = '"versao"\s*:\s*"pr(ó|o)xima"'
$temProxima = $textoNovidades -match $rxProxima
if (-not $temProxima -and -not $SemNovidades) {
  throw 'novidades.json não tem entrada "versao": "próxima". Escreva o que mudou para o usuário ou use -SemNovidades.'
}

# Assina o agente (agent\linux\assinaturas.json) para o "Atualizar" da Saúde dos agentes: o caixa
# só instala arquivo assinado. A chave privada fica só nesta máquina (%USERPROFILE%\.ssh).
& node (Join-Path $raiz 'deploy\assinar-agente.mjs')
if ($LASTEXITCODE -ne 0) { throw 'Não consegui assinar o agente (veja a mensagem acima).' }

# Grava a versão no package.json (UTF-8 sem BOM: o Node lê JSON puro).
$textoPacote = $textoPacote.Remove($atual.Index, $atual.Length).Insert($atual.Index, "`"version`": `"$Versao`"")
[IO.File]::WriteAllText($arqPacote, $textoPacote, (New-Object Text.UTF8Encoding($false)))
if ($temProxima) {
  $carimbo = "`"versao`": `"$Versao`",`n    `"data`": `"$(Get-Date -Format 'yyyy-MM-dd')`""
  $textoNovidades = [regex]::Replace($textoNovidades, $rxProxima, $carimbo)
  [IO.File]::WriteAllText($arqNovidades, $textoNovidades, (New-Object Text.UTF8Encoding($false)))
}

$destino = Join-Path $dist 'PainelSelf'
if (Test-Path $destino) { Remove-Item $destino -Recurse -Force }
New-Item -ItemType Directory -Force $destino | Out-Null

$fora = @('.agents', '.claude', '.cursor', '.impeccable', 'dist', 'log', '.git', 'vozes-novas', 'test')
Get-ChildItem $raiz -Force | Where-Object { $fora -notcontains $_.Name } | ForEach-Object {
  Copy-Item $_.FullName (Join-Path $destino $_.Name) -Recurse -Force
}
# Dados que não devem ir para outro servidor.
foreach ($f in 'data\sessoes.json', 'data\senhas-iniciais-lojas.txt', 'data\eventos', 'data\estacoes-anteriores', 'data\vendas', 'data\duvidas.json', 'data\perguntas-frequentes.json', 'data\anexos', 'data\vozes') {
  Remove-Item (Join-Path $destino $f) -Recurse -Force -ErrorAction SilentlyContinue
}
# Dados deste servidor (usuários, caixas, config.json, estacoes.json) vão em inicial\, nunca na
# raiz do pacote: assim, extrair o zip por cima de uma instalação não troca as senhas nem as
# estações de lá. O instalador só usa inicial\ quando o arquivo ainda não existe no destino.
$inicial = Join-Path $destino 'inicial'
New-Item -ItemType Directory -Force $inicial | Out-Null
foreach ($f in 'data', 'config.json', 'estacoes.json') {
  $p = Join-Path $destino $f
  if (Test-Path $p) { Move-Item $p (Join-Path $inicial $f) }
}
$arqUsuarios = Join-Path $inicial 'data\usuarios.json'
if ($TirarUsuarios.Count -and (Test-Path $arqUsuarios)) {
  & node (Join-Path $raiz 'deploy\tirar-usuarios.mjs') $arqUsuarios @TirarUsuarios
  if ($LASTEXITCODE -ne 0) { throw 'Não consegui tirar os usuários do pacote.' }
}
Get-ChildItem $destino -Recurse -Directory -Filter '__pycache__' | Remove-Item -Recurse -Force
New-Item -ItemType Directory -Force (Join-Path $destino 'log') | Out-Null

Compress-Archive -Path $destino -DestinationPath $zip
Remove-Item $destino -Recurse -Force

$linha = @($Versao, (Get-Date -Format 'yyyy-MM-dd HH:mm'), (Split-Path $zip -Leaf), $Nota) -join "`t"
Add-Content -Path (Join-Path $dist 'versoes.txt') -Value $linha -Encoding UTF8
'Versão {0}: {1} ({2:N1} MB)' -f $Versao, $zip, ((Get-Item $zip).Length / 1MB)
