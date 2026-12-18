// Vendas por operadora (PDV normal). Duas fontes, por caixa e por dia:
//
//  1. Notas (exato): o agente 1.19+ lê as NFC-e autorizadas do dia e manda, por código de
//     operadora, quantas notas e o valor (o código está no <infCpl> da nota: loja.pdv.x.OPERADORA.x).
//     Vem no histórico do caixa (dias anteriores e, a cada 10 min, o dia de hoje).
//     data/vendas-operadoras/notas-AAAA-MM.json: { dia: { "loja-pdv": { codigo: [vendas, valor] } } }
//
//  2. Ao vivo (aproximado, para agentes antigos): a cada atualização do caixa, o que o acumulado
//     do dia (vendasHoje/totalHoje) subiu vai para a operadora logada naquele momento.
//     data/vendas-operadoras/AAAA-MM.json: { dia: { "loja-pdv": { nome: { v, t } } } }
//     data/vendas-operadoras/base.json: último acumulado visto de cada caixa e _inicio.
//
// Num mesmo caixa e dia, as notas substituem a contagem ao vivo.
import fs from 'node:fs';
import path from 'node:path';
import { RAIZ } from './config.js';
import { aviso } from './log.js';
import { estado } from './estado.js';
import * as operadores from './operadores.js';

const PASTA = path.join(RAIZ, 'data', 'vendas-operadoras');
const ARQ_BASE = path.join(PASTA, 'base.json');
export const SEM_NOME = 'Sem operadora identificada';

const diaLocal = (t = Date.now()) => {
  const d = new Date(t);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};
const lerJson = (arq) => {
  try {
    return JSON.parse(fs.readFileSync(arq, 'utf8'));
  } catch {
    return {};
  }
};

const base = lerJson(ARQ_BASE);
// Momento em que a contagem ao vivo começou. 13/11/2026 13:13 é quando foi ligada no servidor
// de teste (1º arquivo gravado); num servidor novo, a 1ª venda somada.
const INICIO_PADRAO = new Date(2026, 10, 13, 13, 13).getTime();
if (!Number.isFinite(base._inicio)) base._inicio = fs.existsSync(path.join(PASTA, '2026-11.json')) ? INICIO_PADRAO : null;

const arquivos = new Map(); // nome do arquivo (sem .json) -> dados em memória
const sujos = new Set();
function arquivo(nome) {
  if (!arquivos.has(nome)) {
    const dados = lerJson(path.join(PASTA, `${nome}.json`));
    if (/^\d{4}-\d{2}$/.test(nome) && converterAntigo(dados)) sujos.add(nome);
    arquivos.set(nome, dados);
  }
  return arquivos.get(nome);
}
// Formato da 1ª versão (13/11/2026): { dia: { loja: { nome: { v, t, pdvs } } } }. Passa para
// por caixa ("loja-pdv"), usando o 1º PDV de cada operadora.
function converterAntigo(dados) {
  let mudou = false;
  for (const porChave of Object.values(dados)) {
    for (const [chave, porNome] of Object.entries(porChave)) {
      if (chave.includes('-')) continue;
      for (const [nome, x] of Object.entries(porNome)) {
        if (!Array.isArray(x.pdvs) || !x.pdvs.length) continue;
        ((porChave[`${chave}-${x.pdvs[0]}`] ||= {})[nome] ||= { v: 0, t: 0 });
        porChave[`${chave}-${x.pdvs[0]}`][nome].v += x.v;
        porChave[`${chave}-${x.pdvs[0]}`][nome].t = Math.round((porChave[`${chave}-${x.pdvs[0]}`][nome].t + x.t) * 100) / 100;
      }
      delete porChave[chave];
      mudou = true;
    }
  }
  return mudou;
}

// ---------------------------------------------------------------- 2. ao vivo
estado.on('mudou', (c) => {
  if (c.tipo !== 'pdv' || c.versao === 'manual' || !Number.isFinite(c.vendasHoje)) return;
  const dia = diaLocal(c.ultimoContato || Date.now());
  const v = c.vendasHoje;
  const t = Number.isFinite(c.totalHoje) ? c.totalHoje : null;
  const antes = base[c.id];
  base[c.id] = { dia, v, t };
  // Primeira vez que o caixa aparece, dia novo ou contagem que voltou: só marca o ponto de partida.
  if (!antes || antes.dia !== dia || v < antes.v) {
    sujos.add('base');
    return;
  }
  const dv = v - antes.v;
  if (dv <= 0) return;
  const dt = t != null && antes.t != null ? Math.max(0, t - antes.t) : 0;
  const nome = String(c.operador || '').trim().slice(0, 60) || SEM_NOME;
  const m = dia.slice(0, 7);
  const x = (((arquivo(m)[dia] ||= {})[c.id] ||= {})[nome] ||= { v: 0, t: 0 });
  x.v += dv;
  x.t = Math.round((x.t + dt) * 100) / 100;
  if (!base._inicio) base._inicio = Date.now();
  sujos.add(m).add('base');
});

// ---------------------------------------------------------------- 1. notas (agente 1.19+)
/**
 * Recebe do histórico do caixa as notas por operadora de cada dia. Substitui o que havia
 * desse caixa nesse dia (as notas do dia são relidas inteiras a cada envio).
 * @param {string} id "loja-pdv"
 * @param {{ dia: string, operadoras: Record<string, [number, number]> }[]} dias
 */
