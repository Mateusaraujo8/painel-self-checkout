// Painel reserva: rotas no principal e simulação de queda e volta com o vigia de verdade
// (deploy/reserva/vigia-reserva.mjs) em ritmo acelerado. Tudo em pastas temporárias e portas
// livres; o painel de teste "de verdade" deste PC não é tocado (o vigia usa um rodar-painel falso).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { subirPainel, portaLivre, SENHAS } from './ambiente.mjs';

const PROJETO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CHAVE = 'ab'.repeat(32);
const esperar = (ms) => new Promise((r) => setTimeout(r, ms));
let p;
let portaR;
let cfgReserva;

async function ate(condicao, ms, oQue) {
  const fim = Date.now() + ms;
  while (Date.now() < fim) {
    try {
      if (await condicao()) return;
    } catch {
      // ainda não
    }
    await esperar(300);
  }
  throw new Error(`Esperei ${ms / 1000} s e não aconteceu: ${oQue}`);
}

before(async () => {
  portaR = await portaLivre();
  cfgReserva = { reserva: { endereco: `http://127.0.0.1:${portaR}`, chave: CHAVE, ips: ['127.0.0.1'] } };
  p = await subirPainel({ config: cfgReserva });
});
after(async () => {
  await p?.descer();
});

test('principal: /api/reserva/info é público e libera o outro painel no CSP', async () => {
  const r = await p.pedir('/api/reserva/info');
  assert.equal(r.status, 200);
  assert.equal(r.json.papel, 'principal');
  assert.equal(r.json.outro, `http://127.0.0.1:${portaR}`);
  assert.equal(r.headers.get('access-control-allow-origin'), '*');
  assert.match(r.headers.get('content-security-policy'), new RegExp(`connect-src [^;]*http://127\\.0\\.0\\.1:${portaR}`));
});

test('principal: cópia só com a chave certa e sem o que é só do principal', async () => {
  assert.equal((await p.pedir('/api/reserva/copia')).status, 403);
  assert.equal((await p.pedir('/api/reserva/copia', { cabecalhos: { authorization: 'Bearer ' + 'cd'.repeat(32) } })).status, 403);
  const r = await p.pedir('/api/reserva/copia', { cabecalhos: { authorization: `Bearer ${CHAVE}` } });
  assert.equal(r.status, 200);
  assert.ok(r.json.arquivos['data/usuarios.json'], 'usuários na cópia');
  assert.ok(r.json.config.tokenAgente, 'token dos agentes na cópia');
  assert.equal(r.json.config.porta, undefined);
  assert.equal(r.json.config.reserva, undefined);
});

test('queda do principal: a reserva assume, aceita o login e devolve quando ele volta', { timeout: 120_000 }, async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'painel-reserva-'));
  const app = path.join(base, 'app');
  fs.cpSync(p.raiz, app, { recursive: true, filter: (de) => !/[\\/](node_modules|data|log)$|[\\/]config\.json$/.test(de) });
  fs.symlinkSync(path.join(PROJETO, 'node_modules'), path.join(app, 'node_modules'), 'junction');
  const falso = path.join(base, 'rodar-painel-falso.cmd');
  fs.writeFileSync(falso, '@echo off\r\nexit /b 0\r\n');
  fs.writeFileSync(
    path.join(base, 'reserva.json'),
    JSON.stringify({ principal: p.url, chave: CHAVE, porta: portaR, intervaloSegundos: 1, falhasParaAssumir: 2, okParaDevolver: 2, minutosEntreCopias: 0.05, painelTeste: falso, dist: base }),
  );
  const vigia = spawn(process.execPath, [path.join(PROJETO, 'deploy', 'reserva', 'vigia-reserva.mjs'), base], { stdio: 'ignore' });
  const logVigia = () => fs.readFileSync(path.join(base, 'vigia.log'), 'utf8');
  const infoR = async () => (await fetch(`http://127.0.0.1:${portaR}/api/reserva/info`, { signal: AbortSignal.timeout(2000) })).json();
  let p2;
  try {
    // 1. Em espera: copia os cadastros do principal.
    await ate(() => JSON.parse(fs.readFileSync(path.join(app, 'config.json'), 'utf8')).reserva?.modo === 'reserva', 20_000, 'cópia dos cadastros');
    assert.ok(fs.existsSync(path.join(app, 'data', 'usuarios.json')));

    // 2. Principal cai: a reserva sobe na porta dela.
    const portaP = p.porta;
    await p.descer();
    p = null;
    await ate(async () => (await infoR()).papel === 'reserva', 40_000, 'reserva no ar');
    const login = await fetch(`http://127.0.0.1:${portaR}/api/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: `http://127.0.0.1:${portaR}` },
      body: JSON.stringify({ usuario: 'fiscal.teste', senha: SENHAS.fiscal }),
    });
    assert.equal(login.status, 200, 'fiscal entra na reserva com a senha de sempre');
    const info = await infoR();
    assert.equal(info.outro, new URL(`http://127.0.0.1:${portaP}`).origin);

    // 3. Principal volta: a reserva desliga e o "painel de teste" é religado.
    p2 = await subirPainel({ porta: portaP, config: cfgReserva });
    await ate(async () => {
      try {
        await infoR();
        return false;
      } catch {
        return true;
      }
    }, 40_000, 'reserva desligada');
    await ate(() => logVigia().includes('Painel de teste religado'), 10_000, 'painel de teste religado');
    assert.match(logVigia(), /PRINCIPAL FORA/);
  } finally {
    try {
      execFileSync('taskkill', ['/PID', String(vigia.pid), '/T', '/F'], { stdio: 'pipe' });
    } catch {
      // já saiu
    }
    await p2?.descer();
    await esperar(500);
    try {
      fs.unlinkSync(path.join(app, 'node_modules'));
      fs.rmSync(base, { recursive: true, force: true });
    } catch {
      // temporário
    }
  }
});
