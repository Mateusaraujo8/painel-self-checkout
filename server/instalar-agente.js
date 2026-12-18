// Instalar o agente num caixa direto pelo painel (Saúde dos agentes › "Instalar agente").
//
// Segurança (o servidor do painel não vira dono dos caixas):
// - Chave SSH própria do servidor (painel_self_instalador_*), separada da chave da TI.
// - No caixa ela fica restrita (agent/linux/instalar.sh): from="<IPs dos painéis>" e
//   command="/opt/painel-self/receber-instalacao.pl". Ou seja, não abre shell: só entrega um
//   pacote, e o caixa só instala se TODOS os arquivos tiverem a assinatura da chave do Painel Self
//   (a privada fica só no PC da TI; ver deploy/assinar-agente.mjs).
// - Senha do root nunca passa pelo painel: caixa novo ou formatado instala uma vez pelo
//   instalar-todos.ps1 do PC da TI, que também autoriza a chave restrita.
// - Quem pede tem de confirmar a própria senha do painel (ver admin.js).
// O AcruxPDV não é parado: o caixa continua vendendo.
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { RAIZ, config } from './config.js';
import { info, aviso } from './log.js';
import * as eventos from './eventos.js';

const PASTA_AGENTE = path.join(RAIZ, 'agent', 'linux');
// Os mesmos do INSTALACAO do deploy/assinar-agente.mjs e do receber-instalacao.pl.
const ARQUIVOS = ['agente.py', 'agente.pl', 'agente.conf', 'instalar.sh', 'painel-self-agente.service', 'receber-instalacao.pl', 'chave-instalador.pub'];
const PASTA_LOG = path.join(RAIZ, 'log', 'instalacao-agente');
const SIMULTANEOS = 4;
const ESPERA_SSH_MS = 4000;
const LIMITE_MS = 4 * 60_000;
const LIMITE_SAIDA = 256 * 1024;
/** Quanto tempo o resultado fica visível na Saúde. */
const GUARDAR_MS = 30 * 60_000;
export const ESTADOS_ANDANDO = ['fila', 'conectando', 'instalando'];

const pedidos = new Map(); // ip -> { estado, texto, em, por, caixa }
const fila = [];
let rodando = 0;
let ssh2 = null; // carregado sob demanda (npm install ssh2)
let ssh2Erro = '';

function caminhosChaves() {
  const conf = config.instalarAgente?.chaves;
  if (Array.isArray(conf) && conf.length) return conf.filter((c) => typeof c === 'string');
  const pasta = path.join(os.homedir(), '.ssh');
  return [path.join(pasta, 'painel_self_instalador_ed25519'), path.join(pasta, 'painel_self_instalador_rsa')];
}

function chaves() {
  const lista = [];
  for (const c of caminhosChaves()) {
    try {
      lista.push({ nome: path.basename(c), privada: fs.readFileSync(c) });
    } catch {}
  }
  return lista;
}

async function carregarSsh2() {
  if (ssh2) return ssh2;
  try {
    ssh2 = (await import('ssh2')).default;
  } catch (e) {
    ssh2Erro = 'Falta o módulo ssh2 no servidor (na pasta do painel: npm install).';
  }
  return ssh2;
}
carregarSsh2();

/** Se o botão pode aparecer, e o motivo quando não pode. */
export function disponivel() {
  if (config.instalarAgente?.ligado === false) return { ok: false, motivo: 'Desligado no config.json do servidor (instalarAgente.ligado).' };
  if (!ssh2) return { ok: false, motivo: ssh2Erro || 'Carregando o módulo ssh2...' };
  const k = chaves();
  if (!k.length) return { ok: false, motivo: `Sem a chave do painel no servidor (${caminhosChaves().join(' ou ')}).` };
  const p = pacote();
  if (p.motivo) return { ok: false, motivo: p.motivo };
  return { ok: true, chaves: k.map((x) => x.nome) };
}

