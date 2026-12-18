// Painel reserva (failover). Os caixas já mandam para dois painéis (SERVIDOR= no agente.conf):
// o principal (192.0.2.36:8081) e o 192.0.2.129:8080. Se o principal cair, o vigia do
// 12.129 (deploy/reserva/vigia-reserva.mjs) para o painel de teste e sobe ali uma cópia do painel
// de produção, com os cadastros que ele buscou do principal a cada 10 min. As páginas abertas
// (public/reserva.js) percebem e levam o pessoal para lá; quando o principal volta, trazem de volta.
//
// config.json do PRINCIPAL:  "reserva": { "endereco": "http://192.0.2.129:8080", "chave": "<segredo>", "ips": ["192.0.2.129"] }
// config.json da RESERVA (o vigia escreve): "reserva": { "modo": "reserva", "principal": "http://192.0.2.36:8081" }
import fs from 'node:fs';
import path from 'node:path';
import { RAIZ, config } from './config.js';
import { segredoIgual } from './seguranca.js';
import { aviso } from './log.js';

const cfg = config.reserva && typeof config.reserva === 'object' ? config.reserva : {};
export const ehReserva = cfg.modo === 'reserva';

const origem = (u) => {
  try {
    const x = new URL(String(u));
    return /^https?:$/.test(x.protocol) ? x.origin : null;
  } catch {
    return null;
  }
};
/** Endereço do outro painel: a reserva (no principal) ou o principal (na reserva). */
export const outro = origem(ehReserva ? cfg.principal : cfg.endereco);

// O que a reserva precisa para os fiscais entrarem e verem os caixas como no principal. O
// registro de eventos não vai: os caixas já mandam os alertas para os dois painéis.
function arquivosDaCopia() {
  const d = new Date();
  const mes = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
  return [
    'estacoes.json',
    'data/usuarios.json',
    'data/checkouts.json',
    'data/disposicao.json',
    'data/operadores.json',
    'data/tara-auto.json',
    'data/zero-auto.json',
    'data/vozes/config.json',
    'data/perguntas-frequentes.json',
    'data/vendas/' + mes + '.json',
    'data/vendas-operadoras/base.json',
    `data/vendas-operadoras/${mes}.json`,
    `data/vendas-operadoras/notas-${mes}.json`,
    `data/vendas-operadoras/turnos-${mes}.json`,
  ];
}

// Do config.json do principal, a reserva leva tudo menos o que é só dele.
function configParaReserva() {
  const { porta, reserva, assistente, ...resto } = config;
  return resto;
}

function versao() {
  try {
    return JSON.parse(fs.readFileSync(path.join(RAIZ, 'package.json'), 'utf8').replace(/^﻿/, '')).version;
  } catch {
    return '0.0.0';
  }
}

export function ligarReserva(app, { ipDe }) {
  // Público e sem dados: as páginas do outro painel perguntam se este está no ar e em que papel.
  app.get('/api/reserva/info', (req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Cache-Control', 'no-store');
    res.json({ papel: ehReserva ? 'reserva' : 'principal', outro, versao: versao() });
  });

  // Cópia dos cadastros para a reserva: só com a chave e só dos IPs autorizados.
  app.get('/api/reserva/copia', (req, res) => {
    if (ehReserva || !cfg.chave || !outro) return res.status(404).json({ erro: 'Não encontrado' });
    const ip = ipDe(req);
    const ips = Array.isArray(cfg.ips) && cfg.ips.length ? cfg.ips : [new URL(outro).hostname];
    const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    if (!ips.includes(ip) || !segredoIgual(token, cfg.chave)) {
      aviso(`Cópia para a reserva recusada para ${ip}`);
      return res.status(403).json({ erro: 'recusado' });
    }
    const arquivos = {};
    for (const rel of arquivosDaCopia()) {
      try {
        arquivos[rel] = fs.readFileSync(path.join(RAIZ, rel), 'utf8');
      } catch {
        // ainda não existe neste servidor
      }
    }
    res.setHeader('Cache-Control', 'no-store');
    res.json({ versao: versao(), em: Date.now(), config: configParaReserva(), arquivos });
  });
}
