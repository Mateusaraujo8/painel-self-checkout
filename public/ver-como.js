// "Ver como" (só TI): escolher uma estação (fiscal) ou loja (gerente) e ver o painel como essa
// pessoa veria, só para olhar. O servidor guarda a escolha na sessão e recusa qualquer ação;
// aqui ficam o botão e a janela de escolha (painel) e o aviso fixo com "Voltar a ser TI"
// (em todas as páginas).
(() => {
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

  async function sair(botao) {
    botao.disabled = true;
    await fetch('/api/ver-como', { method: 'DELETE' }).catch(() => {});
    location.reload();
  }

  function mostrarAviso(verComo) {
    if (document.getElementById('avisoVerComo')) return;
    const botao = el('button', { type: 'button', class: 'primario', onclick: () => sair(botao) }, 'Voltar a ser TI');
    document.body.append(
      el(
        'div',
        { class: 'vc-aviso', id: 'avisoVerComo', role: 'status' },
        el('span', {}, 'Vendo como ', el('strong', {}, verComo.rotulo), el('small', {}, 'Só para olhar: nada é enviado aos caixas.')),
        botao,
      ),
    );
  }

  async function abrirEscolha() {
    let op;
    try {
      const r = await fetch('/api/ver-como/opcoes');
      if (!r.ok) throw new Error();
      op = await r.json();
    } catch {
      return;
    }
    const pad3 = (n) => String(n).padStart(3, '0');
    const selEstacao = el('select', { name: 'estacao' }, op.estacoes.map((e) => el('option', { value: e.nome }, `${e.nome} (${e.caixas} caixas)`)));
    const selLoja = el('select', { name: 'loja' }, op.lojas.map((l) => el('option', { value: l.codigo }, `${pad3(l.codigo)} · ${l.nome}`)));
    const erro = el('p', { class: 'vc-erro', role: 'alert' });
    const radio = (valor, rotulo, ajuda, campo, marcado) =>
      el(
        'label',
        { class: 'vc-opcao' },
        el('span', { class: 'vc-opcao-cab' }, el('input', { type: 'radio', name: 'perfil', value: valor, checked: marcado }), el('strong', {}, rotulo)),
        el('small', {}, ajuda),
        campo,
      );
    const form = el(
      'form',
      { method: 'dialog' },
      el('div', { class: 'nov-cab' }, el('h2', { id: 'vcTitulo' }, 'Ver como'), el('p', {}, 'Veja o painel exatamente como um fiscal ou gerente vê: caixas, botões e novidades. Só para olhar.')),
      el(
        'div',
        { class: 'vc-corpo' },
        radio('supervisor', 'Fiscal', 'Os caixas da estação escolhida.', selEstacao, true),
        radio('gerente', 'Gerente', 'Todos os caixas da loja, Vendas da loja e Senhas.', selLoja, false),
        erro,
      ),
      el('div', { class: 'nov-botoes' }, el('button', { type: 'button', onclick: () => dlg.close() }, 'Cancelar'), el('button', { type: 'submit', class: 'primario' }, 'Ver como')),
    );
    const dlg = el('dialog', { class: 'nov-dlg vc-dlg', 'aria-labelledby': 'vcTitulo' }, form);
    // Mexer no campo escolhe o perfil dele.
    selEstacao.addEventListener('focus', () => (form.perfil.value = 'supervisor'));
    selLoja.addEventListener('focus', () => (form.perfil.value = 'gerente'));
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const perfil = form.perfil.value;
      const corpo = perfil === 'gerente' ? { perfil, loja: Number(selLoja.value) } : { perfil, estacao: selEstacao.value };
      const r = await fetch('/api/ver-como', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(corpo) }).catch(() => null);
      if (!r?.ok) {
        erro.textContent = (await r?.json().catch(() => null))?.erro || 'Não foi possível. Tente de novo.';
        return;
      }
      location.href = '/';
    });
    dlg.addEventListener('close', () => dlg.remove());
    document.body.append(dlg);
    dlg.showModal();
  }

  async function comecar() {
    let eu;
    try {
      const r = await fetch('/api/eu');
      if (!r.ok) return;
      eu = await r.json();
    } catch {
      return;
    }
    if (eu.verComo) return mostrarAviso(eu.verComo);
    const b = document.getElementById('btnVerComo');
    if (b && eu.perfil === 'admin') {
      b.hidden = false;
      b.addEventListener('click', abrirEscolha);
    }
  }

  // Só depois do login: espera a área do app aparecer (no painel e nas Configurações).
  function quandoPronto() {
    const app = document.getElementById('app');
    if (!app || !app.hidden) return comecar();
    // Nas Configurações, quem está em "Ver como" vê a tela de acesso restrito: o aviso aparece também.
    const restrita = document.getElementById('telaRestrita');
    const obs = new MutationObserver(() => {
      if (!app.hidden || (restrita && !restrita.hidden)) {
        obs.disconnect();
        comecar();
      }
    });
    obs.observe(app, { attributes: true, attributeFilter: ['hidden'] });
    if (restrita) obs.observe(restrita, { attributes: true, attributeFilter: ['hidden'] });
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', quandoPronto);
  else quandoPronto();
})();
