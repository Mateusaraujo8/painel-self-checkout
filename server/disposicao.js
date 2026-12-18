// Disposição dos caixas no painel: por loja, as fileiras na ordem em que os caixas ficam na
// loja (ex.: [[8, 10, 12], [9, 11, 13]]). Caixas fora da lista vêm depois, na ordem normal.
// Fica em data/disposicao.json, separado do cadastro: o fiscal edita sem mexer em estacoes.json.
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { RAIZ } from './config.js';
import { aviso } from './log.js';

const ARQ = path.join(RAIZ, 'data', 'disposicao.json');
export const avisos = new EventEmitter();

let dados = {};
try {
  dados = JSON.parse(fs.readFileSync(ARQ, 'utf8'));
} catch (e) {
  if (e.code !== 'ENOENT') aviso(`disposicao.json ilegível, começando vazio: ${e.message}`);
}

export const todas = () => dados;
export const daLoja = (loja) => dados[String(loja)] || null;

/**
 * Lê o texto digitado (uma fileira por linha; números separados por espaço, vírgula ou ";")
 * e devolve as fileiras. Lança Error com a explicação se algo estiver errado.
 */
export function interpretar(texto) {
  if (typeof texto !== 'string' || texto.length > 4000) throw new Error('Texto inválido');
  const vistos = new Set();
  const fileiras = [];
  for (const [i, linha] of texto.split(/\r?\n/).entries()) {
    const partes = linha.split(/[\s,;]+/).filter(Boolean);
    if (!partes.length) continue;
    const fileira = [];
    for (const p of partes) {
      const n = Number(p.replace(/^pdv/i, ''));
      if (!Number.isInteger(n) || n < 1 || n > 999) throw new Error(`Linha ${i + 1}: "${p}" não é um número de PDV`);
      if (vistos.has(n)) throw new Error(`O PDV ${n} aparece mais de uma vez`);
      vistos.add(n);
      fileira.push(n);
    }
    fileiras.push(fileira);
  }
  if (fileiras.length > 50) throw new Error('No máximo 50 fileiras');
  return fileiras;
}

/** Grava as fileiras da loja (lista vazia = volta à ordem normal). */
export function gravar(loja, fileiras) {
  const chave = String(loja);
  if (fileiras.length) dados[chave] = fileiras;
  else delete dados[chave];
  fs.mkdirSync(path.dirname(ARQ), { recursive: true });
  fs.writeFileSync(ARQ + '.tmp', JSON.stringify(dados, null, 2));
  fs.renameSync(ARQ + '.tmp', ARQ);
  avisos.emit('mudou', dados);
}
