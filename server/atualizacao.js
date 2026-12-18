// Atualização do agente pelo painel (agente 1.29+): o admin clica em "Atualizar" na Saúde dos
// agentes, o comando vai na resposta do próximo POST do agente, ele espera o caixa ficar livre
// (ou fechado), baixa o arquivo novo deste painel (GET /api/agente/arquivo/...), confere a
// assinatura e o ajudante root troca o arquivo e reinicia o agente. Se a versão nova não falar
// com o painel em ~2 min, o ajudante volta a anterior sozinho.
//
// Só vai arquivo assinado (deploy/assinar-agente.mjs): a chave privada fica só na máquina de
// quem gera os pacotes; o agente confere com a chave pública que ele mesmo traz.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { RAIZ } from './config.js';
import { info, aviso } from './log.js';
import * as eventos from './eventos.js';

const PASTA = path.join(RAIZ, 'agent', 'linux');
/** Primeira versão do agente que sabe se atualizar pelo painel. */
export const VERSAO_QUE_ATUALIZA = '1.29.0';
/** Tempo que o agente pode esperar o caixa ficar livre (o agente desiste em 60 min). */
const PRAZO_MS = 70 * 60_000;
/** Sem nenhuma resposta do agente depois do pedido: comando não chegou ou agente travado. */
const PRAZO_SEM_RESPOSTA_MS = 3 * 60_000;

export function compararVersao(a, b) {
  const pa = String(a).replace(/-.*$/, '').split('.').map((x) => parseInt(x, 10));
  const pb = String(b).replace(/-.*$/, '').split('.').map((x) => parseInt(x, 10));
  for (let i = 0; i < 3; i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d) return Math.sign(d);
  }
  return 0;
}

export const arquivoDoAgente = (versao) => (/-perl$/.test(String(versao)) ? 'agente.pl' : 'agente.py');

// ---------------------------------------------------------------- arquivos assinados
let cache = { chave: '', arquivos: {} };

function marca(arquivo) {
  try {
    const s = fs.statSync(path.join(PASTA, arquivo));
    return `${s.mtimeMs}:${s.size}`;
  } catch {
    return '-';
  }
}

/** { 'agente.py': { versao, sha256, assinatura, bytes } | { motivo } }; relido quando um arquivo muda. */
export function arquivos() {
  const nomes = ['agente.py', 'agente.pl', 'assinaturas.json', 'chave-atualizacao.pem'];
  const chave = nomes.map(marca).join('|');
  if (chave === cache.chave) return cache.arquivos;
  const lista = {};
  let assinaturas = {};
  let publica = null;
  try {
    assinaturas = JSON.parse(fs.readFileSync(path.join(PASTA, 'assinaturas.json'), 'utf8'));
  } catch {}
  try {
    publica = crypto.createPublicKey(fs.readFileSync(path.join(PASTA, 'chave-atualizacao.pem')));
  } catch {}
  for (const nome of ['agente.py', 'agente.pl']) {
    try {
      const bytes = fs.readFileSync(path.join(PASTA, nome));
      const texto = bytes.toString('utf8');
      const versao = texto.match(/\bVERSAO\s*=\s*'([^']+)'/)?.[1] || null;
      const minimoPdv = texto.match(/\bMINIMO_PDV\s*=\s*'([^']+)'/)?.[1] || null;
      const sha256 = crypto.createHash('sha256').update(bytes).digest('hex');
      const a = assinaturas[nome];
      if (!publica) lista[nome] = { versao, minimoPdv, motivo: 'Falta a chave pública (agent/linux/chave-atualizacao.pem)' };
      else if (!a || a.sha256 !== sha256) lista[nome] = { versao, minimoPdv, motivo: `${nome} mudou depois de assinado (rode node deploy\\assinar-agente.mjs)` };
      else if (!crypto.verify('sha256', bytes, publica, Buffer.from(String(a.assinatura), 'base64'))) {
        lista[nome] = { versao, minimoPdv, motivo: `Assinatura de ${nome} não confere` };
      } else lista[nome] = { versao, minimoPdv, sha256, assinatura: a.assinatura, bytes };
    } catch (e) {
      lista[nome] = { versao: null, motivo: `Não li ${nome}: ${e.message}` };
    }
  }
  for (const a of Object.values(lista)) if (a.motivo) aviso(`Atualização do agente: ${a.motivo}`);
  cache = { chave, arquivos: lista };
  return lista;
}

/** O que o agente baixa: o arquivo, a versão, o sha256 e a assinatura. */
export function paraDownload(nome) {
  const a = arquivos()[nome];
  if (!a || a.motivo) return null;
  return { nome, versao: a.versao, sha256: a.sha256, assinatura: a.assinatura, conteudo: a.bytes.toString('base64') };
}

// ---------------------------------------------------------------- pedidos
// idCaixa -> { pedido, de, para, login, em, estado, texto, atualizadoEm }. Gravados em
// data/atualizacoes.json: um reinício do painel no meio da atualização não perde o resultado.
const ARQUIVO_PEDIDOS = path.join(RAIZ, 'data', 'atualizacoes.json');
const pedidos = new Map();
try {
  for (const [id, p] of Object.entries(JSON.parse(fs.readFileSync(ARQUIVO_PEDIDOS, 'utf8')))) pedidos.set(id, p);
} catch {}
function gravarPedidos() {
  try {
    fs.mkdirSync(path.dirname(ARQUIVO_PEDIDOS), { recursive: true });
    fs.writeFileSync(ARQUIVO_PEDIDOS + '.tmp', JSON.stringify(Object.fromEntries(pedidos), null, 2));
    fs.renameSync(ARQUIVO_PEDIDOS + '.tmp', ARQUIVO_PEDIDOS);
  } catch (e) {
    aviso(`Não gravei ${ARQUIVO_PEDIDOS}: ${e.message}`);
  }
}
const ATIVOS = new Set(['pedida', 'esperando', 'instalando']);
const ROTULO = { ok: 'atualizado', erro: 'não atualizou', revertido: 'voltou para a versão anterior' };

