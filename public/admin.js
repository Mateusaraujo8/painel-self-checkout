// Administração do Painel Self-Checkout: saúde dos agentes, cadastro (estacoes.json),
// usuários e registro de ações. Só para perfil admin (o servidor confere em cada chamada).
import { pedirSenhaNova } from './senha-nova.js';

const $ = (s, el = document) => el.querySelector(s);
const $$ =(s, el = document) => [...el.querySelectorAll(s)];
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const pad3 = (n) => String(n).padStart(3, '0');
const IPV4 = /^(25[0-5]|2[0-4]\d|1?\d?\d)(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}$/;

let eu = null;
let resumo = null;

// ------------------------------------------------------------------ utilidades
async function api(url, opcoes = {}) {
  const r = await fetch(url, {
    ...opcoes,
    headers: { 'Content-Type': 'application/json', ...(opcoes.headers || {}) },
    body: opcoes.body && typeof opcoes.body !== 'string' ? JSON.stringify(opcoes.body) : opcoes.body,
  });
  if (r.status === 401) {
    mostrarLogin('Sua sessão terminou. Entre de novo.');
    throw new Error('Sessão encerrada');
  }
  const dados = await r.json().catch(() => ({}));
  if (!r.ok) {
    const e = new Error(dados.erro || `Erro ${r.status}`);
    e.status = r.status;
    throw e;
  }
  return dados;
}

function quando(t) {
  if (!t) return '—';
  const s = Math.round((Date.now() - t) / 1000);
  if (s < 60) return `há ${Math.max(s, 0)}s`;
  if (s < 3600) return `há ${Math.floor(s / 60)} min`;
  if (s < 86400) return `há ${Math.floor(s / 3600)} h`;
  return `há ${Math.floor(s / 86400)} dias`;
}
const dataHora = (t) =>
  new Date(t).toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit' });

let timerAviso;
function avisar(texto, tipo = 'ok') {
  const el = $('#aviso');
  el.textContent = texto;
  el.className = `aviso-flutuante ${tipo}`;
  el.hidden = false;
  clearTimeout(timerAviso);
  timerAviso = setTimeout(() => (el.hidden = true), tipo === 'erro' ? 8000 : 4000);
}

// O navegador só libera navigator.clipboard em HTTPS ou localhost. O painel roda em
// http://IP:porta, então o normal aqui é cair no método antigo (textarea + execCommand).
function copiarAntigo(texto) {
  const area = document.createElement('textarea');
  area.value = texto;
  area.setAttribute('readonly', '');
  area.style.cssText = 'position:fixed;top:0;left:0;width:1px;height:1px;opacity:0';
  // Dentro de um <dialog> aberto, o textarea precisa estar no diálogo para receber a seleção.
  ($('#dlg').open ? $('#dlg') : document.body).appendChild(area);
  area.select();
  let ok = false;
  try {
    ok = document.execCommand('copy');
  } catch {}
  area.remove();
  return ok;
}

async function copiar(texto, botao) {
  let ok = false;
  if (navigator.clipboard && window.isSecureContext) {
    try {
      await navigator.clipboard.writeText(texto);
      ok = true;
    } catch {}
  }
  if (!ok) ok = copiarAntigo(texto);
  if (ok) {
    const antes = botao.textContent;
    botao.textContent = 'Copiado';
    setTimeout(() => (botao.textContent = antes), 1500);
    return;
  }
  // Último recurso: deixa o comando selecionado para o Ctrl+C.
  const code = botao.parentElement?.querySelector('code');
  if (code) getSelection().selectAllChildren(code);
  avisar('Não foi possível copiar sozinho. O comando ficou selecionado: use Ctrl+C.', 'erro');
}

/**
 * Diálogo genérico. `montar(corpo)` preenche os campos; `confirmar(form)` valida e salva:
 * devolve uma mensagem de erro (string) para manter aberto, ou nada para fechar.
 */
function dialogo({ titulo, botao = 'Salvar', perigo = false, semCancelar = false, html, montar, confirmar }) {
  const dlg = $('#dlg');
  $('#dlgTitulo').textContent = titulo;
  $('#dlgCorpo').innerHTML = html;
  $('#dlgErro').textContent = '';
  $('#dlgCancelar').hidden = semCancelar;
  const ok = $('#dlgOk');
  ok.textContent = botao;
  ok.className = perigo ? 'perigo' : 'primario';
  return new Promise((fim) => {
    const aoClicar = async (e) => {
      e.preventDefault();
      ok.disabled = true;
      try {
        const erroMsg = await confirmar?.($('#dlgForm'));
        if (erroMsg) {
          $('#dlgErro').textContent = erroMsg;
          return;
        }
        fechar(true);
      } catch (err) {
        $('#dlgErro').textContent = err.message;
      } finally {
        ok.disabled = false;
      }
    };
    const aoCancelar = (e) => {
      e.preventDefault();
      fechar(false);
    };
    const fechar = (resultado) => {
      ok.removeEventListener('click', aoClicar);
      $('#dlgCancelar').removeEventListener('click', aoCancelar);
      dlg.removeEventListener('cancel', aoCancelar);
      dlg.close();
      fim(resultado);
    };
    ok.addEventListener('click', aoClicar);
    $('#dlgCancelar').addEventListener('click', aoCancelar);
    dlg.addEventListener('cancel', aoCancelar);
    // montar recebe uma função para fechar por outro botão (ex.: "Remover loja").
    montar?.($('#dlgCorpo'), () => fechar(true));
    dlg.showModal();
    ($('#dlgCorpo input:not([type=checkbox]):not([readonly]), #dlgCorpo select:not([disabled]), #dlgCorpo textarea') || ok).focus();
  });
}

// Enter num campo do diálogo aciona o botão de confirmar (o único botão submit do formulário);
// o clique dele já cancela o envio, então aqui só garantimos que o form nunca fecha sozinho.
$('#dlgForm').addEventListener('submit', (e) => e.preventDefault());

// ------------------------------------------------------------------ login e abas
function mostrarLogin(msg = '') {
  $('#app').hidden = true;
  $('#telaRestrita').hidden = true;
  $('#telaLogin').hidden = false;
  $('#erroLogin').textContent = msg;
  $('#formLogin [name=usuario]').focus();
}

$('#formLogin').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = new FormData(e.target);
  const r = await fetch('/api/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ usuario: f.get('usuario'), senha: f.get('senha') }),
  });
  if (!r.ok) {
    $('#erroLogin').textContent = (await r.json().catch(() => ({}))).erro || 'Não foi possível entrar';
    return;
  }
  e.target.reset();
  iniciar(String(f.get('senha') || ''));
});

async function sair() {
  const fim = async () => {
    await fetch('/api/logout', { method: 'POST' });
    location.reload();
  };
  if (!cadastro.temMudancas()) return fim();
  // Mesmo diálogo do resto da página (sem a janela do navegador).
  return dialogo({
    titulo: 'Sair sem salvar o cadastro?',
    botao: 'Sair e descartar',
    perigo: true,
    html: '<p>Há alterações em "Lojas e caixas" que ainda não foram salvas. Se sair agora, elas se perdem.</p>',
    confirmar: fim,
  });
}
$('#btnSair').addEventListener('click', sair);
$('#btnSairRestrito').addEventListener('click', async () => {
  await fetch('/api/logout', { method: 'POST' });
  location.reload();
});

// Menu lateral recolhível: só ícones. A escolha fica guardada neste navegador.
const CHAVE_MENU = 'painelSelf.menuRecolhido';
function recolherMenu(recolhido, animar = true) {
  const app = $('#app');
  if (!animar) app.classList.add('sem-animacao');
  app.classList.toggle('menu-recolhido', recolhido);
  const btn = $('#btnRecolher');
  const texto = recolhido ? 'Expandir menu' : 'Recolher menu';
  btn.setAttribute('aria-expanded', String(!recolhido));
  btn.setAttribute('aria-label', texto);
  btn.title = texto;
  // Recolhido, o nome da seção aparece ao parar o mouse sobre o ícone.
  for (const a of $$('.adm-abas a, .adm-voltar')) {
    if (recolhido) a.title = a.textContent.trim();
    else a.removeAttribute('title');
  }
  // O chip de ambiente vira só um ponto: o nome e o endereço vão para a dica.
  const amb = $('#ambiente');
  if (recolhido) amb.title = [$('#ambienteNome').textContent, $('#servidor').textContent].filter(Boolean).join(' · ');
  else amb.title = 'Servidor que você está alterando';
  if (!animar) {
    // Aplica o estado já sem transição (forçando o cálculo do layout) e libera a animação.
    // Não usa requestAnimationFrame: em aba de fundo ele não roda e a classe ficaria presa.
    void $('.adm-lateral').offsetWidth;
    app.classList.remove('sem-animacao');
  }
}
let menuRecolhido = false;
try {
  menuRecolhido = localStorage.getItem(CHAVE_MENU) === '1';
} catch {}
recolherMenu(menuRecolhido, false);
$('#btnRecolher').addEventListener('click', () => {
  menuRecolhido = !menuRecolhido;
  recolherMenu(menuRecolhido);
  try {
    localStorage.setItem(CHAVE_MENU, menuRecolhido ? '1' : '0');
  } catch {}
});

// Destaque da seção atual: um fundo só que desliza até o item escolhido (no lugar de trocar
// o fundo de um item para o outro). Na primeira vez aparece já no lugar, sem deslizar.
const marcador = document.createElement('span');
marcador.className = 'adm-marcador';
marcador.setAttribute('aria-hidden', 'true');
$('.adm-abas').prepend(marcador);
$('.adm-abas').classList.add('com-marcador');
function moverMarcador() {
  const atual = $('.adm-abas a[aria-current="page"]');
  if (!atual) return;
  marcador.style.transform = `translate(${atual.offsetLeft}px, ${atual.offsetTop}px)`;
  marcador.style.width = `${atual.offsetWidth}px`;
  marcador.style.height = `${atual.offsetHeight}px`;
  if (!marcador.classList.contains('pronto')) requestAnimationFrame(() => marcador.classList.add('pronto'));
}
// Recolher o menu muda a largura dos itens: o destaque acompanha sem deslizar.
new ResizeObserver(() => {
  marcador.classList.remove('pronto');
  moverMarcador();
}).observe($('.adm-abas'));

window.temaTela?.ligar($('#btnTema'), (t) => avisar(t));

const ABAS = ['saude', 'indicadores', 'cadastro', 'usuarios', 'balanca', 'vozes', 'registro', 'duvidas'];
let abaAtual = null;
function irPara(aba) {
  if (!ABAS.includes(aba)) aba = 'saude';
  abaAtual = aba;
  for (const a of ABAS) $(`#aba-${a}`).hidden = a !== aba;
  for (const l of $$('.adm-abas a')) {
    if (l.dataset.aba === aba) {
      l.setAttribute('aria-current', 'page');
      // Tela estreita (abas roláveis de lado): a aba atual nunca fica escondida na borda.
      l.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    } else l.removeAttribute('aria-current');
  }
  moverMarcador();
  ({ saude: saude.abrir, indicadores: indicadoresAba.abrir, cadastro: cadastro.abrir, usuarios: usuariosAba.abrir, balanca: balancaAba.abrir, vozes: vozesAba.abrir, registro: registro.abrir, duvidas: duvidasAba.abrir })[aba]();
}
addEventListener('hashchange', () => irPara(location.hash.slice(1)));
addEventListener('beforeunload', (e) => {
  if (cadastro.temMudancas()) e.preventDefault();
});

// `provisoria`: a senha que acabou de ser digitada no login (para não pedir de novo).
async function iniciar(provisoria = '') {
  // A administração roda numa porta própria: "Abrir o painel" aponta para a porta do painel.
  try {
    const cfg = await (await fetch('/api/config')).json();
    if (cfg.portaPainel) {
      const url = `${location.protocol}//${location.hostname}:${cfg.portaPainel}/`;
      for (const a of $$('a[data-painel]')) a.href = url;
    }
  } catch {}
  const r = await fetch('/api/eu');
  if (r.status === 401) return mostrarLogin();
  eu = await r.json();
  if (eu.trocarSenha) {
    await pedirSenhaNova({ nome: eu.usuario, provisoria });
    return iniciar();
  }
  if (eu.perfil !== 'admin') {
    $('#telaLogin').hidden = true;
    $('#restritoQuem').textContent = eu.login;
    $('#telaRestrita').hidden = false;
    return;
  }
  resumo = await api('/api/admin/resumo');
  $('#telaLogin').hidden = true;
  $('#telaRestrita').hidden = true;
  $('#app').hidden = false;
  $('#servidor').textContent = resumo.versao ? `${resumo.servidor} · v${resumo.versao}` : resumo.servidor;
  $('#ambienteNome').textContent = { teste: 'Teste', producao: 'Produção' }[resumo.ambiente] || '';
  $('#ambiente').classList.toggle('teste', resumo.ambiente === 'teste');
  $('#ambiente').classList.toggle('producao', resumo.ambiente === 'producao');
  $('#usuarioLogado').textContent = eu.nome || eu.login;
  $('#avatar').textContent = (eu.nome || eu.login || '?').trim().charAt(0);
  recolherMenu(menuRecolhido, false); // atualiza as dicas com o ambiente já preenchido
  $('#btnSair').setAttribute('aria-label', `Sair (${eu.login})`);
  $('#btnSair').title = `Sair (${eu.login})`;
  irPara(location.hash.slice(1));
  duvidasAba.contar();
  setInterval(duvidasAba.contar, 2 * 60e3);
}

// ================================================================== SAÚDE
const ORDEM_SITUACAO = { sem_contato: 0, desatualizado: 1, nunca: 2, ok: 3, pdv: 4 };
const qtdTexto = (n) => (n === 1 ? '1 caixa' : `${n} caixas`);