// Pacote para o receber-instalacao.pl: os arquivos e o assinaturas.json. Conferido aqui antes
// (o caixa confere de novo): arquivo mudado depois de assinado não é enviado.
let cachePacote = { chave: '', valor: null };
function pacote() {
  const nomes = [...ARQUIVOS, 'assinaturas.json', 'chave-atualizacao.pem'];
  const chave = nomes
    .map((n) => {
      try {
        const st = fs.statSync(path.join(PASTA_AGENTE, n));
        return `${n}:${st.size}:${st.mtimeMs}`;
      } catch {
        return `${n}:-`;
      }
    })
    .join('|');
  if (chave === cachePacote.chave) return cachePacote.valor;
  const valor = (() => {
    let assinaturas;
    let publica;
    try {
      assinaturas = JSON.parse(fs.readFileSync(path.join(PASTA_AGENTE, 'assinaturas.json'), 'utf8'));
      publica = crypto.createPublicKey(fs.readFileSync(path.join(PASTA_AGENTE, 'chave-atualizacao.pem')));
    } catch {
      return { motivo: 'Falta agent/linux/assinaturas.json ou chave-atualizacao.pem.' };
    }
    if (!assinaturas.instalacao) return { motivo: 'O pacote de instalação não está assinado (crie a chave com node deploy\\chave-instalador.mjs e rode node deploy\\assinar-agente.mjs).' };
    const arquivos = {};
    for (const n of ARQUIVOS) {
      let bytes;
      try {
        bytes = fs.readFileSync(path.join(PASTA_AGENTE, n));
      } catch {
        return { motivo: `Falta agent/linux/${n}.` };
      }
      const a = assinaturas.instalacao[n];
      const sha = crypto.createHash('sha256').update(bytes).digest('hex');
      if (!a || a.sha256 !== sha || !crypto.verify('sha256', bytes, publica, Buffer.from(String(a.assinatura), 'base64'))) {
        return { motivo: `${n} mudou depois de assinado (rode node deploy\\assinar-agente.mjs).` };
      }
      arquivos[n] = bytes.toString('base64');
    }
    return { json: JSON.stringify({ arquivos, assinaturas }) };
  })();
  cachePacote = { chave, valor };
  return valor;
}

/** Versão do agente que vai ser instalada (a do agente.py). */
export function versaoPacote() {
  try {
    return /^VERSAO\s*=\s*'([^']+)'/m.exec(fs.readFileSync(path.join(PASTA_AGENTE, 'agente.py'), 'utf8'))?.[1] || null;
  } catch {
    return null;
  }
}

function portaAberta(ip) {
  return new Promise((ok) => {
    const s = net.connect({ host: ip, port: Number(config.instalarAgente?.portaSsh) || 22 });
    const fim = (v) => {
      s.destroy();
      ok(v);
    };
    s.setTimeout(ESPERA_SSH_MS, () => fim(false));
    s.once('connect', () => fim(true));
    s.once('error', () => fim(false));
  });
}

function marcar(ip, estado, texto) {
  const p = pedidos.get(ip);
  if (!p) return;
  p.estado = estado;
  p.texto = texto;
  p.em = Date.now();
}

function gravarLog(ip, linhas) {
  try {
    fs.mkdirSync(PASTA_LOG, { recursive: true });
    fs.writeFileSync(path.join(PASTA_LOG, `${ip}.log`), linhas.join('\n'));
  } catch (e) {
    aviso(`Instalar agente: não gravei o log de ${ip}: ${e.message}`);
  }
}

// Conecta com a chave do instalador e entrega o pacote. Devolve { ok, semChave, texto, saida }.
function instalarEm(ip) {
  return new Promise((pronto) => {
    const p = pacote();
    if (p.motivo) return pronto({ ok: false, texto: p.motivo, saida: '' });
    const auth = chaves().map((x) => ({ type: 'publickey', username: 'root', key: x.privada }));
    const cli = new ssh2.Client();
    let saida = '';
    let acabou = false;
    const fim = (r) => {
      if (acabou) return;
      acabou = true;
      clearTimeout(relogio);
      cli.end();
      pronto({ ...r, saida });
    };
    const relogio = setTimeout(() => fim({ ok: false, texto: 'Demorou demais (mais de 4 minutos) e foi interrompido.' }), LIMITE_MS);
    cli.on('ready', () => {
      marcar(ip, 'instalando', 'Conectado: enviando e instalando o agente');
      // O comando é ignorado: no caixa a chave só roda o receber-instalacao.pl.
      cli.exec('receber-instalacao', (err, canal) => {
        if (err) return fim({ ok: false, texto: `Não consegui rodar a instalação: ${err.message}` });
        canal.on('data', (d) => {
          if (saida.length < LIMITE_SAIDA) saida += d.toString('utf8');
        });
        canal.stderr.on('data', (d) => {
          if (saida.length < LIMITE_SAIDA) saida += d.toString('utf8');
        });
        canal.on('close', (codigo) => {
          const rodando = /Active: active \(running\)/.test(saida);
          if (codigo === 0 && rodando) return fim({ ok: true, texto: 'Agente instalado e rodando' });
          const erro = /^ERRO: (.*)$/m.exec(saida)?.[1];
          if (erro) return fim({ ok: false, texto: `O caixa recusou: ${erro}` });
          // Chave autorizada sem a restrição (instalação antiga): o caixa rodou o comando como shell.
          if (/receber-instalacao: (command )?not found|comando não encontrado/i.test(saida)) {
            return fim({ ok: false, semChave: true, texto: 'Este caixa ainda não tem a instalação pelo painel: reinstale uma vez pelo PC da TI.' });
          }
          const ultima = saida.trim().split('\n').filter(Boolean).pop() || '';
          fim({ ok: false, texto: `A instalação não terminou bem (código ${codigo ?? '?'})${ultima ? `: ${ultima.slice(0, 160)}` : ''}` });
        });
        canal.end(p.json);
      });
    });
    cli.on('error', (e) => {
      if (e.level === 'client-authentication') {
        return fim({ ok: false, semChave: true, texto: 'O caixa não aceitou a chave do painel (caixa novo, formatado ou instalado antes desta versão): instale uma vez pelo PC da TI.' });
      }
      fim({ ok: false, texto: `Erro de conexão SSH: ${e.message}` });
    });
    cli.connect({
      host: ip,
      port: Number(config.instalarAgente?.portaSsh) || 22,
      username: 'root',
      readyTimeout: 15_000,
      authHandler: auth,
      // Caixa formatado troca a chave do host: aceitar sempre (rede interna das lojas).
      hostVerifier: () => true,
      // Slackware 14 (OpenSSH antigo): algoritmos mais velhos.
      algorithms: {
        kex: { append: ['diffie-hellman-group-exchange-sha1', 'diffie-hellman-group14-sha1', 'diffie-hellman-group1-sha1'] },
        serverHostKey: { append: ['ssh-dss'] },
        cipher: { append: ['aes128-cbc', 'aes256-cbc', '3des-cbc'] },
      },
    });
  });
}

