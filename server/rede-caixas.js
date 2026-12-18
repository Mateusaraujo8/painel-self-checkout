// Caixa sem contato com o painel (ou sem agente), mas ligado na rede? (Saúde dos agentes)
// Para os caixas com agente que estão sem contato, o painel testa a porta SSH (22) a cada poucos
// minutos. Porta aberta e agente calado = o caixa está ligado e o agente parou ou sumiu (caixa
// formatado ou reinstalado): a Saúde mostra o comando para reinstalar o agente, que depois
// restaura as vozes sozinho. Porta fechada = caixa desligado ou loja sem rede (só informa).
import net from 'node:net';

const A_CADA_MS = 3 * 60_000;
const ESPERA_MS = 2500;
const SIMULTANEOS = 8;
/** Sem contato há pelo menos isto antes de testar (queda rápida do agente não conta). */
const SEM_CONTATO_MIN_MS = 3 * 60_000;

const resultados = new Map(); // ip -> { ssh: boolean, em }

function portaAberta(ip, porta = 22) {
  return new Promise((ok) => {
    const s = net.connect({ host: ip, port: porta });
    const fim = (v) => {
      s.destroy();
      ok(v);
    };
    s.setTimeout(ESPERA_MS, () => fim(false));
    s.once('connect', () => fim(true));
    s.once('error', () => fim(false));
  });
}

/** `caixas()` devolve a lista do estado (id, ip, online, versao, ultimoContato). */
export function iniciar(caixas) {
  const rodada = async () => {
    const agora = Date.now();
    const alvo = caixas().filter(
      // Caixa sem agente (PDV normal ou nunca conectou) também: ligado = dá para instalar o agente.
      (c) => c.ip && /^\d{1,3}(\.\d{1,3}){3}$/.test(c.ip) && (c.versao === 'manual' || (!c.online && agora - (c.ultimoContato || 0) >= SEM_CONTATO_MIN_MS)),
    );
    const ips = new Set(alvo.map((c) => c.ip));
    for (const ip of resultados.keys()) if (!ips.has(ip)) resultados.delete(ip);
    for (let i = 0; i < alvo.length; i += SIMULTANEOS) {
      await Promise.all(
        alvo.slice(i, i + SIMULTANEOS).map(async (c) => {
          resultados.set(c.ip, { ssh: await portaAberta(c.ip), em: Date.now() });
        }),
      );
    }
  };
  setTimeout(() => rodada().catch(() => {}), 30_000).unref();
  setInterval(() => rodada().catch(() => {}), A_CADA_MS).unref();
}

/** { ssh, em } do último teste deste IP, ou null (não testado ou caixa conectado). */
export const situacao = (ip) => resultados.get(ip) || null;
