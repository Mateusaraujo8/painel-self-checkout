// Vigia do painel reserva (roda no 192.0.2.129; ver server/reserva.js).
//   node vigia-reserva.mjs <pasta da reserva>
// A pasta tem reserva.json (principal, chave, porta, painelTeste, dist) e app\ (o painel de
// produção, com os cadastros copiados do principal). A cada 30 s testa o principal:
//   - no ar: a cada 10 min copia os cadastros dele para app\ (e atualiza app\ se a versão mudou);
//   - 4 falhas seguidas (~2 min): para o painel de teste e sobe app\ na mesma porta (os caixas
//     já mandam para ela); as páginas abertas no principal vêm sozinhas (public/reserva.js);
//   - de volta por 10 testes seguidos (~5 min): desliga a reserva e religa o painel de teste.
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import { spawn, execFileSync } from 'node:child_process';

const BASE = path.resolve(process.argv[2] || '.');
const APP = path.join(BASE, 'app');
const ARQ_ESTADO = path.join(BASE, 'estado.json');
const ARQ_LOG = path.join(BASE, 'vigia.log');
const ARQ_TRAVA = path.join(BASE, 'vigia.pid');

const lerJson = (arq, padrao) => {
  try {
    return JSON.parse(fs.readFileSync(arq, 'utf8').replace(/^﻿/, ''));
  } catch {
    return padrao;
  }
};
const cfg = lerJson(path.join(BASE, 'reserva.json'), null);
if (!cfg?.principal || !cfg?.chave) {
  console.error(`Falta ${path.join(BASE, 'reserva.json')} com "principal" e "chave".`);
  process.exit(1);
}
const PRINCIPAL = new URL(cfg.principal).origin;
const PORTA = Number(cfg.porta) || 8080;
const SEG = Number(cfg.intervaloSegundos) || 30;
const FALHAS_PARA_ASSUMIR = Number(cfg.falhasParaAssumir) || 4;
const OK_PARA_DEVOLVER = Number(cfg.okParaDevolver) || 10;
const MIN_ENTRE_COPIAS = Number(cfg.minutosEntreCopias) || 10;

function log(msg) {
  const linha = `${new Date().toISOString()} ${msg}\n`;
  try {
    if (fs.existsSync(ARQ_LOG) && fs.statSync(ARQ_LOG).size > 5 * 1048576) fs.renameSync(ARQ_LOG, ARQ_LOG + '.anterior');
    fs.appendFileSync(ARQ_LOG, linha);
  } catch {
    // sem log não para o vigia
  }
}

// Um vigia só por pasta.
const outroPid = Number(lerJson(ARQ_TRAVA, {}).pid);
if (outroPid && outroPid !== process.pid) {
  try {
    process.kill(outroPid, 0);
    console.error(`Já há um vigia rodando (pid ${outroPid}).`);
    process.exit(0);
  } catch (e) {
    // EPERM = existe, mas é de outra conta (ex.: tarefa do SYSTEM e um vigia do usuário)
    if (e.code === 'EPERM') {
      console.error(`Já há um vigia rodando (pid ${outroPid}, outra conta).`);
      process.exit(0);
    }
    // o anterior morreu
  }
}
fs.writeFileSync(ARQ_TRAVA, JSON.stringify({ pid: process.pid }));

const estado = { ativa: false, ...lerJson(ARQ_ESTADO, {}) };
const gravarEstado = () => fs.writeFileSync(ARQ_ESTADO, JSON.stringify(estado));

async function pegar(caminho, cabecalhos = {}) {
  return fetch(PRINCIPAL + caminho, { headers: cabecalhos, cache: 'no-store', signal: AbortSignal.timeout(8000) });
}

/** O principal está no ar se responde qualquer coisa em até 8 s (travado não responde). */
async function principalNoAr() {
  try {
    const r = await pegar('/api/reserva/info');
    await r.arrayBuffer();
    return r.status < 500;
  } catch {
    return false;
  }
}

function versaoDoApp() {
  return lerJson(path.join(APP, 'package.json'), {}).version || null;
}

