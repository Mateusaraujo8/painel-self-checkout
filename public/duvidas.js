// Dúvidas e sugestões: a pessoa escreve para a TI e vê as respostas na mesma janela. O botão
// ganha um ponto quando chega resposta nova. Serve ao painel, a Vendas da loja e às Configurações.
(() => {
  const PAGINA = location.pathname.startsWith('/admin') ? 'admin' : location.pathname.startsWith('/vendas') ? 'vendas' : 'painel';
  const TIPOS = { duvida: 'Dúvida', sugestao: 'Sugestão' };
  const SITUACAO = { aberta: 'Aguardando a TI', respondida: 'Respondida', resolvida: 'Resolvida' };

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
  const dataHora = (t) => new Date(t).toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });

  let itens = [];
  const botao = () => document.getElementById('btnDuvidas');

  async function carregar() {
    try {
      const r = await fetch('/api/duvidas', { cache: 'no-store' });
      if (!r.ok) return false;
      itens = (await r.json()).itens || [];
      const b = botao();
      if (b) {
        b.hidden = false;
        const nova = itens.some((i) => i.novaResposta);
        b.classList.toggle('nov-tem', nova);
        b.title = nova ? 'Dúvidas e sugestões: a TI respondeu' : 'Dúvidas e sugestões: escreva para a TI';
      }
      return true;
    } catch {
      return false;
    }
  }

  function desenharLista(lista) {
    if (!itens.length) {
      lista.replaceChildren(el('p', { class: 'dv-vazio' }, 'Você ainda não mandou nenhuma mensagem.'));
      return;
    }
    lista.replaceChildren(
      ...itens.map((i) =>
        el(
          'li',
          { class: `dv-item${i.novaResposta ? ' dv-nova' : ''}` },
          el(
            'div',
            { class: 'dv-item-cab' },
            el('strong', {}, TIPOS[i.tipo] || 'Mensagem'),
            el('span', { class: `dv-sit dv-${i.status}` }, SITUACAO[i.status] || i.status),
            el('span', { class: 'dv-data' }, dataHora(i.em)),
          ),
          el('p', { class: 'dv-texto' }, i.texto),
          i.respostas.map((r) =>
            el(
              'div',
              { class: `dv-resposta${r.ia ? ' dv-ia' : ''}` },
              el('span', { class: 'dv-quem' }, `${r.ia ? 'Assistente (resposta automática)' : r.por || 'TI'} · ${dataHora(r.em)}`),
              el('p', {}, r.texto),
              midias(r.anexos),
            ),
          ),
          i.ia === 'encaminhou' && i.status === 'aberta' ? el('p', { class: 'dv-nota' }, 'O assistente não tinha essa resposta: a TI vai responder aqui.') : null,
          i.pediuTi && i.status === 'aberta' ? el('p', { class: 'dv-nota' }, 'Você pediu para falar com a TI: ela vai responder aqui.') : null,
          i.ia === 'respondeu' && !i.pediuTi && i.status === 'respondida'
            ? el('button', { type: 'button', class: 'texto dv-falar', onclick: (e) => falarComTi(i, e.currentTarget, lista) }, 'Não resolveu? Falar com a TI')
            : null,
        ),
      ),
    );
  }

  async function falarComTi(i, botao, lista) {
    botao.disabled = true;
    const r = await fetch(`/api/duvidas/${encodeURIComponent(i.id)}/falar-com-ti`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }).catch(() => null);
    if (!r?.ok) {
      botao.disabled = false;
      return;
    }
    await carregar();
    desenharLista(lista);
  }

  // ---------------------------------------------------------------- perguntas frequentes
  async function buscarPerguntas(q = '') {
    try {
      const r = await fetch(`/api/perguntas${q ? `?q=${encodeURIComponent(q)}` : ''}`, { cache: 'no-store' });
      return r.ok ? (await r.json()).itens || [] : [];
    } catch {
      return [];
    }
  }
  const cartaoPergunta = (q, extra = null) =>
    el('details', { class: 'dv-faq' }, el('summary', {}, q.pergunta), el('p', {}, q.resposta), midias(q.anexos), extra);

  /** Fotos (clicar abre grande, em outra aba) e vídeos (tocam ali mesmo). */
  function midias(anexos) {
    if (!anexos?.length) return null;
    return el(
      'div',
      { class: 'dv-midias' },
      anexos.map((a) => {
        const src = `/api/anexos/${encodeURIComponent(a.id)}`;
        return a.tipo === 'video'
          ? el('video', { src, controls: true, preload: 'metadata', playsinline: true, title: a.nome })
          : el('a', { href: src, target: '_blank', rel: 'noopener', title: `Abrir ${a.nome}` }, el('img', { src, alt: a.nome, loading: 'lazy' }));
      }),
    );
  }

  async function abrir() {
    await carregar();
    let tipo = 'duvida';
    const seg = el(
      'div',
      { class: 'segmentos dv-tipos', role: 'group', 'aria-label': 'Tipo de mensagem' },
      Object.entries(TIPOS).map(([v, t]) =>
        el('button', { type: 'button', 'data-tipo': v, 'aria-pressed': String(v === tipo), onclick: () => escolher(v) }, t),
      ),
    );
    const area = el('textarea', { name: 'texto', rows: '4', maxlength: '1500', required: true, 'aria-label': 'Sua mensagem' });
    const contador = el('span', { class: 'dv-contador', 'aria-live': 'polite' });
    const erro = el('p', { class: 'vc-erro', role: 'alert' });
    const lista = el('ol', { class: 'dv-lista' });
    const ajuda = el('p', { class: 'dv-ajuda' });
    const escolher = (v) => {
      tipo = v;
      for (const b of seg.querySelectorAll('button')) b.setAttribute('aria-pressed', String(b.dataset.tipo === v));
      ajuda.textContent =
        v === 'duvida'
          ? 'Como funciona alguma coisa do painel? Conte o que você quer saber e, se for de um caixa, qual é.'
          : 'Uma ideia para o painel ficar melhor? Conte o que mudaria e por quê.';
      area.placeholder = v === 'duvida' ? 'Ex.: o que significa o alerta "Balança ficou com peso"?' : 'Ex.: seria bom ter um som quando um caixa chamar o fiscal.';
    };
    escolher(tipo);
    // Enquanto escreve uma dúvida: perguntas frequentes parecidas ("Isso responde?").
    const parecidas = el('div', { class: 'dv-parecidas', 'aria-live': 'polite', hidden: true });
    let espera = null;
    let ultimaBusca = '';
    const procurar = () => {
      clearTimeout(espera);
      espera = setTimeout(async () => {
        const q = area.value.trim();
        if (tipo !== 'duvida' || q.length < 8) {
          parecidas.hidden = true;
          return;
        }
        if (q === ultimaBusca) return;
        ultimaBusca = q;
        const achadas = await buscarPerguntas(q);
        if (area.value.trim() !== q) return; // já digitou outra coisa
        parecidas.hidden = !achadas.length;
        parecidas.replaceChildren(
          el('p', { class: 'dv-parecidas-tit' }, 'Isso responde a sua dúvida?'),
          ...achadas.map((f, n) => {
            const ok = el('button', { type: 'button', class: 'texto', onclick: () => resolveu(f) }, 'Resolveu, obrigado');
            const cartao = cartaoPergunta(f, ok);
            if (n === 0) cartao.open = true; // a mais parecida já aparece aberta
            return cartao;
          }),
        );
      }, 350);
    };
    const resolveu = (f) => {
      fetch(`/api/perguntas/${encodeURIComponent(f.id)}/ajudou`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }).catch(() => {});
      area.value = '';
      ultimaBusca = '';
      parecidas.hidden = true;
      aviso.textContent = 'Que bom que resolveu! Não precisa mandar a dúvida.';
      aviso.hidden = false;
    };
    area.addEventListener('input', () => {
      contador.textContent = area.value.length > 1200 ? `${1500 - area.value.length} caracteres restantes` : '';
      aviso.hidden = true;
      procurar();
    });
    seg.addEventListener('click', procurar);
    const enviar = el('button', { type: 'submit', class: 'primario' }, 'Enviar');
    const form = el(
      'form',
      { class: 'dv-form' },
      seg,
      ajuda,
      area,
      parecidas,
      el('div', { class: 'dv-enviar' }, contador, erro, enviar),
    );
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      erro.textContent = '';
      enviar.disabled = true;
      enviar.textContent = 'Enviando…';
      parecidas.hidden = true;
      try {
        const r = await fetch('/api/duvidas', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ tipo, texto: area.value, pagina: PAGINA }),
        });
        const d = await r.json().catch(() => ({}));
        if (!r.ok) {
          erro.textContent = d.erro || 'Não foi possível enviar. Tente de novo.';
          return;
        }
        area.value = '';
        ultimaBusca = '';
        contador.textContent = '';
        erro.textContent = '';
        await carregar();
        desenharLista(lista);
        aviso.textContent =
          d.item?.ia === 'respondeu'
            ? 'O assistente já respondeu aqui embaixo. Se não resolver, clique em "Falar com a TI".'
            : 'Mensagem enviada. A resposta da TI aparece aqui embaixo.';
        aviso.hidden = false;
      } catch {
        erro.textContent = 'Sem conexão com o servidor. Tente de novo.';
      } finally {
        enviar.disabled = false;
        enviar.textContent = 'Enviar';
      }
    });
    const aviso = el('p', { class: 'dv-ok', role: 'status', hidden: true });
    // Todas as perguntas frequentes do perfil, para consultar sem escrever.
    const todas = await buscarPerguntas();
    const blocoFaq = todas.length
      ? el(
          'details',
          { class: 'dv-faq-todas' },
          el('summary', {}, `Perguntas frequentes (${todas.length})`),
          el('div', { class: 'dv-faq-lista' }, todas.map((f) => cartaoPergunta(f))),
        )
      : null;
    const dlg = el(
      'dialog',
      { class: 'nov-dlg dv-dlg', 'aria-labelledby': 'dvTitulo' },
      el('div', { class: 'nov-cab' }, el('h2', { id: 'dvTitulo' }, 'Dúvidas e sugestões'), el('p', {}, 'Escreva para a TI. A resposta aparece aqui, nesta janela.')),
      el('div', { class: 'nov-corpo' }, blocoFaq, form, aviso, el('h3', { class: 'dv-titulo-lista' }, 'Suas mensagens'), lista),
      el('div', { class: 'nov-botoes' }, el('button', { type: 'button', onclick: () => dlg.close() }, 'Fechar')),
    );
    desenharLista(lista);
    dlg.addEventListener('close', () => dlg.remove());
    document.body.append(dlg);
    dlg.showModal();
    area.focus();
    // Abriu a janela: as respostas novas já foram vistas.
    if (itens.some((i) => i.novaResposta)) {
      fetch('/api/duvidas/lidas', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })
        .then(() => botao()?.classList.remove('nov-tem'))
        .catch(() => {});
    }
  }

  async function comecar() {
    if (!(await carregar())) return;
    botao()?.addEventListener('click', abrir);
    // Confere de tempos em tempos se a TI respondeu (o painel fica aberto o dia todo).
    setInterval(carregar, 5 * 60e3);
  }

  // Só depois do login: no painel e nas Configurações espera a área do app aparecer.
  function quandoPronto() {
    const app = document.getElementById('app');
    if (!app || !app.hidden) return comecar();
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