const saude = {
  dados: null,
  filtro: 'problemas',
  loja: '',
  timer: null,
  montado: false,
  abertas: new Set(), // lojas fora do ar com a lista de caixas aberta

  async abrir() {
    if (!saude.montado) saude.montar();
    await saude.carregar();
    clearInterval(saude.timer);
    saude.timer = setInterval(() => abaAtual === 'saude' && !document.hidden && saude.carregar(), 10000);
  },

  montar() {
    saude.montado = true;
    $('#aba-saude').innerHTML = `
      <div class="aba-cab">
        <h2 id="t-saude">Saúde dos agentes</h2>
        <p class="apoio">Atualiza sozinho a cada 10 segundos. <span id="saudeHora"></span></p>
      </div>
      <div class="barra-filtros">
        <div class="segmentos" id="saudeFiltros" role="group" aria-label="Mostrar"></div>
        <select id="saudeMais" class="filtro-mais" aria-label="Mais filtros"></select>
        <label class="campo-inline">Loja <select id="saudeLoja"><option value="">Todas</option></select></label>
      </div>
      <div class="dica-acao" id="saudeDica" hidden></div>
      <div class="tabela-wrap">
        <table class="tabela">
          <thead><tr>
            <th scope="col">Caixa</th><th scope="col">IP</th><th scope="col">Situação</th>
            <th scope="col">Agente</th><th scope="col">Último contato</th><th scope="col">Estação</th><th scope="col">Tela</th>
            <th scope="col"><span class="so-leitor">Ações</span></th>
          </tr></thead>
          <tbody id="saudeLinhas"></tbody>
        </table>
      </div>`;
    $('#saudeFiltros').addEventListener('click', (e) => {
      const b = e.target.closest('[data-filtro]');
      if (!b) return;
      saude.filtro = b.dataset.filtro;
      saude.desenhar();
    });
    $('#saudeLinhas').addEventListener('click', (e) => {
      const g = e.target.closest('[data-grupo]');
      if (g) {
        const l = g.dataset.grupo;
        if (saude.abertas.has(l)) saude.abertas.delete(l);
        else saude.abertas.add(l);
        return saude.desenhar();
      }
      const b = e.target.closest('[data-remover-lista]');
      if (b) return saude.remover(b.dataset.removerLista);
      const a = e.target.closest('[data-atualizar]');
      if (a) return saude.atualizar([a.dataset.atualizar]);
      const i = e.target.closest('[data-instalar]');
      if (i) saude.instalar([i.dataset.instalar]);
    });
    $('#saudeLoja').addEventListener('change', (e) => {
      saude.loja = e.target.value;
      saude.desenhar();
    });
    $('#saudeMais').addEventListener('change', (e) => {
      saude.filtro = e.target.value || 'problemas';
      saude.desenhar();
    });
  },

  async carregar() {
    try {
      saude.dados = await api('/api/admin/saude');
      saude.desenhar();
    } catch (e) {
      if (e.message !== 'Sessão encerrada') $('#saudeHora').textContent = `Não foi possível atualizar: ${e.message}`;
    }
  },

  desenhar() {
    const { caixas } = saude.dados;
    const daLoja = caixas.filter((c) => !saude.loja || String(c.loja) === saude.loja);
    const conta = (f) => daLoja.filter(f).length;
    const comTela = (c) => Boolean(c.telaErro);
    const comFiscal = (c) => Boolean(c.fiscal);
    const semAgente = saude.semAgente;
    const filtros = [
      ['problemas', 'Precisam de atenção', conta((c) => (c.situacao !== 'ok' && c.situacao !== 'pdv') || comTela(c) || comFiscal(c))],
      ['fiscal', 'Notas sem autorização', conta(comFiscal)],
      ['sem_contato', 'Sem contato', conta((c) => c.situacao === 'sem_contato')],
      ['desatualizado', 'Desatualizados', conta((c) => c.situacao === 'desatualizado')],
      ['nunca', 'Nunca conectaram', conta((c) => c.situacao === 'nunca')],
      ['sem_agente', 'Sem agente', conta(semAgente)],
      ['tela', 'Tela com erro', conta(comTela)],
      ['todos', 'Todos', daLoja.length],
    ];
    // Poucos botões à vista (os filtros do dia a dia); os raros vão para "Mais filtros".
    // "Notas sem autorização" vira botão (o primeiro depois de "Precisam de atenção") só quando há alguma.
    const n = Object.fromEntries(filtros.map(([v, , qtd]) => [v, qtd]));
    const principais = ['problemas', ...(n.fiscal ? ['fiscal'] : []), 'sem_contato', 'desatualizado', ...(n.sem_agente ? ['sem_agente'] : []), 'todos'];
    const extras = ['nunca', 'tela', ...(n.fiscal ? [] : ['fiscal']), ...(n.sem_agente ? [] : ['sem_agente'])];
    const rotulo = Object.fromEntries(filtros.map(([v, t]) => [v, t]));
    // Botões criados só quando o conjunto muda; a cada leitura só mudam os números (o foco fica).
    const caixaFiltros = $('#saudeFiltros');
    const chave = principais.join(',');
    if (caixaFiltros.dataset.chave !== chave) {
      caixaFiltros.dataset.chave = chave;
      caixaFiltros.innerHTML = principais.map((v) => `<button data-filtro="${v}" aria-pressed="false">${rotulo[v]} <b></b></button>`).join('');
    }
    for (const v of principais) {
      const b = caixaFiltros.querySelector(`[data-filtro="${v}"]`);
      if (b.lastChild.textContent !== String(n[v])) b.lastChild.textContent = n[v];
      b.setAttribute('aria-pressed', String(v === saude.filtro));
    }
    const mais = $('#saudeMais');
    const opcoesMais = `<option value="">Mais filtros</option>${extras.map((v) => `<option value="${v}">${rotulo[v]} (${n[v]})</option>`).join('')}`;
    if (mais.dataset.html !== opcoesMais) {
      mais.dataset.html = opcoesMais;
      mais.innerHTML = opcoesMais;
    }
    mais.value = extras.includes(saude.filtro) ? saude.filtro : '';
    mais.classList.toggle('ativo', extras.includes(saude.filtro));

    const lojas = [...new Map(caixas.map((c) => [c.loja, c.nomeLoja])).entries()].sort((a, b) => a[0] - b[0]);
    const sel = $('#saudeLoja');
    const opcoes = `<option value="">Todas</option>${lojas.map(([l, n]) => `<option value="${l}">${pad3(l)}${n ? ` · ${esc(n)}` : ''}</option>`).join('')}`;
    if (sel.dataset.html !== opcoes) {
      sel.innerHTML = opcoes;
      sel.dataset.html = opcoes;
    }
    sel.value = saude.loja;

    const passa = {
      problemas: (c) => (c.situacao !== 'ok' && c.situacao !== 'pdv') || comTela(c) || comFiscal(c),
      fiscal: comFiscal,
      sem_contato: (c) => c.situacao === 'sem_contato',
      desatualizado: (c) => c.situacao === 'desatualizado',
      nunca: (c) => c.situacao === 'nunca',
      sem_agente: semAgente,
      tela: comTela,
      todos: () => true,
    }[saude.filtro];
    // Nota fiscal sem autorização vem primeiro: é venda acontecendo sem documento fiscal válido.
    const lista = daLoja
      .filter(passa)
      .sort(
        (a, b) =>
          comFiscal(b) - comFiscal(a) || ORDEM_SITUACAO[a.situacao] - ORDEM_SITUACAO[b.situacao] || a.loja - b.loja || a.pdv - b.pdv,
      );

    $('#saudeHora').textContent = `Última leitura: ${new Date(saude.dados.agora).toLocaleTimeString('pt-BR')}.`;

    // Comando pronto para atualizar os desatualizados que estão na tela.
    // Agente 1.29+: "Atualizar" pelo painel. Os mais antigos (ou sem contato) só pelo script.
    const dica = $('#saudeDica');
    // Caixa ligado (SSH responde) e agente mudo: quase sempre caixa formatado. Reinstalar autoriza a chave de novo.
    const inst = saude.dados.instalador || {};
    const nomes = (cs) => `${cs.slice(0, 8).map((c) => `Loja ${pad3(c.loja)} · PDV ${pad3(c.pdv)}`).join(', ')}${cs.length > 8 ? ` e mais ${cs.length - 8}` : ''}`;
    const qtd = (n, um, varios) => (n === 1 ? um : varios.replace('#', n));
    // Pelo botão: caixa que já teve agente (sem contato) e responde na rede. O caixa só aceita a
    // chave restrita do painel se já foi instalado com ela; senão vira "pelo PC da TI".
    const pelaTelaInst = inst.ok ? lista.filter((c) => c.situacao === 'sem_contato' && c.rede?.ssh && !saude.instalando(c) && c.instalacao?.estado !== 'sem_chave') : [];
    // Pelo PC da TI (instalar-todos.ps1): nunca teve agente (PDV normal, nunca conectou), formatado
    // (o caixa recusou a chave) ou servidor sem o instalador.
    const peloPc = lista.filter(
      (c) =>
        c.rede?.ssh &&
        !saude.instalando(c) &&
        c.instalacao?.estado !== 'ok' &&
        (c.instalacao?.estado === 'sem_chave' ||
          (saude.filtro === 'sem_agente' && (c.situacao === 'pdv' || c.situacao === 'nunca')) ||
          (!inst.ok && c.situacao === 'sem_contato')),
    );
    const cmdReinstalar = `powershell -ExecutionPolicy Bypass -File agent\\linux\\instalar-todos.ps1 -Ips ${[...new Set(peloPc.map((c) => c.ip))].join(',')} -AutorizarChave`;
    const paraInstalar = [...pelaTelaInst, ...peloPc];
    const htmlFormatados = `${
      pelaTelaInst.length
        ? `<p><b>${qtd(pelaTelaInst.length, 'Um caixa está ligado', '# caixas estão ligados')} na rede, mas o agente não responde</b> (${esc(nomes(pelaTelaInst))}).</p>
           <p>O painel reinstala o agente sozinho, sem parar o AcruxPDV (só pacote assinado pela TI).</p>
           <p><button class="primario" data-instalar-todos>Instalar agente ${qtd(pelaTelaInst.length, 'neste caixa', 'nos # caixas')}</button></p>`
        : ''
    }${
      peloPc.length
        ? `<p><b>${qtd(peloPc.length, 'Um caixa ligado precisa', '# caixas ligados precisam')} da instalação pelo PC da TI</b> (${esc(nomes(peloPc))}): ${
            inst.ok ? 'caixa sem agente, formatado ou instalado antes da instalação pelo painel' : `o botão não está disponível neste servidor (${esc(String(inst.motivo || '').replace(/\.$/, ''))})`
          }. Rode na pasta do projeto (pede a senha do root se o caixa foi formatado); depois disso o botão do painel passa a funcionar nele:</p>
           <div class="comando"><code>${esc(cmdReinstalar)}</code><button data-copiar-reinstalar>Copiar</button></div>`
        : ''
    }`;
    const desat = lista.filter((c) => c.situacao === 'desatualizado' && !saude.atualizando(c));
    const pelaTela = desat.filter((c) => !c.semAtualizar);
    const peloScript = desat.filter((c) => c.semAtualizar);
    const comDesat = desat.length && (saude.filtro === 'desatualizado' || saude.filtro === 'problemas');
    if (comDesat || paraInstalar.length) {
      const cmd = `powershell -ExecutionPolicy Bypass -File agent\\linux\\instalar-todos.ps1 -Ips ${peloScript.map((c) => c.ip).join(',')}`;
      const chave = `${comDesat ? pelaTela.map((c) => c.id).join(',') : ''}|${comDesat ? cmd : ''}|${cmdReinstalar}|${pelaTelaInst.map((c) => c.id).join(',')}`;
      if (dica.dataset.chave !== chave) {
        dica.dataset.chave = chave;
        dica.innerHTML = !comDesat ? htmlFormatados : `${htmlFormatados}${
          pelaTela.length
            ? `<p>${pelaTela.length === 1 ? 'Este agente se atualiza' : `${pelaTela.length} agentes se atualizam`} pelo painel: cada caixa espera ficar livre, baixa a versão nova e volta sozinho para a anterior se ela não conectar.</p>
              <p><button class="primario" data-atualizar-todos>Atualizar ${pelaTela.length === 1 ? 'este agente' : `os ${pelaTela.length} agentes`}</button></p>`
            : ''
        }${
          peloScript.length
            ? `<p>${peloScript.length === 1 ? 'Este agente' : `Estes ${peloScript.length} agentes`} ainda não ${peloScript.length === 1 ? 'se atualiza' : 'se atualizam'} pelo painel (versão antiga ou sem contato). Rode na pasta do projeto (o caixa continua vendendo):</p>
              <div class="comando"><code>${esc(cmd)}</code><button data-copiar>Copiar</button></div>`
            : ''
        }`;
        const copiarBotao = $('[data-copiar]', dica);
        if (copiarBotao) copiarBotao.onclick = (e) => copiar(cmd, e.target);
        const copiarReinst = $('[data-copiar-reinstalar]', dica);
        if (copiarReinst) copiarReinst.onclick = (e) => copiar(cmdReinstalar, e.target);
        const instTodos = $('[data-instalar-todos]', dica);
        if (instTodos) instTodos.onclick = () => saude.instalar(pelaTelaInst.map((c) => c.id));
        const todos = $('[data-atualizar-todos]', dica);
        if (todos) todos.onclick = () => saude.atualizar(pelaTela.map((c) => c.id));
      }
      dica.hidden = false;
    } else {
      dica.hidden = true;
      dica.dataset.chave = '';
    }

    const vazio = {
      problemas: 'Nenhum caixa precisando de atenção. Todos os agentes estão funcionando e atualizados.',
      todos: 'Nenhum caixa cadastrado ainda. Cadastre em "Lojas e caixas".',
    }[saude.filtro] || 'Nenhum caixa nesta situação.';

    // Loja inteira sem contato (3+ caixas, todos sem contato): vira uma linha de resumo no alto,
    // com o diagnóstico provável, em vez de dezenas de linhas iguais. Abre para ver os caixas.
    const grupos = [];
    const agrupar = saude.filtro === 'problemas' || saude.filtro === 'sem_contato' || saude.filtro === 'todos';
    if (agrupar) {
      // Só os selfs: PDV normal sem agente não diz nada sobre a rede da loja.
      for (const [l, daquela] of Map.groupBy(daLoja.filter((c) => c.cadastrado && c.tipo !== 'pdv'), (c) => c.loja)) {
        // Todos sem contato (os que nunca conectaram também contam: a loja está toda fora).
        if (daquela.length >= 3 && daquela.some((c) => c.situacao === 'sem_contato') && daquela.every((c) => c.situacao === 'sem_contato' || c.situacao === 'nunca')) {
          grupos.push({ loja: l, caixas: daquela });
        }
      }
    }
    const agrupados = new Set(grupos.flatMap((g) => g.caixas.map((c) => c.id)));
    const linhas = [
      ...grupos.flatMap((g) => [saude.linhaGrupo(g), ...(saude.abertas.has(String(g.loja)) ? g.caixas.map(saude.linha) : [])]),
      ...lista.filter((c) => !agrupados.has(c.id)).map(saude.linha),
    ];
    const html = linhas.length ? linhas.join('') : `<tr><td colspan="8" class="vazio-tabela">${vazio}</td></tr>`;
    // Só redesenha a tabela quando algo mudou (a cada 10 s quase sempre é igual).
    const corpo = $('#saudeLinhas');
    if (corpo.dataset.html !== html) {
      const ativo = document.activeElement;
      const voltar = corpo.contains(ativo) ? (ativo.dataset.grupo && `[data-grupo="${ativo.dataset.grupo}"]`) || (ativo.dataset.removerLista && `[data-remover-lista="${ativo.dataset.removerLista}"]`) : null;
      corpo.dataset.html = html;
      corpo.innerHTML = html;
      if (voltar) corpo.querySelector(voltar)?.focus();
    }
  },

  // Uma situação principal por linha: o pior problema do caixa, com os outros embaixo.
  // Assim a TI lê o porquê numa coluna só (não monta a resposta com 3 colunas de cores).
  situacaoPrincipal(c) {
    const problemas = [];
    if (c.fiscal) {
      const hora = new Date(c.fiscal.desde).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
      problemas.push(
        c.fiscal.travado
          ? [
              'sit-critico',
              'Envio de NFC-e travado',
              `desde ${hora} · ${c.fiscal.pendentes} ${c.fiscal.pendentes === 1 ? 'venda' : 'vendas'} sem nota · ${c.fiscal.erros} ${c.fiscal.erros === 1 ? 'erro' : 'erros'} de envio à SEFAZ. Provável corte na conexão (rota/link da loja); o AcruxPDV só volta a enviar sozinho depois de um tempo.`,
            ]
          : ['sit-critico', 'Notas sem autorização', `${c.fiscal.pendentes} ${c.fiscal.pendentes === 1 ? 'nota' : 'notas'} desde ${hora}`],
      );
    }
    if (c.situacao === 'sem_contato' || c.situacao === 'nunca') {
      // Responde na porta 22 mas o agente não fala: parou ou o caixa foi formatado (ver server/rede-caixas.js).
      if (c.rede?.ssh) problemas.push(['sit-critico', 'Agente não responde', 'O caixa está ligado na rede (SSH responde), mas o agente não fala com o painel: parou ou o caixa foi formatado. Veja o quadro acima da tabela.']);
      else if (c.situacao === 'sem_contato') problemas.push(['sit-critico', 'Sem contato', '']);
    }
    if (c.telaErro) problemas.push(['sit-critico', 'Tela com erro', c.telaErro]);
    if (c.situacao === 'desatualizado') problemas.push(['sit-alerta', 'Agente desatualizado', '']);
    if (!c.estacoes.length && c.tipo !== 'pdv') problemas.push(['sit-alerta', 'Fora de estação', 'nenhum fiscal vê este caixa']);
    if (c.situacao === 'nunca' && !c.rede?.ssh) problemas.push(['sit-neutro', 'Nunca conectou', '']);
    if (c.vozes?.estado === 'erro') problemas.push(['sit-alerta', 'Vozes com erro', c.vozes.texto || '']);
    if (c.vozes?.estado === 'sem_ajudante') problemas.push(['sit-alerta', 'Vozes sem o ajudante root', 'reinstale o agente para repor as vozes']);
    if (!problemas.length)
      problemas.push(
        c.situacao === 'pdv'
          ? ['sit-neutro', 'PDV normal', c.rede?.ssh ? 'sem agente, ligado na rede (instale pelo PC da TI)' : c.rede ? 'sem agente (não respondeu na rede)' : 'sem agente (só a tela)']
          : ['sit-ok', 'Funcionando', ''],
      );
    const [[classe, rotulo, det], ...outros] = problemas;
    return `<span class="sit ${classe}">${rotulo}</span>${det ? `<span class="apoio bloco">${esc(det)}</span>` : ''}${
      outros.length ? `<span class="apoio bloco">Também: ${outros.map((o) => o[1].toLowerCase()).join(', ')}</span>` : ''
    }${c.alerta ? `<span class="apoio bloco">Alerta: ${esc(c.alerta)}</span>` : ''}${saude.situacaoInstalacao(c)}`;
  },

  // Sem agente funcionando: PDV normal sem agente, nunca conectou, ou sem contato com o caixa ligado.
  semAgente(c) {
    return c.situacao === 'pdv' || c.situacao === 'nunca' || (c.situacao === 'sem_contato' && Boolean(c.rede?.ssh));
  },

  instalando(c) {
    return ['fila', 'conectando', 'instalando'].includes(c.instalacao?.estado);
  },

  // "Instalar agente" (ver server/instalar-agente.js): andamento ou último resultado.
  situacaoInstalacao(c) {
    const i = c.instalacao;
    if (!i) return '';
    if (saude.instalando(c)) return `<span class="bloco-sit"><span class="sit sit-neutro">Instalando o agente</span></span><span class="apoio bloco">${esc(i.texto)}</span>`;
    if (i.estado === 'ok') return `<span class="apoio bloco">Agente instalado pelo painel ${quando(i.em)} (${esc(i.por)})${c.online ? '' : ': esperando ele conectar'}</span>`;
    const rotulo = i.estado === 'sem_chave' ? 'Instalar pelo PC da TI' : 'Não instalou';
    return `<span class="bloco-sit"><span class="sit sit-alerta">${rotulo}</span></span><span class="apoio bloco">${esc(i.texto)}</span>`;
  },

  linhaGrupo(g) {
    const n = g.caixas.length;
    const semContato = g.caixas.filter((c) => c.situacao === 'sem_contato').length;
    const ultimo = Math.max(...g.caixas.map((c) => c.ultimoContato || 0));
    const aberta = saude.abertas.has(String(g.loja));
    const nome = g.caixas[0].nomeLoja;
    return `<tr class="linha-grupo">
      <th scope="row"><span class="caixa-id">Loja ${pad3(g.loja)}</span>${nome ? `<span class="apoio bloco">${esc(nome)}</span>` : ''}</th>
      <td colspan="6"><span class="sit sit-critico">Loja inteira sem contato</span>
        <span class="apoio bloco" title="${ultimo ? `Último contato: ${dataHora(ultimo)}` : ''}">${semContato} de ${n} caixas sem contato${n > semContato ? ` (${n - semContato} nunca conectaram)` : ''}${ultimo ? `, o último ${quando(ultimo)}` : ''}. Provável queda de rede, energia ou do link da loja (não é problema de cada caixa).</span></td>
      <td class="acoes-linha"><button class="texto" data-grupo="${g.loja}" aria-expanded="${aberta}">${aberta ? 'Esconder caixas' : `Ver os ${n} caixas`}</button></td>
    </tr>`;
  },

  // Pedido de atualização ainda andando (pedido, esperando o caixa ficar livre ou instalando).
  atualizando(c) {
    return ['pedida', 'esperando', 'instalando'].includes(c.atualizacao?.estado);
  },

  situacaoAtualizacao(c) {
    const a = c.atualizacao;
    if (!a) return '';
    if (saude.atualizando(c)) return `<span class="apoio bloco">Atualizando para ${esc(a.para)}: ${esc(a.texto || 'pedido enviado ao caixa')}</span>`;
    if (a.estado === 'ok') return `<span class="apoio bloco">Atualizado pelo painel (${esc(a.de)} → ${esc(a.para)})</span>`;
    const rotulo = a.estado === 'revertido' ? `Voltou para ${esc(a.de)}` : 'Não atualizou';
    return `<span class="sit sit-alerta">${rotulo}</span><span class="apoio bloco">${esc(a.texto || '')}</span>`;
  },

  linha(c) {
    const agente = `${
      !c.versao
        ? '<span class="apoio">sem agente</span>'
        : c.situacao === 'desatualizado'
          ? `${esc(c.versao)} <span class="apoio">→ ${esc(c.versaoAtual)}</span>`
          : esc(c.versao)
    }${saude.situacaoAtualizacao(c)}`;
    const podeAtualizar = c.situacao === 'desatualizado' && !c.semAtualizar && !saude.atualizando(c);
    const podeInstalar =
      saude.dados.instalador?.ok && c.situacao === 'sem_contato' && c.rede?.ssh && !saude.instalando(c) && c.instalacao?.estado !== 'sem_chave';
    return `<tr>
      <th scope="row"><span class="caixa-id">Loja ${pad3(c.loja)} · PDV ${pad3(c.pdv)}</span>${c.nomeLoja ? `<span class="apoio bloco">${esc(c.nomeLoja)}</span>` : ''}</th>
      <td class="mono">${esc(c.ip)}</td>
      <td>${saude.situacaoPrincipal(c)}</td>
      <td>${agente}</td>
      <td title="${c.ultimoContato ? dataHora(c.ultimoContato) : ''}">${c.situacao === 'nunca' ? '—' : c.online ? 'agora' : quando(c.ultimoContato)}</td>
      <td>${c.estacoes.length ? esc(c.estacoes.join(', ')) : '<span class="apoio">nenhuma</span>'}</td>
      <td>${c.telaErro ? '<span class="apoio">com erro</span>' : '<span class="apoio">ok</span>'}</td>
      <td class="acoes-linha">${podeAtualizar ? `<button class="texto" data-atualizar="${c.id}">Atualizar</button>` : ''}${
        podeInstalar ? `<button class="texto" data-instalar="${c.id}">Instalar agente</button>` : ''
      }${
        !c.cadastrado && !c.online ? `<button class="texto perigo-texto" data-remover-lista="${c.id}">Remover da lista</button>` : ''
      }</td>
    </tr>`;
  },

  // "Atualizar" (um caixa ou vários): confirma e pede ao servidor (ver server/atualizacao.js).
  atualizar(ids) {
    const caixas = ids.map((id) => saude.dados.caixas.find((x) => x.id === id)).filter(Boolean);
    if (!caixas.length) return;
    const nome = (c) => `Loja ${pad3(c.loja)} · PDV ${pad3(c.pdv)}`;
    const um = caixas.length === 1;
    const lista = um
      ? ''
      : `<ul class="lista-curta">${caixas
          .slice(0, 12)
          .map((c) => `<li>${nome(c)}: ${esc(c.versao)} → ${esc(c.versaoAtual)}</li>`)
          .join('')}${caixas.length > 12 ? `<li>e mais ${caixas.length - 12}</li>` : ''}</ul>`;
    return dialogo({
      titulo: um ? `Atualizar o agente de ${nome(caixas[0])}?` : `Atualizar o agente de ${caixas.length} caixas?`,
      botao: um ? 'Atualizar' : `Atualizar ${caixas.length} caixas`,
      html: `${um ? `<p>Versão ${esc(caixas[0].versao)} → ${esc(caixas[0].versaoAtual)}.</p>` : lista}
        <p>Cada caixa espera ficar <b>livre</b> (ou fechado), baixa a versão nova deste painel, confere a assinatura e reinicia só o agente. As vendas não param.</p>
        <p class="apoio">Se a versão nova não conectar ao painel em 2 minutos, o caixa volta sozinho para a versão anterior. Tudo fica no Registro de ações.</p>`,
      async confirmar() {
        const { resultado } = await api('/api/admin/atualizar-agentes', { method: 'POST', body: { ids: caixas.map((c) => c.id) } });
        const ok = resultado.filter((r) => r.ok).length;
        const falhas = resultado.filter((r) => !r.ok);
        if (!ok) return falhas[0]?.motivo || 'Nenhum caixa pôde ser atualizado.';
        avisar(
          falhas.length
            ? `Pedido enviado a ${ok} de ${resultado.length} caixas. ${falhas.length} não: ${falhas[0].motivo}`
            : `Pedido enviado a ${ok === 1 ? '1 caixa' : `${ok} caixas`}. Acompanhe na coluna Agente.`,
          falhas.length ? 'erro' : 'ok',
        );
        await saude.carregar();
      },
    });
  },

  // "Instalar agente": o servidor do painel entra no caixa por SSH e instala (server/instalar-agente.js).
  instalar(ids) {
    const caixas = ids.map((id) => saude.dados.caixas.find((x) => x.id === id)).filter(Boolean);
    if (!caixas.length) return;
    const versao = saude.dados.instalador?.versao;
    const nome = (c) => `Loja ${pad3(c.loja)} · PDV ${pad3(c.pdv)}`;
    const um = caixas.length === 1;
    return dialogo({
      titulo: um ? `Instalar o agente${versao ? ` ${versao}` : ''} em ${nome(caixas[0])}?` : `Instalar o agente${versao ? ` ${versao}` : ''} em ${caixas.length} caixas?`,
      botao: um ? 'Instalar' : `Instalar em ${caixas.length} caixas`,
      html: `${um ? `<p>${esc(caixas[0].ip)}${caixas[0].nomeLoja ? ` · ${esc(caixas[0].nomeLoja)}` : ''}</p>` : `<ul class="lista-curta">${caixas
        .slice(0, 12)
        .map((c) => `<li>${nome(c)} (${esc(c.ip)})</li>`)
        .join('')}${caixas.length > 12 ? `<li>e mais ${caixas.length - 12}</li>` : ''}</ul>`}
        <p>O painel entrega ao caixa o pacote do agente assinado pela TI, e o caixa confere a assinatura antes de instalar. O AcruxPDV <b>não</b> é parado: as vendas continuam.</p>
        <label>Sua senha do painel
          <input name="senhaPainel" type="password" autocomplete="current-password" required>
        </label>
        <p class="apoio">Confirma que é você mesmo pedindo. Fica no Registro de ações.</p>`,
      async confirmar(f) {
        const senhaPainel = f.senhaPainel.value;
        if (!senhaPainel) return 'Digite a sua senha do painel.';
        const r = await api('/api/admin/instalar-agente', { method: 'POST', body: { ids: caixas.map((c) => c.id), senhaPainel } });
        f.senhaPainel.value = '';
        avisar(`Instalação pedida em ${qtdTexto(r.pedidos)}. Acompanhe na coluna Situação.`);
        await saude.carregar();
      },
    });
  },

  // Caixa que não está no cadastro e está sem contato (ex.: agente desinstalado): some do painel.
  remover(id) {
    const c = saude.dados.caixas.find((x) => x.id === id);
    return dialogo({
      titulo: `Remover Loja ${pad3(c.loja)} · PDV ${pad3(c.pdv)} da lista?`,
      botao: 'Remover da lista',
      perigo: true,
      html: `<p>Este caixa (${esc(c.ip)}) não está no cadastro e está sem contato. Ele sai do painel e desta lista.</p>
        <p class="apoio">Se o agente dele voltar a mandar dados, ele reaparece sozinho.</p>`,
      async confirmar() {
        await api(`/api/caixas/${encodeURIComponent(id)}`, { method: 'DELETE' });
        avisar('Caixa removido da lista.');
        await saude.carregar();
      },
    });
  },
};