function fechar(id, p, estado, texto) {
  p.estado = estado;
  p.texto = texto;
  p.atualizadoEm = Date.now();
  gravarPedidos();
  const detalhe = `Agente ${p.de} → ${p.para}: ${ROTULO[estado]}${texto ? ` (${texto})` : ''}`;
  (estado === 'ok' ? info : aviso)(`Caixa ${id}: ${detalhe}`);
  eventos.registrar('atualizacao_agente', { usuario: p.login, caixa: id, detalhe });
}

/** Por que este caixa não pode ser atualizado agora (null = pode). */
export function motivoParaNao(caixa) {
  if (!caixa || caixa.versao === 'manual') return 'Caixa sem agente';
  if (!caixa.online) return 'Caixa sem contato com o painel';
  if (compararVersao(caixa.versao, VERSAO_QUE_ATUALIZA) < 0) {
    return `O agente ${caixa.versao} ainda não se atualiza pelo painel: instale a ${VERSAO_QUE_ATUALIZA} uma vez pelo instalar-todos.ps1`;
  }
  const a = arquivos()[arquivoDoAgente(caixa.versao)];
  if (a.motivo) return a.motivo;
  if (compararVersao(caixa.versao, a.versao) >= 0) return `Já está na versão ${a.versao}`;
  const p = pedidos.get(caixa.id);
  // Pedido ainda andando para esta mesma versão: espera. Para outra versão (o arquivo mudou
  // depois do pedido): o novo substitui (o agente 1.29.3+ larga o antigo se ainda estiver esperando).
  if (p && ATIVOS.has(p.estado) && p.para === a.versao) return 'Atualização já pedida';
  return null;
}

/** Pede a atualização (o comando vai por enviarAoAgente). Devolve null ou o motivo de não pedir. */
export function pedir(caixa, login, enviarAoAgente) {
  const motivo = motivoParaNao(caixa);
  if (motivo) return motivo;
  const nome = arquivoDoAgente(caixa.versao);
  const a = arquivos()[nome];
  const antigo = pedidos.get(caixa.id);
  if (antigo && ATIVOS.has(antigo.estado)) fechar(caixa.id, antigo, 'erro', `substituído pelo pedido da versão ${a.versao}`);
  const p = { pedido: Date.now(), de: caixa.versao, para: a.versao, login, em: Date.now(), estado: 'pedida', texto: null, atualizadoEm: Date.now() };
  pedidos.set(caixa.id, p);
  gravarPedidos();
  enviarAoAgente(caixa.id, { tipo: 'comando', acao: 'atualizar_agente', pedido: p.pedido, arquivo: nome, versao: a.versao, sha256: a.sha256, usuario: login });
  info(`Atualização do agente do caixa ${caixa.id} (${p.de} → ${p.para}) pedida por ${login}`);
  eventos.registrar('atualizacao_agente', { usuario: login, caixa: caixa.id, detalhe: `Pediu a atualização do agente: ${p.de} → ${p.para}` });
  return null;
}

/** Situação que o agente mandou ({pedido, estado, texto}, já limpa) e a versão com que ele falou. */
export function receber(id, versao, r) {
  const p = pedidos.get(id);
  if (!p) return;
  // Voltou já na versão nova: deu certo (o agente novo não manda mais a situação do pedido).
  if (ATIVOS.has(p.estado) && compararVersao(versao, p.para) >= 0) return fechar(id, p, 'ok', null);
  if (!r || r.pedido !== p.pedido) return;
  // "revertido" vale também depois do "ok": a versão nova falou com o painel mas não confirmou ao
  // ajudante, que voltou a anterior (ela manda o motivo).
  if (r.estado === 'revertido' && p.estado === 'ok') return fechar(id, p, 'revertido', r.texto);
  if (!ATIVOS.has(p.estado)) return;
  if (r.estado === 'erro' || r.estado === 'revertido') return fechar(id, p, r.estado, r.texto);
  if (r.estado !== p.estado || r.texto !== p.texto) {
    p.estado = r.estado;
    p.texto = r.texto;
    p.atualizadoEm = Date.now();
  }
}

/** Situação para a tela (sem os dados internos); pedidos encerrados somem depois de 12 h. */
export function situacao(id) {
  const p = pedidos.get(id);
  if (!p) return null;
  if (!ATIVOS.has(p.estado) && Date.now() - p.atualizadoEm > 12 * 3600_000) {
    pedidos.delete(id);
    gravarPedidos();
    return null;
  }
  return { estado: p.estado, de: p.de, para: p.para, texto: p.texto, em: p.em, login: p.login };
}

// Prazos: o agente não respondeu ou não terminou.
setInterval(() => {
  const agora = Date.now();
  for (const [id, p] of pedidos) {
    if (!ATIVOS.has(p.estado)) continue;
    if (p.estado === 'pedida' && agora - p.em > PRAZO_SEM_RESPOSTA_MS) fechar(id, p, 'erro', 'o caixa não respondeu ao pedido');
    else if (agora - p.em > PRAZO_MS) fechar(id, p, 'erro', 'o caixa não ficou livre a tempo');
  }
}, 30_000).unref();
