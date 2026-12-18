// Painel reserva (ver server/reserva.js). No principal: se ele parar de responder por ~1 min e o
// reserva estiver ativo, leva a pessoa para o reserva. No reserva: mostra uma faixa avisando e,
// quando o principal volta a responder de forma estável, leva de volta. Em cada painel a pessoa
// entra com o mesmo usuário e senha (os cadastros são copiados do principal).
(() => {
  const pegar = async (url) => {
    const r = await fetch(url, { cache: 'no-store', signal: AbortSignal.timeout(8000) });
    if (!r.ok) throw new Error(String(r.status));
    return r.json();
  };

  function aviso(texto) {
    const fundo = document.createElement('div');
    fundo.setAttribute('role', 'alert');
    fundo.style.cssText =
      'position:fixed;inset:0;z-index:2147483647;display:flex;align-items:center;justify-content:center;' +
      'background:rgba(0,0,0,.72);color:#fff;font:600 1.4rem/1.4 system-ui,sans-serif;text-align:center;padding:2rem';
    fundo.textContent = texto;
    document.body.append(fundo);
  }

  function ir(base, texto) {
    aviso(texto);
    setTimeout(() => location.assign(base + location.pathname + location.search), 3000);
  }

  function modoPrincipal(reserva) {
    let falhas = 0;
    let indo = false;
    setInterval(async () => {
      if (indo) return;
      try {
        await pegar('/api/reserva/info');
        falhas = 0;
        return;
      } catch {
        falhas++;
      }
      if (falhas < 4) return; // ~1 min sem resposta
      try {
        const r = await pegar(reserva + '/api/reserva/info');
        if (r.papel === 'reserva') {
          indo = true;
          ir(reserva, 'O painel principal está fora do ar. Indo para o painel reserva… Entre com o seu usuário e senha de sempre.');
        }
      } catch {
        // o reserva ainda não subiu: tenta de novo na próxima
      }
    }, 15000);
  }

  function modoReserva(principal) {
    const faixa = document.createElement('div');
    faixa.setAttribute('role', 'status');
    faixa.style.cssText =
      'position:fixed;left:0;right:0;bottom:0;z-index:2147483646;padding:.4rem 1rem;text-align:center;' +
      'background:#b45309;color:#fff;font:600 .95rem/1.3 system-ui,sans-serif;pointer-events:none';
    faixa.textContent = 'Painel RESERVA: o painel principal está fora do ar. Quando ele voltar, esta página volta para ele sozinha.';
    document.body.append(faixa);
    let seguidas = 0;
    setInterval(async () => {
      try {
        const r = await pegar(principal + '/api/reserva/info');
        seguidas = r.papel === 'principal' ? seguidas + 1 : 0;
      } catch {
        seguidas = 0;
      }
      if (seguidas >= 3) ir(principal, 'O painel principal voltou. Voltando para ele… Entre com o seu usuário e senha de sempre.');
    }, 30000);
  }

  async function iniciar() {
    let info;
    try {
      info = await pegar('/api/reserva/info');
    } catch {
      return setTimeout(iniciar, 30000);
    }
    if (!info.outro) return; // painel sem reserva configurada
    if (info.papel === 'reserva') modoReserva(info.outro);
    else modoPrincipal(info.outro);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', iniciar);
  else iniciar();
})();