async function proximo() {
  while (rodando < SIMULTANEOS && fila.length) {
    const { ip } = fila.shift();
    const p = pedidos.get(ip);
    if (!p) continue;
    rodando++;
    (async () => {
      const nome = `Loja ${String(p.caixa.loja).padStart(3, '0')} PDV ${String(p.caixa.pdv).padStart(3, '0')}`;
      const linhasLog = [`${new Date().toISOString()} ${nome} (${ip}) pedido por ${p.por}`];
      try {
        marcar(ip, 'conectando', 'Conectando por SSH');
        if (!(await portaAberta(ip))) {
          marcar(ip, 'sem_ssh', 'O caixa não respondeu na porta 22 (desligado ou sem rede).');
        } else {
          const r = await instalarEm(ip);
          linhasLog.push(r.saida || '');
          marcar(ip, r.ok ? 'ok' : r.semChave ? 'sem_chave' : 'falhou', r.texto);
        }
      } catch (e) {
        marcar(ip, 'falhou', `Erro: ${e.message}`);
      }
      linhasLog.push(`${new Date().toISOString()} resultado: ${p.estado} — ${p.texto}`);
      gravarLog(ip, linhasLog);
      const detalhe = `Instalar agente: ${p.texto}`;
      (p.estado === 'ok' ? info : aviso)(`${nome} (${ip}): ${p.texto}`);
      eventos.registrar('instalar_agente', { usuario: p.por, caixa: p.caixa.id, detalhe });
    })().finally(() => {
      rodando--;
      proximo();
    });
  }
}

/**
 * Põe caixas na fila. `caixas`: [{ id, loja, pdv, ip }].
 * Devolve quantos entraram (os que já estão andando ficam de fora).
 */
export function pedir(caixas, { login }) {
  let n = 0;
  for (const c of caixas) {
    const atual = pedidos.get(c.ip);
    if (atual && ESTADOS_ANDANDO.includes(atual.estado)) continue;
    pedidos.set(c.ip, { estado: 'fila', texto: 'Na fila', em: Date.now(), por: login, caixa: c });
    fila.push({ ip: c.ip });
    n++;
  }
  proximo();
  return n;
}

/**
 * Último pedido deste IP. Some 30 min depois de terminar, ou quando o agente do caixa voltou a
 * falar com o painel depois do resultado (ex.: instalado pelo PC da TI): o aviso antigo não vale mais.
 */
export function situacao(ip, ultimoContato = 0) {
  const p = pedidos.get(ip);
  if (!p) return null;
  if (!ESTADOS_ANDANDO.includes(p.estado) && (Date.now() - p.em > GUARDAR_MS || (p.estado !== 'ok' && ultimoContato > p.em))) {
    pedidos.delete(ip);
    return null;
  }
  return { estado: p.estado, texto: p.texto, em: p.em, por: p.por };
}
