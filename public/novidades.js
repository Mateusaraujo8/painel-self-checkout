// Novidades do painel: depois de cada atualização, mostra a cada usuário (uma vez) o que mudou
// e oferece um tour que acende na tela onde fica cada coisa. O botão "Novidades" reabre a lista.
// Os textos vêm de /api/novidades (arquivo novidades.json no servidor). Serve às três páginas:
// painel (/), Vendas da loja (/vendas) e Configurações (/admin).
(() => {
  const PAGINA = location.pathname.startsWith('/admin') ? 'admin' : location.pathname.startsWith('/vendas') ? 'vendas' : 'painel';
  const NOME_PAGINA = { painel: 'Painel', vendas: 'Vendas da loja', admin: 'Configurações' };
  const URL_PAGINA = { painel: '/', vendas: '/vendas', admin: '/admin' };
  const NOME_SECAO = {
    saude: 'Saúde dos agentes', indicadores: 'Indicadores', cadastro: 'Lojas e caixas',
    usuarios: 'Usuários', balanca: 'Balança', registro: 'Registro de ações',
  };
  const CHAVE_TOUR = 'novidades.tour';

  let dados = null; // { versao, pendentes: [versões], versoes: [{ versao, data, teste, titulo, itens }] }
  let tour = null; // { itens, indice }
  let camada = null;

  const el = (tag, attrs = {}, ...filhos) => {
    const e = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (k === 'class') e.className = v;
      else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
      else if (v !== false && v != null) e.setAttribute(k, v === true ? '' : v);
    }
    for (const f of filhos.flat()) if (f != null && f !== false) e.append(f);
    return e;
  };
  const dataBr = (d) => (/^\d{4}-\d{2}-\d{2}$/.test(d || '') ? d.split('-').reverse().join('/') : '');
  const ler = (k) => {
    try {
      return JSON.parse(sessionStorage.getItem(k) || 'null');
    } catch {
      return null;
    }
  };
  const gravar = (k, v) => {
    try {
      if (v == null) sessionStorage.removeItem(k);
      else sessionStorage.setItem(k, JSON.stringify(v));
    } catch {}
  };
  const lugar = (i) => (i.onde ? i.onde : i.todas ? 'Em todas as telas' : i.pagina === 'admin' && NOME_SECAO[i.secao] ? `Configurações › ${NOME_SECAO[i.secao]}` : NOME_PAGINA[i.pagina]);

  // Item com pagina "todas" vale para a página onde a pessoa está.
  const normalizar = (d) => {
    for (const v of d.versoes) for (const i of v.itens) if (i.pagina === 'todas') Object.assign(i, { pagina: PAGINA, todas: true });
    return d;
  };

  async function carregar() {
    try {
      const r = await fetch('/api/novidades', { cache: 'no-store' });
      if (!r.ok) return null;
      return normalizar(await r.json());
    } catch {
      return null;
    }
  }
  function marcarVistas() {
    if (!dados?.pendentes.length) return;
    dados.pendentes = [];
    atualizarBotao();
    fetch('/api/novidades/vistas', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }).catch(() => {});
  }
  function atualizarBotao() {
    const b = document.getElementById('btnNovidades');
    if (!b) return;
    b.hidden = !dados?.versoes.length;
    const tem = Boolean(dados?.pendentes.length);
    b.classList.toggle('nov-tem', tem);
    b.title = tem ? 'Novidades desta versão (ainda não vistas)' : 'Novidades das últimas versões';
  }

  // ------------------------------------------------------------ lista (janela)
  function abrirLista({ soPendentes }) {
    const versoes = soPendentes ? dados.versoes.filter((v) => dados.pendentes.includes(v.versao)) : dados.versoes;
    if (!versoes.length) return;
    const dlg = el('dialog', { class: 'nov-dlg', 'aria-labelledby': 'novTitulo' });
    const fechar = () => {
      marcarVistas();
      dlg.close();
    };
    const blocos = versoes.map((v, n) => {
      const comTour = v.itens.some((i) => i.alvo || i.pagina !== PAGINA);
      return el(
        'section',
        { class: 'nov-versao' },
        el(
          'div',
          { class: 'nov-versao-cab' },
          el('h3', {}, v.titulo || `Versão ${v.versao}`),
          el('span', { class: 'nov-data' }, [`v${v.versao}`, v.teste ? 'em teste' : dataBr(v.data)].filter(Boolean).join(' · ')),
        ),
        el(
          'ol',
          { class: 'nov-itens' },
          v.itens.map((i) => el('li', {}, el('strong', {}, i.titulo), i.texto ? el('p', {}, i.texto) : null, el('small', {}, lugar(i)))),
        ),
        // A primeira versão usa o botão principal do rodapé; as outras ganham o seu.
        (soPendentes ? versoes.length > 1 : n > 0) && comTour
          ? el('button', { type: 'button', class: 'nov-mostrar', onclick: () => (fechar(), iniciarTour(v.itens)) }, 'Mostrar na tela')
          : null,
      );
    });
    // Depois de atualizar, o tour passa por tudo o que está na lista; no histórico (botão
    // Novidades), só pela versão mais recente — as outras têm o botão delas.
    const itensTour = soPendentes ? versoes.flatMap((v) => v.itens) : versoes[0].itens;
    const podeTour = itensTour.some((i) => i.alvo || i.pagina !== PAGINA);
    dlg.append(
      el(
        'div',
        { class: 'nov-cab' },
        el('h2', { id: 'novTitulo' }, soPendentes ? 'O que há de novo no painel' : 'Novidades'),
        el('p', {}, soPendentes ? versoes.length > 1 ? 'Veja o que o painel ganhou nas últimas versões:' : 'O painel foi atualizado. Veja o que mudou para você:' : 'O que mudou nas últimas versões do painel.'),
      ),
      el('div', { class: 'nov-corpo' }, blocos),
      el(
        'div',
        { class: 'nov-botoes' },
        el('button', { type: 'button', onclick: fechar }, soPendentes ? 'Agora não' : 'Fechar'),
        podeTour
          ? el('button', { type: 'button', class: 'primario', onclick: () => (fechar(), iniciarTour(itensTour)) }, 'Mostrar na tela')
          : null,
      ),
    );
    dlg.addEventListener('cancel', () => marcarVistas());
    dlg.addEventListener('close', () => dlg.remove());
    document.body.append(dlg);
    dlg.showModal();
  }

  // ------------------------------------------------------------ tour
  function iniciarTour(itens, indice = 0, ordenar = true) {
    // Agrupa por página (a atual primeiro) para não ir e voltar entre as páginas.
    if (ordenar) {
      const ordem = [PAGINA, ...new Set(itens.map((i) => i.pagina))];
      itens = [...itens].sort((a, b) => ordem.indexOf(a.pagina) - ordem.indexOf(b.pagina));
    }
    tour = { itens, indice };
    mostrarPasso();
  }
  function encerrarTour() {
    tour = null;
    gravar(CHAVE_TOUR, null);
    camada?.remove();
    camada = null;
    removeEventListener('resize', posicionar);
    removeEventListener('scroll', posicionar, true);
    document.removeEventListener('keydown', teclas, true);
  }
  function irPasso(d) {
    const n = tour.indice + d;
    if (n < 0) return;
    if (n >= tour.itens.length) return encerrarTour();
    tour.indice = n;
    mostrarPasso();
  }
  function teclas(e) {
    if (!tour) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      encerrarTour();
    } else if (e.key === 'ArrowRight') {
      e.preventDefault();
      irPasso(1);
    } else if (e.key === 'ArrowLeft') {
      e.preventDefault();
      irPasso(-1);
    }
  }

  /** Espera o elemento aparecer na tela (as seções montam depois de pedir dados ao servidor). */
  async function esperarAlvo(seletor, ms = 2500) {
    if (!seletor) return null;
    const fim = Date.now() + ms;
    while (Date.now() < fim) {
      let e = null;
      try {
        e = document.querySelector(seletor);
      } catch {
        return null; // seletor inválido no novidades.json
      }
      if (e && e.getClientRects().length && e.offsetParent !== null) return e;
      await new Promise((r) => setTimeout(r, 120));
    }
    return null;
  }

  let alvoAtual = null;
  async function mostrarPasso() {
    const passo = tour.itens[tour.indice];
    const passoAtual = tour.indice;
    if (!camada) {
      camada = el('div', { class: 'nov-camada' }, el('div', { class: 'nov-foco', 'aria-hidden': 'true' }), el('div', { class: 'nov-balao', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'novPassoTitulo' }));
      document.body.append(camada);
      addEventListener('resize', posicionar);
      addEventListener('scroll', posicionar, true);
      document.addEventListener('keydown', teclas, true);
    }
    alvoAtual = null;
    const outraPagina = passo.pagina !== PAGINA;
    if (!outraPagina) {
      if (PAGINA === 'admin' && passo.secao && location.hash.slice(1) !== passo.secao) location.hash = passo.secao;
      desenharBalao(passo, { carregando: Boolean(passo.alvo) });
      const alvo = await esperarAlvo(passo.alvo);
      if (!tour || tour.indice !== passoAtual) return; // usuário já mudou de passo
      if (alvo) {
        alvo.scrollIntoView({ block: 'center', inline: 'nearest' });
        alvoAtual = alvo;
      }
    }
    desenharBalao(passo, { outraPagina });
  }

  function desenharBalao(passo, { outraPagina = false, carregando = false } = {}) {
    const balao = camada.querySelector('.nov-balao');
    const ultimo = tour.indice === tour.itens.length - 1;
    const proximo = outraPagina
      ? el('button', { type: 'button', class: 'primario', onclick: () => irParaPagina(passo) }, `Ir para ${passo.pagina === 'admin' ? 'Configurações' : NOME_PAGINA[passo.pagina]}`)
      : el('button', { type: 'button', class: 'primario', onclick: () => irPasso(1) }, ultimo ? 'Concluir' : 'Próximo');
    balao.replaceChildren();
    balao.append(
      ...[
      el('div', { class: 'nov-passo' }, `${tour.indice + 1} de ${tour.itens.length}`, el('button', { type: 'button', class: 'nov-x', 'aria-label': 'Encerrar o tour', title: 'Encerrar (Esc)', onclick: encerrarTour }, '×')),
      el('h3', { id: 'novPassoTitulo' }, passo.titulo),
      passo.texto ? el('p', {}, passo.texto) : null,
      outraPagina ? el('p', { class: 'nov-onde' }, `Isto fica em ${lugar(passo)}.`) : null,
      carregando ? el('p', { class: 'nov-onde' }, 'Procurando na tela…') : null,
      !outraPagina && !carregando && passo.alvo && !alvoAtual ? el('p', { class: 'nov-onde' }, `Fica em ${lugar(passo)}.`) : null,
      el(
        'div',
        { class: 'nov-botoes' },
        tour.indice > 0 ? el('button', { type: 'button', onclick: () => irPasso(-1) }, 'Voltar') : null,
        outraPagina && !ultimo ? el('button', { type: 'button', onclick: () => irPasso(1) }, 'Pular') : null,
        proximo,
      ),
      ].filter(Boolean),
    );
    posicionar();
    if (!carregando) proximo.focus({ preventScroll: true });
  }

  function irParaPagina(passo) {
    gravar(CHAVE_TOUR, { itens: tour.itens, indice: tour.indice, ate: Date.now() + 5 * 60e3 });
    location.href = URL_PAGINA[passo.pagina] + (passo.pagina === 'admin' && passo.secao ? `#${passo.secao}` : '');
  }

  function posicionar() {
    if (!camada) return;
    const foco = camada.querySelector('.nov-foco');
    const balao = camada.querySelector('.nov-balao');
    const vw = innerWidth;
    const vh = innerHeight;
    const bw = balao.offsetWidth;
    const bh = balao.offsetHeight;
    if (!alvoAtual || !alvoAtual.isConnected) {
      foco.hidden = true;
      camada.classList.add('nov-sem-alvo');
      balao.style.left = `${Math.max(16, (vw - bw) / 2)}px`;
      balao.style.top = `${Math.max(16, (vh - bh) / 2)}px`;
      return;
    }
    camada.classList.remove('nov-sem-alvo');
    const r = alvoAtual.getBoundingClientRect();
    const m = 6;
    foco.hidden = false;
    Object.assign(foco.style, { left: `${r.left - m}px`, top: `${r.top - m}px`, width: `${r.width + 2 * m}px`, height: `${r.height + 2 * m}px` });
    const g = 14;
    let left;
    let top;
    if (r.bottom + g + bh <= vh - 16) top = r.bottom + g; // embaixo
    else if (r.top - g - bh >= 16) top = r.top - g - bh; // em cima
    if (top !== undefined) {
      left = Math.min(Math.max(16, r.left + r.width / 2 - bw / 2), vw - bw - 16);
    } else if (r.right + g + bw <= vw - 16) {
      left = r.right + g; // à direita (itens da barra lateral)
      top = Math.min(Math.max(16, r.top + r.height / 2 - bh / 2), vh - bh - 16);
    } else {
      left = Math.max(16, r.left - g - bw); // à esquerda
      top = Math.min(Math.max(16, r.top + r.height / 2 - bh / 2), vh - bh - 16);
    }
    balao.style.left = `${left}px`;
    balao.style.top = `${top}px`;
  }

  // ------------------------------------------------------------ início
  async function comecar() {
    dados = await carregar();
    if (!dados) return;
    atualizarBotao();
    const b = document.getElementById('btnNovidades');
    if (b && !b.dataset.ligado) {
      b.dataset.ligado = '1';
      b.addEventListener('click', () => abrirLista({ soPendentes: false }));
    }
    const continuar = ler(CHAVE_TOUR);
    if (continuar && continuar.ate > Date.now() && Array.isArray(continuar.itens)) {
      gravar(CHAVE_TOUR, null);
      return iniciarTour(continuar.itens, continuar.indice || 0, false);
    }
    gravar(CHAVE_TOUR, null);
    if (dados.pendentes.length) setTimeout(() => abrirLista({ soPendentes: true }), 600);
  }

  // Só depois do login: no painel e nas Configurações espera a área do app aparecer.
  function quandoPronto() {
    const app = document.getElementById('app');
    if (!app) return comecar();
    if (!app.hidden) return comecar();
    const obs = new MutationObserver(() => {
      if (!app.hidden) {
        obs.disconnect();
        comecar();
      }
    });
    obs.observe(app, { attributes: true, attributeFilter: ['hidden'] });
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', quandoPronto);
  else quandoPronto();
})();