// ================================================================== INDICADORES
// Gráficos simples em HTML/CSS (sem biblioteca): barras de uma cor só por gráfico, com o valor
// na ponta, dica no foco/hover e os números também em tabela. Âmbar = alertas, azul = vendas
// (o mesmo significado do painel, um tom abaixo para o fundo escuro; validados para daltonismo).
const moeda = (v) => (Number(v) || 0).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
const inteiro = (v) => (Number(v) || 0).toLocaleString('pt-BR');
function tempo(s) {
  if (s == null) return '—';
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}min${s % 60 ? ` ${String(s % 60).padStart(2, '0')}s` : ''}`;
  return `${Math.floor(m / 60)}h${String(m % 60).padStart(2, '0')}`;
}
const diaCurto = (d) => `${d.slice(8, 10)}/${d.slice(5, 7)}`;

// Lista (não objeto): chaves numéricas num objeto iriam para a frente de "Hoje".
const PERIODOS = [
  ['hoje', 'Hoje'],
  ['ontem', 'Ontem'],
  ['7', 'Últimos 7 dias'],
  ['30', 'Últimos 30 dias'],
];
function intervalo(chave) {
  const inicioDoDia = (offset) => {
    const d = new Date();
    d.setHours(0, 0, 0, 0);
    d.setDate(d.getDate() - offset);
    return d.getTime();
  };
  if (chave === 'hoje') return { de: inicioDoDia(0), ate: Date.now() };
  if (chave === 'ontem') return { de: inicioDoDia(1), ate: inicioDoDia(0) - 1 };
  return { de: inicioDoDia(Number(chave) - 1), ate: Date.now() };
}

// Partes da aba Indicadores que dá para ligar e desligar em "Mostrar" (lembrado no navegador).
// As de vendas vêm do painel de vendas (vendas-painel.js, data-secao); as outras, dos cartões abaixo.
const SECOES_IND = [
  ['resumo', 'Resumo de vendas'],
  ['ranking', 'Ranking dos caixas'],
  ['tipos', 'PDV normal × Self'],
  ['turnos', 'Turnos'],
  ['operadoras', 'Operadoras'],
  ['dias', 'Vendas por dia'],
  ['contingencia', 'Contingência'],
  ['alertas', 'Alertas'],
  ['lojasCaixas', 'Por loja e por caixa'],
  ['diaadia', 'Dia a dia'],
];
const prefInd = {
  ler(chave, padrao) {
    try {
      const v = localStorage.getItem(`ind.${chave}`);
      return v == null ? padrao : JSON.parse(v);
    } catch {
      return padrao;
    }
  },
  gravar(chave, valor) {
    try { localStorage.setItem(`ind.${chave}`, JSON.stringify(valor)); } catch { /* sem armazenamento: só não lembra */ }
  },
};
// Para a busca: sem acento, min\u00fasculas e sem zero \u00e0 esquerda ("PDV 7" acha "PDV 007").
const sem = (s) => String(s).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/\b0+(\d)/g, '$1').replace(/\s+/g, ' ');

const indicadoresAba = {
  montado: false,
  periodo: 'hoje',
  loja: '',
  tipo: prefInd.ler('tipo', 'todos'),
  escondidas: new Set(prefInd.ler('escondidas', [])),
  limite: prefInd.ler('limite', 10), // 10, 20 ou null (todos)
  busca: '',
  dados: null,
  timer: null,
  todasCaixas: false,

  async abrir() {
    if (!indicadoresAba.montado) indicadoresAba.montar();
    await indicadoresAba.carregar();
    clearInterval(indicadoresAba.timer);
    // "Hoje" muda ao longo do dia: atualiza sozinho a cada minuto enquanto a aba está aberta.
    indicadoresAba.timer = setInterval(() => {
      if (abaAtual === 'indicadores' && !document.hidden && indicadoresAba.periodo === 'hoje') indicadoresAba.carregar();
    }, 60_000);
  },

  montar() {
    indicadoresAba.montado = true;
    $('#aba-indicadores').innerHTML = `
      <div class="aba-cab">
        <h2 id="t-indicadores">Indicadores</h2>
        <p class="apoio" id="indDesde"></p>
      </div>
      <div class="barra-filtros">
        <div class="segmentos" id="indPeriodo" role="group" aria-label="Período">
          ${PERIODOS.map(([k, t]) => `<button data-periodo="${k}" aria-pressed="${k === 'hoje'}">${t}</button>`).join('')}
        </div>
        <div class="segmentos" id="indTipo" role="group" aria-label="Tipo de caixa" hidden>
          <button data-ind-tipo="todos" aria-pressed="${indicadoresAba.tipo === 'todos'}">Todos</button>
          <button data-ind-tipo="self" aria-pressed="${indicadoresAba.tipo === 'self'}">Self-checkout</button>
          <button data-ind-tipo="pdv" aria-pressed="${indicadoresAba.tipo === 'pdv'}">PDV normal</button>
        </div>
        <label class="campo-inline">Loja <select id="indLoja"><option value="">Todas</option></select></label>
      </div>
      <div class="ind-filtros2">
        <div class="ind-mostrar" id="indMostrar" role="group" aria-label="Partes da página que aparecem">
          <span class="ind-rot">Mostrar</span>
          ${SECOES_IND.map(([k, n]) => `<button type="button" class="ind-chip" data-secao-botao="${k}" aria-pressed="${!indicadoresAba.escondidas.has(k)}">${n}</button>`).join('')}
        </div>
        <div class="ind-filtros2-linha">
          <div class="campo-inline"><span aria-hidden="true">Listas</span>
            <div class="segmentos" id="indLimite" role="group" aria-label="Quantos itens nas listas">
              ${[[10, 'Top 10'], [20, 'Top 20'], [null, 'Todos']].map(([n, rot]) => `<button data-limite="${n ?? ''}" aria-pressed="${indicadoresAba.limite === n}">${rot}</button>`).join('')}
            </div>
          </div>
          <label class="campo-inline ind-busca">Buscar <input type="search" id="indBusca" placeholder="PDV 7, loja 19 ou nome da operadora" autocomplete="off"></label>
          <span class="apoio" id="indBuscaInfo" aria-live="polite"></span>
        </div>
      </div>
      <div id="indConteudo" class="ind-conteudo"></div>`;
    $('#indTipo').addEventListener('click', (e) => {
      const b = e.target.closest('[data-ind-tipo]');
      if (!b) return;
      indicadoresAba.tipo = b.dataset.indTipo;
      prefInd.gravar('tipo', indicadoresAba.tipo);
      for (const x of $$('[data-ind-tipo]')) x.setAttribute('aria-pressed', String(x === b));
      indicadoresAba.loja = '';
      $('#indLoja').dataset.html = '';
      indicadoresAba.carregar();
    });
    $('#indPeriodo').addEventListener('click', (e) => {
      const b = e.target.closest('[data-periodo]');
      if (!b) return;
      indicadoresAba.periodo = b.dataset.periodo;
      for (const x of $$('[data-periodo]')) x.setAttribute('aria-pressed', String(x === b));
      indicadoresAba.carregar();
    });
    $('#indLoja').addEventListener('change', (e) => {
      indicadoresAba.loja = e.target.value;
      indicadoresAba.carregar();
    });
    $('#indMostrar').addEventListener('click', (e) => {
      const b = e.target.closest('[data-secao-botao]');
      if (!b) return;
      const k = b.dataset.secaoBotao;
      if (indicadoresAba.escondidas.has(k)) indicadoresAba.escondidas.delete(k);
      else indicadoresAba.escondidas.add(k);
      b.setAttribute('aria-pressed', String(!indicadoresAba.escondidas.has(k)));
      prefInd.gravar('escondidas', [...indicadoresAba.escondidas]);
      indicadoresAba.filtrar();
    });
    $('#indLimite').addEventListener('click', (e) => {
      const b = e.target.closest('[data-limite]');
      if (!b) return;
      indicadoresAba.limite = b.dataset.limite ? Number(b.dataset.limite) : null;
      for (const x of $$('#indLimite [data-limite]')) x.setAttribute('aria-pressed', String(x === b));
      prefInd.gravar('limite', indicadoresAba.limite);
      if (indicadoresAba.dados) indicadoresAba.desenhar();
    });
    let buscaTimer = null;
    $('#indBusca').addEventListener('input', (e) => {
      clearTimeout(buscaTimer);
      buscaTimer = setTimeout(() => {
        indicadoresAba.busca = e.target.value.trim();
        if (indicadoresAba.dados) indicadoresAba.desenhar();
      }, 200);
    });
    $('#indConteudo').addEventListener('click', (e) => {
      if (e.target.closest('[data-recarregar-ind]')) return indicadoresAba.carregar();
      if (e.target.closest('[data-todas-caixas]')) {
        indicadoresAba.todasCaixas = !indicadoresAba.todasCaixas;
        indicadoresAba.desenhar();
      }
    });
    // Dica dos gráficos: no hover e no foco do teclado (o mesmo valor também está na tabela).
    const dica = $('#dicaGrafico');
    const mostrar = (alvo) => {
      const r = alvo.getBoundingClientRect();
      dica.replaceChildren();
      const forte = document.createElement('strong');
      forte.textContent = alvo.dataset.valor;
      const nome = document.createElement('span');
      nome.textContent = alvo.dataset.rotulo;
      dica.append(forte, nome);
      dica.hidden = false;
      const d = dica.getBoundingClientRect();
      dica.style.left = `${Math.min(Math.max(8, r.left + r.width / 2 - d.width / 2), innerWidth - d.width - 8)}px`;
      dica.style.top = `${Math.max(8, r.top - d.height - 8)}px`;
    };
    const esconder = () => (dica.hidden = true);
    $('#indConteudo').addEventListener('pointerover', (e) => {
      const alvo = e.target.closest('[data-valor]');
      if (alvo) mostrar(alvo);
    });
    $('#indConteudo').addEventListener('pointerout', (e) => {
      if (e.target.closest('[data-valor]')) esconder();
    });
    $('#indConteudo').addEventListener('focusin', (e) => {
      const alvo = e.target.closest('[data-valor]');
      if (alvo) mostrar(alvo);
    });
    $('#indConteudo').addEventListener('focusout', esconder);
    // Gráfico por hora: uma parada só no Tab; as setas andam entre as horas.
    $('#indConteudo').addEventListener('keydown', (e) => {
      const atual = e.target.closest('.coluna');
      if (!atual || !['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) return;
      const todas = [...atual.parentElement.querySelectorAll('.coluna')];
      const i = todas.indexOf(atual);
      const alvo = { ArrowLeft: todas[i - 1], ArrowRight: todas[i + 1], Home: todas[0], End: todas.at(-1) }[e.key];
      if (!alvo) return;
      e.preventDefault();
      atual.tabIndex = -1;
      alvo.tabIndex = 0;
      alvo.focus();
    });
    // Ao rolar: se a dica é do item com foco (teclado), acompanha; se era do mouse, some.
    addEventListener(
      'scroll',
      () => {
        if (abaAtual !== 'indicadores' || dica.hidden) return; // nada a fazer nas outras abas
        const focado = document.activeElement?.closest?.('#indConteudo [data-valor]');
        if (focado) mostrar(focado);
        else esconder();
      },
      { passive: true },
    );
  },

  async carregar() {
    const { de, ate } = intervalo(indicadoresAba.periodo);
    const qs = new URLSearchParams({ de, ate, tipo: indicadoresAba.tipo || 'todos', ...(indicadoresAba.loja ? { loja: indicadoresAba.loja } : {}) });
    const conteudo = $('#indConteudo');
    conteudo.classList.add('carregando'); // mantém o desenho anterior esmaecido, sem pular
    // Vendas (o mesmo dashboard do Gerente), no mesmo tipo de caixa escolhido acima.
    const qsVendas = new URLSearchParams({ de, ate, tipo: indicadoresAba.tipo || 'todos', periodo: indicadoresAba.periodo, ...(indicadoresAba.loja ? { loja: indicadoresAba.loja } : {}) });
    try {
      const [novos, vendas] = await Promise.all([
        api(`/api/admin/indicadores?${qs}`),
        api(`/api/admin/vendas?${qsVendas}`).catch((e) => ({ erro: e.message })),
      ]);
      if (vendas) delete vendas.atualizadoEm; // muda a cada minuto: não força redesenho
      novos.vendasPainel = vendas;
      // Atualização automática sem mudança nos números: não redesenha (foco e dica ficam).
      $('#indTipo').hidden = !novos.temPdvNormal;
      const assinatura = JSON.stringify({ ...novos, periodo: indicadoresAba.periodo, loja: indicadoresAba.loja });
      const mudou = assinatura !== indicadoresAba.assinatura || !$('#indConteudo').children.length;
      indicadoresAba.dados = novos;
      indicadoresAba.assinatura = assinatura;
      if (mudou) indicadoresAba.desenhar();
    } catch (e) {
      if (e.message !== 'Sessão encerrada') {
        indicadoresAba.assinatura = null;
        conteudo.innerHTML = `<div class="vazio-tabela"><p>Não foi possível calcular os indicadores: ${esc(e.message)}</p><button data-recarregar-ind>Tentar de novo</button></div>`;
      }
    } finally {
      conteudo.classList.remove('carregando');
    }
  },

  desenhar() {
    const d = indicadoresAba.dados;
    const a = d.alertas;
    const umDia = indicadoresAba.periodo === 'hoje' || indicadoresAba.periodo === 'ontem';

    // Lojas no filtro (do cadastro, via resultado "Todas").
    const sel = $('#indLoja');
    if (!indicadoresAba.loja) {
      const ops = `<option value="">Todas</option>${d.porLoja.map((l) => `<option value="${l.loja}">${pad3(l.loja)}${l.nome ? ` · ${esc(l.nome)}` : ''}</option>`).join('')}`;
      if (sel.dataset.html !== ops) {
        sel.innerHTML = ops;
        sel.dataset.html = ops;
      }
    }
    sel.value = indicadoresAba.loja;

    const desde = [];
    if (d.desde.alertas) desde.push(`alertas registrados desde ${dataHora(d.desde.alertas).slice(0, 17)}`);
    if (d.desde.vendas) desde.push(`vendas guardadas desde ${diaCurto(d.desde.vendas)}`);
    $('#indDesde').textContent = desde.length
      ? `Os números cobrem só o que o painel registrou: ${desde.join(' e ')}. Caixas de teste ficam de fora.`
      : 'Ainda não há registros.';

    // ---- números principais
    const blocos = [
      { rotulo: 'Alertas', valor: inteiro(a.total), sub: a.total ? `${a.percentRapidos ?? 0}% sumiram em menos de 15s` : 'nenhum no período' },
      { rotulo: 'Espera do cliente (mediana)', valor: tempo(a.espera.mediana), sub: 'metade dos alertas resolvida até aqui' },
      { rotulo: '9 em cada 10 resolvidos em até', valor: tempo(a.espera.p90), sub: a.espera.maxima != null ? `maior espera: ${tempo(a.espera.maxima)}` : '' },
      {
        rotulo: 'Atendidos pelo painel',
        valor: a.total ? `${a.percentPeloPainel}%` : '—',
        sub:
          a.ateAtenderMediana != null
            ? `clicaram Atender em ${tempo(a.ateAtenderMediana)} (mediana)`
            : a.total
              ? 'ninguém usou Atender ou Liberar no painel; os alertas foram resolvidos no próprio caixa'
              : 'Atender ou Liberar no painel',
      },
      { rotulo: 'Vendas', valor: inteiro(d.vendas.total), sub: moeda(d.vendas.valor) },
      { rotulo: 'Ticket médio', valor: d.vendas.ticketMedio != null ? moeda(d.vendas.ticketMedio) : '—', sub: 'caixas que informam o valor' },
    ];
    const ct = d.contingencia;
    const porcento = (p) => (p == null ? '—' : `${p.toLocaleString('pt-BR')}%`);
    // Acima deste % das vendas em contingência, o caixa (ou a loja) merece verificação na hora.
    const LIMITE_CONTINGENCIA = 20;
    const acimaDoLimite = ct ? d.porCaixa.filter((c) => (c.percentContingencia || 0) >= LIMITE_CONTINGENCIA) : [];
    if (ct) {
      blocos.push({
        rotulo: 'Notas em contingência',
        valor: inteiro(ct.total),
        sub: !ct.total
          ? 'todas autorizadas no caixa'
          : `${porcento(ct.percent)} das vendas · ${moeda(ct.valor)}${acimaDoLimite.length ? ` · <span class="sit sit-critico">${acimaDoLimite.length} ${acimaDoLimite.length === 1 ? 'caixa' : 'caixas'} acima de ${LIMITE_CONTINGENCIA}%</span>` : ''}`,
      });
    }
    const htmlNumeros = `<div class="ind-numeros" data-secao="alertas">${blocos
      .map((b) => `<div class="ind-numero"><span class="ind-rotulo">${b.rotulo}</span><span class="ind-valor">${b.valor}</span><span class="ind-sub">${b.sub}</span></div>`)
      .join('')}</div>`;

    // ---- alertas por hora (colunas)
    const horas = a.porHora;
    const comDado = horas.filter((h) => h.n > 0).map((h) => h.hora);
    const hIni = comDado.length ? Math.min(6, ...comDado) : 6;
    const hFim = comDado.length ? Math.max(22, ...comDado) : 22;
    const faixa = horas.filter((h) => h.hora >= hIni && h.hora <= hFim);
    const maxHora = Math.max(1, ...faixa.map((h) => h.n));
    const topoEixo = escalaBonita(Math.max(2, maxHora)); // mínimo 2: o meio do eixo é inteiro
    const pico = faixa.reduce((m, h) => (h.n > m.n ? h : m), { n: -1 });
    const htmlHoras = `
      <section class="ind-cartao ind-largo" data-secao="alertas">
        <h3>Alertas por hora do dia</h3>
        <p class="ind-legenda">${a.total ? `Pico às ${String(pico.hora).padStart(2, '0')}h, com ${pico.n} ${pico.n === 1 ? 'alerta' : 'alertas'}${umDia ? '' : ' somando os dias do período'}.` : 'Sem alertas no período.'}</p>
        <div class="colunas" style="--max:${topoEixo}">
          <div class="colunas-eixo" aria-hidden="true">${[topoEixo, topoEixo / 2, 0].map((v) => `<span>${inteiro(v)}</span>`).join('')}</div>
          <div class="colunas-area" role="group" aria-label="Alertas por hora; use as setas para andar entre as horas">
            ${faixa
              .map(
                (h, i) => `<div class="coluna" tabindex="${i === 0 ? 0 : -1}" data-valor="${h.n} ${h.n === 1 ? 'alerta' : 'alertas'}" data-rotulo="${String(h.hora).padStart(2, '0')}h às ${String(h.hora).padStart(2, '0')}h59"
                  aria-label="${String(h.hora).padStart(2, '0')} horas: ${h.n} alertas">
                  <div class="coluna-barra ambar" style="height:${(h.n / topoEixo) * 100}%"></div>
                  ${h.hora === pico.hora && h.n ? `<span class="coluna-pico" style="bottom:${(h.n / topoEixo) * 100}%">${h.n}</span>` : ''}
                  <span class="coluna-rotulo">${String(h.hora).padStart(2, '0')}</span>
                </div>`,
              )
              .join('')}
          </div>
        </div>
      </section>`;

    // ---- alertas por tipo (tabela com barras)
    const maxTipo = Math.max(1, ...a.porTipo.map((t) => t.n));
    const htmlTipos = `
      <section class="ind-cartao" data-secao="alertas">
        <h3>Alertas por motivo</h3>
        <p class="ind-legenda">Quantos e quanto o cliente esperou até resolver. "Self chamou o fiscal" só aparece quando o aviso do Acrux ao monitor do fiscal falha; onde o monitor do Acrux recebe normalmente, esse número fica abaixo do real. Compare lojas por esse motivo com cuidado.</p>
        ${
          a.porTipo.length
            ? `<table class="tab-barras"><thead><tr><th scope="col">Motivo</th><th scope="col"><span class="so-leitor">Proporção</span></th><th scope="col" class="num">Alertas</th><th scope="col" class="num">Espera (mediana)</th><th scope="col" class="num">9 em 10 até</th></tr></thead><tbody>
              ${a.porTipo
                .map(
                  (t) => `<tr><th scope="row">${esc(t.rotulo)}</th>
                  <td class="barra-celula"><div class="barra ambar" style="width:${(t.n / maxTipo) * 100}%"></div></td>
                  <td class="num">${inteiro(t.n)}</td><td class="num">${tempo(t.mediana)}</td><td class="num">${tempo(t.p90)}</td></tr>`,
                )
                .join('')}</tbody></table>`
            : '<p class="vazio-tabela">Sem alertas no período.</p>'
        }
      </section>`;

    // ---- por loja
    const htmlLojas = `
      <section class="ind-cartao" data-secao="lojasCaixas">
        <h3>Por loja</h3>
        <p class="ind-legenda">Alertas para cada 100 vendas ajuda a comparar lojas de movimento diferente.</p>
        ${
          d.porLoja.length
            ? `<table class="tab-barras"><thead><tr><th scope="col">Loja</th><th scope="col" class="num">Alertas</th><th scope="col" class="num">Espera</th><th scope="col" class="num">Vendas</th><th scope="col" class="num">Faturamento</th><th scope="col" class="num">Alertas / 100 vendas</th></tr></thead><tbody>
              ${d.porLoja
                .map(
                  (l) => `<tr><th scope="row">${pad3(l.loja)}${l.nome ? ` · ${esc(l.nome)}` : ''}</th>
                  <td class="num">${inteiro(l.alertas)}</td><td class="num">${tempo(l.esperaMediana)}</td>
                  <td class="num">${inteiro(l.vendas)}</td><td class="num">${l.total ? moeda(l.total) : '—'}</td>
                  <td class="num">${l.vendas ? (Math.round((l.alertas / l.vendas) * 1000) / 10).toLocaleString('pt-BR') : '—'}</td></tr>`,
                )
                .join('')}</tbody></table>`
            : '<p class="vazio-tabela">Sem dados no período.</p>'
        }
      </section>`;

    // ---- vendas e alertas por caixa
    const caixas = [...d.porCaixa].sort((x, y) => y.vendas - x.vendas || y.alertas - x.alertas);
    // Com busca, mostra todos (a busca esconde o que não bate); senão, o limite de "Listas".
    const limiteAba = indicadoresAba.busca ? null : indicadoresAba.limite;
    const corte = limiteAba || 12;
    const mostrar = indicadoresAba.todasCaixas || !limiteAba ? caixas : caixas.slice(0, corte);
    const maxVendas = Math.max(1, ...caixas.map((c) => c.vendas));
    const htmlCaixas = `
      <section class="ind-cartao ind-largo" data-secao="lojasCaixas">
        <h3>Vendas e alertas por caixa</h3>
        <p class="ind-legenda">Ordenado por vendas. Caixa com muitos alertas para poucas vendas merece uma olhada (balança, leitor, impressora).</p>
        ${
          caixas.length
            ? `<table class="tab-barras"><thead><tr><th scope="col">Caixa</th><th scope="col"><span class="so-leitor">Proporção de vendas</span></th><th scope="col" class="num">Vendas</th><th scope="col" class="num">Faturamento</th><th scope="col" class="num">Alertas</th><th scope="col" class="num">Espera</th><th scope="col" class="num">Alertas / 100 vendas</th></tr></thead><tbody>
              ${mostrar
                .map(
                  (c) => `<tr><th scope="row"><span class="caixa-id">Loja ${pad3(c.loja)} · PDV ${pad3(c.pdv)}</span></th>
                  <td class="barra-celula"><div class="barra azul" style="width:${(c.vendas / maxVendas) * 100}%"></div></td>
                  <td class="num">${inteiro(c.vendas)}</td><td class="num">${c.semValor ? '<span class="apoio" title="Este caixa não informa o valor das vendas">sem valor</span>' : c.total ? moeda(c.total) : '—'}</td>
                  <td class="num">${inteiro(c.alertas)}</td><td class="num">${tempo(c.esperaMediana)}</td>
                  <td class="num">${c.alertasPor100Vendas != null ? c.alertasPor100Vendas.toLocaleString('pt-BR') : '—'}</td></tr>`,
                )
                .join('')}</tbody></table>
              ${limiteAba && caixas.length > corte ? `<div class="mais-registro"><button data-todas-caixas>${indicadoresAba.todasCaixas ? `Mostrar só os ${corte} primeiros` : `Mostrar todos os ${caixas.length} caixas`}</button></div>` : ''}`
            : '<p class="vazio-tabela">Sem dados no período.</p>'
        }
      </section>`;

    // ---- por dia (períodos de vários dias)
    const colCont = Boolean(ct);
    const htmlDias =
      !umDia && d.porDia.length
        ? `<section class="ind-cartao" data-secao="diaadia">
            <h3>Dia a dia</h3>
            <p class="ind-legenda">Dias sem registro (painel desligado) não aparecem.${colCont ? ' Vendas e faturamento incluem as notas em contingência (não autorizadas no caixa).' : ''}</p>
            <table class="tab-barras"><thead><tr><th scope="col">Dia</th><th scope="col" class="num">Alertas</th><th scope="col" class="num">Vendas</th><th scope="col" class="num">Faturamento</th>${colCont ? '<th scope="col" class="num">Contingência</th>' : ''}</tr></thead><tbody>
            ${d.porDia
              .map(
                (x) => `<tr><th scope="row">${diaCurto(x.dia)}</th><td class="num">${inteiro(x.alertas)}</td><td class="num">${inteiro(x.vendas)}</td><td class="num">${x.total ? moeda(x.total) : '—'}</td>${
                  colCont ? `<td class="num">${x.contingencia == null ? '—' : `${inteiro(x.contingencia)}${x.contingencia ? ` <span class="apoio">(${porcento(x.percentContingencia)})</span>` : ''}`}</td>` : ''
                }</tr>`,
              )
              .join('')}
            </tbody></table>
          </section>`
        : '';

    // ---- notas em contingência (não autorizadas no caixa)
    let htmlCont = '';
    if (ct) {
      const lojasC = d.porLoja.filter((l) => l.contingencia > 0).sort((x, y) => y.percentContingencia - x.percentContingencia);
      const caixasC = d.porCaixa.filter((c) => c.contingencia > 0).sort((x, y) => y.percentContingencia - x.percentContingencia || y.contingencia - x.contingencia);
      const maxPct = Math.max(1, ...caixasC.map((c) => c.percentContingencia || 0), ...lojasC.map((l) => l.percentContingencia || 0));
      // Mesmo desenho do painel de vendas (ranking com posição, barra e valor). Barra cinza;
      // vermelha só acima do limite (aí a linha também diz "verificar").
      const linhaPct = (rotulo, x, pos) => {
        const alto = (x.percentContingencia || 0) >= LIMITE_CONTINGENCIA;
        const notas = `${inteiro(x.contingencia)} ${x.contingencia === 1 ? 'nota' : 'notas'} · ${moeda(x.valorContingencia)}`;
        return `<li class="vd-linha cont-linha${alto ? ' alta' : ''}" title="${esc(`${rotulo.replace(/<[^>]*>/g, '')} · ${porcento(x.percentContingencia)} das vendas · ${notas}`)}">
          <span class="pos">${pos}º</span>
          <span class="nome"><strong>${rotulo}</strong><span>${notas}</span></span>
          <span class="vd-barra" aria-hidden="true"><i class="${alto ? 'critica' : 'neutra'}" style="--p:${Math.max(2, ((x.percentContingencia || 0) / maxPct) * 100).toFixed(1)}%"></i></span>
          <span class="valor"><strong>${porcento(x.percentContingencia)}</strong><span>${alto ? '<span class="sit sit-critico">verificar</span>' : 'das vendas'}</span></span>
        </li>`;
      };
      const parcial = ct.caixasInformando < d.porCaixa.filter((c) => c.vendas > 0).length;
      const piores = acimaDoLimite.sort((x, y) => y.percentContingencia - x.percentContingencia).slice(0, 3);
      htmlCont = `
        <section class="ind-cartao ind-largo cont-cartao" data-secao="contingencia">
          <h3>Notas em contingência</h3>
          <p class="ind-legenda">Vendas concluídas cuja NFC-e não foi autorizada no caixa. Já estão somadas em "Vendas" e no faturamento.</p>
          <details class="saiba-mais">
            <summary>Saiba mais</summary>
            <p>São notas sem número e sem retorno da SEFAZ. O % é a parte das vendas (autorizadas + contingência) dos mesmos caixas e dias que ficou em contingência. É diferente do aviso "notas sem autorização" do painel e da Saúde, que mostra só as notas paradas agora, com erro de envio.${
              parcial ? ' Alguns caixas ainda usam o agente antigo e não informam contingência.' : ''
            }${ct.desde ? ` Dados desde ${diaCurto(ct.desde)}.` : ''}</p>
          </details>
          ${
            piores.length
              ? `<p class="cont-atencao"><span class="sit sit-critico">Acima de ${LIMITE_CONTINGENCIA}% das vendas:</span> ${piores
                  .map((c) => `Loja ${pad3(c.loja)} · PDV ${pad3(c.pdv)} (${porcento(c.percentContingencia)})`)
                  .join(', ')}${acimaDoLimite.length > piores.length ? ` e mais ${acimaDoLimite.length - piores.length}` : ''}. Confira no caixa o certificado digital, a conexão com a SEFAZ e o log <code>nfe</code> do AcruxPDV.</p>`
              : ''
          }
          <div class="vd-kpis cont-kpis">
            <div class="vd-kpi${ct.caixas && acimaDoLimite.length ? ' cont-kpi-alerta' : ''}"><span class="rot">Notas em contingência</span><b>${inteiro(ct.total)}</b><span class="sub">já somadas nas vendas e no faturamento</span></div>
            <div class="vd-kpi"><span class="rot">Valor dessas notas</span><b>${moeda(ct.valor)}</b><span class="sub">soma das notas não autorizadas</span></div>
            <div class="vd-kpi"><span class="rot">Das vendas</span><b>${porcento(ct.percent)}</b><span class="sub">${parcial ? 'dos caixas que informam' : 'do período'}</span></div>
            <div class="vd-kpi"><span class="rot">Caixas afetados</span><b>${inteiro(ct.caixas)} de ${inteiro(ct.caixasInformando)}</b><span class="sub">${acimaDoLimite.length ? `${acimaDoLimite.length} acima de ${LIMITE_CONTINGENCIA}%` : `nenhum acima de ${LIMITE_CONTINGENCIA}%`}</span></div>
          </div>
          ${
            caixasC.length
              ? `<div class="vd-ops-duas cont-colunas">
                  ${indicadoresAba.loja ? '' : `<div class="vd-ops-col"><h3>Por loja</h3><ol class="vd-lista">${lojasC.map((l, i) => linhaPct(`Loja ${pad3(l.loja)}${l.nome ? ` · ${esc(l.nome)}` : ''}`, l, i + 1)).join('')}</ol></div>`}
                  <div class="vd-ops-col"${indicadoresAba.loja ? ' style="grid-column:1/-1"' : ''}><h3>Por caixa</h3><ol class="vd-lista">${(limiteAba ? caixasC.slice(0, limiteAba) : caixasC)
                    .map((c, i) => linhaPct(`Loja ${pad3(c.loja)} · PDV ${pad3(c.pdv)}`, c, i + 1))
                    .join('')}${limiteAba && caixasC.length > limiteAba ? `<li class="vd-vazio vd-resto">e mais ${inteiro(caixasC.length - limiteAba)} (escolha "Todos" em Listas para ver)</li>` : ''}</ol></div>
                </div>`
              : '<p class="vazio-tabela">Nenhuma nota em contingência no período: tudo autorizado no caixa.</p>'
          }
        </section>`;
    }

    // Vendas primeiro (o que mais se olha); depois contingência (risco fiscal) e os alertas.
    $('#indConteudo').innerHTML = `
      <section class="ind-vendas" aria-labelledby="t-ind-vendas">
        <div class="ind-vendas-cab">
          <h3 id="t-ind-vendas">Vendas</h3>
          <p class="apoio">O mesmo painel que o Gerente vê em "Vendas da loja"${indicadoresAba.loja ? '' : ', aqui com todas as lojas juntas (escolha uma loja acima para ver só ela)'}.</p>
        </div>
        <div id="indVendasPainel"></div>
      </section>
      <div class="ind-grade">${htmlCont}</div>
      <h3 class="ind-separador" data-secao-titulo>Alertas</h3>
      ${htmlNumeros}<div class="ind-grade">${htmlHoras}${htmlTipos}${htmlLojas}${htmlDias}${htmlCaixas}</div>`;
    const v = d.vendasPainel;
    if (v && !v.erro && window.VendasPainel) {
      let medida = 'valor';
      try { medida = localStorage.getItem('vendas.medida') || 'valor'; } catch { /* sem armazenamento */ }
      window.VendasPainel.criar($('#indVendasPainel'), {
        medida,
        limite: indicadoresAba.busca ? null : indicadoresAba.limite,
        aoTrocarMedida: (m) => { try { localStorage.setItem('vendas.medida', m); } catch { /* sem armazenamento */ } },
      }).desenhar(v);
    } else {
      $('#indVendasPainel').innerHTML = `<div class="vazio-tabela"><p>Não foi possível carregar as vendas${v?.erro ? `: ${esc(v.erro)}` : ''}.</p></div>`;
    }
    indicadoresAba.filtrar();
  },

  // Esconde as partes desligadas em "Mostrar" e, com busca, as linhas que não batem.
  filtrar() {
    const raiz = $('#indConteudo');
    if (!raiz) return;
    for (const el of raiz.querySelectorAll('[data-secao]')) {
      if (indicadoresAba.escondidas.has(el.dataset.secao)) el.dataset.escondida = '';
      else delete el.dataset.escondida;
    }
    // "Alertas" (título) some junto quando nenhuma parte de alertas aparece.
    const algumAlerta = ['alertas', 'lojasCaixas', 'diaadia'].some((k) => !indicadoresAba.escondidas.has(k));
    raiz.querySelector('[data-secao-titulo]')?.toggleAttribute('hidden', !algumAlerta);
    const termo = sem(indicadoresAba.busca);
    let achados = 0;
    for (const linha of raiz.querySelectorAll('li.vd-linha, li.vd-turno, .tab-barras tbody tr')) {
      const bate = !termo || sem(`${linha.title} ${linha.textContent}`).replace(/\s+/g, ' ').includes(termo);
      linha.hidden = !bate;
      if (bate && termo) achados++;
    }
    $('#indBuscaInfo').textContent = termo ? (achados ? `${achados} ${achados === 1 ? 'linha encontrada' : 'linhas encontradas'}` : 'nada encontrado') : '';
  },
};

/** Topo "redondo" para o eixo (1, 2, 5, 10, 20, 25, 50...). */
function escalaBonita(max) {
  const passos = [1, 2, 4, 5, 10];
  const ordem = 10 ** Math.floor(Math.log10(Math.max(1, max)));
  for (const p of passos) if (p * ordem >= max) return p * ordem;
  return 10 * ordem;
}

// Tipo do caixa: self-checkout (padrão) ou PDV normal (com operador, sem agente).
const TIPOS_CAIXA = [
  ['self', 'Self-checkout'],
  ['pdv', 'PDV normal'],
];
const opcoesTipoCaixa = (atual) => TIPOS_CAIXA.map(([v, t]) => `<option value="${v}"${v === atual ? ' selected' : ''}>${t}</option>`).join('');

// ================================================================== CADASTRO
const copia = (x) => JSON.parse(JSON.stringify(x));
const chaveCaixa = (c) => `${c.loja}-${c.pdv}`;

const cadastro = {
  original: null,
  rascunho: null,
  lojaSel: null, // código da loja selecionada (null = todas)
  tipoSel: 'todos', // 'todos' | 'self' | 'pdv'
  abertas: new Set(), // lojas abertas na lista "Todas as lojas" (começam fechadas)
  montado: false,

  temMudancas() {
    return Boolean(cadastro.original) && JSON.stringify(cadastro.normal(cadastro.original)) !== JSON.stringify(cadastro.normal(cadastro.rascunho));
  },
  normal(d) {
    return {
      semEstacao: d.semEstacao,
      lojas: [...d.lojas].sort((a, b) => a.codigo - b.codigo),
      caixas: [...d.caixas].map((c) => ({ ...c, portaVnc: c.portaVnc || null })).sort((a, b) => a.loja - b.loja || a.pdv - b.pdv),
      estacoes: d.estacoes.map((e) => ({ ...e, computadores: [...e.computadores], caixas: [...e.caixas].sort() })),
    };
  },

  async abrir() {
    if (!cadastro.montado) cadastro.montar();
    if (!cadastro.original || !cadastro.temMudancas()) await cadastro.carregar();
    cadastro.desenhar();
  },

  async carregar() {
    const d = await api('/api/admin/cadastro');
    cadastro.original = d;
    cadastro.rascunho = copia(d);
    if (cadastro.lojaSel != null && !d.lojas.some((l) => l.codigo === cadastro.lojaSel)) cadastro.lojaSel = null;
  },

  montar() {
    cadastro.montado = true;
    $('#aba-cadastro').innerHTML = `
      <div class="aba-cab">
        <h2 id="t-cadastro">Lojas e caixas</h2>
        <p class="apoio">As mudanças ficam pendentes até você clicar em "Revisar e salvar". Cada gravação guarda uma cópia da versão anterior em <code>data\\estacoes-anteriores</code>.</p>
      </div>
      <div class="cadastro">
        <aside class="lojas adm-bloco" aria-label="Lojas">
          <div class="bloco-cab"><h3><svg class="ico" aria-hidden="true"><use href="#i-loja"/></svg>Lojas</h3><button id="btnNovaLoja">Nova loja</button></div>
          <ul id="listaLojas" class="lista-lojas"></ul>
        </aside>
        <div class="cadastro-detalhe">
          <div class="bloco adm-bloco">
            <div class="bloco-cab">
              <h3><svg class="ico" aria-hidden="true"><use href="#i-cadastro"/></svg><span id="tituloCaixas">Caixas</span></h3>
              <div class="linha-botoes">
                <div class="segmentos" id="tipoCaixas" role="group" aria-label="Tipo de caixa">
                  <button data-tipo="todos" aria-pressed="true">Todos</button><button data-tipo="self" aria-pressed="false">Self</button><button data-tipo="pdv" aria-pressed="false">PDV normal</button>
                </div>
                <input type="search" id="buscaCaixas" class="busca" placeholder="Buscar PDV, IP, estação ou tipo" aria-label="Buscar caixa por PDV, IP, estação ou tipo (self, pdv normal)">
                <button id="btnVariosCaixas">Adicionar vários</button><button id="btnNovoCaixa">Novo caixa</button>
              </div>
            </div>
            <div class="tabela-wrap"><table class="tabela tabela-caixas">
              <thead><tr><th scope="col">Caixa</th><th scope="col">Tipo</th><th scope="col">IP</th><th scope="col">Porta VNC</th><th scope="col">Estação</th><th scope="col"><span class="so-leitor">Ações</span></th></tr></thead>
              <tbody id="linhasCaixas"></tbody>
            </table></div>
          </div>
          <div class="bloco adm-bloco">
            <div class="bloco-cab">
              <h3><svg class="ico" aria-hidden="true"><use href="#i-painel"/></svg>Estações <span class="apoio">(computadores dos fiscais e os caixas que cada um vê)</span></h3>
              <button id="btnNovaEstacao">Nova estação</button>
            </div>
            <div id="listaEstacoes" class="lista-estacoes"></div>
          </div>
        </div>
      </div>`;
    $('#btnNovaLoja').onclick = () => cadastro.editarLoja(null);
    $('#btnNovoCaixa').onclick = () => cadastro.editarCaixa(null);
    $('#btnVariosCaixas').onclick = () => cadastro.variosCaixas();
    $('#btnNovaEstacao').onclick = () => cadastro.editarEstacao(null);
    $('#listaLojas').addEventListener('click', (e) => {
      const b = e.target.closest('[data-loja]');
      if (b) {
        cadastro.lojaSel = b.dataset.loja === '' ? null : Number(b.dataset.loja);
        cadastro.desenhar();
        return;
      }
      const ed = e.target.closest('[data-editar-loja]');
      if (ed) cadastro.editarLoja(Number(ed.dataset.editarLoja));
    });
    $('#tipoCaixas').addEventListener('click', (e) => {
      const b = e.target.closest('[data-tipo]');
      if (!b) return;
      cadastro.tipoSel = b.dataset.tipo;
      cadastro.desenhar();
    });
    $('#linhasCaixas').addEventListener('click', (e) => {
      const g = e.target.closest('[data-abrir-loja]');
      if (g) {
        const cod = Number(g.dataset.abrirLoja);
        if (cadastro.abertas.has(cod)) cadastro.abertas.delete(cod);
        else cadastro.abertas.add(cod);
        cadastro.desenhar();
        return;
      }
      const ed = e.target.closest('[data-editar-caixa]');
      if (ed) cadastro.editarCaixa(ed.dataset.editarCaixa);
      const rm = e.target.closest('[data-remover-caixa]');
      if (rm) cadastro.removerCaixa(rm.dataset.removerCaixa);
    });
    $('#listaEstacoes').addEventListener('click', (e) => {
      const ed = e.target.closest('[data-editar-estacao]');
      if (ed) cadastro.editarEstacao(Number(ed.dataset.editarEstacao));
      const rm = e.target.closest('[data-remover-estacao]');
      if (rm) cadastro.removerEstacao(Number(rm.dataset.removerEstacao));
    });
    $('#btnDescartar').onclick = () =>
      dialogo({
        titulo: 'Descartar as alterações?',
        botao: 'Descartar',
        perigo: true,
        html: '<p>Todas as alterações de "Lojas e caixas" que ainda não foram salvas serão desfeitas.</p>',
        async confirmar() {
          cadastro.rascunho = copia(cadastro.original);
          cadastro.desenhar();
        },
      });
    $('#buscaCaixas').addEventListener('input', (e) => {
      cadastro.busca = e.target.value.trim().toLowerCase();
      cadastro.desenhar();
    });
    $('#btnRevisar').onclick = () => cadastro.revisar();
  },

  nomeLoja(codigo) {
    return cadastro.rascunho.lojas.find((l) => l.codigo === codigo)?.nome || '';
  },
  estacoesDoCaixa(ip) {
    return cadastro.rascunho.estacoes.filter((e) => e.caixas.includes(ip)).map((e) => e.nome);
  },

  desenhar() {
    const r = cadastro.rascunho;
    // Lojas
    const totalPorLoja = (codigo) => r.caixas.filter((c) => c.loja === codigo).length;
    $('#listaLojas').innerHTML =
      `<li><button class="item-loja" data-loja="" aria-pressed="${cadastro.lojaSel == null}"><span>Todas as lojas</span><span class="apoio">${r.caixas.length} caixas</span></button></li>` +
      r.lojas
        .slice()
        .sort((a, b) => a.codigo - b.codigo)
        .map(
          (l) => `<li class="linha-loja">
            <button class="item-loja" data-loja="${l.codigo}" aria-pressed="${cadastro.lojaSel === l.codigo}">
              <span><b>${pad3(l.codigo)}</b> ${esc(l.nome) || '<span class="sit sit-alerta">sem nome</span>'}</span>
              <span class="apoio">${totalPorLoja(l.codigo)} ${totalPorLoja(l.codigo) === 1 ? 'caixa' : 'caixas'}${l.selfEmPe ? ' · self em pé' : ''}</span>
            </button>
            <button class="texto" data-editar-loja="${l.codigo}" aria-label="Editar: loja ${pad3(l.codigo)}">Editar</button>
          </li>`,
        )
        .join('');

    // Caixas
    // Busca: "50", "pdv 050", "1-50", parte do IP ou nome da estação.
    const busca = cadastro.busca || '';
    const casa = (c) => {
      if (!busca) return true;
      const texto = [`pdv ${pad3(c.pdv)}`, `pdv ${c.pdv}`, `${c.loja}-${c.pdv}`, `${pad3(c.loja)}-${pad3(c.pdv)}`, c.ip, c.tipo === 'pdv' ? 'pdv normal' : 'self', ...cadastro.estacoesDoCaixa(c.ip)].join(' ').toLowerCase();
      return texto.includes(busca) || String(c.pdv) === busca || pad3(c.pdv) === busca;
    };
    const doTipo = (c) => cadastro.tipoSel === 'todos' || (cadastro.tipoSel === 'pdv' ? c.tipo === 'pdv' : c.tipo !== 'pdv');
    for (const b of $('#tipoCaixas').children) b.setAttribute('aria-pressed', String(b.dataset.tipo === cadastro.tipoSel));
    const caixas = r.caixas
      .filter((c) => (cadastro.lojaSel == null || c.loja === cadastro.lojaSel) && doTipo(c) && casa(c))
      .sort((a, b) => a.loja - b.loja || a.pdv - b.pdv);
    $('#tituloCaixas').textContent = cadastro.lojaSel == null ? 'Caixas' : `Caixas da loja ${pad3(cadastro.lojaSel)} · ${cadastro.nomeLoja(cadastro.lojaSel)}`;
    const linhaCaixa = (c) => {
            const est = cadastro.estacoesDoCaixa(c.ip);
            return `<tr>
              <th scope="row"><span class="caixa-id">Loja ${pad3(c.loja)} · PDV ${pad3(c.pdv)}</span></th>
              <td>${c.tipo === 'pdv' ? 'PDV normal' : '<span class="apoio">Self</span>'}</td>
              <td class="mono">${esc(c.ip)}</td>
              <td>${c.portaVnc && c.portaVnc !== 5900 ? c.portaVnc : '<span class="apoio">5900</span>'}</td>
              <td>${est.length ? esc(est.join(', ')) : c.tipo === 'pdv' ? '<span class="apoio">—</span>' : '<span class="sit sit-alerta">Nenhum fiscal vê este caixa</span>'}</td>
              <td class="acoes-linha">
                <button class="texto" data-editar-caixa="${chaveCaixa(c)}" aria-label="Editar: Loja ${pad3(c.loja)} · PDV ${pad3(c.pdv)}">Editar</button>
                <button class="texto perigo-texto" data-remover-caixa="${chaveCaixa(c)}" aria-label="Remover: Loja ${pad3(c.loja)} · PDV ${pad3(c.pdv)}">Remover</button>
              </td>
            </tr>`;
    };
    // "Todas as lojas": uma linha por loja, fechada; abre ao clicar. Com busca, abre todas
    // as que têm resultado. Loja escolhida na lista à esquerda: só os caixas dela.
    const agrupar = cadastro.lojaSel == null;
    const grupos = agrupar ? [...Map.groupBy(caixas, (c) => c.loja)] : [];
    const linhaGrupo = ([loja, lista]) => {
      const aberta = Boolean(busca) || cadastro.abertas.has(loja);
      const self = lista.filter((c) => c.tipo !== 'pdv').length;
      const semFiscal = lista.filter((c) => c.tipo !== 'pdv' && !cadastro.estacoesDoCaixa(c.ip).length).length;
      return `<tr class="grupo-loja"><th colspan="6" scope="rowgroup">
          <button class="grupo-botao" data-abrir-loja="${loja}" aria-expanded="${aberta}">
            <span class="seta" aria-hidden="true"></span>
            <b>Loja ${pad3(loja)}</b> ${esc(cadastro.nomeLoja(loja))}
            <span class="apoio">${lista.length} ${lista.length === 1 ? 'caixa' : 'caixas'}${cadastro.tipoSel === 'todos' ? ` · ${self} self · ${lista.length - self} PDV normal` : ''}</span>
            ${semFiscal ? `<span class="sit sit-alerta">${semFiscal} self sem fiscal</span>` : ''}
          </button>
        </th></tr>${aberta ? lista.map(linhaCaixa).join('') : ''}`;
    };
    $('#linhasCaixas').innerHTML = caixas.length
      ? agrupar
        ? grupos.map(linhaGrupo).join('')
        : caixas.map(linhaCaixa).join('')
      : `<tr><td colspan="6" class="vazio-tabela">${
          busca ? `Nenhum caixa encontrado para "${esc(busca)}".` : cadastro.tipoSel !== 'todos' ? 'Nenhum caixa deste tipo aqui.' : r.lojas.length ? 'Nenhum caixa nesta loja. Use "Novo caixa" ou "Adicionar vários".' : 'Cadastre uma loja primeiro.'
        }</td></tr>`;

    // Estações (as que têm algum caixa da loja selecionada, ou todas)
    const estacoes = r.estacoes
      .map((e, i) => ({ ...e, i }))
      .filter((e) => cadastro.lojaSel == null || e.caixas.some((ip) => r.caixas.find((c) => c.ip === ip)?.loja === cadastro.lojaSel) || !e.caixas.length);
    $('#listaEstacoes').innerHTML = estacoes.length
      ? estacoes
          .map((e) => {
            const cx = e.caixas
              .map((ip) => r.caixas.find((c) => c.ip === ip))
              .filter(Boolean)
              .sort((a, b) => a.loja - b.loja || a.pdv - b.pdv);
            const lojasDela = [...new Set(cx.map((c) => c.loja))];
            const resumoCx = lojasDela
              .map((l) => `Loja ${pad3(l)}: PDV ${cx.filter((c) => c.loja === l).map((c) => c.pdv).join(', ')}`)
              .join(' · ');
            return `<article class="estacao">
              <div class="estacao-cab">
                <h4>${esc(e.nome)}</h4>
                <div class="linha-botoes">
                  <button class="texto" data-editar-estacao="${e.i}" aria-label="Editar: estação ${esc(e.nome)}">Editar</button>
                  <button class="texto perigo-texto" data-remover-estacao="${e.i}" aria-label="Remover: estação ${esc(e.nome)}">Remover</button>
                </div>
              </div>
              <dl class="estacao-dados">
                <dt>Computadores</dt><dd class="mono">${e.computadores.length ? esc(e.computadores.join(', ')) : '<span class="sit sit-alerta">Nenhum: ninguém usa esta estação</span>'}</dd>
                <dt>Caixas</dt><dd>${cx.length ? esc(resumoCx) : '<span class="sit sit-alerta">Nenhum caixa</span>'}</dd>
              </dl>
            </article>`;
          })
          .join('')
      : '<p class="vazio-tabela">Nenhuma estação com caixas desta loja. Use "Nova estação" para dizer qual computador de fiscal vê estes caixas.</p>';

    // Barra de pendências
    const n = cadastro.mudancas().length;
    $('#pendente').hidden = !n;
    $('#pendenteTexto').textContent = n === 1 ? '1 alteração não salva' : `${n} alterações não salvas`;
  },

  // Lista legível do que mudou entre o original e o rascunho.
  mudancas() {
    if (!cadastro.original) return [];
    const o = cadastro.original;
    const r = cadastro.rascunho;
    const lista = [];
    const lojaO = new Map(o.lojas.map((l) => [l.codigo, l]));
    const lojaR = new Map(r.lojas.map((l) => [l.codigo, l]));
    for (const [k, l] of lojaR) {
      if (!lojaO.has(k)) lista.push(`Nova loja ${pad3(k)} · ${l.nome}`);
      else if (lojaO.get(k).nome !== l.nome) lista.push(`Loja ${pad3(k)} renomeada: "${lojaO.get(k).nome}" → "${l.nome}"`);
      if (lojaO.has(k) && Boolean(lojaO.get(k).selfEmPe) !== Boolean(l.selfEmPe)) lista.push(`Loja ${pad3(k)}: self ${l.selfEmPe ? 'em pé' : 'deitado'}`);
    }
    for (const k of lojaO.keys()) if (!lojaR.has(k)) lista.push(`Loja ${pad3(k)} removida`);

    const cxO = new Map(o.caixas.map((c) => [chaveCaixa(c), c]));
    const cxR = new Map(r.caixas.map((c) => [chaveCaixa(c), c]));
    const nomeCx = (c) => `Loja ${pad3(c.loja)} · PDV ${pad3(c.pdv)}`;
    for (const [k, c] of cxR) {
      const a = cxO.get(k);
      if (!a) lista.push(`Novo caixa ${nomeCx(c)} (${c.ip})`);
      else {
        if (a.ip !== c.ip) lista.push(`${nomeCx(c)}: IP ${a.ip} → ${c.ip}`);
        if ((a.portaVnc || 5900) !== (c.portaVnc || 5900)) lista.push(`${nomeCx(c)}: porta VNC ${a.portaVnc || 5900} → ${c.portaVnc || 5900}`);
        if ((a.tipo || 'self') !== (c.tipo || 'self')) lista.push(`${nomeCx(c)}: agora é ${c.tipo === 'pdv' ? 'PDV normal' : 'self-checkout'}`);
      }
    }
    for (const [k, c] of cxO) if (!cxR.has(k)) lista.push(`Caixa ${nomeCx(c)} (${c.ip}) removido`);

    const estO = new Map(o.estacoes.map((e) => [e.nome, e]));
    const estR = new Map(r.estacoes.map((e) => [e.nome, e]));
    for (const [nome, e] of estR) {
      const a = estO.get(nome);
      if (!a) lista.push(`Nova estação "${nome}": ${e.computadores.length} computador(es), ${e.caixas.length} caixa(s)`);
      else {
        if (a.computadores.join() !== e.computadores.join()) lista.push(`Estação "${nome}": computadores ${a.computadores.join(', ') || 'nenhum'} → ${e.computadores.join(', ') || 'nenhum'}`);
        if ([...a.caixas].sort().join() !== [...e.caixas].sort().join()) lista.push(`Estação "${nome}" passa a ver ${e.caixas.length} caixa(s) (antes ${a.caixas.length})`);
      }
    }
    for (const nome of estO.keys()) if (!estR.has(nome)) lista.push(`Estação "${nome}" removida`);
    return lista;
  },

  async editarLoja(codigo) {
    const r = cadastro.rascunho;
    const atual = codigo == null ? null : r.lojas.find((l) => l.codigo === codigo);
    const qtd = atual ? r.caixas.filter((c) => c.loja === codigo).length : 0;
    // Disposição no painel: fica fora do cadastro (o fiscal também edita, pelo painel) e é
    // gravada na hora, separada do "Salvar" de Lojas e caixas.
    let dispTexto = '';
    if (atual) {
      try {
        const d = await fetch('/api/disposicao').then((x) => (x.ok ? x.json() : {}));
        dispTexto = (d[codigo] || []).map((f) => f.join(' ')).join('\n');
      } catch {
        /* sem a disposição: o campo abre vazio */
      }
    }
    return dialogo({
      titulo: atual ? `Loja ${pad3(codigo)}` : 'Nova loja',
      botao: atual ? 'Aplicar' : 'Adicionar loja',
      html: `
        <div class="campos">
          <label>Código da loja <input name="codigo" inputmode="numeric" value="${atual ? atual.codigo : ''}" ${atual ? 'readonly' : ''} required>
            <small>O número da loja no AcruxPDV (NroEmpresa).${atual ? ' Não muda depois de criado.' : ''}</small></label>
          <label>Nome <input name="nome" value="${esc(atual?.nome || '')}" maxlength="60" required></label>
          <label>Formato do self <select name="selfEmPe">
              <option value="" ${atual?.selfEmPe ? '' : 'selected'}>Deitado (tela horizontal)</option>
              <option value="1" ${atual?.selfEmPe ? 'selected' : ''}>Em pé (tela vertical)</option>
            </select>
            <small>Usado nas Novidades: cada fiscal e gerente só vê o que vale para o self da loja dele (ex.: a lupa só no self em pé).</small></label>
          ${atual ? `<label>Disposição no painel <textarea name="disposicao" rows="4" spellcheck="false" placeholder="8 10 12&#10;9 11 13" class="mono">${esc(dispTexto)}</textarea>
            <small>Uma fileira por linha, com os números dos PDVs na ordem em que ficam na loja. Os caixas que não estiverem aqui aparecem depois, na ordem normal. Vazio = ordem normal. Grava na hora, para todos os painéis; o fiscal também pode mudar, em "Organizar" no painel.</small></label>` : ''}
        </div>
        ${atual ? `<div class="zona-perigo"><p>${qtd ? `Para remover esta loja, remova antes os ${qtd} caixas dela.` : 'Esta loja não tem caixas.'}</p><button type="button" id="btnRemoverLoja" class="perigo" ${qtd ? 'disabled' : ''}>Remover loja</button></div>` : ''}`,
      montar(corpo, fechar) {
        $('#btnRemoverLoja', corpo)?.addEventListener('click', () => {
          r.lojas = r.lojas.filter((l) => l.codigo !== codigo);
          for (const e of r.estacoes) e.caixas = e.caixas.filter((ip) => r.caixas.some((c) => c.ip === ip));
          if (cadastro.lojaSel === codigo) cadastro.lojaSel = null;
          fechar();
          cadastro.desenhar();
        });
      },
      async confirmar(form) {
        const cod = Number(form.codigo.value);
        const nome = form.nome.value.trim();
        if (!Number.isInteger(cod) || cod < 1 || cod > 9999) return 'Informe o código da loja (um número de 1 a 9999).';
        if (!nome) return 'Informe o nome da loja.';
        if (!atual && r.lojas.some((l) => l.codigo === cod)) return `A loja ${cod} já existe.`;
        if (atual && form.disposicao && form.disposicao.value.trim() !== dispTexto.trim()) {
          const resp = await fetch(`/api/disposicao/${cod}`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ texto: form.disposicao.value }),
          }).catch(() => null);
          const d = await resp?.json().catch(() => ({}));
          if (!resp?.ok) return d?.erro || 'Não foi possível gravar a disposição.';
          avisar(`Disposição da loja ${pad3(cod)} gravada.`);
        }
        const selfEmPe = form.selfEmPe.value === '1';
        if (atual) Object.assign(atual, { nome, selfEmPe });
        else {
          r.lojas.push({ codigo: cod, nome, selfEmPe });
          cadastro.lojaSel = cod;
        }
        cadastro.desenhar();
      },
    });
  },

  opcoesLoja(sel) {
    return cadastro.rascunho.lojas
      .slice()
      .sort((a, b) => a.codigo - b.codigo)
      .map((l) => `<option value="${l.codigo}" ${l.codigo === sel ? 'selected' : ''}>${pad3(l.codigo)} · ${esc(l.nome)}</option>`)
      .join('');
  },

  editarCaixa(chave) {
    const r = cadastro.rascunho;
    if (!r.lojas.length) return avisar('Cadastre uma loja primeiro.', 'erro');
    const atual = chave ? r.caixas.find((c) => chaveCaixa(c) === chave) : null;
    const lojaPadrao = atual?.loja ?? cadastro.lojaSel ?? r.lojas[0].codigo;
    return dialogo({
      titulo: atual ? `Loja ${pad3(atual.loja)} · PDV ${pad3(atual.pdv)}` : 'Novo caixa',
      botao: atual ? 'Aplicar' : 'Adicionar caixa',
      html: `<div class="campos">
        <label>Loja <select name="loja" ${atual ? 'disabled' : ''}>${cadastro.opcoesLoja(lojaPadrao)}</select></label>
        <label>PDV <input name="pdv" inputmode="numeric" value="${atual?.pdv ?? ''}" ${atual ? 'readonly' : ''} required>
          <small>O número do caixa no AcruxPDV (NroCheckout).</small></label>
        <label>IP do caixa <input name="ip" value="${esc(atual?.ip || '')}" class="mono" required></label>
        <label>Porta VNC <input name="porta" inputmode="numeric" value="${atual?.portaVnc && atual.portaVnc !== 5900 ? atual.portaVnc : ''}" placeholder="5900">
          <small>Deixe vazio para a padrão (5900).</small></label>
        <label>Tipo <select name="tipo">${opcoesTipoCaixa(atual?.tipo || 'self')}</select>
          <small>No painel, a TI escolhe ver os selfs ou os PDVs normais.</small></label>
        ${atual ? '' : `<label class="marcar"><input type="checkbox" name="pdvDoIp" checked> PDV igual ao último número do IP</label>`}
      </div>`,
      montar() {
        const f = $('#dlgForm');
        const sinc = () => {
          if (f.pdvDoIp?.checked) {
            const m = f.ip.value.trim().match(/\.(\d+)$/);
            f.pdv.value = m ? m[1] : '';
          }
        };
        f.ip.addEventListener('input', sinc);
        f.pdvDoIp?.addEventListener('change', sinc);
      },
      confirmar(form) {
        const loja = atual ? atual.loja : Number(form.loja.value);
        const pdv = Number(form.pdv.value);
        const ip = form.ip.value.trim();
        const porta = form.porta.value.trim() ? Number(form.porta.value) : null;
        if (!Number.isInteger(pdv) || pdv < 1 || pdv > 999) return 'Informe o PDV (um número de 1 a 999).';
        if (!IPV4.test(ip)) return 'IP inválido. Exemplo: 172.19.1.13';
        if (porta !== null && !(Number.isInteger(porta) && porta > 0 && porta < 65536)) return 'Porta VNC inválida.';
        if (!atual && r.caixas.some((c) => c.loja === loja && c.pdv === pdv)) return `A loja ${loja} já tem o PDV ${pdv}.`;
        const dono = r.caixas.find((c) => c.ip === ip && c !== atual);
        if (dono) return `O IP ${ip} já é do caixa Loja ${pad3(dono.loja)} · PDV ${pad3(dono.pdv)}.`;
        if (atual) {
          // IP mudou: as estações que viam o caixa continuam vendo.
          for (const e of r.estacoes) e.caixas = e.caixas.map((x) => (x === atual.ip ? ip : x));
          atual.ip = ip;
          atual.portaVnc = porta;
          atual.tipo = form.tipo.value;
        } else r.caixas.push({ loja, pdv, ip, portaVnc: porta, tipo: form.tipo.value });
        cadastro.desenhar();
      },
    });
  },

  variosCaixas() {
    const r = cadastro.rascunho;
    if (!r.lojas.length) return avisar('Cadastre uma loja primeiro.', 'erro');
    const lojaPadrao = cadastro.lojaSel ?? r.lojas[0].codigo;
    let plano = [];
    return dialogo({
      titulo: 'Adicionar vários caixas',
      botao: 'Adicionar',
      html: `<div class="campos">
        <label>Loja <select name="loja">${cadastro.opcoesLoja(lojaPadrao)}</select></label>
        <div class="campos-lado">
          <label>Primeiro IP <input name="ip1" class="mono" placeholder="172.19.1.9" required></label>
          <label>Último IP <input name="ip2" class="mono" placeholder="172.19.1.14" required></label>
        </div>
        <p class="apoio">O PDV de cada caixa é o último número do IP (ex.: 172.19.1.13 vira PDV 13).</p>
        <label>Tipo <select name="tipo">${opcoesTipoCaixa('self')}</select></label>
        <label>Ver também na estação <select name="estacao"><option value="">Nenhuma (escolho depois)</option>${r.estacoes
          .map((e, i) => `<option value="${i}">${esc(e.nome)}</option>`)
          .join('')}</select></label>
        <div class="previa" id="previaVarios" aria-live="polite"></div>
      </div>`,
      montar() {
        const f = $('#dlgForm');
        const calcular = () => {
          plano = [];
          const a = f.ip1.value.trim();
          const b = f.ip2.value.trim();
          const loja = Number(f.loja.value);
          const prev = $('#previaVarios');
          if (!IPV4.test(a) || !IPV4.test(b)) {
            prev.textContent = '';
            return;
          }
          const base = a.split('.').slice(0, 3).join('.');
          if (b.split('.').slice(0, 3).join('.') !== base) {
            prev.textContent = 'Os dois IPs precisam ter os três primeiros números iguais.';
            return;
          }
          const ini = Number(a.split('.')[3]);
          const fim = Number(b.split('.')[3]);
          if (fim < ini || fim - ini > 60) {
            prev.textContent = 'O último IP precisa ser maior que o primeiro (até 60 caixas de uma vez).';
            return;
          }
          const pulados = [];
          for (let n = ini; n <= fim; n++) {
            const ip = `${base}.${n}`;
            if (r.caixas.some((c) => c.ip === ip) || r.caixas.some((c) => c.loja === loja && c.pdv === n)) pulados.push(n);
            else plano.push({ loja, pdv: n, ip, portaVnc: null });
          }
          prev.innerHTML = plano.length
            ? `Vai adicionar ${plano.length} ${plano.length === 1 ? 'caixa' : 'caixas'}: PDV ${plano.map((c) => c.pdv).join(', ')}.${pulados.length ? ` Pula ${pulados.join(', ')} (já cadastrado).` : ''}`
            : 'Todos esses caixas já estão cadastrados.';
        };
        for (const campo of [f.ip1, f.ip2, f.loja]) campo.addEventListener('input', calcular);
      },
      confirmar(form) {
        if (!plano.length) return 'Informe um intervalo de IPs com caixas novos.';
        for (const c of plano) c.tipo = form.tipo.value;
        r.caixas.push(...plano);
        if (form.estacao.value !== '') {
          const e = r.estacoes[Number(form.estacao.value)];
          e.caixas = [...new Set([...e.caixas, ...plano.map((c) => c.ip)])];
        }
        cadastro.lojaSel = Number(form.loja.value);
        cadastro.desenhar();
      },
    });
  },

  removerCaixa(chave) {
    const r = cadastro.rascunho;
    const c = r.caixas.find((x) => chaveCaixa(x) === chave);
    if (!c) return;
    return dialogo({
      titulo: `Remover Loja ${pad3(c.loja)} · PDV ${pad3(c.pdv)}?`,
      botao: 'Remover caixa',
      perigo: true,
      html: `<p>O caixa ${esc(c.ip)} sai do cadastro e de todas as estações. Ao salvar, ele some do painel se o agente dele estiver desligado.</p>
        <p class="apoio">Se o agente continuar instalado no caixa, ele volta a aparecer sozinho para TI / Administrador. Depois de salvar, esta tela mostra o comando para desinstalar.</p>`,
      confirmar() {
        r.caixas = r.caixas.filter((x) => x !== c);
        for (const e of r.estacoes) e.caixas = e.caixas.filter((ip) => ip !== c.ip);
        cadastro.desenhar();
      },
    });
  },

  editarEstacao(indice) {
    const r = cadastro.rascunho;
    const atual = indice == null ? null : r.estacoes[indice];
    const marcados = new Set(atual?.caixas || []);
    const lojas = r.lojas.slice().sort((a, b) => a.codigo - b.codigo);
    const grupos = lojas
      .map((l) => {
        const cx = r.caixas.filter((c) => c.loja === l.codigo).sort((a, b) => a.pdv - b.pdv);
        if (!cx.length) return '';
        return `<fieldset class="grupo-caixas">
          <legend><label class="marcar"><input type="checkbox" data-toda-loja="${l.codigo}"> Loja ${pad3(l.codigo)} · ${esc(l.nome)}</label></legend>
          <div class="grade-caixas">${cx
            .map(
              (c) => `<label class="marcar"><input type="checkbox" name="caixa" value="${esc(c.ip)}" data-loja="${c.loja}" ${marcados.has(c.ip) ? 'checked' : ''}> PDV ${pad3(c.pdv)} <span class="apoio mono">${esc(c.ip)}</span></label>`,
            )
            .join('')}</div>
        </fieldset>`;
      })
      .join('');
    return dialogo({
      titulo: atual ? `Estação "${atual.nome}"` : 'Nova estação',
      botao: atual ? 'Aplicar' : 'Adicionar estação',
      html: `<div class="campos">
        <label>Nome <input name="nome" value="${esc(atual?.nome || '')}" maxlength="60" placeholder="Ex.: Bela Vista" required></label>
        <label>Computadores dos fiscais <textarea name="computadores" rows="2" class="mono" placeholder="172.19.1.50">${esc((atual?.computadores || []).join('\n'))}</textarea>
          <small>Um IP por linha. Para uma faixa inteira, termine com * (ex.: 192.0.2.*).</small></label>
        <div class="caixas-estacao"><p class="rotulo">Caixas que esta estação vê</p>${grupos || '<p class="apoio">Nenhum caixa cadastrado ainda.</p>'}</div>
      </div>`,
      montar(corpo) {
        const atualizarLoja = (l) => {
          const todos = $$(`input[name=caixa][data-loja="${l}"]`, corpo);
          const toda = $(`[data-toda-loja="${l}"]`, corpo);
          const n = todos.filter((x) => x.checked).length;
          toda.checked = n === todos.length;
          toda.indeterminate = n > 0 && n < todos.length;
        };
        for (const t of $$('[data-toda-loja]', corpo)) {
          atualizarLoja(t.dataset.todaLoja);
          t.addEventListener('change', () => {
            for (const x of $$(`input[name=caixa][data-loja="${t.dataset.todaLoja}"]`, corpo)) x.checked = t.checked;
          });
        }
        corpo.addEventListener('change', (e) => {
          if (e.target.name === 'caixa') atualizarLoja(e.target.dataset.loja);
        });
      },
      confirmar(form) {
        const nome = form.nome.value.trim();
        const computadores = [...new Set(form.computadores.value.split(/[\s,;]+/).map((x) => x.trim()).filter(Boolean))];
        const caixas = $$('input[name=caixa]:checked', form).map((x) => x.value);
        if (!nome) return 'Informe o nome da estação.';
        if (r.estacoes.some((e, i) => e.nome === nome && i !== indice)) return `Já existe uma estação chamada "${nome}".`;
        const ruim = computadores.find((pc) => !IPV4.test(pc) && !/^((25[0-5]|2[0-4]\d|1?\d?\d)\.){1,3}\*$/.test(pc));
        if (ruim) return `Computador inválido: "${ruim}". Use um IP (172.19.1.50) ou uma faixa (172.19.1.*).`;
        for (const pc of computadores) {
          const outra = r.estacoes.find((e, i) => i !== indice && e.computadores.includes(pc));
          if (outra) return `O computador ${pc} já está na estação "${outra.nome}". Um computador só pode estar em uma estação.`;
        }
        if (atual) Object.assign(atual, { nome, computadores, caixas });
        else r.estacoes.push({ nome, computadores, caixas });
        cadastro.desenhar();
      },
    });
  },

  removerEstacao(indice) {
    const r = cadastro.rascunho;
    const e = r.estacoes[indice];
    return dialogo({
      titulo: `Remover a estação "${e.nome}"?`,
      botao: 'Remover estação',
      perigo: true,
      html: `<p>${e.computadores.length ? `O${e.computadores.length > 1 ? 's computadores' : ' computador'} ${esc(e.computadores.join(', '))} deixa${e.computadores.length > 1 ? 'm' : ''} de ver os caixas no painel.` : 'Nenhum computador usa esta estação.'} Os caixas continuam cadastrados.</p>`,
      confirmar() {
        r.estacoes.splice(indice, 1);
        cadastro.desenhar();
      },
    });
  },

  revisar() {
    const lista = cadastro.mudancas();
    if (!lista.length) return;
    return dialogo({
      titulo: 'Salvar estas alterações?',
      botao: 'Salvar no servidor',
      html: `<p class="apoio">Servidor ${esc(resumo.servidor)}. Os painéis abertos recebem a mudança em poucos segundos.</p>
        <ul class="lista-mudancas">${lista.map((m) => `<li>${esc(m)}</li>`).join('')}</ul>`,
      async confirmar() {
        let resp;
        try {
          resp = await api('/api/admin/cadastro', {
            method: 'PUT',
            body: { ...cadastro.rascunho, versao: cadastro.original.versao, resumo: lista.join('; ') },
          });
        } catch (e) {
          if (e.status === 409) return `${e.message} Suas alterações continuam aqui; anote-as antes de recarregar.`;
          return e.message;
        }
        cadastro.original = resp.cadastro;
        cadastro.rascunho = copia(resp.cadastro);
        cadastro.desenhar();
        if (resp.comAgente.length) setTimeout(() => cadastro.avisoComAgente(resp.comAgente), 0);
        else avisar('Cadastro salvo.');
      },
    });
  },

  avisoComAgente(lista) {
    const cmds = lista.map(
      (c) =>
        `ssh -i "$env:USERPROFILE\\.ssh\\painel_self_rsa" -o PubkeyAcceptedKeyTypes=+ssh-rsa root@${c.ip} "systemctl disable --now painel-self-agente 2>/dev/null; pkill -f '[r]odar.sh'; pkill -f '[a]gente.pl'; sed -i '/Agente do Painel Self-Checkout/d; /painel-self.iniciar.sh/d' /etc/rc.d/rc.local 2>/dev/null; rm -rf /opt/painel-self /etc/painel-self /etc/systemd/system/painel-self-agente.service /var/log/painel-self-agente.log; echo removido"`,
    );
    return dialogo({
      titulo: 'Cadastro salvo. Falta desinstalar o agente',
      botao: 'Entendi',
      semCancelar: true,
      html: `<p>${lista.length === 1 ? 'Este caixa ainda tem' : 'Estes caixas ainda têm'} o agente ligado, então ${lista.length === 1 ? 'continua' : 'continuam'} aparecendo para TI / Administrador: ${esc(lista.map((c) => c.id).join(', '))}.</p>
        <p class="apoio">Rode no PowerShell, na pasta do projeto. Depois, apague o caixa de novo aqui ou espere ele ficar sem contato.</p>
        ${cmds.map((c) => `<div class="comando"><code>${esc(c)}</code><button type="button" data-cmd="${esc(c)}">Copiar</button></div>`).join('')}`,
      montar(corpo) {
        for (const b of $$('[data-cmd]', corpo)) b.onclick = () => copiar(b.dataset.cmd, b);
      },
    });
  },
};

// ================================================================== USUÁRIOS
const usuariosAba = {
  lista: [],
  montado: false,

  async abrir() {
    if (!usuariosAba.montado) usuariosAba.montar();
    await usuariosAba.carregar();
  },

  montar() {
    usuariosAba.montado = true;
    $('#aba-usuarios').innerHTML = `
      <div class="aba-cab com-acao">
        <div>
          <h2 id="t-usuarios">Usuários</h2>
          <p class="apoio">Quem entra no painel e o que cada um pode ver e mudar.</p>
          <details class="saiba-mais">
            <summary>Os três níveis</summary>
            <p><b>Fiscal</b>: usa o painel e vê os caixas da estação do computador em que entrou. <b>Gerente</b>: usa o painel, vê todos os caixas (selfs e PDVs) da loja dele em qualquer computador e troca a própria senha e a dos fiscais da loja. <b>TI / Administrador</b>: vê todos os caixas e altera tudo nesta área (lojas, caixas, estações e usuários).</p>
          </details>
        </div>
        <button id="btnNovoUsuario">Novo usuário</button>
      </div>
      <div class="adm-kpis" id="usuariosNumeros"></div>
      <div class="adm-bloco">
      <div class="bloco-cab"><h3><svg class="ico" aria-hidden="true"><use href="#i-usuarios"/></svg>Todos os usuários</h3></div>
      <div class="tabela-wrap"><table class="tabela">
        <thead><tr><th scope="col">Login</th><th scope="col">Nome</th><th scope="col">Perfil</th><th scope="col">Último acesso</th><th scope="col">Situação</th><th scope="col"><span class="so-leitor">Ações</span></th></tr></thead>
        <tbody id="linhasUsuarios"></tbody>
      </table></div>
      </div>`;
    $('#btnNovoUsuario').onclick = () => usuariosAba.novo();
    $('#linhasUsuarios').addEventListener('click', (e) => {
      const b = e.target.closest('[data-acao]');
      if (!b) return;
      const u = usuariosAba.lista.find((x) => x.login === b.dataset.login);
      ({ editar: usuariosAba.editar, senha: usuariosAba.senha, ativar: usuariosAba.ativar, remover: usuariosAba.remover })[b.dataset.acao](u);
    });
  },

  async carregar() {
    const [lista, cad] = await Promise.all([api('/api/admin/usuarios'), api('/api/admin/cadastro')]);
    usuariosAba.lista = lista;
    usuariosAba.lojas = cad.lojas || [];
    const ativosAdmin = usuariosAba.lista.filter((u) => u.perfil === 'admin' && u.ativo).length;
    // Números do topo, no mesmo desenho dos Indicadores.
    const ativos = usuariosAba.lista.filter((u) => u.ativo);
    const qtd = (f) => ativos.filter(f).length;
    const numeros = [
      ['Usuários ativos', ativos.length, (() => { const d = usuariosAba.lista.length - ativos.length; return d ? `${d} desativado${d > 1 ? 's' : ''}` : 'nenhum desativado'; })(), true],
      ['TI / Administrador', ativosAdmin, 'alteram tudo nesta área'],
      ['Gerentes', qtd((u) => u.perfil === 'gerente'), 'todos os caixas da loja'],
      ['Fiscais', qtd((u) => u.perfil !== 'admin' && u.perfil !== 'gerente'), 'caixas da estação'],
      ['Aguardando 1º acesso', qtd((u) => u.trocarSenha), 'ainda sem senha própria'],
    ];
    $('#usuariosNumeros').innerHTML = numeros
      .map(([rot, val, sub, principal]) => `<div class="adm-kpi${principal ? ' principal' : ''}"><span class="rot">${rot}</span><b>${val}</b><span class="sub">${sub}</span></div>`)
      .join('');
    $('#linhasUsuarios').innerHTML = usuariosAba.lista
      .map((u) => {
        const souEu = u.login === eu.login;
        const unicoAdmin = u.perfil === 'admin' && u.ativo && ativosAdmin <= 1;
        return `<tr class="${u.ativo ? '' : 'inativo'}">
          <th scope="row" class="mono">${esc(u.login)}${souEu ? ' <span class="apoio">(você)</span>' : ''}</th>
          <td>${esc(u.nome)}</td>
          <td>${usuariosAba.rotuloPerfil(u)}</td>
          <td title="${u.ultimoAcesso ? dataHora(Date.parse(u.ultimoAcesso)) : ''}">${u.ultimoAcesso ? quando(Date.parse(u.ultimoAcesso)) : '<span class="apoio" title="O último acesso passou a ser registrado a partir desta versão do painel">sem registro</span>'}</td>
          <td>${!u.ativo ? '<span class="sit sit-neutro">Desativado</span>' : u.trocarSenha ? '<span class="sit sit-neutro" title="Ainda não entrou para criar a própria senha">Aguardando 1º acesso</span>' : '<span class="sit sit-ok">Ativo</span>'}</td>
          <td class="acoes-linha">
            <button class="texto" data-acao="editar" data-login="${esc(u.login)}" aria-label="Editar: ${esc(u.login)}">Editar</button>
            <button class="texto" data-acao="senha" data-login="${esc(u.login)}" aria-label="Trocar senha: ${esc(u.login)}">Trocar senha</button>
            ${souEu || unicoAdmin ? '' : `<button class="texto" data-acao="ativar" data-login="${esc(u.login)}" aria-label="${u.ativo ? 'Desativar' : 'Reativar'}: ${esc(u.login)}">${u.ativo ? 'Desativar' : 'Reativar'}</button>`}
            ${souEu || unicoAdmin ? '' : `<button class="texto perigo-texto" data-acao="remover" data-login="${esc(u.login)}" aria-label="Remover: ${esc(u.login)}">Remover</button>`}
          </td>
        </tr>`;
      })
      .join('');
  },

  rotuloPerfil(u) {
    if (u.perfil === 'admin') return 'TI / Administrador';
    const nome = u.perfil === 'gerente' ? 'Gerente' : 'Fiscal';
    if (u.loja == null) return u.perfil === 'gerente' ? 'Gerente · sem loja' : nome;
    const l = usuariosAba.lojas.find((x) => x.codigo === u.loja);
    return `${nome} · Loja ${esc(u.loja)}${l?.nome ? ` ${esc(l.nome)}` : ''}`;
  },

  // Campos de perfil + loja. Gerente: loja obrigatória (é o que ele vê). Fiscal: opcional (o
  // gerente dessa loja pode trocar a senha dele). TI: sem loja.
  camposPerfil(u = {}, travado = false) {
    const opc = (v, t) => `<option value="${v}" ${u.perfil === v ? 'selected' : ''}>${t}</option>`;
    const lojas = usuariosAba.lojas
      .map((l) => `<option value="${l.codigo}" ${u.loja === l.codigo ? 'selected' : ''}>${esc(l.codigo)}${l.nome ? ` · ${esc(l.nome)}` : ''}</option>`)
      .join('');
    return `<label>Perfil <select name="perfil" ${travado ? 'disabled' : ''}>
        ${opc('supervisor', 'Fiscal (só o painel, caixas da estação)')}
        ${opc('gerente', 'Gerente (só o painel, todos os caixas da loja)')}
        ${opc('admin', 'TI / Administrador (altera tudo)')}
      </select>${travado ? '<small>Você não pode mudar o seu próprio perfil.</small>' : u.login ? '<small>Mudar o perfil ou a loja encerra as sessões abertas deste usuário.</small>' : ''}</label>
      <label data-campo-loja ${u.perfil === 'admin' ? 'hidden' : ''}>Loja <select name="loja" ${travado ? 'disabled' : ''}>
        <option value="" data-vazio>${u.perfil === 'gerente' ? 'Escolha a loja' : 'Nenhuma'}</option>${lojas}
      </select><small data-ajuda-loja></small></label>`;
  },

  ligarPerfil(corpo) {
    const sel = $('select[name="perfil"]', corpo);
    const campo = $('[data-campo-loja]', corpo);
    const ajustar = () => {
      campo.hidden = sel.value === 'admin';
      $('[data-vazio]', campo).textContent = sel.value === 'gerente' ? 'Escolha a loja' : 'Nenhuma';
      $('[data-ajuda-loja]', campo).textContent =
        sel.value === 'gerente'
          ? 'O gerente vê todos os caixas desta loja, em qualquer computador, e troca a senha dos fiscais dela.'
          : 'Opcional. O gerente desta loja pode trocar a senha deste fiscal. Os caixas que ele vê continuam sendo os da estação.';
    };
    sel.addEventListener('change', ajustar);
    ajustar();
  },

  // Corpo do pedido com perfil e loja; devolve texto de erro se faltar a loja.
  perfilDoForm(form) {
    const perfil = form.perfil.value;
    const loja = form.loja.value ? Number(form.loja.value) : null;
    if (perfil === 'admin') return { perfil };
    if (perfil === 'gerente' && loja == null) return 'Escolha a loja do gerente.';
    return { perfil, loja };
  },

  camposSenha: `
    <label>Senha <input name="senha" type="password" autocomplete="new-password" minlength="8" maxlength="200" required>
      <small>Pelo menos 8 caracteres, sem conter o login e sem ser uma senha comum (ex.: 12345678). A senha não aparece de novo depois de salva.</small></label>
    <label>Repita a senha <input name="senha2" type="password" autocomplete="new-password" required></label>`,

  conferirSenha(form) {
    if (form.senha.value.length < 8) return 'A senha precisa ter pelo menos 8 caracteres.';
    if (form.senha.value !== form.senha2.value) return 'As duas senhas não são iguais.';
    return null;
  },

  novo() {
    let criado = null; // { login, senha } devolvidos pelo servidor
    return dialogo({
      titulo: 'Novo usuário',
      botao: 'Criar usuário',
      html: `<div class="campos">
        <label>Login <input name="login" autocomplete="off" maxlength="30" required><small>Letras minúsculas, números, ponto, hífen ou _. Ex.: loja16, ana.souza</small></label>
        <label>Nome <input name="nome" maxlength="60" placeholder="Ex.: Fiscais Bela Vista"></label>
        ${usuariosAba.camposPerfil({ perfil: 'supervisor' })}
        <p class="apoio">O painel gera uma senha provisória, que aparece uma vez só depois de criar. No primeiro acesso, a pessoa é obrigada a criar a própria senha.</p>
      </div>`,
      montar: (corpo) => usuariosAba.ligarPerfil(corpo),
      async confirmar(form) {
        const p = usuariosAba.perfilDoForm(form);
        if (typeof p === 'string') return p;
        criado = await api('/api/admin/usuarios', {
          method: 'POST',
          body: { login: form.login.value.trim(), nome: form.nome.value.trim(), ...p },
        });
        await usuariosAba.carregar();
      },
    }).then((ok) => (ok && criado ? usuariosAba.mostrarProvisoria(criado) : ok));
  },

  // A senha provisória só existe nesta resposta: depois de fechar, não tem como ver de novo.
  mostrarProvisoria({ login, senha }) {
    return dialogo({
      titulo: `Usuário ${login} criado`,
      botao: 'Pronto, já anotei',
      semCancelar: true,
      html: `<p>Passe esta senha provisória para a pessoa. No primeiro acesso ela vai criar a própria senha.</p>
        <div class="comando senha-provisoria"><code>${esc(senha)}</code><button type="button" data-cmd="${esc(senha)}">Copiar</button></div>
        <p class="apoio">Ela não aparece de novo depois de fechar esta janela. Se perder, use "Trocar senha" na lista.</p>`,
      montar(corpo) {
        const b = $('[data-cmd]', corpo);
        b.onclick = () => copiar(b.dataset.cmd, b);
      },
    });
  },

  editar(u) {
    const souEu = u.login === eu.login;
    return dialogo({
      titulo: `Editar ${u.login}`,
      botao: 'Salvar',
      html: `<div class="campos">
        <label>Nome <input name="nome" value="${esc(u.nome)}" maxlength="60" required></label>
        ${usuariosAba.camposPerfil(u, souEu)}
      </div>`,
      montar: (corpo) => usuariosAba.ligarPerfil(corpo),
      async confirmar(form) {
        const p = souEu ? {} : usuariosAba.perfilDoForm(form);
        if (typeof p === 'string') return p;
        await api(`/api/admin/usuarios/${encodeURIComponent(u.login)}`, {
          method: 'PATCH',
          body: { nome: form.nome.value.trim(), ...p },
        });
        avisar('Usuário atualizado.');
        await usuariosAba.carregar();
      },
    });
  },

  senha(u) {
    return dialogo({
      titulo: `Trocar a senha de ${u.login}`,
      botao: 'Trocar senha',
      html: `<div class="campos">${usuariosAba.camposSenha}
        <p class="apoio">${u.login === eu.login ? 'Suas outras sessões abertas (em outros computadores) vão sair.' : 'Quem estiver logado com este usuário vai precisar entrar de novo.'}</p></div>`,
      async confirmar(form) {
        const erroSenha = usuariosAba.conferirSenha(form);
        if (erroSenha) return erroSenha;
        await api(`/api/admin/usuarios/${encodeURIComponent(u.login)}/senha`, { method: 'POST', body: { senha: form.senha.value } });
        avisar('Senha trocada.');
        await usuariosAba.carregar();
      },
    });
  },

  ativar(u) {
    const desativando = u.ativo;
    return dialogo({
      titulo: desativando ? `Desativar ${u.login}?` : `Reativar ${u.login}?`,
      botao: desativando ? 'Desativar' : 'Reativar',
      perigo: desativando,
      html: desativando
        ? '<p>O usuário não consegue mais entrar, e quem estiver usando este login agora sai na hora. Dá para reativar depois, com a mesma senha.</p>'
        : '<p>O usuário volta a entrar com a senha que já tinha.</p>',
      async confirmar() {
        await api(`/api/admin/usuarios/${encodeURIComponent(u.login)}`, { method: 'PATCH', body: { ativo: !desativando } });
        avisar(desativando ? 'Usuário desativado.' : 'Usuário reativado.');
        await usuariosAba.carregar();
      },
    });
  },

  remover(u) {
    return dialogo({
      titulo: `Remover ${u.login}?`,
      botao: 'Remover usuário',
      perigo: true,
      html: `<p>O login "${esc(u.login)}" deixa de existir e quem estiver usando sai na hora. As ações dele continuam no registro.</p>
        <p class="apoio">Se for só por um tempo, prefira "Desativar".</p>`,
      async confirmar() {
        await api(`/api/admin/usuarios/${encodeURIComponent(u.login)}`, { method: 'DELETE' });
        avisar('Usuário removido.');
        await usuariosAba.carregar();
      },
    });
  },
};

// ================================================================== BALANÇA (zero automático)
const balancaAba = {
  montado: false,
  salvo: null, // o que está gravado no servidor (para saber se há mudança)

  async abrir() {
    if (!balancaAba.montado) balancaAba.montar();
    try {
      balancaAba.preencher(await api('/api/admin/zero-auto'));
    } catch (e) {
      avisar(e.message, 'erro');
    }
  },

  // Um ajuste numérico: rótulo e explicação à esquerda; − campo unidade + à direita.
  linha(nome, rotulo, ajuda, unidade, min, max, passo) {
    return `
      <div class="za-linha">
        <div class="za-texto">
          <label for="za-${nome}" class="za-rotulo">${rotulo}</label>
          <p class="za-ajuda" id="za-${nome}-ajuda">${ajuda}</p>
        </div>
        <div class="za-numero" role="group" aria-label="${rotulo}">
          <button type="button" class="za-passo" data-passo="-${passo}" data-campo="${nome}" aria-label="Diminuir ${passo} ${unidade}">−</button>
          <input type="number" id="za-${nome}" name="${nome}" min="${min}" max="${max}" step="${passo}" inputmode="numeric"
            aria-describedby="za-${nome}-ajuda" required>
          <span class="za-unidade" aria-hidden="true">${unidade}</span>
          <button type="button" class="za-passo" data-passo="${passo}" data-campo="${nome}" aria-label="Aumentar ${passo} ${unidade}">+</button>
        </div>
      </div>`;
  },

  montar() {
    balancaAba.montado = true;
    $('#aba-balanca').innerHTML = `
      <div class="aba-cab">
        <h2 id="t-balanca">Balança</h2>
        <p class="apoio">Zero automático: o agente zera sozinho a balança de conferência quando a tara do fim da venda fica longe do zero do AcruxPDV.</p>
        <details class="saiba-mais">
          <summary>Quando ele zera</summary>
          <p>Vale para tara mais leve ou mais pesada que o zero. Só com o self livre e a balança parada no mesmo peso, no máximo 1 vez por hora em cada caixa.</p>
        </details>
      </div>
      <form id="formZeroAuto" class="za-cartao" novalidate>
        <div class="za-topo">
          <div class="za-texto">
            <span class="za-rotulo" id="za-ligado-rotulo">Zero automático</span>
            <p class="za-ajuda">Chave geral: desligado, nenhum caixa zera sozinho.</p>
          </div>
          <label class="za-chave">
            <input type="checkbox" name="ligado" role="switch" aria-labelledby="za-ligado-rotulo">
            <span class="za-trilho" aria-hidden="true"><span class="za-bolinha"></span></span>
            <span class="za-estado" id="zaEstado"></span>
          </label>
        </div>
        <fieldset class="za-ajustes">
          <legend class="sr-only">Limites</legend>
          ${balancaAba.linha('minG', 'Diferença mínima', 'Abaixo disso é a variação normal da tara: não mexe.', 'g', 20, 1000, 5)}
          ${balancaAba.linha('maxG', 'Diferença máxima', 'Acima disso pode ser objeto no prato: só avisa o fiscal.', 'g', 20, 1000, 5)}
          ${balancaAba.linha('segundosLivre', 'Self livre há pelo menos', 'Tempo sem compra antes de zerar (30 a 3600 s).', 's', 30, 3600, 15)}
        </fieldset>
        <div class="za-faixa" aria-hidden="true">
          <div class="za-barra">
            <span class="za-seg za-normal"></span><span class="za-seg za-zera"></span><span class="za-seg za-avisa"></span>
          </div>
          <div class="za-marcas"><span class="za-marca" data-marca="0">0 g</span><span class="za-marca" data-marca="min"></span><span class="za-marca" data-marca="max"></span></div>
          <div class="za-legenda">
            <span><i class="za-normal"></i>Só acompanha</span><span><i class="za-zera"></i>Zera sozinho</span><span><i class="za-avisa"></i>Só avisa o fiscal</span>
          </div>
        </div>
        <div class="za-rodape">
          <p class="za-resumo" id="zeroAutoResumo" aria-live="polite"></p>
          <div class="za-botoes">
            <button type="button" id="zaDescartar" hidden>Descartar</button>
            <button type="submit" class="primario" id="zaSalvar">Salvar alterações</button>
          </div>
        </div>
        <p class="za-nota">Vale nos caixas com agente 1.28.10 ou mais novo e <span class="mono">ZERO_AUTOMATICO=1</span>. Muda em até 5 segundos, sem reinstalar.</p>
      </form>`;
    const f = $('#formZeroAuto');
    f.addEventListener('input', () => balancaAba.atualizar());
    f.addEventListener('click', (e) => {
      const b = e.target.closest('.za-passo');
      if (!b) return;
      const campo = f[b.dataset.campo];
      const novo = Math.min(Number(campo.max), Math.max(Number(campo.min), (Number(campo.value) || 0) + Number(b.dataset.passo)));
      campo.value = novo;
      balancaAba.atualizar();
    });
    $('#zaDescartar').onclick = () => balancaAba.preencher(balancaAba.salvo);
    f.addEventListener('submit', async (e) => {
      e.preventDefault();
      const erro = balancaAba.erro();
      if (erro) return avisar(erro, 'erro');
      $('#zaSalvar').disabled = true;
      try {
        balancaAba.preencher(await api('/api/admin/zero-auto', { method: 'PUT', body: balancaAba.valores() }));
        avisar('Zero automático salvo: os caixas recebem em até 5 segundos.');
      } catch (err) {
        avisar(err.message, 'erro');
        balancaAba.atualizar();
      }
    });
  },

  valores() {
    const f = $('#formZeroAuto');
    return { ligado: f.ligado.checked, minG: Number(f.minG.value), maxG: Number(f.maxG.value), segundosLivre: Number(f.segundosLivre.value) };
  },

  erro() {
    const v = balancaAba.valores();
    if (!v.minG || !v.maxG || !v.segundosLivre) return 'Preencha os três valores.';
    if (v.minG < 20) return 'O mínimo não pode ser menor que 20 g.';
    if (v.maxG > 1000) return 'O máximo não pode passar de 1000 g.';
    if (v.minG >= v.maxG) return 'O mínimo precisa ser menor que o máximo.';
    if (v.segundosLivre < 30 || v.segundosLivre > 3600) return 'O tempo com o self livre vai de 30 a 3600 segundos.';
    return '';
  },

  preencher(z) {
    balancaAba.salvo = { ligado: z.ligado, minG: z.minG, maxG: z.maxG, segundosLivre: z.segundosLivre };
    const f = $('#formZeroAuto');
    f.ligado.checked = z.ligado;
    f.minG.value = z.minG;
    f.maxG.value = z.maxG;
    f.segundosLivre.value = z.segundosLivre;
    balancaAba.atualizar();
  },

  atualizar() {
    const f = $('#formZeroAuto');
    const v = balancaAba.valores();
    const erro = balancaAba.erro();
    const mudou = balancaAba.salvo && JSON.stringify(v) !== JSON.stringify(balancaAba.salvo);
    f.classList.toggle('desligado', !v.ligado);
    $('#zaEstado').textContent = v.ligado ? 'Ligado' : 'Desligado';
    for (const n of ['minG', 'maxG']) f[n].setAttribute('aria-invalid', String(Boolean(erro) && /mínimo|máximo|três/.test(erro)));
    f.segundosLivre.setAttribute('aria-invalid', String(/tempo|três/.test(erro)));
    // Faixa: escala até 1,5 x o máximo, para sobrar espaço do "só avisa".
    const fim = Math.max(v.maxG * 1.5, 100);
    const pct = (g) => `${Math.min(100, Math.max(0, (g / fim) * 100))}%`;
    const ok = !erro;
    f.style.setProperty('--za-min', ok ? pct(v.minG) : '33%');
    f.style.setProperty('--za-max', ok ? pct(v.maxG) : '66%');
    $('[data-marca="min"]', f).textContent = ok ? `${v.minG} g` : '';
    $('[data-marca="max"]', f).textContent = ok ? `${v.maxG} g` : '';
    $('#zeroAutoResumo').textContent = erro
      ? erro
      : !v.ligado
        ? 'Desligado: nenhum caixa zera sozinho. Os alertas da balança continuam normais.'
        : `Zera quando a tara ficar de ${v.minG} a ${v.maxG} g longe do zero e o self estiver livre há ${balancaAba.tempo(v.segundosLivre)}.`;
    $('#zeroAutoResumo').classList.toggle('erro', Boolean(erro));
    $('#zaDescartar').hidden = !mudou;
    $('#zaSalvar').disabled = !mudou;
    $('#zaSalvar').textContent = mudou ? 'Salvar alterações' : 'Salvo';
  },

  tempo(s) {
    if (s < 60) return `${s} s`;
    const m = Math.floor(s / 60);
    const r = s % 60;
    return r ? `${m} min ${r} s` : `${m} min`;
  },
};

// ================================================================== REGISTRO
const registro = {
  tipos: {},
  eventos: [],
  montado: false,
  acabou: false,
  periodo: '7',

  async abrir() {
    if (!registro.montado) await registro.montar();
    await registro.buscar();
  },

  async montar() {
    registro.montado = true;
    const hoje = new Date().toISOString().slice(0, 10);
    $('#aba-registro').innerHTML = `
      <div class="aba-cab">
        <h2 id="t-registro">Registro de ações</h2>
        <p class="apoio">Quem fez o quê no painel e nos caixas. Guardado por 12 meses.</p>
        <details class="saiba-mais">
          <summary>O que entra no registro</summary>
          <p>Entradas no painel (e as recusadas), alertas abertos e resolvidos, quem atendeu e liberou, quem abriu a tela de um caixa, ações dos agentes (tara, histórico, atualização) e as mudanças feitas nesta área.</p>
        </details>
      </div>
      <form class="barra-filtros filtros-registro" id="formRegistro">
        <div class="segmentos" id="regPeriodo" role="group" aria-label="Período">
          ${[['1', 'Hoje'], ['7', '7 dias'], ['30', '30 dias'], ['90', '90 dias'], ['x', 'Escolher datas']].map(([v, t]) => `<button type="button" data-periodo="${v}" aria-pressed="${v === registro.periodo}">${t}</button>`).join('')}
        </div>
        <label class="campo-inline datas" hidden>De <input type="date" name="de" value="${hoje}"></label>
        <label class="campo-inline datas" hidden>Até <input type="date" name="ate" value="${hoje}"></label>
        <label class="campo-inline">Tipo <select name="tipo"><option value="">Todos</option></select></label>
        <label class="campo-inline">Usuário <select name="usuario"><option value="">Todos</option></select></label>
        <label class="campo-inline">Loja <select name="loja"><option value="">Todas</option></select></label>
        <label class="campo-inline">Caixa <input name="caixa" placeholder="16-13" size="7" class="mono"></label>
      </form>
      <div class="adm-kpis kpis-registro" id="regNumeros" hidden></div>
      <div class="adm-bloco">
        <div class="bloco-cab"><h3><svg class="ico" aria-hidden="true"><use href="#i-registro"/></svg>Ações <span class="apoio" id="regContagem" aria-live="polite"></span></h3></div>
        <div class="tabela-wrap"><table class="tabela tabela-registro">
          <thead><tr><th scope="col" class="col-hora">Hora</th><th scope="col" class="col-oque">O que</th><th scope="col">Quem</th><th scope="col">Caixa</th><th scope="col">Detalhe</th><th scope="col">IP</th></tr></thead>
          <tbody id="linhasRegistro"><tr><td colspan="6" class="vazio-tabela">Carregando…</td></tr></tbody>
        </table></div>
        <div class="mais-registro"><button id="btnMaisRegistro" hidden>Carregar mais antigos</button></div>
      </div>`;
    const f = $('#formRegistro');
    const [usuarios, cadastrados, cad] = await Promise.all([api('/api/admin/eventos/usuarios'), api('/api/admin/usuarios'), api('/api/admin/cadastro')]);
    // Usuários cadastrados primeiro; nomes que só aparecem no registro (tentativas de entrada
    // recusadas, contas já removidas) ficam num grupo à parte, para não misturar.
    const logins = new Set(cadastrados.map((u) => u.login));
    const outros = usuarios.filter((u) => !logins.has(u));
    f.usuario.innerHTML +=
      `<optgroup label="Usuários cadastrados">${[...logins].sort().map((u) => `<option>${esc(u)}</option>`).join('')}</optgroup>` +
      (outros.length ? `<optgroup label="Removidos ou entradas recusadas">${outros.map((u) => `<option>${esc(u)}</option>`).join('')}</optgroup>` : '');
    f.loja.innerHTML += cad.lojas.map((l) => `<option value="${l.codigo}">${pad3(l.codigo)} · ${esc(l.nome)}</option>`).join('');
    let timer;
    $('#regPeriodo').addEventListener('click', (e) => {
      const b = e.target.closest('[data-periodo]');
      if (!b) return;
      registro.periodo = b.dataset.periodo;
      for (const x of $$('[data-periodo]', f)) x.setAttribute('aria-pressed', String(x === b));
      for (const d of $$('.datas', f)) d.hidden = registro.periodo !== 'x';
      registro.buscar();
    });
    f.addEventListener('input', (e) => {
      clearTimeout(timer);
      timer = setTimeout(() => registro.buscar(), e.target.name === 'caixa' ? 400 : 0);
    });
    f.addEventListener('submit', (e) => e.preventDefault());
    $('#btnMaisRegistro').onclick = () => registro.buscar(true);
  },

  filtros() {
    const f = $('#formRegistro');
    let de;
    let ate = Date.now();
    if (registro.periodo === 'x') {
      de = new Date(`${f.de.value}T00:00:00`).getTime();
      ate = new Date(`${f.ate.value}T23:59:59.999`).getTime();
    } else if (registro.periodo === '1') {
      const d = new Date();
      d.setHours(0, 0, 0, 0);
      de = d.getTime();
    } else de = Date.now() - Number(registro.periodo) * 864e5;
    return { de, ate, tipo: f.tipo.value, usuario: f.usuario.value, loja: f.loja.value, caixa: f.caixa.value.trim() };
  },

  async buscar(mais = false) {
    const p = registro.filtros();
    if (mais && registro.eventos.length) p.ate = registro.eventos[registro.eventos.length - 1].t - 1;
    const qs = new URLSearchParams(Object.entries({ ...p, limite: 200, resumo: mais ? '' : '1' }).filter(([, v]) => v !== '' && v != null));
    let r;
    try {
      r = await api(`/api/admin/eventos?${qs}`);
    } catch (e) {
      $('#linhasRegistro').innerHTML = `<tr><td colspan="6" class="vazio-tabela">Não foi possível carregar: ${esc(e.message)}</td></tr>`;
      return;
    }
    const f = $('#formRegistro');
    if (!Object.keys(registro.tipos).length) {
      registro.tipos = r.tipos;
      f.tipo.innerHTML += Object.entries(r.tipos)
        .map(([k, v]) => `<option value="${k}">${esc(v)}</option>`)
        .join('');
    }
    registro.eventos = mais ? [...registro.eventos, ...r.eventos] : r.eventos;
    if (r.resumo) registro.numeros(r.resumo);
    const temMais = r.eventos.length >= 200;
    $('#btnMaisRegistro').hidden = !temMais;
    const n = registro.eventos.length;
    $('#regContagem').textContent = n ? `${n.toLocaleString('pt-BR')} ${n === 1 ? 'ação' : 'ações'}${temMais ? ', as mais recentes' : ''}` : '';
    // Uma linha de dia ("Hoje", "Ontem", "sexta, 14/11") antes das ações daquele dia.
    let diaAnterior = '';
    $('#linhasRegistro').innerHTML = n
      ? registro.eventos.map((ev) => {
        const dia = new Date(ev.t).toDateString();
        const cab = dia !== diaAnterior ? `<tr class="dia-registro"><th colspan="6" scope="colgroup">${registro.nomeDia(ev.t)}</th></tr>` : '';
        diaAnterior = dia;
        return cab + registro.linha(ev);
      }).join('')
      : '<tr><td colspan="6" class="vazio-tabela">Nada registrado com esses filtros. O registro começou a ser gravado nesta versão do painel; o histórico anterior está nos arquivos da pasta log.</td></tr>';
  },

  // Cartões do topo, no desenho dos Indicadores: o período inteiro (não só as linhas carregadas),
  // com os filtros de usuário, loja e caixa.
  numeros(r) {
    const s = (...tipos) => tipos.reduce((a, t) => a + (r[t] || 0), 0);
    const fmt = (n) => n.toLocaleString('pt-BR');
    const total = Object.values(r).reduce((a, n) => a + n, 0);
    const rotPeriodo = { 1: 'hoje', 7: 'nos últimos 7 dias', 30: 'nos últimos 30 dias', 90: 'nos últimos 90 dias', x: 'nas datas escolhidas' }[registro.periodo];
    const cartoes = [
      ['Ações no período', total, rotPeriodo, true],
      ['Alertas', s('alerta'), `${fmt(s('atender'))} atendidos pelo painel`],
      ['Entradas no painel', s('login'), s('login_recusado') ? `${fmt(s('login_recusado'))} recusadas` : 'nenhuma recusada'],
      ['Telas abertas', s('tela'), s('tela_falha') ? `${fmt(s('tela_falha'))} sem conexão` : 'todas conectaram'],
      ['Balança', s('tara_manual', 'tara_auto', 'tara_pendente', 'tara_atrasada', 'leitura_balanca', 'zero_balanca'), `${fmt(s('tara_manual'))} taras manuais`],
      ['Mudanças', s('cadastro', 'usuario', 'disposicao', 'tara_config', 'zero_auto_config', 'atualizacao_agente', 'vozes'), 'cadastro, usuários e ajustes'],
    ];
    const el = $('#regNumeros');
    el.hidden = false;
    el.innerHTML = cartoes
      .map(([rot, val, sub, principal]) => `<div class="adm-kpi${principal ? ' principal' : ''}"><span class="rot">${rot}</span><b>${fmt(val)}</b><span class="sub">${sub}</span></div>`)
      .join('');
  },

  nomeDia(t) {
    const d = new Date(t);
    const hoje = new Date();
    const ontem = new Date(Date.now() - 864e5);
    const data = d.toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit', year: d.getFullYear() === hoje.getFullYear() ? undefined : 'numeric' });
    if (d.toDateString() === hoje.toDateString()) return `Hoje · ${data}`;
    if (d.toDateString() === ontem.toDateString()) return `Ontem · ${data}`;
    const semana = d.toLocaleDateString('pt-BR', { weekday: 'long' });
    return `${semana.charAt(0).toUpperCase()}${semana.slice(1)} · ${data}`;
  },

  linha(ev) {
    const caixa = ev.caixa ? (() => {
      const [l, p] = ev.caixa.split('-');
      return `Loja ${pad3(l)} · PDV ${pad3(p)}`;
    })() : '';
    const classe = { login_recusado: 'sit sit-alerta', alerta: 'sit sit-alerta', tela: 'sit sit-venda' }[ev.tipo] || '';
    return `<tr>
      <td class="nowrap mono" title="${dataHora(ev.t)}">${new Date(ev.t).toLocaleTimeString('pt-BR')}</td>
      <td>${classe ? `<span class="${classe}">${esc(registro.tipos[ev.tipo] || ev.tipo)}</span>` : esc(registro.tipos[ev.tipo] || ev.tipo)}</td>
      <td class="mono">${ev.usuario ? esc(ev.usuario) : '<span class="apoio">—</span>'}</td>
      <td class="nowrap">${caixa}</td>
      <td>${esc(ev.detalhe || '')}</td>
      <td class="mono apoio">${esc(ev.ip || '')}</td>
    </tr>`;
  },
};

iniciar();

// ================================================================== VOZES DOS SELFS
// As falas do self ficam no servidor do painel (vozes/ = padrão, data/vozes/arquivos = enviadas
// pela TI). O agente 1.30+ confere a pasta resource do AcruxPDV a cada 5 min e repõe o que faltar
// (depois de atualização do Acrux ou caixa formatado). Ver server/vozes.js.
const ESTADO_VOZES = {
  ok: ['sit-ok', 'Em dia'],
  restaurado: ['sit-ok', 'Restaurou'],
  restaurando: ['sit-neutro', 'Restaurando'],
  erro: ['sit-critico', 'Erro'],
  desligado: ['sit-neutro', 'Desligado'],
  sem_ajudante: ['sit-alerta', 'Sem o ajudante root'],
};

const vozesAba = {
  montado: false,
  dados: null,
  timer: null,

  async abrir() {
    if (!vozesAba.montado) vozesAba.montar();
    await vozesAba.carregar();
    clearInterval(vozesAba.timer);
    vozesAba.timer = setInterval(() => abaAtual === 'vozes' ? vozesAba.carregar() : clearInterval(vozesAba.timer), 15e3);
  },

  async carregar() {
    try {
      vozesAba.dados = await api('/api/admin/vozes');
      vozesAba.desenhar();
    } catch (e) {
      avisar(e.message, 'erro');
    }
  },

  montar() {
    vozesAba.montado = true;
    $('#aba-vozes').innerHTML = `
      <div class="aba-cab">
        <h2 id="t-vozes">Vozes dos selfs</h2>
        <p class="apoio">As falas do self ficam guardadas aqui no painel. O agente confere cada self a cada 5 minutos e repõe as vozes que sumirem (atualização do AcruxPDV ou caixa formatado), sem parar a venda.</p>
        <details class="saiba-mais">
          <summary>Como funciona</summary>
          <p>O AcruxPDV toca primeiro o arquivo da pasta <span class="mono">/c5client/AcruxPDV/resource</span>; se não houver, usa a voz de fábrica. O agente (1.30 ou mais novo) grava lá as vozes desta lista. O agradecimento do fim da compra vai com o nome de cada loja.</p>
          <p>Trocar uma voz aqui chega em todos os selfs em até 5 minutos. "Voltar ao padrão" devolve a voz que veio com o painel.</p>
        </details>
      </div>
      <div class="za-cartao vz-cartao">
        <div class="za-topo">
          <div class="za-texto">
            <span class="za-rotulo" id="vz-ligado-rotulo">Repor as vozes nos selfs</span>
            <p class="za-ajuda">Desligado, o agente não mexe na pasta resource (as vozes que já estão lá continuam).</p>
          </div>
          <label class="za-chave">
            <input type="checkbox" id="vzLigado" role="switch" aria-labelledby="vz-ligado-rotulo">
            <span class="za-trilho" aria-hidden="true"><span class="za-bolinha"></span></span>
            <span class="za-estado" id="vzEstado"></span>
          </label>
        </div>
      </div>
      <div class="adm-kpis vz-kpis" id="vzKpis"></div>
      <h3 class="vz-titulo">Selfs</h3>
      <div class="tabela-wrap"><table class="tabela">
        <thead><tr><th scope="col">Caixa</th><th scope="col">Vozes</th><th scope="col">Detalhe</th><th scope="col">Conferido</th></tr></thead>
        <tbody id="vzCaixas"></tbody>
      </table></div>
      <div class="vz-cab-arquivos">
        <h3 class="vz-titulo">Arquivos</h3>
        <button class="primario" id="vzAdicionar">Adicionar voz</button>
      </div>
      <p class="apoio">MP3 de até 2 MB. O nome do arquivo é o que o AcruxPDV procura (grupo <span class="mono">AudioSelfCk</span> do tb_parametro); para uma loja nova, envie <span class="mono">agradecimento_loja&lt;número&gt;.mp3</span>.</p>
      <div class="tabela-wrap"><table class="tabela">
        <thead><tr><th scope="col">Voz</th><th scope="col">Ouvir</th><th scope="col">Origem</th><th scope="col"><span class="sr-only">Ações</span></th></tr></thead>
        <tbody id="vzArquivos"></tbody>
      </table></div>
      <input type="file" id="vzArquivo" accept="audio/mpeg,.mp3" hidden>`;

    $('#vzLigado').addEventListener('change', async (e) => {
      const valor = e.target.checked;
      if (!valor) {
        const ok = await dialogo({
          titulo: 'Desligar a reposição das vozes?',
          botao: 'Desligar',
          perigo: true,
          html: '<p>Os selfs deixam de conferir as vozes. Se o AcruxPDV for atualizado ou o caixa formatado, ele volta às vozes de fábrica até você ligar de novo.</p>',
        });
        if (!ok) return (e.target.checked = true);
      }
      try {
        await api('/api/admin/vozes/ligado', { method: 'PUT', body: { ligado: valor } });
        avisar(valor ? 'Reposição das vozes ligada. Os selfs conferem em até 5 minutos.' : 'Reposição das vozes desligada.');
        vozesAba.carregar();
      } catch (err) {
        e.target.checked = !valor;
        avisar(err.message, 'erro');
      }
    });

    $('#vzAdicionar').addEventListener('click', () => vozesAba.adicionar());
    $('#vzArquivos').addEventListener('click', (e) => {
      const b = e.target.closest('button');
      if (!b) return;
      if (b.dataset.trocar) vozesAba.escolher(b.dataset.trocar);
      if (b.dataset.padrao) vozesAba.voltar(b.dataset.padrao, b.dataset.temPadrao === '1');
    });
    $('#vzArquivo').addEventListener('change', async (e) => {
      const arq = e.target.files[0];
      const nome = e.target.dataset.nome;
      e.target.value = '';
      if (arq && nome) await vozesAba.enviar(nome, arq).then(() => avisar(`Voz ${nome} trocada. Chega aos selfs em até 5 minutos.`)).catch((err) => avisar(err.message, 'erro'));
    });
  },

  nomeLoja(n) {
    return vozesAba.dados?.caixas.find((c) => c.loja === n)?.nomeLoja || '';
  },

  // Agente que não manda "vozes": versão antiga (antes da 1.30) ou sem contato.
  semInfo(c) {
    if (!c.online) return ['sit-neutro', 'Sem contato', 'o self não está conversando com o painel'];
    const [a, b] = String(c.versao || '0').split('.').map(Number);
    if (a < 1 || (a === 1 && b < 30)) return ['sit-alerta', 'Agente antigo', `agente ${c.versao || '?'}: atualize para 1.30 em "Saúde dos agentes"`];
    return ['sit-neutro', 'Aguardando', 'a primeira conferência sai em instantes'];
  },

  estadoDe(c) {
    const v = c.vozes;
    if (!v) return vozesAba.semInfo(c);
    const [classe, rotulo] = ESTADO_VOZES[v.estado] || ['sit-neutro', v.estado];
    let det = v.texto || '';
    if (v.estado === 'ok' && c.esperado && v.versao && v.versao !== c.esperado) det = 'tem voz nova no painel: troca na próxima conferência';
    return [classe, rotulo, det];
  },

  desenhar() {
    const d = vozesAba.dados;
    $('#vzLigado').checked = d.ligado;
    $('#vzEstado').textContent = d.ligado ? 'Ligado' : 'Desligado';
    $('#vzAdicionar').disabled = false;

    const estados = d.caixas.map((c) => ({ c, e: vozesAba.estadoDe(c) }));
    const conta = (f) => estados.filter(f).length;
    const emDia = conta(({ e }) => e[0] === 'sit-ok');
    const problema = conta(({ e }) => e[0] === 'sit-critico' || e[0] === 'sit-alerta');
    $('#vzKpis').innerHTML = `
      <div class="adm-kpi"><span class="rot">Selfs com as vozes em dia</span><b>${emDia}<span class="apoio"> de ${d.caixas.length}</span></b></div>
      <div class="adm-kpi"><span class="rot">Precisam de atenção</span><b class="${problema ? 'sit-alerta' : ''}">${problema}</b><span class="sub">erro, agente antigo ou sem ajudante</span></div>
      <div class="adm-kpi"><span class="rot">Arquivos</span><b>${d.arquivos.length}</b><span class="sub">${d.arquivos.filter((a) => a.origem === 'enviado').length} enviados pela TI</span></div>`;

    const ordem = { 'sit-critico': 0, 'sit-alerta': 1, 'sit-neutro': 2, 'sit-ok': 3 };
    const linhas = estados
      .sort((x, y) => ordem[x.e[0]] - ordem[y.e[0]] || x.c.loja - y.c.loja || x.c.pdv - y.c.pdv)
      .map(({ c, e: [classe, rotulo, det] }) => `<tr>
        <th scope="row"><span class="caixa-id">Loja ${pad3(c.loja)} · PDV ${pad3(c.pdv)}</span>${c.nomeLoja ? `<span class="apoio bloco">${esc(c.nomeLoja)}</span>` : ''}</th>
        <td><span class="sit ${classe}">${esc(rotulo)}</span></td>
        <td>${det ? esc(det) : '<span class="apoio">—</span>'}</td>
        <td title="${c.vozes?.em ? dataHora(c.vozes.em) : ''}">${c.vozes?.em ? quando(c.vozes.em) : '—'}</td>
      </tr>`);
    const html = linhas.length ? linhas.join('') : '<tr><td colspan="4" class="vazio-tabela">Nenhum self com agente ainda.</td></tr>';
    const corpo = $('#vzCaixas');
    if (corpo.dataset.html !== html) corpo.innerHTML = corpo.dataset.html = html;

    // Arquivos: agradecimentos por loja primeiro, depois as falas.
    const lojaDe = (n) => Number(/^agradecimento_loja(\d+)\.mp3$/.exec(n)?.[1] || 0);
    const agradece = d.arquivos.filter((a) => a.nome === 'agradecimento.mp3' || lojaDe(a.nome)).sort((a, b) => lojaDe(a.nome) - lojaDe(b.nome));
    const falas = d.arquivos.filter((a) => !agradece.includes(a));
    const linhaArq = (a) => {
      const loja = lojaDe(a.nome);
      const rotulo = a.nome === 'agradecimento.mp3' ? 'Agradecimento (padrão, lojas sem o seu)' : loja ? `Agradecimento · Loja ${pad3(loja)}${vozesAba.nomeLoja(loja) ? ` ${esc(vozesAba.nomeLoja(loja))}` : ''}` : '';
      const origem = a.origem === 'enviado' ? `Enviada por ${esc(a.por || '?')}<span class="apoio bloco">${a.em ? dataHora(a.em) : ''}</span>` : '<span class="apoio">Padrão</span>';
      return `<tr>
        <th scope="row">${rotulo ? `<span class="caixa-id">${rotulo}</span>` : ''}<span class="mono ${rotulo ? 'apoio bloco' : ''}">${esc(a.nome)}</span>${a.fala ? `<span class="apoio bloco">"${esc(a.fala)}"</span>` : ''}</th>
        <td><audio controls preload="none" src="/api/admin/vozes/arquivo/${encodeURIComponent(a.nome)}?v=${a.sha256.slice(0, 8)}" aria-label="Ouvir ${esc(a.nome)}"></audio></td>
        <td>${origem}</td>
        <td class="acoes-linha"><button class="texto" data-trocar="${esc(a.nome)}">Trocar</button>${
          a.origem === 'enviado' ? `<button class="texto perigo-texto" data-padrao="${esc(a.nome)}" data-tem-padrao="${a.temPadrao ? 1 : 0}">${a.temPadrao ? 'Voltar ao padrão' : 'Remover'}</button>` : ''
        }</td>
      </tr>`;
    };
    const grupo = (titulo, itens) => (itens.length ? `<tr class="linha-grupo"><td colspan="4"><b>${titulo}</b></td></tr>${itens.map(linhaArq).join('')}` : '');
    const htmlArq = grupo('Agradecimento por loja', agradece) + grupo('Falas', falas) || '<tr><td colspan="4" class="vazio-tabela">Nenhuma voz no painel.</td></tr>';
    const corpoArq = $('#vzArquivos');
    // Não redesenha enquanto alguém ouve (o player recomeçaria).
    const tocando = $$('audio', corpoArq).some((x) => !x.paused);
    if (corpoArq.dataset.html !== htmlArq && !tocando) corpoArq.innerHTML = corpoArq.dataset.html = htmlArq;
  },

  escolher(nome) {
    const inp = $('#vzArquivo');
    inp.dataset.nome = nome;
    inp.click();
  },

  async enviar(nome, arq) {
    if (arq.size > 2 * 1024 * 1024) throw new Error('Arquivo grande demais (até 2 MB por voz).');
    const r = await fetch(`/api/admin/vozes/arquivo/${encodeURIComponent(nome)}`, { method: 'PUT', headers: { 'Content-Type': 'audio/mpeg' }, body: arq });
    if (r.status === 401) {
      mostrarLogin('Sua sessão terminou. Entre de novo.');
      throw new Error('Sessão encerrada');
    }
    const dados = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(dados.erro || `Erro ${r.status}`);
    await vozesAba.carregar();
  },

  async voltar(nome, temPadrao) {
    const ok = await dialogo({
      titulo: temPadrao ? `Voltar ${nome} ao padrão?` : `Remover ${nome}?`,
      botao: temPadrao ? 'Voltar ao padrão' : 'Remover',
      perigo: true,
      html: temPadrao
        ? '<p>A voz enviada é apagada do painel e os selfs voltam a tocar a voz padrão em até 5 minutos.</p>'
        : '<p>Esta voz não tem versão padrão. Ela sai do painel, mas o arquivo que já está nos selfs continua lá até o caixa ser formatado.</p>',
      confirmar: async () => {
        await api(`/api/admin/vozes/arquivo/${encodeURIComponent(nome)}`, { method: 'DELETE' });
      },
    });
    if (ok) {
      avisar(temPadrao ? `${nome} voltou ao padrão.` : `${nome} removida.`);
      vozesAba.carregar();
    }
  },

  adicionar() {
    return dialogo({
      titulo: 'Adicionar voz',
      botao: 'Enviar',
      html: `
        <label>Nome do arquivo
          <input name="nome" required placeholder="agradecimento_loja25.mp3" pattern="[a-z0-9_]{1,48}\\.mp3" autocomplete="off" spellcheck="false">
        </label>
        <p class="apoio">Letras minúsculas, números e _ , terminando em .mp3. Se já existir, a voz é trocada.</p>
        <label>Arquivo MP3
          <input name="arquivo" type="file" accept="audio/mpeg,.mp3" required>
        </label>`,
      confirmar: async (f) => {
        const nome = f.nome.value.trim().toLowerCase();
        if (!/^[a-z0-9_]{1,48}\.mp3$/.test(nome)) return 'Nome inválido: use letras minúsculas, números e _ , terminando em .mp3.';
        const arq = f.arquivo.files[0];
        if (!arq) return 'Escolha o arquivo MP3.';
        await vozesAba.enviar(nome, arq);
        avisar(`Voz ${nome} enviada. Chega aos selfs em até 5 minutos.`);
      },
    });
  },
};

// ================================================================== DÚVIDAS E SUGESTÕES
// O que fiscais, gerentes e TI escrevem pelo botão "Dúvidas e sugestões"; a TI responde aqui
// e a resposta aparece para a pessoa na mesma janela em que ela escreveu.
const duvidasAba = {
  itens: [],
  filtro: 'aberta',
  tipo: '',
  montado: false,
  ROTULO: { aberta: 'Aguardando resposta', respondida: 'Respondida', resolvida: 'Resolvida' },
  TIPOS: { duvida: 'Dúvida', sugestao: 'Sugestão' },

  async abrir() {
    if (!duvidasAba.montado) duvidasAba.montar();
    await duvidasAba.carregar();
  },

  /** Número no menu: mensagens esperando a TI. */
  async contar() {
    try {
      const { itens } = await api('/api/admin/duvidas');
      duvidasAba.marcarContagem(itens);
    } catch {}
  },
  marcarContagem(itens) {
    const n = itens.filter((d) => d.status === 'aberta').length;
    const b = $('#contDuvidas');
    b.hidden = !n;
    b.textContent = n > 99 ? '99+' : String(n);
    b.title = `${n} ${n === 1 ? 'mensagem esperando' : 'mensagens esperando'} resposta`;
  },

  montar() {
    duvidasAba.montado = true;
    $('#aba-duvidas').innerHTML = `
      <div class="aba-cab">
        <h2 id="t-duvidas">Dúvidas e sugestões</h2>
        <p class="apoio">O que fiscais, gerentes e TI escreveram pelo botão Dúvidas e sugestões. A resposta aparece para a pessoa na janela em que ela escreveu.</p>
      </div>
      <div class="adm-kpis" id="dvNumeros"></div>
      <form class="barra-filtros filtros-registro" id="formDuvidas">
        <div class="segmentos" id="dvSituacao" role="group" aria-label="Situação">
          ${[['aberta', 'Aguardando'], ['respondida', 'Respondidas'], ['resolvida', 'Resolvidas'], ['', 'Todas']].map(([v, t]) => `<button type="button" data-situacao="${v}" aria-pressed="${v === duvidasAba.filtro}">${t}</button>`).join('')}
        </div>
        <label class="campo-inline">Tipo <select name="tipo"><option value="">Todos</option><option value="duvida">Dúvidas</option><option value="sugestao">Sugestões</option></select></label>
      </form>
      <div class="adm-bloco">
        <div class="bloco-cab"><h3><svg class="ico" aria-hidden="true"><use href="#i-duvidas"/></svg>Mensagens <span class="apoio" id="dvContagem" aria-live="polite"></span></h3></div>
        <ol class="dv-adm-lista" id="dvLista"><li class="vazio-tabela">Carregando…</li></ol>
      </div>
      <div class="adm-bloco">
        <div class="bloco-cab com-acao"><h3><svg class="ico" aria-hidden="true"><use href="#i-duvidas"/></svg>Perguntas frequentes <span class="apoio" id="faqContagem"></span></h3><button type="button" id="btnNovaFaq">Nova pergunta</button></div>
        <p class="apoio dv-adm-explica">Aparecem para quem está escrevendo uma dúvida parecida ("Isso responde?") e na lista da janela Dúvidas e sugestões. Para guardar uma resposta aqui, marque "Guardar nas perguntas frequentes" ao responder.</p>
        <ol class="dv-adm-lista" id="faqLista"><li class="vazio-tabela">Carregando…</li></ol>
      </div>
      <div class="adm-bloco" id="dvAssistente"></div>`;
    $('#btnNovaFaq').onclick = () => duvidasAba.editarFaq(null);
    $('#faqLista').addEventListener('click', (e) => {
      const b = e.target.closest('[data-faq]');
      if (!b) return;
      const q = duvidasAba.faq.find((x) => x.id === b.dataset.id);
      if (q) (b.dataset.faq === 'editar' ? duvidasAba.editarFaq : duvidasAba.removerFaq)(q);
    });
    $('#dvSituacao').addEventListener('click', (e) => {
      const b = e.target.closest('[data-situacao]');
      if (!b) return;
      duvidasAba.filtro = b.dataset.situacao;
      for (const x of $$('[data-situacao]')) x.setAttribute('aria-pressed', String(x === b));
      duvidasAba.desenhar();
    });
    $('#formDuvidas').tipo.addEventListener('change', (e) => {
      duvidasAba.tipo = e.target.value;
      duvidasAba.desenhar();
    });
    $('#dvLista').addEventListener('click', (e) => {
      const b = e.target.closest('[data-acao]');
      if (!b) return;
      const d = duvidasAba.itens.find((x) => x.id === b.dataset.id);
      if (!d) return;
      if (b.dataset.acao === 'responder') duvidasAba.responder(d);
      else duvidasAba.mudar(d, b.dataset.acao);
    });
  },

  faq: [],

  async carregar() {
    const [{ itens, assistente }, { itens: faq, espaco }] = await Promise.all([api('/api/admin/duvidas'), api('/api/admin/perguntas')]);
    duvidasAba.espaco = espaco || 0;
    duvidasAba.itens = itens;
    duvidasAba.faq = faq;
    duvidasAba.marcarContagem(itens);
    const qtd = (f) => itens.filter(f).length;
    const ajudou = faq.reduce((s, q) => s + (q.usos || 0), 0);
    const numeros = [
      ['Aguardando resposta', qtd((d) => d.status === 'aberta'), 'ninguém respondeu ainda', true],
      ['Dúvidas', qtd((d) => d.tipo === 'duvida'), 'no total'],
      ['Sugestões', qtd((d) => d.tipo === 'sugestao'), 'no total'],
      ['Resolvidas', qtd((d) => d.status === 'resolvida'), `de ${itens.length} ${itens.length === 1 ? 'mensagem' : 'mensagens'}`],
      ['Resolvidas sem a TI', ajudou + qtd((d) => d.ia === 'respondeu' && !d.pediuTi), 'pelas perguntas frequentes ou pelo assistente'],
    ];
    $('#dvNumeros').innerHTML = numeros
      .map(([rot, val, sub, principal]) => `<div class="adm-kpi${principal ? ' principal' : ''}"><span class="rot">${rot}</span><b>${val}</b><span class="sub">${sub}</span></div>`)
      .join('');
    duvidasAba.desenhar();
    duvidasAba.desenharFaq();
    duvidasAba.desenharAssistente(assistente);
  },

  PERFIS_FAQ: [['supervisor', 'Fiscal'], ['gerente', 'Gerente'], ['admin', 'TI']],
  rotuloPerfis(perfis) {
    if (!perfis?.length) return 'todos os perfis';
    return perfis.map((p) => duvidasAba.PERFIS_FAQ.find(([v]) => v === p)?.[1] || p).join(', ');
  },

  desenharFaq() {
    const faq = duvidasAba.faq;
    $('#faqContagem').textContent = `${faq.length} ${faq.length === 1 ? 'pergunta' : 'perguntas'}${duvidasAba.espaco ? ` · fotos e vídeos ocupam ${tamanhoMb(duvidasAba.espaco)}` : ''}`;
    if (!faq.length) {
      $('#faqLista').innerHTML = '<li class="vazio-tabela">Nenhuma pergunta guardada ainda.</li>';
      return;
    }
    $('#faqLista').innerHTML = faq
      .map(
        (q) => `<li class="dv-adm-item">
          <div class="dv-adm-cab">
            <span class="dv-adm-tipo">${esc(q.pergunta)}</span>
            <span class="apoio dv-adm-quando">${q.usos ? `resolveu ${q.usos} ${q.usos === 1 ? 'vez' : 'vezes'}` : 'ainda não usada'} · ${esc(duvidasAba.rotuloPerfis(q.perfis))}</span>
          </div>
          <p class="dv-adm-texto">${esc(q.resposta)}</p>
          ${q.anexos?.length ? `<ul class="anx-lista">${q.anexos.map((a) => miniaturaAnexo(a)).join('')}</ul>` : ''}
          <div class="acoes-linha">
            <button class="texto" data-faq="editar" data-id="${esc(q.id)}">Editar</button>
            <button class="texto perigo-texto" data-faq="remover" data-id="${esc(q.id)}">Remover</button>
          </div>
        </li>`,
      )
      .join('');
  },

  /** Quadro do assistente com IA: hoje desligado; diz como ligar. */
  desenharAssistente(a) {
    const ligado = a?.ativo;
    $('#dvAssistente').innerHTML = `
      <div class="bloco-cab"><h3><svg class="ico" aria-hidden="true"><use href="#i-duvidas"/></svg>Assistente com IA <span class="sit ${ligado ? 'sit-ok' : 'sit-neutro'}">${ligado ? 'Ligado' : 'Desligado'}</span></h3></div>
      ${
        ligado
          ? `<p class="apoio">Responde na hora as dúvidas usando o manual (<span class="mono">docs/manual-painel.md</span>), as perguntas frequentes e as novidades. O que ele não sabe fica aqui para a TI. Modelo <span class="mono">${esc(a.modelo)}</span> · ${a.usadasHoje} de ${a.limiteDiario} perguntas hoje.</p>`
          : `<p class="apoio">Pronto para ligar quando quiserem: ele responde na hora usando o manual (<span class="mono">docs/manual-painel.md</span>), as perguntas frequentes e as novidades, e passa para a TI o que não souber. É pago por uso (Claude, da Anthropic) e precisa de internet no servidor.</p>
             <details class="saiba-mais"><summary>Como ligar</summary>
               <p>1. Criar uma chave de API no Console da Anthropic (conta da empresa) e, se quiser, um limite de gasto por mês.<br>
               2. No <span class="mono">config.json</span> deste servidor, acrescentar: <span class="mono">"assistente": { "ativo": true, "chave": "sk-ant-…", "modelo": "claude-opus-5-5" }</span> (modelos mais baratos: <span class="mono">claude-sonnet-5-5</span>, <span class="mono">claude-haiku-5-5</span>; opcional <span class="mono">"limiteDiario": 200</span>).<br>
               3. Reiniciar o painel. ${a?.temChave ? 'A chave já está no config.json; falta "ativo": true.' : ''}</p>
             </details>`
      }`;
  },

  editarFaq(q, inicial = {}) {
    const marcados = q?.perfis || inicial.perfis || [];
    const anexosCampo = campoAnexos(q?.anexos || []);
    return dialogo({
      titulo: q ? 'Editar pergunta frequente' : 'Nova pergunta frequente',
      botao: 'Salvar',
      html: `
        <div class="campos">
          <label>Pergunta <input name="pergunta" maxlength="300" value="${esc(q?.pergunta || inicial.pergunta || '')}" required>
            <small>Escreva como as pessoas costumam perguntar.</small></label>
          <label>Resposta <textarea name="resposta" rows="5" maxlength="3000" required>${esc(q?.resposta || inicial.resposta || '')}</textarea></label>
          <fieldset class="dv-adm-perfis"><legend>Para quem</legend>
            ${duvidasAba.PERFIS_FAQ.map(([v, t]) => `<label class="dv-adm-marcar"><input type="checkbox" name="perfil" value="${v}" ${marcados.includes(v) ? 'checked' : ''}> ${t}</label>`).join('')}
            <small>Nenhum marcado = todos os perfis.</small>
          </fieldset>
          ${anexosCampo.html}
        </div>`,
      montar: anexosCampo.montar,
      async confirmar(form) {
        const corpo = {
          anexos: anexosCampo.ids(),
          pergunta: form.pergunta.value.trim(),
          resposta: form.resposta.value.trim(),
          perfis: $$('input[name=perfil]:checked', form).map((x) => x.value),
        };
        if (!corpo.pergunta || !corpo.resposta) return 'Escreva a pergunta e a resposta.';
        await api(q ? `/api/admin/perguntas/${encodeURIComponent(q.id)}` : '/api/admin/perguntas', { method: q ? 'PUT' : 'POST', body: corpo });
        avisar('Pergunta frequente salva.');
        await duvidasAba.carregar();
      },
    });
  },

  async removerFaq(q) {
    const ok = await dialogo({
      titulo: 'Remover pergunta frequente?',
      botao: 'Remover',
      perigo: true,
      html: `<p>"${esc(q.pergunta)}" deixa de aparecer para quem escreve uma dúvida parecida.</p>`,
      confirmar: async () => {
        await api(`/api/admin/perguntas/${encodeURIComponent(q.id)}`, { method: 'DELETE' });
      },
    });
    if (ok) {
      avisar('Pergunta removida.');
      await duvidasAba.carregar();
    }
  },

  quem(d) {
    const perfil = d.perfil === 'admin' ? 'TI' : d.perfil === 'gerente' ? 'Gerente' : 'Fiscal';
    const onde = d.perfil === 'admin' ? '' : d.perfil === 'gerente' && d.loja ? `Loja ${pad3(d.loja)}` : d.estacao || (d.loja ? `Loja ${pad3(d.loja)}` : '');
    return `${esc(d.nome || d.login)} <span class="apoio">· ${perfil}${onde ? ` · ${esc(onde)}` : ''}</span>`;
  },

  desenhar() {
    const lista = duvidasAba.itens.filter((d) => (!duvidasAba.filtro || d.status === duvidasAba.filtro) && (!duvidasAba.tipo || d.tipo === duvidasAba.tipo));
    $('#dvContagem').textContent = `${lista.length} ${lista.length === 1 ? 'mensagem' : 'mensagens'}`;
    if (!lista.length) {
      $('#dvLista').innerHTML = `<li class="vazio-tabela">${duvidasAba.filtro === 'aberta' ? 'Nenhuma mensagem esperando resposta.' : 'Nenhuma mensagem aqui.'}</li>`;
      return;
    }
    $('#dvLista').innerHTML = lista
      .map(
        (d) => `<li class="dv-adm-item">
          <div class="dv-adm-cab">
            <span class="dv-adm-tipo">${duvidasAba.TIPOS[d.tipo] || 'Mensagem'}</span>
            <span>${duvidasAba.quem(d)}</span>
            <span class="sit ${d.status === 'aberta' ? 'sit-alerta' : d.status === 'resolvida' ? 'sit-ok' : 'sit-neutro'}">${duvidasAba.ROTULO[d.status] || esc(d.status)}</span>
            ${d.ia === 'respondeu' ? '<span class="apoio">respondida pelo assistente</span>' : d.ia === 'encaminhou' ? '<span class="apoio">o assistente não sabia</span>' : ''}
            ${d.pediuTi ? '<span class="apoio">pediu para falar com a TI</span>' : ''}
            ${d.faq ? '<span class="apoio">guardada nas perguntas frequentes</span>' : ''}
            <span class="apoio dv-adm-quando" title="${dataHora(d.em)}">${quando(d.em)}</span>
          </div>
          <p class="dv-adm-texto">${esc(d.texto)}</p>
          ${d.respostas
            .map((r) => `<div class="dv-adm-resposta${r.ia ? ' dv-adm-ia' : ''}"><span class="apoio">${r.ia ? 'Assistente (automática)' : esc(r.por || r.login)} · ${dataHora(r.em)}</span><p>${esc(r.texto)}</p>${r.anexos?.length ? `<ul class="anx-lista">${r.anexos.map((a) => miniaturaAnexo(a)).join('')}</ul>` : ''}</div>`)
            .join('')}
          <div class="acoes-linha">
            <button class="texto" data-acao="responder" data-id="${esc(d.id)}">Responder</button>
            ${d.status === 'resolvida'
              ? `<button class="texto" data-acao="reabrir" data-id="${esc(d.id)}">Reabrir</button>`
              : `<button class="texto" data-acao="resolver" data-id="${esc(d.id)}">Marcar como resolvida</button>`}
          </div>
        </li>`,
      )
      .join('');
  },

  responder(d) {
    const anexosCampo = campoAnexos();
    return dialogo({
      titulo: `Responder ${duvidasAba.TIPOS[d.tipo]?.toLowerCase() || 'mensagem'} de ${d.nome || d.login}`,
      botao: 'Enviar resposta',
      html: `
        <div class="campos">
          <p class="dv-adm-citacao">${esc(d.texto)}</p>
          <label>Resposta <textarea name="texto" rows="5" maxlength="1500" required></textarea>
            <small>Aparece para ${esc(d.nome || d.login)} na janela Dúvidas e sugestões, com um aviso no botão.</small></label>
          ${anexosCampo.html}
          <label class="dv-adm-marcar"><input type="checkbox" name="resolver" checked> Marcar como resolvida</label>
          ${d.tipo === 'duvida' && !d.faq ? `
          <label class="dv-adm-marcar"><input type="checkbox" name="guardar"> Guardar nas perguntas frequentes</label>
          <div class="dv-adm-guardar" hidden>
            <label>Pergunta, do jeito que serve para todos <input name="pergunta" maxlength="300" value="${esc(d.texto.slice(0, 300))}">
              <small>A resposta e as fotos e vídeos acima vão junto. Ajuste a pergunta para não citar caixa, pessoa ou dia.</small></label>
            <fieldset class="dv-adm-perfis"><legend>Para quem</legend>
              ${duvidasAba.PERFIS_FAQ.map(([v, t]) => `<label class="dv-adm-marcar"><input type="checkbox" name="perfil" value="${v}"> ${t}</label>`).join('')}
              <small>Nenhum marcado = todos os perfis.</small>
            </fieldset>
          </div>` : ''}
        </div>`,
      montar(corpo) {
        anexosCampo.montar(corpo);
        const g = $('input[name=guardar]', corpo);
        if (g) g.addEventListener('change', () => ($('.dv-adm-guardar', corpo).hidden = !g.checked));
      },
      async confirmar(form) {
        const texto = form.texto.value.trim();
        if (!texto) return 'Escreva a resposta.';
        const corpo = { texto, resolver: form.resolver.checked, anexos: anexosCampo.ids() };
        if (form.guardar?.checked) {
          const pergunta = form.pergunta.value.trim();
          if (pergunta.length < 5) return 'Escreva a pergunta que vai para as perguntas frequentes.';
          corpo.faq = { pergunta, resposta: texto, perfis: $$('input[name=perfil]:checked', form).map((x) => x.value) };
        }
        await api(`/api/admin/duvidas/${encodeURIComponent(d.id)}/responder`, { method: 'POST', body: corpo });
        avisar(corpo.faq ? 'Resposta enviada e guardada nas perguntas frequentes.' : 'Resposta enviada.');
        await duvidasAba.carregar();
      },
    });
  },

  async mudar(d, acao) {
    try {
      if (acao === 'resolver') await api(`/api/admin/duvidas/${encodeURIComponent(d.id)}/responder`, { method: 'POST', body: { resolver: true } });
      else await api(`/api/admin/duvidas/${encodeURIComponent(d.id)}/status`, { method: 'POST', body: { status: d.respostas.length ? 'respondida' : 'aberta' } });
      avisar(acao === 'resolver' ? 'Marcada como resolvida.' : 'Mensagem reaberta.');
      await duvidasAba.carregar();
    } catch (e) {
      avisar(e.message, 'erro');
    }
  },
};

// ------------------------------------------------------------------ anexos (fotos e vídeos)
// Campo dos diálogos de pergunta frequente e de resposta: envia cada arquivo na hora (com
// progresso) e guarda os ids; o servidor confere o tipo pelo conteúdo e os limites.
const LIMITE_FOTO = 10 * 1024 * 1024;
const LIMITE_VIDEO = 100 * 1024 * 1024;
const tamanhoMb = (b) =>
  b < 1024 * 1024 ? `${Math.max(1, Math.round(b / 1024))} KB` : `${(b / 1024 / 1024).toLocaleString('pt-BR', { maximumFractionDigits: 1 })} MB`;

function miniaturaAnexo(a, removivel = false) {
  const midia =
    a.tipo === 'imagem'
      ? `<img src="/api/anexos/${esc(a.id)}" alt="" loading="lazy">`
      : `<video src="/api/anexos/${esc(a.id)}#t=0.5" preload="metadata" muted></video><span class="anx-play" aria-hidden="true">▶</span>`;
  return `<li class="anx-item" data-anexo="${esc(a.id)}">
    <a href="/api/anexos/${esc(a.id)}" target="_blank" rel="noopener" class="anx-midia" title="Abrir ${esc(a.nome)}">${midia}</a>
    <span class="anx-nome" title="${esc(a.nome)}">${esc(a.nome)}</span>
    <span class="apoio">${a.tipo === 'imagem' ? 'Foto' : 'Vídeo'} · ${tamanhoMb(a.tamanho || 0)}</span>
    ${removivel ? `<button type="button" class="texto perigo-texto" data-tirar="${esc(a.id)}">Tirar</button>` : ''}
  </li>`;
}

function campoAnexos(iniciais = []) {
  const lista = [...iniciais];
  const html = `
    <fieldset class="anx-campo"><legend>Fotos e vídeos</legend>
      <ul class="anx-lista"></ul>
      <label class="anx-escolher"><input type="file" multiple accept="image/jpeg,image/png,image/webp,video/mp4,video/webm,video/quicktime"><span>Anexar foto ou vídeo</span></label>
      <p class="anx-progresso" aria-live="polite"></p>
      <small>Foto JPG, PNG ou WebP até 10 MB; vídeo MP4 até 100 MB. Vídeo de iPhone: grave em "Mais compatível" (H.264), senão pode não tocar no Windows. Antes de anexar, confira se não aparece CPF ou dado de cliente na tela.</small>
    </fieldset>`;
  function montar(corpo) {
    const ul = $('.anx-lista', corpo);
    const progresso = $('.anx-progresso', corpo);
    const desenhar = () => (ul.innerHTML = lista.map((a) => miniaturaAnexo(a, true)).join(''));
    desenhar();
    ul.addEventListener('click', (e) => {
      const b = e.target.closest('[data-tirar]');
      if (!b) return;
      const i = lista.findIndex((a) => a.id === b.dataset.tirar);
      if (i >= 0) lista.splice(i, 1);
      desenhar();
    });
    $('input[type=file]', corpo).addEventListener('change', async (e) => {
      const arquivos = [...e.target.files];
      e.target.value = '';
      for (const f of arquivos) {
        const video = f.type.startsWith('video/');
        if (/heic|heif/i.test(f.type) || /\.hei[cf]$/i.test(f.name)) {
          progresso.textContent = `${f.name}: foto HEIC (iPhone) não abre no Windows. Tire um print ou salve como JPG.`;
          continue;
        }
        if (f.size > (video ? LIMITE_VIDEO : LIMITE_FOTO)) {
          progresso.textContent = `${f.name}: grande demais (${tamanhoMb(f.size)}). ${video ? 'Vídeo até 100 MB.' : 'Foto até 10 MB.'}`;
          continue;
        }
        if (lista.length >= 10) {
          progresso.textContent = 'No máximo 10 anexos por pergunta.';
          break;
        }
        try {
          const a = await enviarAnexo(f, (p) => (progresso.textContent = `Enviando ${f.name}… ${p}%`));
          lista.push(a);
          desenhar();
          progresso.textContent = `${f.name} anexado.`;
        } catch (err) {
          progresso.textContent = `${f.name}: ${err.message}`;
        }
      }
    });
  }
  return { html, montar, ids: () => lista.map((a) => a.id) };
}

function enviarAnexo(arquivo, aoProgresso) {
  return new Promise((ok, falha) => {
    const x = new XMLHttpRequest();
    x.open('POST', '/api/admin/anexos');
    x.setRequestHeader('Content-Type', arquivo.type || 'application/octet-stream');
    x.setRequestHeader('X-Nome-Arquivo', encodeURIComponent(arquivo.name));
    x.upload.onprogress = (e) => e.lengthComputable && aoProgresso(Math.round((e.loaded / e.total) * 100));
    x.onload = () => {
      let d = {};
      try {
        d = JSON.parse(x.responseText);
      } catch {}
      if (x.status === 200 && d.anexo) ok(d.anexo);
      else falha(new Error(d.erro || `Erro ${x.status}`));
    };
    x.onerror = () => falha(new Error('Sem conexão com o servidor'));
    x.send(arquivo);
  });
}
