// Dashboard de vendas (o mesmo desenho na página /vendas do Gerente e na aba Indicadores do
// /admin): números do topo, mais e menos venderam, PDV normal × self, turnos das operadoras,
// soma por operadora, vendas por dia e o ranking completo. Uma loja ou várias (a TI vendo
// "Todas"): com várias, cada caixa aparece como "Loja 001 · PDV 004".
//
// Uso: const p = VendasPainel.criar(elemento, { medida: 'valor', aoTrocarMedida(m) {}, limite: 10 });
//      limite: quantos itens mostrar nas listas longas (ranking, turnos, operadoras, PDV normal ×
//      self); null = todos. Cada parte tem data-secao (resumo, ranking, tipos, turnos, operadoras,
//      dias) para a página esconder o que não quer ver.
//      p.desenhar(dados);   // dados = resposta de /api/gerente/vendas ou /api/admin/vendas
'use strict';
window.VendasPainel = (() => {
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
  const pad3 = (n) => String(n).padStart(3, '0');
  const brl = new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' });
  const brlCurto = new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL', notation: 'compact', maximumFractionDigits: 1 });
  const inteiro = new Intl.NumberFormat('pt-BR');
  const vendasTxt = (n) => `${inteiro.format(n)} ${n === 1 ? 'venda' : 'vendas'}`;

  const MOLDE = `
    <svg width="0" height="0" style="position:absolute" aria-hidden="true">
      <symbol id="vd-i-sobe" viewBox="0 0 24 24"><path d="M4 17l6-6 4 4 6-7"/><path d="M15 8h5v5"/></symbol>
      <symbol id="vd-i-desce" viewBox="0 0 24 24"><path d="M4 7l6 6 4-4 6 7"/><path d="M15 16h5v-5"/></symbol>
      <symbol id="vd-i-pessoa" viewBox="0 0 24 24"><circle cx="12" cy="8" r="4"/><path d="M4 21a8 8 0 0 1 16 0"/></symbol>
      <symbol id="vd-i-relogio" viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></symbol>
    </svg>
    <div class="vd-painel-barra">
      <div class="segmentos vd-seg" data-vd="medidas" role="group" aria-label="Comparar por">
        <button data-medida="valor" aria-pressed="true">Valor (R$)</button>
        <button data-medida="qtd" aria-pressed="false">Nº de vendas</button>
      </div>
    </div>

    <section class="vd-kpis" data-secao="resumo" aria-label="Resumo do período">
      <div class="vd-kpi vd-kpi-principal"><span class="rot">Total vendido</span><b data-vd="kValor">–</b><span class="sub" data-vd="kValorSub"></span></div>
      <div class="vd-kpi"><span class="rot">Vendas</span><b data-vd="kVendas">–</b><span class="sub">notas autorizadas</span></div>
      <div class="vd-kpi"><span class="rot">Ticket médio</span><b data-vd="kTicket">–</b><span class="sub">por venda</span></div>
      <div class="vd-kpi"><span class="rot">Caixas que venderam</span><b data-vd="kCaixas">–</b><span class="sub" data-vd="kCaixasSub"></span></div>
    </section>

    <div class="vd-duas" data-secao="resumo">
      <section class="vd-bloco vd-mais">
        <h2><svg class="ico" aria-hidden="true"><use href="#vd-i-sobe"/></svg><span data-vd="tMais">Mais venderam</span></h2>
        <ol class="vd-podio" data-vd="podio"></ol>
        <ol class="vd-lista" data-vd="mais"></ol>
      </section>
      <section class="vd-bloco vd-menos">
        <h2><svg class="ico" aria-hidden="true"><use href="#vd-i-desce"/></svg><span data-vd="tMenos">Menos venderam</span></h2>
        <ol class="vd-lista" data-vd="menos"></ol>
        <p class="vd-sem" data-vd="semVenda" hidden></p>
      </section>
    </div>

    <section class="vd-bloco vd-tipos" data-secao="tipos" data-vd="blocoTipos" hidden>
      <h2>PDV normal × Self</h2>
      <div class="vd-comparar" data-vd="comparar"></div>
      <div class="vd-ops-duas">
        <div class="vd-ops-col"><h3>PDV normal</h3><ol class="vd-lista" data-vd="rankPdv"></ol></div>
        <div class="vd-ops-col"><h3>Self-checkout</h3><ol class="vd-lista" data-vd="rankSelf"></ol></div>
      </div>
    </section>

    <section class="vd-bloco vd-turnos" data-secao="turnos" data-vd="blocoTurnos" hidden>
      <h2><svg class="ico" aria-hidden="true"><use href="#vd-i-relogio"/></svg>Turnos das operadoras <span class="vd-media">da abertura ao encerramento do caixa</span></h2>
      <ol class="vd-turnos-lista" data-vd="turnos"></ol>
      <button type="button" class="vd-mais-turnos" data-vd="btnTodosTurnos" hidden></button>
      <p class="vd-sem" data-vd="turnosNota" hidden></p>
    </section>

    <section class="vd-bloco vd-ops" data-secao="operadoras" data-vd="blocoOps" hidden>
      <h2><svg class="ico" aria-hidden="true"><use href="#vd-i-pessoa"/></svg>Operadoras no período (soma dos turnos) <span class="vd-media" data-vd="opsDesde"></span></h2>
      <div class="vd-ops-duas">
        <div class="vd-ops-col"><h3>Em valor (R$)</h3><ol class="vd-lista" data-vd="opsValor"></ol></div>
        <div class="vd-ops-col"><h3>Em nº de vendas</h3><ol class="vd-lista" data-vd="opsQtd"></ol></div>
      </div>
      <p class="vd-sem" data-vd="opsNota" hidden></p>
    </section>

    <section class="vd-bloco" data-secao="dias" data-vd="blocoDias" hidden>
      <h2>Vendas por dia</h2>
      <div class="vd-dias" data-vd="dias"></div>
    </section>

    <section class="vd-bloco" data-secao="ranking">
      <h2><span data-vd="tTodos">Ranking da loja toda</span> <span class="vd-media" data-vd="media"></span></h2>
      <ol class="vd-ranking" data-vd="ranking"></ol>
    </section>`;

  function criar(raiz, opcoes = {}) {
    raiz.classList.add('vd-painel');
    raiz.innerHTML = MOLDE;
    const q = (nome) => raiz.querySelector(`[data-vd="${nome}"]`);
    let medidaEscolhida = opcoes.medida === 'qtd' ? 'qtd' : 'valor';
    let ultimo = null;
    let verTodosTurnos = false;
    const limite = Number.isInteger(opcoes.limite) && opcoes.limite > 0 ? opcoes.limite : null;
    // Corta a lista no limite e avisa quantos ficaram de fora.
    const cortar = (itens, montar) => {
      const vistos = limite ? itens.slice(0, limite) : itens;
      const resto = itens.length - vistos.length;
      return vistos.map(montar).join('') + (resto > 0 ? `<li class="vd-vazio vd-resto">e mais ${inteiro.format(resto)} (escolha "Todos" em Listas para ver)</li>` : '');
    };

    q('medidas').addEventListener('click', (e) => {
      const b = e.target.closest('button[data-medida]');
      if (!b || b.disabled || b.dataset.medida === medidaEscolhida) return;
      medidaEscolhida = b.dataset.medida;
      opcoes.aoTrocarMedida?.(medidaEscolhida);
      if (ultimo) desenhar(ultimo);
    });
    q('btnTodosTurnos').addEventListener('click', () => {
      verTodosTurnos = !verTodosTurnos;
      if (ultimo) desenhar(ultimo);
    });

    function desenhar(d) {
      ultimo = d;
      const varias = !!d.variasLojas;
      const ondeLoja = varias ? 'em todas as lojas' : 'na loja';
      const nomeCaixa = (c) => (varias ? `Loja ${pad3(c.loja)} · PDV ${pad3(c.pdv)}` : `PDV ${pad3(c.pdv)}`);
      // [[loja, pdv], ...] -> "PDV 004" / "PDVs 004, 007"; com várias lojas, agrupado por loja:
      // "Loja 001 · PDVs 006, 007 · Loja 019 · PDV 003".
      const listaCaixas = (pares) => {
        const porLoja = new Map();
        for (const [l, p] of pares) porLoja.set(l, [...(porLoja.get(l) || []), p]);
        const pdvs = (l) => `${l.length === 1 ? 'PDV' : 'PDVs'} ${l.map(pad3).join(', ')}`;
        return varias
          ? [...porLoja].map(([l, ps]) => `Loja ${pad3(l)} · ${pdvs(ps)}`).join(' · ')
          : pdvs(pares.map(([, p]) => p));
      };

      // Sem valor informado (só contagem): compara pelo número de vendas.
      const temValor = d.totais.valor > 0;
      const medida = temValor ? medidaEscolhida : 'qtd';
      for (const b of q('medidas').querySelectorAll('button')) {
        b.setAttribute('aria-pressed', String(b.dataset.medida === medida));
        b.disabled = !temValor && b.dataset.medida === 'valor';
      }
      const chave = (c) => (medida === 'valor' ? c.total : c.vendas);
      const principal = (c) => (medida === 'valor' ? (c.semValor ? 'valor não informado' : brl.format(c.total)) : vendasTxt(c.vendas));
      const secundario = (c) => (medida === 'valor' ? vendasTxt(c.vendas) : c.semValor ? '' : brl.format(c.total));
      const tipoTxt = (c) => (c.tipo === 'pdv' ? 'PDV normal' : 'Self');

      // ---- números do topo
      const comVenda = d.caixas.filter((c) => c.vendas > 0);
      q('kValor').textContent = temValor ? brl.format(d.totais.valor) : '–';
      q('kValorSub').textContent = temValor ? 'nas vendas autorizadas' : 'os caixas não informaram valor';
      q('kVendas').textContent = inteiro.format(d.totais.total);
      q('kTicket').textContent = d.totais.ticketMedio != null ? brl.format(d.totais.ticketMedio) : '–';
      q('kCaixas').textContent = `${comVenda.length} de ${d.caixas.length}`;
      q('kCaixasSub').textContent = d.caixas.length - comVenda.length ? `${d.caixas.length - comVenda.length} sem venda` : 'todos venderam';

      // ---- ranking dos caixas
      const ordem = [...d.caixas].sort((a, b) => chave(b) - chave(a) || b.vendas - a.vendas || a.loja - b.loja || a.pdv - b.pdv);
      const vendeu = ordem.filter((c) => c.vendas > 0);
      const maximo = Math.max(1, ...ordem.map(chave));
      const pct = (c) => `${Math.max(chave(c) > 0 ? 2 : 0, (chave(c) / maximo) * 100).toFixed(1)}%`;
      const linha = (c, pos, extra = '') => `<li class="vd-linha ${extra}" title="${esc(`${nomeCaixa(c)} · ${vendasTxt(c.vendas)}${c.semValor ? '' : ` · ${brl.format(c.total)}`}`)}">
          <span class="pos">${pos}º</span>
          <span class="nome"><strong>${nomeCaixa(c)}</strong><span>${tipoTxt(c)}</span></span>
          <span class="vd-barra" aria-hidden="true"><i style="--p:${pct(c)}"></i></span>
          <span class="valor"><strong>${principal(c)}</strong><span>${secundario(c)}</span></span>
        </li>`;

      q('tMais').textContent = `Mais venderam ${ondeLoja}`;
      q('tMenos').textContent = `Menos venderam ${ondeLoja}`;
      const top = vendeu.slice(0, 3);
      q('podio').innerHTML = top
        .map(
          (c, i) =>
            `<li><span class="pos" aria-label="${i + 1}º lugar">${i + 1}º</span><span class="pdv">${nomeCaixa(c)}</span><span class="val">${principal(c)}</span><span class="det">${secundario(c)}</span><span class="tag">${tipoTxt(c)}</span></li>`,
        )
        .join('');
      q('podio').hidden = !top.length;
      q('podio').classList.toggle('varias-lojas', varias);
      const seguintes = vendeu.slice(3, 7);
      q('mais').innerHTML = top.length ? seguintes.map((c, i) => linha(c, i + 4)).join('') : '<li class="vd-vazio">Nenhuma venda neste período.</li>';

      const quantos = Math.min(5, Math.max(0, vendeu.length - 3));
      const fundo = vendeu.slice(vendeu.length - quantos).reverse();
      q('menos').innerHTML = fundo.length
        ? fundo.map((c) => linha(c, vendeu.indexOf(c) + 1)).join('')
        : `<li class="vd-vazio">${vendeu.length ? 'Todos os caixas que venderam já estão em "Mais venderam".' : 'Nenhuma venda neste período.'}</li>`;
      const semVenda = ordem.filter((c) => c.vendas === 0);
      q('semVenda').hidden = !semVenda.length || !vendeu.length;
      q('semVenda').innerHTML = `<strong>Sem venda no período (${semVenda.length}):</strong> ${esc(semVenda.map(nomeCaixa).join(', '))}`;

      const media = vendeu.length ? vendeu.reduce((s, c) => s + chave(c), 0) / vendeu.length : 0;
      q('tTodos').textContent = varias ? 'Ranking de todas as lojas' : 'Ranking da loja toda';
      q('media').textContent = vendeu.length ? `média por caixa: ${medida === 'valor' ? brl.format(media) : vendasTxt(Math.round(media))}` : '';
      q('ranking').innerHTML = cortar(ordem, (c, i) => linha(c, i + 1, `${c.vendas === 0 ? 'zero' : ''} ${chave(c) < media ? 'abaixo' : ''}`));
      q('ranking').style.setProperty('--m', `${((media / maximo) * 100).toFixed(1)}%`);

      desenharTipos(d, medida, nomeCaixa, varias);
      desenharTurnos(d, medida, nomeCaixa, listaCaixas);
      desenharOperadoras(d, listaCaixas, varias);
      const variosDias = d.ate - d.de > 36 * 3600e3;
      q('blocoDias').hidden = !variosDias;
      if (variosDias) desenharDias(d, medida);
    }

    // PDV normal × Self: quanto cada tipo vendeu e o ranking de cada um, lado a lado.
    function desenharTipos(d, medida, nomeCaixa, varias) {
      const pdv = d.caixas.filter((c) => c.tipo === 'pdv');
      const self = d.caixas.filter((c) => c.tipo !== 'pdv');
      const bloco = q('blocoTipos');
      bloco.hidden = !pdv.length || !self.length || d.tipo !== 'todos';
      if (bloco.hidden) return;
      const chave = (c) => (medida === 'valor' ? c.total : c.vendas);
      const soma = (l) => ({ v: l.reduce((s, c) => s + c.vendas, 0), t: l.reduce((s, c) => s + c.total, 0) });
      const sp = soma(pdv);
      const ss = soma(self);
      const tot = medida === 'valor' ? sp.t + ss.t : sp.v + ss.v;
      const parte = (x) => (tot ? Math.round(((medida === 'valor' ? x.t : x.v) / tot) * 100) : 0);
      const cartao = (rot, x, l, cls) => `<div class="vd-tipo ${cls}">
          <span class="rot">${rot}</span>
          <b>${medida === 'valor' ? brl.format(x.t) : vendasTxt(x.v)}</b>
          <span class="sub">${medida === 'valor' ? vendasTxt(x.v) : brl.format(x.t)} · ${l.length} ${l.length === 1 ? 'caixa' : 'caixas'} · ${parte(x)}% ${varias ? 'do total' : 'da loja'}</span>
        </div>`;
      q('comparar').innerHTML = `${cartao('PDV normal', sp, pdv, 'pdv')}${cartao('Self-checkout', ss, self, 'self')}
        <div class="vd-proporcao" role="img" aria-label="PDV normal ${parte(sp)}%, self ${parte(ss)}%"><i class="pdv" style="--p:${parte(sp)}%"></i><i class="self" style="--p:${parte(ss)}%"></i></div>`;
      const lista = (l) => {
        const ordem = [...l].sort((a, b) => chave(b) - chave(a) || a.loja - b.loja || a.pdv - b.pdv);
        const max = Math.max(1, ...ordem.map(chave));
        return cortar(
          ordem,
            (c, i) => `<li class="vd-linha${i < 3 && chave(c) > 0 ? ` vd-top vd-top${i + 1}` : ''}${c.vendas ? '' : ' zero'}" title="${esc(`${nomeCaixa(c)} · ${vendasTxt(c.vendas)} · ${brl.format(c.total)}`)}">
            <span class="pos">${i + 1}º</span>
            <span class="nome"><strong>${nomeCaixa(c)}</strong></span>
            <span class="vd-barra" aria-hidden="true"><i style="--p:${chave(c) > 0 ? Math.max(2, (chave(c) / max) * 100).toFixed(1) : 0}%"></i></span>
            <span class="valor"><strong>${medida === 'valor' ? brl.format(c.total) : vendasTxt(c.vendas)}</strong><span>${medida === 'valor' ? vendasTxt(c.vendas) : brl.format(c.total)}</span></span>
          </li>`,
        );
      };
      q('rankPdv').innerHTML = lista(pdv);
      q('rankSelf').innerHTML = lista(self);
      bloco.classList.toggle('varias-lojas', varias);
    }

    // Turnos dos PDVs normais: da abertura ao encerramento do caixa, com as vendas feitas nesse
    // intervalo (pelas notas). Ranking pelo que está escolhido em "Comparar por".
    function desenharTurnos(d, medida, nomeCaixa, listaCaixas) {
      const bloco = q('blocoTurnos');
      bloco.hidden = !d.turnos;
      if (!d.turnos) return;
      const chave = (x) => (medida === 'valor' ? x.total : x.vendas);
      const ordem = d.turnos.filter((x) => x.vendas > 0).sort((a, b) => chave(b) - chave(a) || a.loja - b.loja || a.pdv - b.pdv);
      const max = Math.max(1, ...ordem.map(chave));
      const hoje = new Date().toLocaleDateString('sv');
      const hm = (ms) => new Date(ms).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
      const dur = (ms) => {
        const m = Math.round(ms / 60000);
        return m < 60 ? `${m} min` : `${Math.floor(m / 60)}h${String(m % 60).padStart(2, '0')}`;
      };
      const varios = d.ate - d.de > 36 * 3600e3;
      const quando = (x) => {
        const dia = varios ? `${new Date(`${x.dia}T12:00:00`).toLocaleDateString('pt-BR', { weekday: 'short', day: '2-digit', month: '2-digit' }).replace('.', '')} · ` : '';
        const aberto = x.encerramento == null && x.dia === hoje && x.abertura != null;
        if (x.abertura == null && x.encerramento == null) {
          return { txt: `${dia}sem abertura registrada · vendas ${x.primeira ? hm(x.primeira) : '?'}–${x.ultima ? hm(x.ultima) : '?'}`, aberto: false, dur: '' };
        }
        const ini = x.abertura != null ? hm(x.abertura) : 'já aberto';
        const fim = x.encerramento != null ? hm(x.encerramento) : aberto ? 'agora' : 'sem encerramento';
        const ate = x.encerramento ?? (aberto ? Date.now() : x.ultima);
        return { txt: `${dia}${ini} → ${fim}`, aberto, dur: x.abertura != null && ate ? dur(ate - x.abertura) : '' };
      };
      const quantosTurnos = verTodosTurnos ? ordem.length : limite || 12;
      q('turnos').innerHTML = ordem.length
        ? ordem
            .slice(0, quantosTurnos)
            .map((x, i) => {
              const w = quando(x);
              return `<li class="vd-turno${i < 3 ? ` vd-top vd-top${i + 1}` : ''}" title="${esc(`${x.nome} · ${nomeCaixa(x)} · ${w.txt} · ${vendasTxt(x.vendas)} · ${brl.format(x.total)}`)}">
              <span class="pos">${i + 1}º</span>
              <span class="nome"><strong>${esc(x.nome)}</strong><span>${nomeCaixa(x)} · ${esc(w.txt)}${w.aberto ? ' <em class="vd-agora">em andamento</em>' : ''}</span></span>
              <span class="vd-turno-meio"><span class="vd-barra" aria-hidden="true"><i style="--p:${Math.max(2, (chave(x) / max) * 100).toFixed(1)}%"></i></span><span class="dur">${w.dur}</span></span>
              <span class="valor"><strong>${medida === 'valor' ? brl.format(x.total) : vendasTxt(x.vendas)}</strong><span>${medida === 'valor' ? vendasTxt(x.vendas) : brl.format(x.total)} · média ${brl.format(x.vendas ? x.total / x.vendas : 0)}</span></span>
            </li>`;
            })
            .join('')
        : '<li class="vd-vazio">Nenhum turno com venda neste período.</li>';
      const b = q('btnTodosTurnos');
      b.hidden = ordem.length <= (limite || 12);
      b.textContent = verTodosTurnos ? `Mostrar só os ${limite || 12} primeiros` : `Ver todos os ${ordem.length} turnos`;
      const pend = d.turnosPendentes || [];
      q('turnosNota').hidden = !pend.length;
      q('turnosNota').textContent = pend.length
        ? `Ainda não ${pend.length === 1 ? 'manda' : 'mandam'} os turnos: ${listaCaixas(pend)}. Falta atualizar o agente desses caixas para a versão 1.20; as vendas deles não aparecem aqui.`
        : '';
    }

    // Operadoras (PDV normal): dois rankings lado a lado, pelo valor e pelo número de vendas.
    function desenharOperadoras(d, listaCaixas, varias) {
      const bloco = q('blocoOps');
      bloco.hidden = !d.operadoras;
      if (!d.operadoras) return;
      const todas = d.operadoras.filter((o) => !o.semNome && o.vendas > 0);
      const semNome = d.operadoras.find((o) => o.semNome && o.vendas > 0);
      const ondeTxt = (o) => listaCaixas(o.caixas);
      const lista = (chave, principal, secundario) => {
        const ordem = [...todas].sort((a, b) => chave(b) - chave(a) || a.nome.localeCompare(b.nome));
        const max = Math.max(1, ...ordem.map(chave));
        return ordem.length
          ? cortar(
              ordem,
                (o, i) => `<li class="vd-linha${i < 3 ? ` vd-top vd-top${i + 1}` : ''}" title="${esc(`${o.nome} · ${ondeTxt(o)} · ${vendasTxt(o.vendas)} · ${brl.format(o.total)}`)}">
              <span class="pos">${i + 1}º</span>
              <span class="nome"><strong>${esc(o.nome)}</strong><span>${esc(ondeTxt(o))}</span></span>
              <span class="vd-barra" aria-hidden="true"><i style="--p:${Math.max(2, (chave(o) / max) * 100).toFixed(1)}%"></i></span>
              <span class="valor"><strong>${principal(o)}</strong><span>${secundario(o)}</span></span>
            </li>`,
            )
          : '<li class="vd-vazio">Ainda não há vendas por operadora neste período.</li>';
      };
      q('opsValor').innerHTML = lista((o) => o.total, (o) => brl.format(o.total), (o) => vendasTxt(o.vendas));
      q('opsQtd').innerHTML = lista((o) => o.vendas, (o) => vendasTxt(o.vendas), (o) => brl.format(o.total));
      // Caixas que ainda não mandam as notas por operadora (agente antigo): para eles só entra a
      // contagem ao vivo do painel, que começou em operadorasDesde.
      const pend = d.operadorasPendentes || [];
      const desde = d.operadorasDesde ? new Date(d.operadorasDesde) : null;
      const quando = desde ? `${desde.toLocaleDateString('pt-BR')} às ${desde.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })}` : '';
      q('opsDesde').textContent = pend.length ? '' : 'pelas notas fiscais';
      const notas = [];
      if (pend.length) {
        notas.push(`Ainda não ${pend.length === 1 ? 'manda' : 'mandam'} as vendas por operadora pelas notas: ${listaCaixas(pend)} (falta atualizar o agente). Neles só entra o que o painel contou${desde ? ` desde ${quando}` : ''}, então o total aqui pode ficar menor que o ${varias ? 'das lojas' : 'da loja'}.`);
      }
      if (semNome) notas.push(`${vendasTxt(semNome.vendas)} saíram com o caixa sem operadora identificada.`);
      q('opsNota').hidden = !notas.length;
      q('opsNota').textContent = notas.join(' ');
    }

    function desenharDias(d, medida) {
      const porDia = new Map(d.porDia.map((x) => [x.dia, x]));
      const dias = [];
      const fim = new Date(d.ate);
      for (let t = new Date(d.de); t <= fim; t.setDate(t.getDate() + 1)) {
        const chave = `${t.getFullYear()}-${String(t.getMonth() + 1).padStart(2, '0')}-${String(t.getDate()).padStart(2, '0')}`;
        dias.push({ dia: chave, data: new Date(t), ...(porDia.get(chave) || { vendas: 0, total: 0 }) });
      }
      const val = (x) => (medida === 'valor' ? x.total : x.vendas);
      const max = Math.max(1, ...dias.map(val));
      const muitos = dias.length > 14;
      q('dias').innerHTML = dias
        .map((x, i) => {
          const rot = x.data.toLocaleDateString('pt-BR', muitos ? { day: '2-digit' } : { weekday: 'short', day: '2-digit' }).replace('.', '');
          const texto = medida === 'valor' ? brlCurto.format(x.total) : inteiro.format(x.vendas);
          const titulo = `${x.data.toLocaleDateString('pt-BR', { weekday: 'long', day: '2-digit', month: '2-digit' })}: ${vendasTxt(x.vendas)} · ${brl.format(x.total)}`;
          return `<div class="vd-dia${i === dias.length - 1 ? ' fim' : ''}" style="--f:${(val(x) / max).toFixed(3)}" title="${esc(titulo)}"><b>${texto}</b><i></i><span>${rot}</span></div>`;
        })
        .join('');
    }

    return { desenhar };
  }

  return { criar };
})();