/** Monta ou troca app\ pelo zip da versão pedida (dist\PainelSelf-v<versao>-*.zip), mantendo os dados. */
function prepararApp(versao) {
  const dist = cfg.dist && fs.existsSync(cfg.dist) ? cfg.dist : null;
  if (!dist) return log('Sem a pasta dist do projeto: não dá para montar a reserva.');
  const zips = fs.readdirSync(dist).filter((f) => /^PainelSelf-v[\d.]+-.*\.zip$/.test(f));
  const zip = versao ? zips.find((f) => f.startsWith(`PainelSelf-v${versao}-`)) : zips.sort((a, b) => fs.statSync(path.join(dist, a)).mtimeMs - fs.statSync(path.join(dist, b)).mtimeMs).pop();
  if (!zip) {
    if (estado.zipFaltando !== versao) log(`Não achei o pacote da versão ${versao} em ${dist}: a reserva segue com a ${versaoDoApp() || 'nenhuma'}.`);
    estado.zipFaltando = versao;
    return;
  }
  const tmp = path.join(BASE, 'app.novo');
  fs.rmSync(tmp, { recursive: true, force: true });
  execFileSync('powershell', ['-NoProfile', '-Command', `Expand-Archive -LiteralPath '${path.join(dist, zip)}' -DestinationPath '${tmp}' -Force`], { stdio: 'pipe' });
  const raizZip = fs.existsSync(path.join(tmp, 'PainelSelf', 'server')) ? path.join(tmp, 'PainelSelf') : tmp;
  if (fs.existsSync(APP)) {
    for (const item of ['data', 'log', 'config.json', 'estacoes.json']) {
      const de = path.join(APP, item);
      if (fs.existsSync(de)) {
        fs.rmSync(path.join(raizZip, item), { recursive: true, force: true });
        fs.renameSync(de, path.join(raizZip, item));
      }
    }
    fs.rmSync(path.join(BASE, 'app.anterior'), { recursive: true, force: true });
    fs.renameSync(APP, path.join(BASE, 'app.anterior'));
  }
  fs.renameSync(raizZip, APP);
  fs.rmSync(tmp, { recursive: true, force: true });
  delete estado.zipFaltando;
  gravarEstado();
  log(`Reserva montada com ${zip}.`);
}

const caminhoPermitido = (rel) => /^(estacoes\.json|data\/[\w-]+(\/[\w-]+)?\.json)$/.test(rel) && !rel.includes('..');

async function copiarCadastros() {
  let r;
  try {
    r = await pegar('/api/reserva/copia', { authorization: `Bearer ${cfg.chave}` });
  } catch (e) {
    return log(`Cópia dos cadastros falhou: ${e.message}`);
  }
  if (r.status !== 200) {
    await r.arrayBuffer();
    if (estado.ultimoErroCopia !== r.status) log(`Cópia dos cadastros recusada pelo principal (HTTP ${r.status}). Confira "reserva" no config.json do principal e a chave.`);
    estado.ultimoErroCopia = r.status;
    return;
  }
  const copia = await r.json();
  if (copia.versao && copia.versao !== versaoDoApp()) prepararApp(copia.versao);
  if (!fs.existsSync(APP)) return;
  let n = 0;
  for (const [rel, texto] of Object.entries(copia.arquivos || {})) {
    if (!caminhoPermitido(rel) || typeof texto !== 'string') continue;
    const destino = path.join(APP, ...rel.split('/'));
    fs.mkdirSync(path.dirname(destino), { recursive: true });
    fs.writeFileSync(destino + '.tmp', texto);
    fs.renameSync(destino + '.tmp', destino);
    n++;
  }
  const config = { ...copia.config, porta: PORTA, reserva: { modo: 'reserva', principal: PRINCIPAL } };
  fs.writeFileSync(path.join(APP, 'config.json'), JSON.stringify(config, null, 2));
  if (estado.ultimoErroCopia !== undefined || !estado.ultimaCopia) log(`Cadastros copiados do principal (${n} arquivos, versão ${copia.versao}).`);
  delete estado.ultimoErroCopia;
  estado.ultimaCopia = Date.now();
  gravarEstado();
}

function portaOcupada() {
  return new Promise((ok) => {
    const s = net.connect(PORTA, '127.0.0.1');
    s.once('connect', () => (s.destroy(), ok(true)));
    s.once('error', () => ok(false));
  });
}

/** Processo escutando na porta (na reserva ativa, é a própria reserva: sobra de um vigia anterior). */
function pidNaPorta() {
  try {
    const saida = execFileSync('powershell', ['-NoProfile', '-Command', `(Get-NetTCPConnection -State Listen -LocalPort ${PORTA} -ErrorAction SilentlyContinue | Select-Object -First 1).OwningProcess`], { encoding: 'utf8' });
    return Number(saida.trim()) || null;
  } catch {
    return null;
  }
}

