// Nomes das operadoras pelo código do AcruxPDV (data/operadores.json: { "13105": "NOME COMPLETO" }).
//
// Os PDVs recebem a tabela de usuários da Acrux, mas só os da loja 1 têm a tabela inteira; nas
// outras lojas o cache tem só as alterações recentes. Por isso o painel junta os nomes que os
// agentes (1.17+) mandam e troca o "Op. 13105" de qualquer caixa pelo nome. Só código e nome.
import fs from 'node:fs';
import path from 'node:path';
import { RAIZ } from './config.js';
import { aviso, info } from './log.js';
import { textoLimpo } from './seguranca.js';

const ARQUIVO = path.join(RAIZ, 'data', 'operadores.json');
let nomes = {};
let lidoEm = 0; // mtime do arquivo na última leitura
let conferidoEm = 0;
// Relê o arquivo se ele mudou por fora (ex.: lista colocada à mão), no máximo a cada 30 s.
function carregar() {
  if (Date.now() - conferidoEm < 30_000) return;
  conferidoEm = Date.now();
  try {
    const mtime = fs.statSync(ARQUIVO).mtimeMs;
    if (mtime === lidoEm) return;
    const lidos = JSON.parse(fs.readFileSync(ARQUIVO, 'utf8').replace(/^﻿/, '')) || {};
    nomes = { ...lidos, ...pendentes };
    lidoEm = mtime;
  } catch (e) {
    if (e.code !== 'ENOENT') aviso(`Não foi possível ler ${ARQUIVO}: ${e.message}`);
  }
}
let pendentes = {}; // recebidos e ainda não gravados (não se perdem numa releitura)
carregar();

let timer = null;
function salvar() {
  if (timer) return;
  timer = setTimeout(() => {
    timer = null;
    try {
      const tmp = ARQUIVO + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(nomes));
      fs.renameSync(tmp, ARQUIVO);
      lidoEm = fs.statSync(ARQUIVO).mtimeMs;
      pendentes = {};
    } catch (e) {
      aviso(`Não foi possível gravar ${ARQUIVO}: ${e.message}`);
    }
  }, 2000);
}

/** "Op. 13105" -> nome, quando conhecido; qualquer outro texto volta igual. */
export function trocarCodigo(operador) {
  const m = /^Op\. (\d{1,9})$/.exec(operador || '');
  if (m) carregar();
  return (m && nomes[m[1]]) || operador;
}

/** Junta nomes mandados por um agente. Retorna quantos entraram ou mudaram. */
export function juntar(recebidos, origem) {
  if (!recebidos || typeof recebidos !== 'object' || Array.isArray(recebidos)) return 0;
  carregar();
  let mudou = 0;
  for (const [codigo, nome] of Object.entries(recebidos).slice(0, 20000)) {
    if (!/^\d{1,9}$/.test(codigo)) continue;
    const limpo = textoLimpo(nome, 60);
    if (!limpo || nomes[codigo] === limpo) continue;
    nomes[codigo] = limpo;
    pendentes[codigo] = limpo;
    mudou++;
  }
  if (mudou) {
    info(`Nomes de operadoras: ${mudou} novo(s) ou alterado(s) vindos de ${origem}`);
    salvar();
  }
  return mudou;
}
