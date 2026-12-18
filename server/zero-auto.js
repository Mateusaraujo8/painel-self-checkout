// Ajustes do zero automático da balança de conferência (agente 1.28.8+), editados em
// Configurações > Balança. Guardado em data/zero-auto.json; vai ao agente na resposta de
// /api/agente (config.zeroAuto). Nos caixas o zero automático só roda com ZERO_AUTOMATICO=1 no
// agente.conf: "ligado" aqui é a chave geral (desliga em todos sem mexer nos caixas).
import fs from 'node:fs';
import path from 'node:path';
import { RAIZ } from './config.js';
import { aviso } from './log.js';

const ARQUIVO = path.join(RAIZ, 'data', 'zero-auto.json');
export const PADRAO = { ligado: true, minG: 80, maxG: 200, segundosLivre: 120 };
export const LIMITES = { minG: 20, maxG: 1000, segundosLivre: [30, 3600] };

let atual = { ...PADRAO };
try {
  if (fs.existsSync(ARQUIVO)) atual = validar(JSON.parse(fs.readFileSync(ARQUIVO, 'utf8').replace(/^﻿/, '')));
} catch (e) {
  aviso(`data/zero-auto.json inválido (${e.message}): usando o padrão`);
}

/** Confere e devolve os ajustes; lança Error com a mensagem para a tela. */
export function validar(d) {
  const minG = Math.round(Number(d?.minG));
  const maxG = Math.round(Number(d?.maxG));
  if (!Number.isFinite(minG) || !Number.isFinite(maxG)) throw new Error('Informe o peso mínimo e o máximo em gramas');
  if (minG < LIMITES.minG) throw new Error(`O mínimo não pode ser menor que ${LIMITES.minG} g (as taras normais variam até ~40 g)`);
  if (maxG > LIMITES.maxG) throw new Error(`O máximo não pode passar de ${LIMITES.maxG} g`);
  if (minG >= maxG) throw new Error('O mínimo precisa ser menor que o máximo');
  // minutosLivre: formato antigo (só existiu no teste em 17/11).
  const bruto = d?.segundosLivre ?? (d?.minutosLivre != null ? Number(d.minutosLivre) * 60 : PADRAO.segundosLivre);
  const segundosLivre = Math.round(Number(bruto));
  const [sMin, sMax] = LIMITES.segundosLivre;
  if (!Number.isFinite(segundosLivre) || segundosLivre < sMin || segundosLivre > sMax) {
    throw new Error(`O tempo com o self livre vai de ${sMin} a ${sMax} segundos`);
  }
  return { ligado: d?.ligado !== false, minG, maxG, segundosLivre };
}

export const obter = () => ({ ...atual });

export function salvar(d) {
  const novo = validar(d);
  fs.mkdirSync(path.dirname(ARQUIVO), { recursive: true });
  const tmp = `${ARQUIVO}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(novo, null, 2));
  fs.renameSync(tmp, ARQUIVO);
  atual = novo;
  return obter();
}

/** O que vai ao agente (kg). */
export const paraAgente = () => ({
  ligado: atual.ligado, minKg: atual.minG / 1000, maxKg: atual.maxG / 1000, segundosLivre: atual.segundosLivre,
});