function pararPainelTeste() {
  if (!cfg.painelTeste) return;
  // Só o cmd que roda exatamente o painelTeste configurado (e o node dele, pelo /T).
  const alvo = String(cfg.painelTeste).replace(/'/g, "''");
  const saida = execFileSync('powershell', ['-NoProfile', '-Command', `Get-CimInstance Win32_Process -Filter "Name='cmd.exe'" | Where-Object { $_.CommandLine -and $_.CommandLine.ToLower().Contains('${alvo}'.ToLower()) } | ForEach-Object { $_.ProcessId }`], { encoding: 'utf8' });
  for (const pid of saida.split(/\s+/).filter(Boolean)) {
    try {
      execFileSync('taskkill', ['/PID', pid, '/T', '/F'], { stdio: 'pipe' });
      log(`Painel de teste parado (cmd ${pid}).`);
    } catch {
      // já tinha saído
    }
  }
}

function ligarPainelTeste() {
  if (!cfg.painelTeste || !fs.existsSync(cfg.painelTeste)) return log('Painel de teste não religado: "painelTeste" não configurado.');
  spawn('cmd.exe', ['/c', cfg.painelTeste], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
  log('Painel de teste religado.');
}

let filho = null;
function subirReserva() {
  fs.mkdirSync(path.join(APP, 'log'), { recursive: true });
  const saida = fs.openSync(path.join(APP, 'log', 'console.log'), 'a');
  filho = spawn(process.execPath, ['server/index.js'], { cwd: APP, stdio: ['ignore', saida, saida], windowsHide: true });
  fs.closeSync(saida);
  filho.once('exit', (codigo) => {
    filho = null;
    if (estado.ativa) {
      log(`O painel reserva saiu (código ${codigo}); subindo de novo em 5 s.`);
      setTimeout(() => estado.ativa && !filho && subirReserva(), 5000);
    }
  });
}

async function assumir() {
  if (!fs.existsSync(path.join(APP, 'data', 'usuarios.json'))) {
    return log('PRINCIPAL FORA, mas a reserva nunca recebeu os cadastros: não dá para assumir.');
  }
  log(`PRINCIPAL FORA (${FALHAS_PARA_ASSUMIR} testes seguidos sem resposta). Assumindo como reserva na porta ${PORTA}.`);
  estado.ativa = true;
  estado.desde = Date.now();
  gravarEstado();
  pararPainelTeste();
  for (let i = 0; i < 40 && (await portaOcupada()); i++) await new Promise((r) => setTimeout(r, 500));
  subirReserva();
}

async function devolver() {
  log(`Principal de volta (${OK_PARA_DEVOLVER} testes seguidos). Desligando a reserva.`);
  estado.ativa = false;
  delete estado.desde;
  gravarEstado();
  if (filho) {
    const f = filho;
    await new Promise((r) => (f.once('exit', r), f.kill()));
  } else if (await portaOcupada()) {
    // Reserva que ficou de um vigia anterior (o vigia foi fechado à força): é ela na porta.
    const pid = pidNaPorta();
    if (pid) {
      try {
        execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'pipe' });
      } catch {
        // já saiu
      }
    }
  }
  for (let i = 0; i < 40 && (await portaOcupada()); i++) await new Promise((r) => setTimeout(r, 500));
  ligarPainelTeste();
  await copiarCadastros();
}

let falhas = 0;
let seguidas = 0;
let ocupado = false;
async function rodada() {
  if (ocupado) return;
  ocupado = true;
  try {
    const noAr = await principalNoAr();
    if (!estado.ativa) {
      if (noAr) {
        if (falhas) log(`Principal respondeu de novo (após ${falhas} falha(s)).`);
        falhas = 0;
        if (!estado.ultimaCopia || Date.now() - estado.ultimaCopia > MIN_ENTRE_COPIAS * 60e3 || !fs.existsSync(APP)) await copiarCadastros();
      } else {
        falhas++;
        log(`Principal sem resposta (${falhas}/${FALHAS_PARA_ASSUMIR}).`);
        if (falhas >= FALHAS_PARA_ASSUMIR) {
          falhas = 0;
          await assumir();
        }
      }
    } else {
      if (!filho && !(await portaOcupada())) subirReserva(); // vigia reiniciado com a reserva ativa
      seguidas = noAr ? seguidas + 1 : 0;
      if (noAr) log(`Principal respondeu (${seguidas}/${OK_PARA_DEVOLVER}).`);
      if (seguidas >= OK_PARA_DEVOLVER) {
        seguidas = 0;
        await devolver();
      }
    }
  } catch (e) {
    log(`Erro no vigia: ${e.stack || e.message}`);
  } finally {
    ocupado = false;
  }
}

log(`Vigia iniciado (principal ${PRINCIPAL}, porta ${PORTA}, reserva ${estado.ativa ? 'ATIVA' : 'em espera'}).`);
if (!fs.existsSync(APP)) {
  try {
    prepararApp(null);
  } catch (e) {
    log(`Não consegui montar a reserva: ${e.message}`);
  }
}
// Depois de reiniciar o PC (tarefa agendada, sem ninguém logado), religa o painel de teste.
if (!estado.ativa && cfg.painelTeste && !(await portaOcupada())) ligarPainelTeste();
rodada();
setInterval(rodada, SEG * 1000);
for (const sinal of ['SIGINT', 'SIGTERM']) {
  process.on(sinal, () => {
    filho?.kill();
    process.exit(0);
  });
}