export function receberDoCaixa(id, dias) {
  let n = 0;
  for (const { dia, turnos } of dias) {
    if (!turnos) continue;
    const nome = `turnos-${dia.slice(0, 7)}`;
    const doDia = (arquivo(nome)[dia] ||= {});
    if (JSON.stringify(doDia[id]) === JSON.stringify(turnos)) continue;
    doDia[id] = turnos;
    sujos.add(nome);
  }
  for (const { dia, operadoras } of dias) {
    if (!operadoras) continue;
    const nome = `notas-${dia.slice(0, 7)}`;
    const doDia = (arquivo(nome)[dia] ||= {});
    if (JSON.stringify(doDia[id]) === JSON.stringify(operadoras)) continue;
    doDia[id] = operadoras;
    sujos.add(nome);
    n++;
  }
  if (n) gravar();
  return n;
}

function gravar() {
  if (!sujos.size) return;
  try {
    fs.mkdirSync(PASTA, { recursive: true });
    for (const s of sujos) {
      const arq = s === 'base' ? ARQ_BASE : path.join(PASTA, `${s}.json`);
      fs.writeFileSync(arq + '.tmp', JSON.stringify(s === 'base' ? base : arquivos.get(s)));
      fs.renameSync(arq + '.tmp', arq);
    }
    sujos.clear();
  } catch (e) {
    aviso(`Não foi possível gravar as vendas por operadora: ${e.message}`);
  }
}
setInterval(gravar, 30_000).unref();
process.on('exit', gravar);

// ---------------------------------------------------------------- consulta
const nomeDoCodigo = (cod) => (cod === '0' ? SEM_NOME : operadores.trocarCodigo(`Op. ${cod}`));

/**
 * Ranking das operadoras da loja entre dois dias (AAAA-MM-DD, inclusive).
 * Devolve também, por caixa e dia, de onde veio o número ("notas" ou "ao vivo").
 * @param {Set<string>} [so] só estes caixas ("loja-pdv"): os PDVs normais. No self a nota sai
 *   no nome do usuário do self, que não é operadora.
 */
export function daLoja(loja, deDia, ateDia, so) {
  const soma = new Map();
  const somar = (nome, v, t, id, dia) => {
    const s = soma.get(nome) || { nome, vendas: 0, total: 0, pdvs: new Set(), dias: new Set() };
    s.vendas += v;
    s.total += t;
    s.pdvs.add(id);
    s.dias.add(dia);
    soma.set(nome, s);
  };
  const comNotas = new Set(); // "dia|loja-pdv" com o número exato das notas
  const meses = new Set();
  for (let d = new Date(`${deDia}T12:00:00`); diaLocal(d.getTime()) <= ateDia; d.setDate(d.getDate() + 1)) meses.add(diaLocal(d.getTime()).slice(0, 7));
  const prefixo = loja == null ? '' : `${loja}-`;
  for (const m of meses) {
    const notas = arquivo(`notas-${m}`);
    const vivo = arquivo(m);
    for (const dia of new Set([...Object.keys(notas), ...Object.keys(vivo)])) {
      if (dia < deDia || dia > ateDia) continue;
      for (const [id, porCodigo] of Object.entries(notas[dia] || {})) {
        if (!id.startsWith(prefixo) || (so && !so.has(id))) continue;
        comNotas.add(`${dia}|${id}`);
        for (const [cod, [v, t]] of Object.entries(porCodigo)) somar(nomeDoCodigo(cod), v, t, id, dia);
      }
      for (const [id, porNome] of Object.entries(vivo[dia] || {})) {
        if (!id.startsWith(prefixo) || (so && !so.has(id)) || comNotas.has(`${dia}|${id}`)) continue;
        for (const [nome, x] of Object.entries(porNome)) somar(nome, x.v, x.t, id, dia);
      }
    }
  }
  return {
    comNotas,
    lista: [...soma.values()].map((s) => ({
      nome: s.nome,
      semNome: s.nome === SEM_NOME,
      vendas: s.vendas,
      total: Math.round(s.total * 100) / 100,
      // Caixas em que vendeu: [loja, pdv].
      caixas: [...s.pdvs].map((id) => id.split('-').map(Number)).sort((a, b) => a[0] - b[0] || a[1] - b[1]),
      dias: s.dias.size,
    })),
  };
}

/**
 * Turnos dos PDVs normais da loja no período (agente 1.20+): da abertura ao encerramento do
 * caixa, com as notas emitidas nesse intervalo, por operadora.
 * @param {Set<string>} so caixas ("loja-pdv") que entram (os PDVs normais)
 */
export function turnosDaLoja(loja, deDia, ateDia, so) {
  const lista = [];
  const comTurnos = new Set(); // "dia|loja-pdv"
  const meses = new Set();
  for (let d = new Date(`${deDia}T12:00:00`); diaLocal(d.getTime()) <= ateDia; d.setDate(d.getDate() + 1)) meses.add(diaLocal(d.getTime()).slice(0, 7));
  const prefixo = loja == null ? '' : `${loja}-`;
  for (const m of meses) {
    for (const [dia, porCaixa] of Object.entries(arquivo(`turnos-${m}`))) {
      if (dia < deDia || dia > ateDia) continue;
      for (const [id, turnos] of Object.entries(porCaixa)) {
        if (!id.startsWith(prefixo) || !so.has(id)) continue;
        comTurnos.add(`${dia}|${id}`);
        for (const [cod, abertura, encerramento, vendas, total, primeira, ultima] of turnos) {
          lista.push({
            nome: nomeDoCodigo(String(cod)),
            semNome: String(cod) === '0',
            loja: Number(id.split('-')[0]),
            pdv: Number(id.split('-')[1]),
            dia,
            abertura,
            encerramento,
            primeira,
            ultima,
            vendas,
            total,
          });
        }
      }
    }
  }
  return { lista, comTurnos };
}

/** Horário (ms) em que a contagem ao vivo começou neste servidor (null se ainda não). */
export const inicio = () => base._inicio || null;
