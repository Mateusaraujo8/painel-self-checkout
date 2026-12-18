// Vigia do servidor: avisa no log quando o painel fica parado (o Node não consegue atender
// ninguém enquanto roda algo síncrono e demorado) e quais pedidos demoraram. Em 12/12/2026 o
// painel travou várias vezes e não havia como ver o que estava rodando; isto deixa registrado.
import { aviso } from './log.js';

const PARADO_MS = 2000; // atraso do relógio interno que vale aviso
const LENTO_MS = 2000; // pedido que demorou mais que isto vai para o log
const TICK_MS = 500;

/** Middleware: anota no log os pedidos que demoraram mais de 2 s (método, caminho e tempo). */
export function medirPedidos(req, res, next) {
  const inicio = performance.now();
  res.on('finish', () => {
    const ms = Math.round(performance.now() - inicio);
    if (ms >= LENTO_MS) aviso(`Pedido lento: ${req.method} ${req.path} levou ${ms} ms (resposta ${res.statusCode})`);
  });
  next();
}

/** Mede o atraso do relógio interno a cada meio segundo; acima de 2 s, avisa. */
export function iniciarVigia() {
  let esperado = performance.now() + TICK_MS;
  setInterval(() => {
    const agora = performance.now();
    const atraso = agora - esperado;
    if (atraso >= PARADO_MS) {
      const mem = process.memoryUsage();
      aviso(`Painel ficou ${(atraso / 1000).toFixed(1)} s sem atender (memória ${Math.round(mem.rss / 1048576)} MB). Veja "Pedido lento" logo acima/abaixo; sem pedido lento, foi disco ou tarefa interna.`);
    }
    esperado = agora + TICK_MS;
  }, TICK_MS).unref();
}
