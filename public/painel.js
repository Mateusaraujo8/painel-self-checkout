import { pedirSenhaNova } from './senha-nova.js';

const $ = (s) => document.querySelector(s);
const caixas = new Map();
const cards = new Map(); // id -> elemento
let offsetRelogio = 0; // diferença entre o relógio do servidor e o do navegador
let filtroLoja = lerPref('filtroLoja', 'todas');
let ws;
let desconectadoEm = null; // enquanto sem servidor, o tempo "para" nos cartões

// Ações locais com prazo, para evitar cliques acidentais.
const SEGUNDOS_DESFAZER = 15; // tempo para quem se afastou do monitor voltar e desfazer
const liberando = new Map(); // id -> { ate, timer }
const liberados = new Map(); // id -> momento em que foi liberado por este usuário
const guarda = new Map(); // id -> até quando o botão principal fica bloqueado após Atender

const STATUS = {
  livre: 'Livre',
  em_venda: 'Em venda',
  pagamento: 'Pagamento',
  fechado: 'Caixa fechado',
};

function lerPref(chave, padrao) {
  try { return localStorage.getItem(chave) ?? padrao; } catch { return padrao; }
}
function gravarPref(chave, valor) {
  try { localStorage.setItem(chave, valor); } catch {}
}
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const agora = () => Date.now() + offsetRelogio;
// Sem servidor, os cronômetros congelam no momento da queda: não mostram "ao vivo" sobre dado velho.
const relogio = () => (desconectadoEm ? desconectadoEm + offsetRelogio : agora());
const pad3 = (n) => String(n).padStart(3, '0');
// Sempre número: um valor de texto vindo de fora nunca chega à página como HTML.
const dinheiro = (v) => (Number(v) || 0).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
// "LUCIANA MARIA CORDEIRO DA SILVA" -> "Luciana Maria Cordeiro da Silva" (agente 1.16+ manda o nome;
// os antigos mandam "Op. 10179", que fica como está).
const PARTICULAS = new Set(['da', 'de', 'do', 'das', 'dos', 'e']);
const nomeOperador = (texto) =>
  /^Op\. /.test(texto)
    ? texto
    : String(texto)
        .toLocaleLowerCase('pt-BR')
        .split(/\s+/)
        .map((p, i) => (i > 0 && PARTICULAS.has(p) ? p : p.charAt(0).toLocaleUpperCase('pt-BR') + p.slice(1)))
        .join(' ');
const nomeCaixa = (c) => `Loja ${pad3(c.loja)} · PDV ${pad3(c.pdv)}`;
// Vendas cuja NFC-e não foi autorizada (o caixa não consegue enviar à SEFAZ). Mesma regra da
// Saúde dos agentes: há mais de 5 min e com erro de envio (ou 3+ notas). Venda em andamento não conta.
// Mesma regra de server/admin.js (problemaFiscal): com erro de envio, avisa em 2 min ("NFC-e
// travada"); sem erro registrado, só com 3+ notas paradas há 5 min.
function notasPendentes(c) {
  const f = c.online ? c.fiscal : null;
  if (!f || !f.pendentes || !f.pendenteDesde) return '';
  const idade = relogio() - f.pendenteDesde;
  const travado = f.errosEnvio > 0 && idade >= 2 * 60000;
  if (!travado && !(f.pendentes >= 3 && idade >= 5 * 60000)) return '';
  const n = Math.trunc(Number(f.pendentes)) || 0;
  if (travado) {
    const hora = new Date(Number(f.pendenteDesde)).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
    return `<span class="notas-pendentes" title="O caixa não consegue enviar a NFC-e à SEFAZ (erro de envio). As vendas estão saindo sem nota autorizada. Avise a TI.">NFC-e travada desde ${hora} · ${n} ${n === 1 ? 'venda' : 'vendas'} sem nota</span>`;
  }
  return `<span class="notas-pendentes">${n} ${n === 1 ? 'nota sem autorização' : 'notas sem autorização'}</span>`;
}
// Tara do dia (server/tara-dia.js): "pendente" = ligado sem tara hoje; "atrasada" = já vendeu sem tara.
function taraDoDia(c) {
  if (c.tara === 'atrasada') return '<span class="tara-dia atrasada" title="O caixa já vendeu hoje sem tarar a balança de conferência. Tare com a balança vazia (código de tara).">Venda sem tara da balança</span>';
  if (c.tara === 'pendente') return '<span class="tara-dia" title="Tare a balança de conferência com ela vazia (código de tara) antes da primeira venda.">Falta tarar a balança</span>';
  return '';
}
let nomesLojas = {};
// Disposição por loja: fileiras de PDVs na ordem da loja (ver server/disposicao.js).
let disposicao = {};
const nomeLoja = (l) => (nomesLojas[l] ? `Loja ${pad3(l)} · ${nomesLojas[l]}` : `Loja ${pad3(l)}`);
const falado = (c) => `loja ${c.loja}, PDV ${c.pdv}`;

function duracao(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}:${String(s % 60).padStart(2, '0')}`;
  const h = Math.floor(m / 60);
  return h < 48 ? `${h}h${String(m % 60).padStart(2, '0')}` : `${Math.floor(h / 24)} dias`;
}

// ------------------------------------------------------------------ login
let eu = null;
let lojasSelfEmPe = new Set();
// Self de loja cadastrada como "self em pé" (o PDV normal não conta: é sempre deitado).
const selfEmPe = (c) => Boolean(c && c.tipo !== 'pdv' && lojasSelfEmPe.has(Number(c.loja)));
// Caixa controlado no próprio cartão (self deitado): ver "controle no cartão".
const controle = { id: null, rfb: null };

/** Com a senha provisória, primeiro cria a própria; depois abre o painel. */
async function entrar(dados, provisoria = '') {
  if (dados.trocarSenha) {
    await pedirSenhaNova({ nome: dados.usuario, provisoria });
    dados = await fetch('/api/eu').then((x) => x.json());
  }
  abrirPainel(dados);
}

async function iniciar() {
  const r = await fetch('/api/eu');
  if (r.ok) return entrar(await r.json());
  const cfg = await fetch('/api/config').then((x) => x.json());
  if (!cfg.temUsuarios) {
    $('#erroLogin').textContent = 'Ainda não há usuários cadastrados. Peça à TI para criar o seu acesso.';
  }
  $('#telaLogin').hidden = false;
  $('#formLogin input[name=usuario]').focus();
}

$('#formLogin').addEventListener('submit', async (e) => {
  e.preventDefault();
  const dados = Object.fromEntries(new FormData(e.target));
  const r = await fetch('/api/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(dados),
  });
  const corpo = await r.json();
  if (!r.ok) {
    e.target.senha.value = '';
    e.target.senha.focus();
    return ($('#erroLogin').textContent = corpo.erro);
  }
  e.target.reset();
  $('#telaLogin').hidden = true;
  entrar(await fetch('/api/eu').then((x) => x.json()), dados.senha);
});

$('#formLogin input[name=senha]').addEventListener('keyup', (e) => {
  $('#avisoCaps').hidden = !e.getModifierState?.('CapsLock');
});

$('#btnSair').addEventListener('click', async () => {
  await fetch('/api/logout', { method: 'POST' });
  location.reload();
});

function abrirPainel(dados) {
  eu = dados;
  // Quem está logado fica ao lado, como texto; o botão só diz a ação.
  $('#usuario').textContent = dados.usuario;
  $('#usuario').title = `${dados.usuario} · ${dados.estacao || 'Sem estação'} · IP ${dados.ip}`;
  $('#avatar').textContent = String(dados.usuario || '?').trim().charAt(0);
  $('#perfil').textContent = dados.perfil === 'admin' ? 'TI' : dados.perfil === 'gerente' ? 'Gerente' : 'Fiscal';
  $('#btnSair').setAttribute('aria-label', `Sair (${dados.usuario})`);
  // Só o nível TI / Administrador vê "Configurações" (o servidor também bloqueia o resto).
  $('#linkConfig').hidden = dados.perfil !== 'admin';
  // Gerente troca a própria senha e a dos fiscais da loja.
  $('#btnSenhas').hidden = dados.perfil !== 'gerente';
  $('#linkVendas').hidden = dados.perfil !== 'gerente';
  // Ctrl+Alt+Del e Alt+F4 no caixa: só a TI (o teclado não manda essas teclas pelo navegador).
  for (const b of ['#zoomCad', '#zoomAltF4']) $(b).hidden = dados.perfil !== 'admin';
  $('#app').hidden = false;
  medirCabecalho();
  conectar();
  setInterval(atualizarTempos, 1000);
}

// A rolagem até um cartão desconta a altura do cabeçalho fixo.
function medirCabecalho() {
  const ro = new ResizeObserver(() => {
    document.documentElement.style.setProperty('--alt-cabecalho', `${$('#cabecalho').offsetHeight}px`);
    agendarAjuste();
  });
  ro.observe($('#cabecalho'));
}

// ------------------------------------------------------------------ tempo real
function conectar() {
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  ws = new WebSocket(`${proto}://${location.host}/ws/painel`);
  ws.onmessage = (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.tipo === 'inicial') {
      offsetRelogio = msg.agora - Date.now();
      nomesLojas = msg.lojas || {};
      // Lojas com self em pé (Configurações › Lojas e caixas › Formato do self).
      lojasSelfEmPe = new Set(msg.selfEmPe || []);
      disposicao = msg.disposicao || {};
      marcarConexao(true);
      caixas.clear();
      for (const c of msg.caixas) caixas.set(c.id, c);
      renderizarTudo();
    } else if (msg.tipo === 'caixa') {
      const antes = caixas.get(msg.caixa.id);
      caixas.set(msg.caixa.id, msg.caixa);
      if (msg.caixa.alerta && !antes?.alerta) avisarNovoAlerta(msg.caixa);
      // Um alerta novo depois de "liberado por você" volta a aparecer na hora.
      if (msg.caixa.alerta && liberados.has(msg.caixa.id) && msg.caixa.alerta.desde > liberados.get(msg.caixa.id) + offsetRelogio) {
        liberados.delete(msg.caixa.id);
      }
      if (zoom.id === msg.caixa.id) atualizarZoomBalanca();
      agendarRender();
    } else if (msg.tipo === 'removido') {
      caixas.delete(msg.id);
      agendarRender();
    } else if (msg.tipo === 'disposicao') {
      disposicao = msg.disposicao || {};
      agendarRender();
    }
  };
  ws.onclose = (ev) => {
    marcarConexao(false);
    if (ev.code === 1006 || ev.code === 1008) {
      // Pode ser sessão expirada: confere antes de insistir.
      fetch('/api/eu')
        .then((r) => (r.ok ? setTimeout(conectar, 2000) : location.reload()))
        .catch(() => setTimeout(conectar, 2000));
    } else setTimeout(conectar, 2000);
  };
}

function marcarConexao(ok) {
  if (ok) desconectadoEm = null;
  else desconectadoEm ??= Date.now();
  $('#conexao').classList.toggle('caiu', !ok);
  $('#conexaoTexto').textContent = ok ? 'Ao vivo' : 'Sem conexão';
  $('#conexao').title = ok ? 'Ao vivo: conectado ao servidor' : 'Sem conexão com o servidor';
  $('#faixaConexao').hidden = ok;
  $('#principal').classList.toggle('desatualizado', !ok);
  $('#fila').classList.toggle('desatualizado', !ok);
  atualizarTempos();
  // Sem servidor, os botões de ação ficam travados (com o motivo), em vez de não fazer nada.
  if (caixas.size) renderizarGrade();
}

function enviar(obj) {
  if (ws?.readyState !== WebSocket.OPEN) return false;
  ws.send(JSON.stringify(obj));
  return true;
}

function avisarNovoAlerta(c) {
  const critico = c.alerta.prioridade >= 3 ? 'crítico ' : '';
  $('#anuncio').textContent = `Novo alerta ${critico}na ${falado(c)}: ${c.alerta.rotulo}.`;
}

// ------------------------------------------------------------------ render
const ordenar = (l) => l.sort((a, b) => a.loja - b.loja || a.pdv - b.pdv);
// TI e Gerente escolhem ver os selfs ou os PDVs normais (lembrado por computador). Fiscal vê o
// que a estação dele libera, sem essa escolha.
let tipoVer = lerPref('tipoCaixas', 'self');
let verVendas = false; // valor das vendas nos cartões (botão "Ver vendas")
const ehTI = () => eu?.perfil === 'admin' || eu?.perfil === 'gerente';
const temPdvNormal = () => [...caixas.values()].some((c) => c.tipo === 'pdv');
const doTipo = (c) =>
  !ehTI() || !temPdvNormal() || tipoVer === 'todos' || (tipoVer === 'pdv' ? c.tipo === 'pdv' : c.tipo !== 'pdv');
const todos = () => ordenar([...caixas.values()].filter(doTipo));
// O filtro de loja só recorta a grade; fila e contadores sempre mostram tudo desta estação.
const daGrade = () => todos().filter((c) => filtroLoja === 'todas' || String(c.loja) === filtroLoja);

function renderizarTudo() {
  clearTimeout(renderTimer);
  renderTimer = null;
  renderizarFiltros();
  renderizarContadores();
  renderizarFila();
  renderizarGrade();
}
// Várias mensagens de caixa num instante (ex.: 50 caixas mandando o estado) viram um desenho só.
let renderTimer = null;
function agendarRender() {
  renderTimer ??= setTimeout(renderizarTudo, 100);
}

// Uma loja: sem filtro. Até 3: botões. Mais que isso: uma lista compacta, para o cabeçalho
// caber numa linha e sobrar altura para as telas.
function renderizarFiltros() {
  const lojas = [...new Set(todos().map((c) => c.loja))].sort((a, b) => a - b);
  if (filtroLoja !== 'todas' && !lojas.map(String).includes(filtroLoja)) filtroLoja = 'todas';
  const opcoes = [['todas', 'Todas as lojas'], ...lojas.map((l) => [String(l), nomesLojas[l] || `Loja ${pad3(l)}`])];
  // Self-checkout | PDV normal: só para a TI e só quando há PDV normal cadastrado.
  const tipos =
    ehTI() && temPdvNormal()
      ? `<span class="lat-rotulo" aria-hidden="true">Mostrar</span><div class="tipos segmentos" role="group" aria-label="Tipo de caixa">${[
          ['self', 'Self-checkout'],
          ['pdv', 'PDV normal'],
          ['todos', 'Todos'],
        ]
          .map(([v, t]) => `<button data-tipo="${v}" aria-pressed="${v === (['pdv', 'todos'].includes(tipoVer) ? tipoVer : 'self')}">${t}</button>`)
          .join('')}</div>`
      : '';
  let html = tipos;
  if (lojas.length > 1) html += '<span class="lat-rotulo" aria-hidden="true">Loja</span>';
  if (lojas.length > 3) {
    html += `<select id="selLoja" aria-label="Filtrar caixas por loja">${opcoes
      .map(([v, t]) => `<option value="${v}">${esc(t)}</option>`)
      .join('')}</select>`;
  } else if (lojas.length > 1) {
    html += `<div class="lojas-botoes segmentos" role="group" aria-label="Loja">${opcoes
      .map(([v, t]) => `<button data-loja="${v}" aria-pressed="${v === filtroLoja}">${v === 'todas' ? 'Todas' : esc(t)}</button>`)
      .join('')}</div>`;
  }
  // Só redesenha quando muda de verdade: redesenhar a cada atualização fechava a lista
  // aberta enquanto o fiscal escolhia a loja.
  const el = $('#filtros');
  if (el.dataset.html !== html) {
    el.dataset.html = html;
    el.innerHTML = html;
  }
  const sel = el.querySelector('#selLoja');
  if (sel && sel.value !== filtroLoja) sel.value = filtroLoja;
}

function trocarFiltro(valor) {
  filtroLoja = valor;
  gravarPref('filtroLoja', filtroLoja);
  renderizarTudo();
}
$('#filtros').addEventListener('click', (e) => {
  const t = e.target.closest('button[data-tipo]');
  if (t) {
    tipoVer = t.dataset.tipo;
    gravarPref('tipoCaixas', tipoVer);
    return renderizarTudo();
  }
  const b = e.target.closest('button[data-loja]');
  if (b) trocarFiltro(b.dataset.loja);
});
$('#filtros').addEventListener('change', (e) => {
  if (e.target.id === 'selLoja') trocarFiltro(e.target.value);
});

// Situação de cada caixa. Com agente, vale o que o agente informa. Sem agente (ou com o
// agente fora), a tela ao vivo serve de sinal de vida: se a imagem abre, o caixa está operando.
const estadoTela = new Map(); // id -> 'ok' | 'falha'
// Alerta de um caixa cujo agente parou de responder: pode já ter acabado. Não é tratado
// como urgente nem conta como "em alerta"; aparece como "não confirmado".
const alertaSemSinal = (c) => Boolean(c.alerta) && !c.online && c.versao !== 'manual';
function situacao(c) {
  if (c.alerta && !alertaSemSinal(c)) return 'alerta';
  if (c.online) return 'operando';
  const t = estadoTela.get(c.id);
  if (t === 'ok') return 'operando';
  if (t === 'falha') return 'offline';
  return c.versao === 'manual' ? 'verificando' : 'offline';
}

function renderizarContadores() {
  const l = todos().map(situacao);
  const conta = (s) => l.filter((x) => x === s).length;
  // "Em alerta" conta todos os caixas (igual à fila); operando/sem conexão seguem o tipo na grade.
  // Caixa em "Liberando" (contagem para desfazer) ou recém-liberado já saiu do alerta no cartão.
  const emAlerta = [...caixas.values()].filter((c) => situacao(c) === 'alerta' && !liberando.has(c.id) && !liberados.has(c.id)).length;
  $('#nAlerta').textContent = emAlerta;
  $('#cAlerta').classList.toggle('ativo', emAlerta > 0);
  $('#nOperando').textContent = conta('operando');
  $('#nOffline').textContent = conta('offline');
}

let renderPendente = false;
function mudouTela(id, estado) {
  if (estadoTela.get(id) === estado) return;
  estadoTela.set(id, estado);
  if (renderPendente) return;
  renderPendente = true;
  setTimeout(() => {
    renderPendente = false;
    renderizarContadores();
    renderizarGrade();
  }, 100);
}

// Ordem da fila: alertas ao vivo antes dos "não confirmados" (caixa sem sinal); depois quem
// ainda não tem ninguém indo; depois prioridade; depois o mais antigo.
function alertasEmOrdem() {
  // Todos os tipos: mesmo olhando os PDVs normais, a TI não perde um chamado de self.
  return ordenar([...caixas.values()])
    .filter((c) => c.alerta)
    .sort(
      (a, b) =>
        alertaSemSinal(a) - alertaSemSinal(b) ||
        (Boolean(a.alerta.atendidoPor) || liberando.has(a.id)) - (Boolean(b.alerta.atendidoPor) || liberando.has(b.id)) ||
        b.alerta.prioridade - a.alerta.prioridade ||
        a.alerta.desde - b.alerta.desde,
    );
}

// Grupo de cada tipo de alerta: dá a cor do alerta (classes g-* no estilo.css), no cartão, na
// fila e na tela ampliada. Tipo desconhecido fica com o âmbar de sempre (grupo "chamado").
const GRUPO_ALERTA = {
  fiscal: 'fiscal', cancelamento: 'fiscal', idade: 'fiscal',
  peso: 'balanca', balanca: 'balanca', balanca_falha: 'balanca', tara: 'balanca',
  pagamento: 'pagamento', pagamento_preso: 'pagamento',
  chamado: 'chamado', ajuda: 'chamado', mensagem: 'chamado',
  erro: 'caixa', sem_papel: 'caixa',
};
const grupoAlerta = (a) => `g-${GRUPO_ALERTA[a?.tipo] || 'chamado'}`;

function itemFila(c, proximo) {
  const a = c.alerta;
  const semSinal = alertaSemSinal(c);
  const critico = a.prioridade >= 3 && !semSinal;
  const lib = liberando.has(c.id);
  const classes = ['fila-item', grupoAlerta(a), `p${Number(a.prioridade) || 1}`, (a.atendidoPor || lib) && 'atendido', semSinal && 'sem-sinal', proximo && 'proximo'];
  // Atendido diz só "a caminho": o monitor pode ser de mais de um fiscal, então nada de "você".
  const quem = semSinal ? 'Não confirmado: o caixa parou de responder' : lib ? 'Liberando…' : a.atendidoPor ? 'a caminho' : '';
  const dica = semSinal
    ? 'Clicar: ir até o caixa (o alerta não foi confirmado)'
    : a.atendidoPor || lib
      ? 'Clicar: abrir a tela do caixa'
      : 'Clicar: atender (avisa o cliente) e abrir a tela do caixa';
  // Linha 1: onde + tempo (nunca cortados). Linha 2: motivo e quem está indo, com reticências.
  // Sem aria-label: o leitor de tela lê o próprio texto do botão (o tempo muda sem refazer o botão).
  return `<button data-ir="${esc(c.id)}" class="${classes.filter(Boolean).join(' ')}" title="${esc(`${a.rotulo}. ${dica}`)}">
      <span class="fl1"><span class="onde"><span class="onde-loja">Loja ${pad3(c.loja)}</span><span class="onde-pdv">PDV ${pad3(c.pdv)}</span></span>${critico ? '<span class="selo">Crítico</span>' : ''}<span class="tempo"${semSinal ? '' : ` data-desde="${Number(a.desde) || 0}"`}>${semSinal ? '—' : duracao(relogio() - a.desde)}</span></span>
      <span class="fl2"><span class="motivo">${esc(a.rotulo)}</span>${quem ? `<span class="quem"> · ${esc(quem)}</span>` : ''}</span>
    </button>`;
}

// Quando o último alerta sai, a fila confirma com um check que se desenha (uma vez só; na
// carga da página a fila vazia já aparece pronta).
let filaTinhaAlertas = false;
const VAZIA = '<span class="vazia"><svg class="vazia-ok" viewBox="0 0 24 24" aria-hidden="true"><path pathLength="1" d="M5 12.5l4.5 4.5L19 7.5"/></svg><span class="vazia-txt"><strong>Tudo em ordem</strong> nenhum alerta aberto</span></span>';
function renderizarFila() {
  const fila = $('#fila');
  const alertas = alertasEmOrdem();
  let html;
  if (!alertas.length) {
    html = VAZIA;
  } else {
    // "Próximo": o mais urgente ao vivo, ainda sem ninguém indo.
    const proximo = alertas.find((c) => !alertaSemSinal(c) && !c.alerta.atendidoPor && !liberando.has(c.id));
    html = alertas.map((c) => itemFila(c, c === proximo)).join('') + '<button class="mais" data-expandir aria-expanded="false" aria-controls="filaMais" hidden></button>';
  }
  // Só refaz os botões quando algo muda de verdade (os tempos andam sozinhos, em atualizarTempos).
  if (fila.dataset.html !== html) {
    const focado = fila.contains(document.activeElement) ? document.activeElement.dataset.ir || 'mais' : null;
    fila.dataset.html = html;
    fila.innerHTML = html;
    if (!alertas.length && filaTinhaAlertas) fila.querySelector('.vazia')?.classList.add('recem');
    encaixarFila();
    if (focado) (focado === 'mais' ? fila.querySelector('.mais') : fila.querySelector(`[data-ir="${CSS.escape(focado)}"]`))?.focus();
  }
  if (!alertas.length) fecharFilaMais();
  filaTinhaAlertas = alertas.length > 0;
}

// A fila fica na lateral, em coluna, e rola lá dentro quando há muitos alertas: todos
// aparecem (o "Mais N alertas" da fila antiga, no topo, não é mais preciso).
function encaixarFila() {
  const fila = $('#fila');
  for (const it of fila.querySelectorAll('.fila-item')) it.hidden = false;
  const mais = fila.querySelector('.mais');
  if (mais) mais.hidden = true;
  atualizarFilaMais([]);
}

let filaMaisAberta = false;
function atualizarFilaMais(escondidos) {
  const lista = $('#filaMais');
  const html = escondidos.map((it) => it.outerHTML.replace(/\shidden(="")?/, '')).join('');
  if (lista.dataset.html !== html) {
    // Refaz só se mudou, devolvendo o foco ao mesmo alerta (ou ao primeiro) se ele estava na lista.
    const focado = lista.contains(document.activeElement) ? document.activeElement.dataset.ir : null;
    lista.dataset.html = html;
    lista.innerHTML = html;
    if (focado) (lista.querySelector(`[data-ir="${CSS.escape(focado)}"]`) || lista.querySelector('button'))?.focus();
  }
  if (!escondidos.length) fecharFilaMais();
  else lista.hidden = !filaMaisAberta;
}
function abrirFilaMais() {
  filaMaisAberta = true;
  $('#filaMais').hidden = false;
  $('#fila .mais')?.setAttribute('aria-expanded', 'true');
  $('#filaMais button')?.focus();
}
function fecharFilaMais() {
  filaMaisAberta = false;
  $('#filaMais').hidden = true;
  $('#fila .mais')?.setAttribute('aria-expanded', 'false');
}
new ResizeObserver(() => encaixarFila()).observe($('#fila'));
document.addEventListener('click', (e) => {
  if (filaMaisAberta && !e.target.closest('#filaMais, #fila .mais')) fecharFilaMais();
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && filaMaisAberta) {
    fecharFilaMais();
    $('#fila .mais')?.focus();
  }
});

// Clicar num alerta (na fila ou na lista "Mais"): leva até o caixa, marca "Atender" (o
// cliente sabe que alguém vem, o pulso para) e abre a tela ampliada com controle.
function irParaAlerta(id) {
  const c = caixas.get(id);
  // Alerta de um tipo que não está na grade (ex.: self enquanto a TI vê PDVs normais): troca.
  if (c && !doTipo(c)) {
    tipoVer = c.tipo === 'pdv' ? 'pdv' : 'self';
    gravarPref('tipoCaixas', tipoVer);
    renderizarTudo();
  }
  // Se o caixa está fora do filtro atual, mostra todas as lojas para não perder o alerta.
  if (c && filtroLoja !== 'todas' && String(c.loja) !== filtroLoja) {
    filtroLoja = 'todas';
    gravarPref('filtroLoja', filtroLoja);
    renderizarTudo();
  }
  const card = cards.get(id);
  if (!card) return;
  card.scrollIntoView({ behavior: 'auto', block: 'nearest' });
  if (c?.alerta && !c.alerta.atendidoPor && !alertaSemSinal(c) && !liberando.has(id) && enviar({ tipo: 'atender', id })) {
    guarda.set(id, Date.now() + 1500);
    setTimeout(() => {
      guarda.delete(id);
      renderizarGrade();
    }, 1600);
  }
  if (c?.ip && !alertaSemSinal(c)) abrirCaixa(id);
  else (card.querySelector('.acao-principal') || card.querySelector('[data-slot="tela"]'))?.focus({ preventScroll: true });
}
$('#fila').addEventListener('click', (e) => {
  if (e.target.closest('[data-expandir]')) return filaMaisAberta ? fecharFilaMais() : abrirFilaMais();
  const b = e.target.closest('[data-ir]');
  if (b) irParaAlerta(b.dataset.ir);
});
$('#filaMais').addEventListener('click', (e) => {
  const b = e.target.closest('[data-ir]');
  if (!b) return;
  fecharFilaMais();
  irParaAlerta(b.dataset.ir);
});

// ---- Atalhos de teclado (fora da tela ampliada, onde o teclado vai para o caixa)
// Número do PDV (1, 5, 12…): amplia esse caixa. Setas (↑ ↓ ou ← →): andam pela fila. A dica fica no
// rodapé da lateral. Não há tecla para atender: "Atender" avisa o cliente, e uma tecla só
// podia pegar um alerta que acabou de chegar.
let digitos = '';
let digitosTimer = null;
function abrirPdv(n) {
  const c = daGrade().find((x) => Number(x.pdv) === n);
  const card = c && cards.get(c.id);
  if (!card) return anunciar(`Não há PDV ${n} na tela.`);
  card.scrollIntoView({ behavior: 'auto', block: 'nearest' });
  if (c.ip) abrirCaixa(c.id);
  else card.querySelector('[data-slot="tela"]')?.focus({ preventScroll: true });
}
document.addEventListener('keydown', (e) => {
  if ($('#dlgSenhas').open || $('#dlgDisposicao').open) return;
  if (zoom.id || e.ctrlKey || e.altKey || e.metaKey || e.defaultPrevented) return;
  if (e.target.closest?.('input, select, textarea, [contenteditable]')) return;
  if (['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(e.key)) {
    const lista = e.target.closest?.('#fila, #filaMais');
    if (!lista) return;
    const botoes = [...lista.querySelectorAll('button:not([hidden])')];
    const i = botoes.indexOf(document.activeElement);
    const proximo = botoes[i + (e.key === 'ArrowRight' || e.key === 'ArrowDown' ? 1 : -1)];
    if (proximo) {
      e.preventDefault();
      proximo.focus();
    }
    return;
  }
  if (/^[0-9]$/.test(e.key)) {
    e.preventDefault();
    digitos = (digitos + e.key).slice(-3);
    clearTimeout(digitosTimer);
    // Espera um instante pelo próximo dígito: "1" e "2" seguidos abrem o PDV 12.
    digitosTimer = setTimeout(() => {
      const n = Number(digitos);
      digitos = '';
      if (n) abrirPdv(n);
    }, 700);
  }
});

function renderizarGrade() {
  const principal = $('#principal');
  const lista = daGrade();
  if (!lista.length) {
    for (const [id, card] of cards) {
      desligarTela(id);
      esquecerCartao(id, card);
    }
    cards.clear();
    principal.innerHTML =
      eu && !eu.estacao && !eu.veTodos
        ? `<div class="vazio">
            <p>Este computador ainda não foi liberado para ver caixas.</p>
            <p>Peça à TI para liberar o IP <code>${esc(eu.ip)}</code>.</p>
          </div>`
        : eu?.perfil === 'admin'
          ? `<div class="vazio">
              <p>Nenhum caixa cadastrado ainda.</p>
              <p>Cadastre os caixas no <code>estacoes.json</code> ou instale o agente neles.</p>
            </div>`
          : eu?.perfil === 'gerente'
            ? `<div class="vazio"><p>Nenhum caixa cadastrado na sua loja${eu.loja ? ` (${esc(eu.loja)})` : ''}. Fale com a TI.</p></div>`
            : `<div class="vazio"><p>Nenhum caixa liberado para esta estação. Fale com a TI.</p></div>`;
    return;
  }
  principal.querySelector('.vazio')?.remove();

  const porLoja = Map.groupBy(lista, (c) => c.loja);
  const secoesVistas = new Set();
  for (const [loja, itens] of porLoja) {
    let secao = principal.querySelector(`section[data-loja="${loja}"]`);
    if (!secao) {
      secao = document.createElement('section');
      secao.className = 'loja';
      secao.dataset.loja = loja;
      secao.innerHTML = `<h2><span class="loja-nome"></span><button type="button" class="loja-organizar" data-organizar="${loja}" title="Arrumar os caixas em fileiras, como estão na loja">Organizar</button></h2><div class="grade"></div>`;
      const depois = [...principal.querySelectorAll('section.loja')].find((s) => Number(s.dataset.loja) > loja);
      principal.insertBefore(secao, depois || null);
    }
    const titulo = nomeLoja(loja);
    if (secao.querySelector('.loja-nome').textContent !== titulo) {
      secao.querySelector('.loja-nome').textContent = titulo;
      secao.setAttribute('aria-label', titulo);
    }
    secoesVistas.add(String(loja));
    const grade = secao.querySelector('.grade');
    // Com disposição: os caixas de cada fileira e uma quebra de linha depois dela; quem não
    // está na disposição vem no fim, na ordem normal. Sem disposição: só os cartões.
    const sequencia = [];
    const fileiras = disposicao[loja] || [];
    if (fileiras.length) {
      const porPdv = new Map(itens.map((c) => [c.pdv, c]));
      const usados = new Set();
      secao.quebras ||= [];
      let q = 0;
      for (const f of fileiras) {
        const daFileira = f.map((p) => porPdv.get(p)).filter(Boolean);
        if (!daFileira.length) continue;
        for (const c of daFileira) {
          sequencia.push(cardDe(c));
          usados.add(c.pdv);
        }
        const quebra = (secao.quebras[q++] ||= Object.assign(document.createElement('div'), { className: 'quebra' }));
        quebra.setAttribute('aria-hidden', 'true');
        sequencia.push(quebra);
      }
      for (const c of itens) if (!usados.has(c.pdv)) sequencia.push(cardDe(c));
      // Sem caixas fora da disposição, a última quebra não serve para nada.
      if (sequencia.at(-1)?.classList.contains('quebra')) sequencia.pop();
    } else {
      for (const c of itens) sequencia.push(cardDe(c));
    }
    sequencia.forEach((el, i) => {
      if (grade.children[i] !== el) grade.insertBefore(el, grade.children[i] || null);
    });
    // Quebras que sobraram (disposição mudou ou foi desfeita).
    for (const el of [...grade.querySelectorAll(':scope > .quebra')]) if (!sequencia.includes(el)) el.remove();
  }
  const idsVisiveis = new Set(lista.map((c) => c.id));
  for (const [id, card] of cards) {
    if (!idsVisiveis.has(id)) {
      desligarTela(id);
      esquecerCartao(id, card);
      card.remove();
      cards.delete(id);
    }
  }
  for (const s of principal.querySelectorAll('section.loja')) if (!secoesVistas.has(s.dataset.loja)) s.remove();
  if (zoom.id) atualizarZoomAlerta();
  conferirVista();
  // Mudou a lista de caixas ou as fileiras do "Organizar": refaz o tamanho das telas.
  const assinatura = lista.map((c) => c.id).join(',') + JSON.stringify(disposicao);
  if (assinatura !== ultimaAssinatura) {
    ultimaAssinatura = assinatura;
    agendarAjuste();
  }
}
let ultimaAssinatura = '';

// ------------------------------------------------------------------ telas ao vivo (miniaturas VNC)
const telas = new Map(); // id -> { rfb, ip, espera, timer, obs }
const ASPECTO_PADRAO = 4 / 3;

function lerAspecto(id) {
  const v = Number(lerPref(`aspecto:${id}`, ''));
  return v > 0.2 && v < 5 ? v : ASPECTO_PADRAO;
}

function aplicarAspecto(card, aspecto) {
  const valor = aspecto.toFixed(4);
  if (card.style.getPropertyValue('--aspecto') === valor) return;
  card.style.setProperty('--aspecto', valor);
  card.classList.toggle('retrato', aspecto < 1);
  agendarAjuste();
}

// Mensagem curta sobre a miniatura (lida de longe, sem repetir frases longas em todo cartão);
// o motivo completo fica na dica e na Saúde dos agentes.
// Canvas ao vivo do noVNC (a imagem congelada, se houver, também é um canvas dentro de .tela).
const telaViva = (card) => card?.querySelector('.tela canvas:not(.tela-congelada)');
// Troca de conexão (miniatura <-> controle, reconexão): a última imagem fica parada no lugar
// até a nova conexão desenhar, em vez de a tela piscar vazia com "Conectando…".
function congelarTela(card) {
  const vivo = telaViva(card);
  if (!vivo?.width || !vivo?.height) return Boolean(card?.querySelector('.tela .tela-congelada'));
  const congelada = document.createElement('canvas');
  congelada.width = vivo.width;
  congelada.height = vivo.height;
  congelada.className = 'tela-congelada';
  try {
    congelada.getContext('2d').drawImage(vivo, 0, 0);
  } catch {
    return false;
  }
  card.querySelector('.tela').replaceChildren(congelada);
  return true;
}
// Conectou: dá um instante para a primeira imagem chegar e tira a congelada.
function tirarCongelada(card) {
  setTimeout(() => card.querySelectorAll('.tela .tela-congelada').forEach((e) => e.remove()), 400);
}

function mensagemTela(card, texto, detalhe = '') {
  const msg = card.querySelector('.tela-msg');
  msg.textContent = texto || '';
  msg.hidden = !texto;
  // A camada de clique fica por cima da mensagem: a dica vai nela.
  card.querySelector('.tela-toque').title = detalhe || '';
}

// Descobre o formato do self (deitado ou em pé) pelo tamanho real da tela remota.
function observarFormato(id, card) {
  const t = telas.get(id);
  const canvas = telaViva(card);
  if (!t || !canvas) return;
  const medir = () => {
    if (!canvas.width || !canvas.height) return;
    const aspecto = canvas.width / canvas.height;
    gravarPref(`aspecto:${id}`, aspecto.toFixed(4));
    aplicarAspecto(card, aspecto);
  };
  t.obs?.disconnect();
  t.obs = new MutationObserver(medir);
  t.obs.observe(canvas, { attributes: true, attributeFilter: ['width', 'height'] });
  medir();
}

function ligarTela(c, card) {
  if (controle.id === c.id) return; // o cartão está com o controle do caixa
  const atual = telas.get(c.id);
  if (atual && atual.ip === c.ip) return;
  desligarTela(c.id);
  if (!c.ip) return mensagemTela(card, 'Sem IP cadastrado');

  const t = { ip: c.ip, espera: atual?.espera || 3000 };
  telas.set(c.id, t);
  const conectarTela = () => {
    if (!cards.has(c.id) || telas.get(c.id) !== t) return;
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    const alvo = card.querySelector('.tela');
    if (!congelarTela(card)) {
      alvo.replaceChildren();
      card.querySelector('.tela-nitida').hidden = true;
      mensagemTela(card, 'Conectando…');
    }
    const rfb = new NoVNC.default(alvo, `${proto}://${location.host}/vnc/${encodeURIComponent(c.id)}?modo=miniatura`, { shared: true });
    rfb.viewOnly = true;
    rfb.scaleViewport = true;
    rfb.resizeSession = false;
    rfb.focusOnClick = false;
    // JPEG 7 (era 4): a miniatura é reduzida no navegador e, com 4, a letra pequena da compra
    // virava borrão. Custa mais rede, mas miniaturas fora da vista já pausam.
    rfb.qualityLevel = 7;
    rfb.compressionLevel = 6;
    t.rfb = rfb;
    rfb.addEventListener('connect', () => {
      t.espera = 3000;
      mensagemTela(card, '');
      tirarCongelada(card);
      card.classList.remove('sem-imagem');
      observarFormato(c.id, card);
      mudouTela(c.id, 'ok');
    });
    rfb.addEventListener('disconnect', () => {
      t.rfb = null;
      if (telas.get(c.id) !== t || !cards.has(c.id)) return;
      card.querySelector('.tela-nitida').hidden = true;
      mudouTela(c.id, 'falha');
      card.classList.add('sem-imagem');
      mensagemTela(card, 'Sem imagem da tela. Tentando de novo…', 'Sem imagem da tela. Tentando de novo…');
      // Pergunta ao servidor o motivo real (senha, VNC desligado, caixa fora da rede): vai na dica.
      fetch(`/api/telas/${encodeURIComponent(c.id)}/motivo`)
        .then((r) => (r.ok ? r.json() : {}))
        .then((m) => {
          if (m.texto && telas.get(c.id) === t && !t.rfb) mensagemTela(card, 'Sem imagem da tela. Tentando de novo…', `${m.texto} Tentando de novo…`);
        })
        .catch(() => {});
      t.timer = setTimeout(conectarTela, t.espera);
      t.espera = Math.min(t.espera * 2, 60000);
    });
  };
  conectarTela();
}

// ---- Miniatura nítida
// O noVNC reduz a tela (ex.: 1024x768 para 200x150) esticando o canvas pelo CSS, e o navegador
// faz essa redução pegando poucos pixels: traço fino de letra some e o texto vira borrão.
// Aqui a imagem é copiada para um canvas do tamanho real da miniatura, reduzida pela metade
// várias vezes (cada passo mistura todos os pixels), e esse canvas fica por cima do noVNC.
// Pausada, a miniatura mantém a última imagem nítida.
const reducao = [document.createElement('canvas'), document.createElement('canvas')];
function desenharNitida(origem, destino, w, h) {
  if (destino.width !== w || destino.height !== h) Object.assign(destino, { width: w, height: h });
  let src = origem, sw = origem.width, sh = origem.height, i = 0;
  while (sw / 2 >= w && sh / 2 >= h) {
    const tmp = reducao[i++ % 2];
    const nw = Math.ceil(sw / 2), nh = Math.ceil(sh / 2);
    if (tmp.width < nw || tmp.height < nh) Object.assign(tmp, { width: Math.max(tmp.width, nw), height: Math.max(tmp.height, nh) });
    const cx = tmp.getContext('2d');
    cx.imageSmoothingQuality = 'high';
    cx.drawImage(src, 0, 0, sw, sh, 0, 0, nw, nh);
    src = tmp;
    sw = nw;
    sh = nh;
  }
  const cx = destino.getContext('2d');
  cx.imageSmoothingQuality = 'high';
  cx.drawImage(src, 0, 0, sw, sh, 0, 0, w, h);
}
setInterval(() => {
  if (document.hidden) return;
  const dpr = devicePixelRatio || 1;
  for (const [id, t] of telas) {
    const card = cards.get(id);
    const origem = t.rfb && telaViva(card);
    if (!origem?.width || card.classList.contains('sem-imagem') || card.querySelector('.tela .tela-congelada')) continue;
    const wrap = card.querySelector('.tela-wrap');
    const w = Math.round(wrap.clientWidth * dpr), h = Math.round(wrap.clientHeight * dpr);
    if (!w || !h || w >= origem.width) continue; // sem redução, o noVNC já mostra nítido
    const destino = card.querySelector('.tela-nitida');
    try {
      desenharNitida(origem, destino, w, h);
      destino.hidden = false;
    } catch {
      destino.hidden = true;
    }
  }
}, 150);

function desligarTela(id) {
  const t = telas.get(id);
  if (!t) return;
  telas.delete(id);
  clearTimeout(t.timer);
  t.obs?.disconnect();
  try {
    t.rfb?.disconnect();
  } catch {}
}

// ---- Telas fora da vista não transmitem
// Caixa fora da área visível (rolagem) por 10 s, ou a aba escondida por 30 s: a miniatura pausa
// e fica a última imagem congelada. Voltou para a vista: retoma sozinha. Com o Auto, que põe
// tudo no monitor, nada pausa; economiza rede e processador quando há rolagem (ex.: TI vendo
// todas as lojas) ou quando o navegador fica minimizado.
const naVista = new Set();
let abaOculta = document.hidden;

// Conferência direta de quem está na tela (ou a até 200px dela), no máximo 1x por segundo:
// ao desenhar os cartões, ao rolar e ao mudar o tamanho da janela. Não depende só do
// IntersectionObserver, que alguns navegadores atrasam ou suspendem.
let conferenciaPendente = false;
function conferirVista() {
  if (conferenciaPendente) return;
  conferenciaPendente = true;
  setTimeout(() => {
    conferenciaPendente = false;
    // Uma medição por cartão serve para as duas coisas: pausar o que saiu da vista e
    // avisar os caixas que ficaram abaixo do monitor.
    const fora = [];
    for (const [id, card] of cards) {
      if (!card.isConnected) continue;
      const r = card.getBoundingClientRect();
      marcarVista(id, r.bottom > -200 && r.top < innerHeight + 200);
      if (r.top > innerHeight - 40) fora.push(card);
    }
    // Durante a animação da lateral as telas ainda não se reajustaram: não dá falso aviso.
    if (Date.now() < menuAnimandoAte) return;
    mostrarForaTela(fora);
  }, 300);
}
function marcarVista(id, visivel) {
  if (visivel && !naVista.has(id)) {
    naVista.add(id);
    retomarTela(id);
  } else if (!visivel && naVista.has(id)) {
    naVista.delete(id);
    agendarPausa(id, 10_000);
  } else if (visivel) {
    retomarTela(id); // já estava na vista: só garante que não há pausa agendada
  }
}
addEventListener('scroll', conferirVista, { passive: true });
addEventListener('resize', conferirVista);
const pausas = new Map(); // id -> timer
const deveTransmitir = (id) => naVista.has(id) && !abaOculta;

const observadorVista = new IntersectionObserver(
  (entradas) => {
    for (const e of entradas) marcarVista(e.target.dataset.id, e.isIntersecting);
  },
  { rootMargin: '200px 0px' },
);

function retomarTela(id) {
  // Com a aba escondida, não cancela a pausa agendada (senão a tela nunca pausaria).
  if (!deveTransmitir(id)) return;
  clearTimeout(pausas.get(id));
  pausas.delete(id);
  const c = caixas.get(id);
  const card = cards.get(id);
  if (c && card) ligarTela(c, card);
}

function agendarPausa(id, ms) {
  clearTimeout(pausas.get(id));
  pausas.set(
    id,
    setTimeout(() => {
      pausas.delete(id);
      if (!deveTransmitir(id)) pausarTela(id);
    }, ms),
  );
}

function pausarTela(id) {
  if (controle.id === id) return;
  const card = cards.get(id);
  if (card) congelarTela(card);
  desligarTela(id);
}

function esquecerCartao(id, card) {
  if (controle.id === id) soltarControle();
  observadorVista.unobserve(card);
  naVista.delete(id);
  clearTimeout(pausas.get(id));
  pausas.delete(id);
}

document.addEventListener('visibilitychange', () => {
  abaOculta = document.hidden;
  if (abaOculta) for (const id of telas.keys()) agendarPausa(id, 30_000);
  else for (const id of naVista) retomarTela(id);
});

// Tamanho das telas no mosaico: Auto (ocupa o monitor) ou P/M/G fixos, lembrado por computador.
let tamanhoTelas = lerPref('tamanhoTelas', 'auto');
function aplicarTamanho() {
  document.documentElement.dataset.telas = tamanhoTelas;
  for (const b of document.querySelectorAll('#tamanhos [data-tamanho]')) {
    b.setAttribute('aria-pressed', String(b.dataset.tamanho === tamanhoTelas));
  }
  agendarAjuste();
}

let ajustePendente = false;
function agendarAjuste() {
  if (ajustePendente) return;
  ajustePendente = true;
  // setTimeout em vez de requestAnimationFrame: funciona mesmo com a aba em segundo plano.
  setTimeout(() => {
    ajustePendente = false;
    ajustarTelas();
  }, 50);
}
addEventListener('resize', agendarAjuste);

// Faixa por cima (data-linha="sobre"): decidida pelo ajuste Auto em ajustarTelas.
let faixaSobre = false;
const ALTURA_LINHA_CAB = 34; // .caixa .cab / linha única no CSS
// Maior altura de tela em que todos os caixas visíveis cabem no monitor, sem rolar.
// Considera o formato de cada self (deitado ou em pé) e a quebra de linha do mosaico.
// Usa a parte fixa do cartão (número + tela); um aviso de alerta pode crescer o cartão
// sem refazer o mosaico, para as telas não ficarem pulando a cada alerta.
function ajustarTelas() {
  const raiz = document.documentElement;
  const main = $('#principal');
  const secoes = [...main.querySelectorAll('section.loja')];
  if (tamanhoTelas !== 'auto') {
    raiz.style.removeProperty('--altura-tela');
    faixaSobre = true;
    marcarLinhas();
    marcarTelaBaixa();
    equilibrarLinhas(secoes);
    medirSobra(secoes);
    return;
  }
  if (!secoes.length) return;

  const csMain = getComputedStyle(main);
  const largura = main.clientWidth - parseFloat(csMain.paddingLeft) - parseFloat(csMain.paddingRight);
  const cabecalhoFixo = getComputedStyle($('#cabecalho')).position === 'sticky';
  const disponivel =
    innerHeight - (cabecalhoFixo ? $('#cabecalho').offsetHeight : 0) - parseFloat(csMain.paddingTop) - parseFloat(csMain.paddingBottom) - 8;

  const fatorRetrato = parseFloat(getComputedStyle(raiz).getPropertyValue('--fator-retrato')) || 1;
  const espacoCartao = parseFloat(getComputedStyle(raiz).getPropertyValue('--e-2')) || 8;
  const secoesDados = secoes.map((s, i) => {
    const grade = s.querySelector('.grade');
    const h2 = s.querySelector('h2');
    const csH2 = getComputedStyle(h2);
    const gap = parseFloat(getComputedStyle(grade).columnGap) || 12;
    const ultima = i === secoes.length - 1;
    const extra = h2.offsetHeight + parseFloat(csH2.marginBottom) + (ultima ? 0 : parseFloat(getComputedStyle(s).marginBottom));
    const itens = [...grade.children].map((card) => {
      if (card.classList.contains('quebra')) return { quebra: true };
      const cs = getComputedStyle(card);
      // Tudo que não é a tela: número, linha de status, margens. O alerta fica sobre a tela,
      // então essa parte não muda quando um alerta abre. Folga para a borda mais grossa do alerta.
      const fixo = card.offsetHeight - card.querySelector('.tela-wrap').offsetHeight + 4;
      const lateral = parseFloat(cs.paddingLeft) + parseFloat(cs.paddingRight) + 6;
      const aspecto = parseFloat(card.style.getPropertyValue('--aspecto')) || ASPECTO_PADRAO;
      // Self em pé fica mais alto que o deitado (--fator-retrato no CSS).
      const fator = aspecto < 1 ? fatorRetrato : 1;
      // Linha única (ver marcarLinhas): sem a linha de baixo o cartão fica mais baixo.
      // Guarda a altura das duas formas, para prever qual vale em cada tamanho testado.
      const elegivel = podeLinhaUnica(card);
      const info = card.querySelector('.info');
      const linhaBaixo = elegivel && !info.hidden ? info.offsetHeight + (parseFloat(cs.rowGap) || 8) : 0;
      // Altura do cartão na linha única, valha a forma que estiver na tela agora (na faixa por
      // cima, o número e o estado não ocupam altura: a linha única tem 34px + o espaço a mais).
      const fixoUnica =
        card.dataset.linha === 'unica' ? fixo : card.dataset.linha === 'sobre' ? fixo + ALTURA_LINHA_CAB + espacoCartao : fixo - linhaBaixo;
      const fixoSobre = fixoUnica - ALTURA_LINHA_CAB - espacoCartao;
      return { aspecto, fator, fixoUnica, fixoSobre, linhaBaixo, elegivel, lateral, minimo: parseFloat(cs.minWidth) || 0 };
    });
    return { gap, extra, itens };
  });

  const alturaTotal = (h, sobre = false) => {
    let total = 0;
    for (const d of secoesDados) {
      let x = 0, linha = 0, grade = 0, inicio = true;
      for (const it of d.itens) {
        // Fim de fileira da disposição: a próxima começa numa linha nova.
        if (it.quebra) {
          if (!inicio) {
            grade += linha + d.gap;
            x = 0;
            linha = 0;
            inicio = true;
          }
          continue;
        }
        const hc = h * it.fator;
        const w = Math.min(largura, Math.max(it.minimo, hc * it.aspecto + it.lateral));
        if (!inicio && x + d.gap + w > largura) {
          grade += linha + d.gap;
          x = 0;
          linha = 0;
          inicio = true;
        }
        x += (inicio ? 0 : d.gap) + w;
        inicio = false;
        // Se o cartão deitado bateu na largura máxima, a tela encolhe junto.
        const hReal = Math.min(hc, (w - it.lateral) / it.aspecto);
        const unica = it.elegivel && hReal * it.aspecto >= LARGURA_LINHA_UNICA;
        linha = Math.max(linha, hReal + (unica ? (sobre ? it.fixoSobre : it.fixoUnica) : it.fixoUnica + it.linhaBaixo));
      }
      total += grade + linha + d.extra;
    }
    return total;
  };

  // Abaixo de 140px a tela do self fica ilegível: aí é melhor rolar (o botão "fora da tela" avisa).
  const maiorAltura = (sobre) => {
    let lo = 140, hi = 1600;
    // Nem no mínimo cabem todos (ex.: TI vendo os 100 caixas): vai rolar de qualquer jeito, então
    // não adianta encolher até 140px. Usa o tamanho P (legível) e rola, com o botão "fora da tela".
    if (alturaTotal(lo, sobre) > disponivel) return { h: innerWidth >= 1600 ? 250 : 210, rola: true };
    while (hi - lo > 2) {
      const meio = Math.floor((lo + hi) / 2);
      if (alturaTotal(meio, sobre) <= disponivel) lo = meio;
      else hi = meio;
    }
    return { h: lo, rola: false };
  };
  // Faixa por cima (self deitado): sempre que caberia a linha única, ela vai por cima do topo
  // da tela, transparente. O tamanho das telas continua o de antes (calculado com a linha única
  // em cima): só a faixa muda de lugar, a tela não estica.
  faixaSobre = true;
  const lo = maiorAltura(false).h;
  const atual = parseFloat(raiz.style.getPropertyValue('--altura-tela')) || 0;
  if (Math.abs(atual - lo) > 2) raiz.style.setProperty('--altura-tela', `${lo}px`);
  marcarLinhas();
  marcarTelaBaixa();
  equilibrarLinhas(secoes);
  medirSobra(secoes);
  conferirVista();
}

// Largura que sobra ao lado do mosaico (somando os dois lados), medida sem o caixa "Ao lado".
// O caixa ao lado ocupa primeiro esse espaço vazio; as telas só encolhem se ele não couber.
let sobraMosaico = 0;
function medirSobra(secoes) {
  if ($('#app').classList.contains('com-caixa-ao-lado')) return;
  const main = $('#principal');
  const cs = getComputedStyle(main);
  const largura = main.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
  let maior = 0;
  for (const s of secoes) maior = Math.max(maior, parseFloat(s.querySelector('.grade').style.maxWidth) || largura);
  sobraMosaico = secoes.length ? Math.max(0, largura - maior) : largura;
}

// Linhas equilibradas: com 6 caixas que pedem 2 linhas, fica 3 + 3 em vez de 4 + 2 (sobra vazia
// à direita). Mantém o número de linhas e a altura das telas; só limita quantos cabem por linha,
// pela largura máxima da grade.
function equilibrarLinhas(secoes) {
  for (const s of secoes) {
    const grade = s.querySelector('.grade');
    grade.style.maxWidth = '';
    const cards = [...grade.children];
    // Disposição da loja: as fileiras já foram escolhidas, não reequilibra.
    if (cards.length < 3 || grade.querySelector(':scope > .quebra')) continue;
    // Linhas como o navegador montou (cartões com o mesmo topo).
    const topos = cards.map((c) => c.offsetTop);
    const linhas = new Set(topos).size;
    if (linhas < 2) continue;
    const porLinha = Math.ceil(cards.length / linhas);
    const gap = parseFloat(getComputedStyle(grade).columnGap) || 0;
    // Largura do maior grupo de "porLinha" cartões seguidos (formatos de tela podem variar).
    let maior = 0;
    for (let i = 0; i < cards.length; i += porLinha) {
      const grupo = cards.slice(i, i + porLinha);
      const soma = grupo.reduce((t, c) => t + c.getBoundingClientRect().width, 0) + gap * (grupo.length - 1);
      maior = Math.max(maior, soma);
    }
    grade.style.maxWidth = `${Math.ceil(maior) + 1}px`;
  }
  // Demais grades (disposição da loja, uma linha só): a largura é a da linha mais larga, para
  // o mosaico poder ficar centralizado (CSS #principal) em vez de sobrar tudo à direita.
  for (const s of secoes) {
    const grade = s.querySelector('.grade');
    if (grade.style.maxWidth) continue;
    const linhas = new Map(); // topo -> [esquerda, direita]
    for (const c of grade.children) {
      if (c.classList.contains('quebra')) continue;
      const r = c.getBoundingClientRect();
      const t = Math.round(r.top);
      const l = linhas.get(t);
      linhas.set(t, l ? [Math.min(l[0], r.left), Math.max(l[1], r.right)] : [r.left, r.right]);
    }
    let maior = 0;
    for (const [e, d] of linhas.values()) maior = Math.max(maior, d - e);
    if (maior) grade.style.maxWidth = `${Math.ceil(maior) + 1}px`;
  }
}
// Linha única: no self deitado com tela larga, número, estado e etiqueta vão numa linha só
// em cima da tela (CSS: .caixa[data-linha='unica']). Com a tela estreita o número e o estado
// não cabem lado a lado: o estado volta para a linha de baixo. A largura da tela não depende
// dessa escolha, então não há vaivém; o ajuste Auto já conta a altura de cada forma.
const LARGURA_LINHA_UNICA = 320;
function podeLinhaUnica(card) {
  return innerWidth >= 900 && !card.classList.contains('retrato') && !card.classList.contains('tipo-pdv');
}
function marcarLinhas() {
  for (const card of cards.values()) {
    if (!card.isConnected) continue;
    const unica = podeLinhaUnica(card) && card.querySelector('.tela-wrap').offsetWidth >= LARGURA_LINHA_UNICA;
    if (unica) card.dataset.linha = faixaSobre ? 'sobre' : 'unica';
    else delete card.dataset.linha;
  }
}

// Tela baixa: a faixa do alerta fica mais enxuta (CSS usa data-tela-baixa na raiz).
function marcarTelaBaixa() {
  const h = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--altura-tela')) || 300;
  document.documentElement.toggleAttribute('data-tela-baixa', h < 240);
}

// Se mesmo assim algum caixa ficar fora da tela, avisa com um botão fixo embaixo.
function mostrarForaTela(fora) {
  const botao = $('#foraTela');
  botao.hidden = !fora.length;
  if (!fora.length) return;
  const comAlerta = fora.some((c) => c.classList.contains('em-alerta'));
  botao.classList.toggle('com-alerta', comAlerta);
  const texto = `${fora.length} ${fora.length === 1 ? 'caixa fora da tela' : 'caixas fora da tela'}${comAlerta ? ', com alerta' : ''}: ver`;
  if (botao.textContent !== texto) botao.textContent = texto;
}
// Segurança: alguns navegadores atrasam eventos em segundo plano; confere de vez em quando.
setInterval(conferirVista, 5000);
$('#foraTela').addEventListener('click', () => {
  const primeiro = [...cards.values()].find((c) => c.isConnected && c.getBoundingClientRect().top > innerHeight - 40);
  primeiro?.scrollIntoView({ behavior: 'auto', block: 'end' });
});
$('#tamanhos').addEventListener('click', (e) => {
  const b = e.target.closest('[data-tamanho]');
  if (!b) return;
  tamanhoTelas = b.dataset.tamanho;
  gravarPref('tamanhoTelas', tamanhoTelas);
  aplicarTamanho();
});
aplicarTamanho();

function cardDe(c) {
  let card = cards.get(c.id);
  if (!card) {
    card = document.createElement('article');
    card.dataset.id = c.id;
    // A tela fica fora da parte que é redesenhada, para a imagem ao vivo não piscar.
    card.innerHTML = `
      <div class="cab"></div>
      <div class="tela-area">
        <div class="tela-wrap" data-acao="tela">
          <div class="tela"></div>
          <canvas class="tela-nitida" aria-hidden="true" hidden></canvas>
          <div class="tela-msg" hidden></div>
          <div class="tela-toque" aria-hidden="true"></div>
        </div>
        <div class="tela-alerta" hidden></div>
      </div>
      <div class="info"></div>`;
    aplicarAspecto(card, lerAspecto(c.id));
    cards.set(c.id, card);
    observadorVista.observe(card);
  }
  // Só transmite se estiver na vista (o observador liga quando o cartão aparece na tela).
  if (deveTransmitir(c.id)) ligarTela(c, card);
  const lib = liberando.get(c.id);
  const liberadoEm = liberados.get(c.id);
  const bloqueado = (guarda.get(c.id) || 0) > Date.now();
  const semServidor = Boolean(desconectadoEm);
  const chave = JSON.stringify([
    c.online, c.status, c.operador, c.alerta, c.vendasHoje, c.totalHoje, c.ip, c.nome, c.versao, c.fiscal, c.tara, verVendas,
    notasPendentes(c) !== '',
    Boolean(lib), Boolean(liberadoEm), bloqueado, estadoTela.get(c.id), semServidor, c.tipo, tipoVer,
  ]);
  if (card.dataset.chave === chave) return card;
  card.dataset.chave = chave;

  // Guarda qual botão tinha o foco para devolvê-lo depois de redesenhar.
  const focado = card.contains(document.activeElement) ? document.activeElement.dataset.slot : null;

  const a = c.alerta;
  const semAgente = !c.online && c.versao === 'manual';
  const forDoAr = situacao(c) === 'offline';
  const semSinal = alertaSemSinal(c);
  // Enquanto libera (ou logo depois), o cartão sai do modo alerta: cores neutras.
  const alertaVivo = a && !lib && !liberadoEm && !semSinal;
  card.className = [
    'caixa',
    controle.id === c.id && 'controlando',
    forDoAr && 'offline',
    semAgente && 'sem-agente',
    alertaVivo && 'em-alerta',
    alertaVivo && grupoAlerta(a),
    alertaVivo && `p${Number(a.prioridade) || 1}`,
    alertaVivo && a.atendidoPor && 'atendido',
    (lib || liberadoEm) && 'liberando',
    semSinal && !lib && !liberadoEm && 'alerta-sem-sinal',
    // Self em pé (marcado em aplicarAspecto): não pode sumir ao redesenhar, senão o CSS e o
    // ajuste Auto discordam da altura da tela e sobra espaço vazio.
    parseFloat(card.style.getPropertyValue('--aspecto')) < 1 && 'retrato',
    c.tipo === 'pdv' && 'tipo-pdv',
  ]
    .filter(Boolean)
    .join(' ');
  // A cor do estado da venda só vale com o agente respondendo (senão é um dado velho).
  if (c.online) card.dataset.status = c.status;
  else delete card.dataset.status;
  card.setAttribute('aria-label', `Loja ${c.loja}, PDV ${c.pdv}`);

  const estadoVenda = STATUS[c.status] || esc(c.status);
  // Sem agente, só avisamos quando o caixa sai do ar; operando, a própria tela já diz tudo.
  // Atendido diz isso no próprio estado: de longe, "A caminho" não se confunde com um alerta sem ninguém.
  const status = alertaVivo
    ? a.atendidoPor ? 'A caminho' : a.prioridade >= 3 ? 'Crítico' : 'Alerta'
    : forDoAr ? 'Sem conexão' : semAgente ? '' : c.online ? estadoVenda : '';
  const travado = semServidor ? ' aria-disabled="true" title="Sem conexão com o servidor: a ação não chegaria ao caixa"' : '';
  // Dica só no número do caixa, para não cobrir a imagem da tela.
  const dica = `${nomeCaixa(c)} · IP ${c.ip || '—'}${semAgente ? ' · sem agente instalado' : ''}`;

  // Detalhes (discretos) depois do status: vendas e valor, ou há quanto tempo está sem sinal.
  const meta = semAgente
    ? []
    : !c.online
      ? [`sem sinal há <span data-desde="${Number(c.ultimoContato) || 0}">${duracao(relogio() - c.ultimoContato)}</span>`]
      : [
          // Primeiro: se a linha for cortada (cartão estreito), o aviso fiscal não some.
          notasPendentes(c),
          taraDoDia(c),
          `${Math.trunc(Number(c.vendasHoje)) || 0} ${Number(c.vendasHoje) === 1 ? 'venda' : 'vendas'}`,
          // Caixas sem o log "trace" não informam o valor: mostra só a quantidade de vendas.
          // O valor só aparece com "Ver vendas" ligado (botão na lateral).
          verVendas && c.totalHoje != null && dinheiro(c.totalHoje),
        ];
  // PDV normal: a operadora numa linha própria embaixo. Self: o usuário do self da loja
  // (ex.: "Self Ave") vai na etiqueta do topo, no lugar em que o PDV normal mostra "PDV normal".
  const nomeOp = c.online && !semAgente && c.operador ? nomeOperador(c.operador) : '';
  const operadora = c.tipo === 'pdv' ? nomeOp : '';
  const usuarioSelf = c.tipo !== 'pdv' ? nomeOp : '';

  let bloco = '';
  if (lib) {
    // O alerta continua aberto até o fim da contagem: o motivo fica à vista.
    bloco = `<div class="aviso">
        <div class="aviso-topo"><strong title="${esc(a ? a.rotulo : '')}">${esc(a ? a.rotulo : 'Alerta')}</strong></div>
        <span class="liberando">Liberando em <span data-ate="${lib.ate}">${Math.ceil((lib.ate - Date.now()) / 1000)}</span>s</span>
      </div>`;
  } else if (semSinal && !liberadoEm) {
    // O caixa parou de responder com um alerta aberto: pode já ter sido resolvido lá.
    bloco = `<div class="aviso">
        <div class="aviso-topo"><strong>${esc(a.rotulo)}</strong></div>
        <div class="linha2">Não confirmado: o caixa parou de responder. Confira no caixa.</div>
      </div>`;
  } else if (a && !liberadoEm) {
    bloco = `<div class="aviso">
        <div class="aviso-topo"><strong title="${esc(a.mensagem ? `${a.rotulo}: ${a.mensagem}` : a.rotulo)}">${esc(a.rotulo)}</strong><span class="tempo" data-desde="${Number(a.desde) || 0}">${duracao(relogio() - a.desde)}</span></div>
        ${a.mensagem ? `<div class="linha2">${esc(a.mensagem)}</div>` : ''}
      </div>`;
  } else if (liberadoEm) {
    bloco = '<div class="liberado" role="status">Caixa liberado por você</div>';
  }

  let principal = '';
  if (lib) {
    principal = `<button class="acao-principal" data-acao="desfazer" data-slot="principal" aria-label="Desfazer: liberação da ${falado(c)}">Desfazer</button>`;
  } else if (liberadoEm) {
    principal = '';
  } else if (a && !a.atendidoPor && !semSinal) {
    principal = `<button class="acao-principal" data-acao="atender" data-slot="principal"${travado} aria-label="Atender: ${falado(c)} (avisa o cliente que alguém está indo)">Atender</button>`;
  } else if (a) {
    // Atendido, ou sem sinal: liberar encerra o alerta (ex.: o fiscal conferiu no caixa).
    principal = `<button class="acao-principal" data-acao="resolver" data-slot="principal"${travado || (bloqueado ? ' aria-disabled="true"' : '')} aria-label="Liberar caixa: ${falado(c)}">Liberar<span class="longo"> caixa</span></button>`;
  }

  // Crítico ganha o selo ao lado do número: forma e texto, além da cor (lido de longe).
  card.querySelector('.cab').innerHTML = `
      <span class="num" title="${esc(dica)}">PDV ${pad3(c.pdv)}</span>${alertaVivo && a.prioridade >= 3 ? '<span class="selo">Crítico</span>' : ''}${
        // Vendo "Todos": o PDV normal ganha uma etiqueta (no meio dos selfs da mesma loja).
        tipoVer === 'todos' && c.tipo === 'pdv'
          ? '<span class="tag-tipo" title="PDV normal (com operador)"><span class="tag-longa">PDV normal</span><span class="tag-curta">Normal</span></span>'
          : usuarioSelf
            ? `<span class="tag-tipo tag-usuario" title="Usuário do self: ${esc(c.operador)}">${esc(usuarioSelf)}</span>`
            : ''
      }`;
  // Sem botão "Ampliar": clicar na tela amplia. Pelo teclado, a tela recebe o foco e Enter abre.
  const wrap = card.querySelector('.tela-wrap');
  wrap.dataset.slot = 'tela';
  wrap.setAttribute('role', 'button');
  wrap.tabIndex = c.ip ? 0 : -1;
  // O nome da tela traz o estado: quem navega pelo teclado sabe qual caixa precisa de ajuda.
  const estadoFalado = alertaVivo ? `${a.prioridade >= 3 ? 'alerta crítico' : 'alerta'}: ${a.rotulo}` : semSinal ? 'alerta não confirmado' : status || 'sem estado';
  wrap.setAttribute('aria-label', `${falado(c)}, ${estadoFalado}. Ampliar a tela com controle de mouse e teclado`);
  wrap.setAttribute('aria-keyshortcuts', String(Number(c.pdv) || ''));

  // Alerta, liberação e confirmação ficam SOBRE a parte de baixo da tela: o cartão não cresce
  // e o botão nunca cai para fora do monitor.
  const sobre = card.querySelector('.tela-alerta');
  sobre.innerHTML = bloco || principal ? `${bloco}${principal ? `<div class="acoes">${principal}</div>` : ''}` : '';
  sobre.hidden = !bloco && !principal;

  // Linha de baixo: o estado em destaque (lido de longe) e os detalhes discretos.
  const detalhes = meta.filter(Boolean).join(' · ');
  const temLinha = status || detalhes;
  card.querySelector('.info').innerHTML = temLinha
    ? `<div class="meta">${status ? `<span class="status">${status}</span>` : ''}${detalhes ? `<span class="extra" title="${esc(detalhes.replace(/<[^>]*>/g, ''))}">${detalhes}</span>` : ''}</div>${
        operadora ? `<div class="operadora" title="${esc(c.operador)}">${esc(operadora)}</div>` : ''
      }`
    : '';
  card.querySelector('.info').hidden = !temLinha;

  if (focado) (card.querySelector(`[data-slot="${focado}"]`) || card.querySelector('[data-slot="tela"]'))?.focus();
  return card;
}

// A tela do caixa funciona como botão pelo teclado (Enter ou espaço amplia).
$('#principal').addEventListener('keydown', (e) => {
  if ((e.key === 'Enter' || e.key === ' ') && e.target.classList.contains('tela-wrap')) {
    e.preventDefault();
    abrirCaixa(e.target.closest('[data-id]').dataset.id);
  }
});
$('#principal').addEventListener('click', (e) => {
  const b = e.target.closest('[data-acao]');
  if (!b) return;
  const id = b.closest('[data-id]').dataset.id;
  if (b.dataset.acao === 'balanca') return usarBalancaCartao(id);
  if (b.getAttribute('aria-disabled') === 'true') return avisarTravado(id);
  if (b.dataset.acao === 'tela') return abrirCaixa(id);
  if (b.dataset.acao === 'ampliar') {
    soltarControle();
    return abrirZoom(id);
  }
  acaoCaixa(id, b.dataset.acao);
});

// Anúncio discreto (não interrompe o leitor de tela) para o resultado das ações.
const anunciar = (texto) => ($('#anuncioCalmo').textContent = texto);
function avisarTravado(id) {
  anunciar(desconectadoEm ? 'Sem conexão com o servidor: a ação não chegaria ao caixa.' : `Aguarde um instante: Atender acabou de ser enviado para a ${falado(caixas.get(id))}.`);
}

// Atender / Liberar / Desfazer: usado pelo botão do cartão e pelo da tela ampliada.
function acaoCaixa(id, acao) {
  const c = caixas.get(id) || { loja: '', pdv: '' };
  if (acao === 'atender') {
    if (!enviar({ tipo: 'atender', id })) return avisarTravado(id);
    anunciar(`Atender enviado: o cliente da ${falado(c)} sabe que você está indo.`);
    // Bloqueia o botão por um instante: um clique duplo em "Atender" não libera o caixa.
    guarda.set(id, Date.now() + 1500);
    setTimeout(() => {
      guarda.delete(id);
      renderizarGrade();
      atualizarZoomAlerta();
    }, 1600);
  } else if (acao === 'resolver') {
    const ate = Date.now() + SEGUNDOS_DESFAZER * 1000;
    const timer = setTimeout(() => {
      liberando.delete(id);
      if (enviar({ tipo: 'resolver', id })) {
        liberados.set(id, Date.now());
        anunciar(`Caixa liberado: ${falado(c)}.`);
        setTimeout(() => {
          liberados.delete(id);
          renderizarGrade();
        }, 10000);
      } else {
        // A conexão caiu durante a contagem: o alerta continua aberto, e o fiscal fica sabendo.
        $('#anuncio').textContent = `Não foi possível liberar a ${falado(c)}: sem conexão com o servidor.`;
      }
      renderizarFila();
      renderizarGrade();
      atualizarZoomAlerta();
    }, SEGUNDOS_DESFAZER * 1000);
    liberando.set(id, { ate, timer });
    anunciar(`Liberando a ${falado(c)} em ${SEGUNDOS_DESFAZER} segundos. Use Desfazer para cancelar.`);
  } else if (acao === 'desfazer') {
    clearTimeout(liberando.get(id)?.timer);
    liberando.delete(id);
    anunciar(`Liberação desfeita: o alerta da ${falado(c)} continua aberto.`);
  }
  renderizarFila();
  renderizarGrade();
  atualizarZoomAlerta();
}

// ------------------------------------------------------------------ controle no cartão
// Self deitado: clicar na miniatura já dá mouse e teclado do caixa ali mesmo, sem abrir janela.
// A miniatura (só imagem) é trocada por uma conexão com controle no próprio cartão; clicar em
// qualquer lugar fora do cartão (ou Esc fora da tela) volta para a miniatura. A TI tem
// "Ampliar", que abre a janela com as ferramentas (Alt+F4, Ctrl+Alt+Del).
// Self em pé (Formato do self da loja): o clique abre o caixa ampliado na coluna ao lado.

function abrirCaixa(id) {
  const card = cards.get(id);
  const c = caixas.get(id);
  if (!card || !c?.ip) return;
  if (selfEmPe(c)) {
    soltarControle();
    return abrirZoom(id);
  }
  controlarNoCartao(id);
}

// A aba não passa da largura do cartão: no cartão estreito (self em pé) a dica "clique fora
// para soltar" some e fica só "Controlando" (e "Ampliar", da TI).
// Com a aba "Ler balança" à esquerda, as duas dividem a largura: primeiro some a dica; se ainda
// não couber, a palavra "Controlando" (fica o ponto verde) e a balança corta com reticências.
function encaixarBarra(card, barra) {
  const bal = card.querySelector('.controle-balanca:not([hidden])');
  barra.classList.remove('sem-dica', 'sem-estado');
  if (bal) bal.style.maxWidth = '';
  const livre = () => card.offsetWidth + 6 - (bal ? bal.offsetWidth + 6 : 0);
  if (barra.offsetWidth > livre()) barra.classList.add('sem-dica');
  if (barra.offsetWidth > livre()) barra.classList.add('sem-estado');
  if (bal) bal.style.maxWidth = `${Math.max(60, card.offsetWidth + 6 - barra.offsetWidth - 6)}px`;
}
const observaBarra = new ResizeObserver((itens) => {
  for (const { target } of itens) {
    const card = target.closest('.caixa');
    const barra = card?.querySelector('.controle-barra');
    if (barra) encaixarBarra(card, barra);
  }
});

function barraControle(card) {
  let barra = card.querySelector('.controle-barra');
  if (!barra) {
    barra = document.createElement('div');
    barra.className = 'controle-barra';
    card.append(barra); // aba por fora, no alto do cartão (CSS .controle-barra)
  }
  barra.title = 'Clique fora do cartão para soltar';
  barra.innerHTML = `<span class="controle-estado" role="status">Conectando…</span><span class="controle-dica">clique fora para soltar</span>${
    eu?.perfil === 'admin' ? '<button class="secundario" data-acao="ampliar" title="Abrir a janela do caixa com as ferramentas da TI">Ampliar</button>' : ''
  }`;
  // "Zerar balança" (fiscal, gerente e TI): aba à esquerda, no alto do cartão. Um botão só:
  // o 1º clique lê o peso; se estiver fora do zero, o mesmo botão vira "zerar?" e o 2º zera.
  let bal = card.querySelector('.controle-balanca');
  if (!bal) {
    bal = document.createElement('div');
    bal.className = 'controle-balanca';
    bal.innerHTML = '<button data-acao="balanca">Zerar balança</button>';
    card.append(bal);
  }
  preencherBalancaCartao();
  observaBarra.observe(card);
  observaBarra.observe(barra.querySelector('.controle-estado')); // "Conectando…" -> "Controlando"
  observaBarra.observe(bal.querySelector('button')); // o texto do botão muda com a leitura
  encaixarBarra(card, barra);
  return barra;
}

// Botão da balança do cartão controlado. O próprio botão mostra o resultado e diz o que o
// próximo clique faz (data-proximo): ler de novo, ou zerar logo depois de uma leitura fora do
// zero (vale por SEGUNDOS_ZERAR; depois volta a pedir uma leitura nova, que é a confirmação de
// que o prato está vazio agora). O servidor confere de novo: leitura recente fora do zero e
// self livre.
const SEGUNDOS_ZERAR = 60;
function preencherBalancaCartao() {
  const c = controle.id && caixas.get(controle.id);
  const card = c && cards.get(controle.id);
  const bal = card?.querySelector('.controle-balanca');
  if (!bal) return;
  const botao = bal.querySelector('button');
  const pode = c.tipo !== 'pdv' && Boolean(c.online);
  const l = c.leituraBalanca;
  const idade = l ? relogio() - l.em : Infinity;
  const recente = idade < MINUTOS_LEITURA * 60_000;
  const lendo = recente && l.estado === 'pedida';
  let texto = 'Zerar balança';
  let dica = 'Lê o peso da balança de conferência (com o self livre ou parado em "Retire os produtos" há 2 min). Se estiver fora do zero, clique de novo para zerar';
  let classe = '';
  let proximo = 'ler';
  if (lendo) texto = l.zerar ? 'Zerando…' : 'Lendo a balança…';
  else if (recente) {
    const hora = new Date(l.em - offsetRelogio).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
    const zerada = l.zerar && l.zerou && l.estado === 'ok';
    const foraDoZero = l.estado === 'ok' && Math.abs(l.kg) >= KG_PARA_ZERAR && !zerada;
    classe = l.estado === 'ok' ? (foraDoZero ? 'fora' : 'ok') : 'erro';
    if (foraDoZero && c.status === 'livre' && idade < SEGUNDOS_ZERAR * 1000) {
      proximo = 'zerar';
      texto = `${l.texto} · Zerar?`;
      dica = `Balança de conferência: ${l.texto}, fora do zero. Tire o que estiver no prato; com ele vazio, clique para zerar.`;
    } else {
      texto = zerada
        ? `Zerada: ${l.texto} · ${hora}`
        : l.estado !== 'ok'
          ? `${erroBalancaCurto(l.texto)}${l.zerar ? ' (não zerou)' : ''} · ${hora}`
          : foraDoZero ? `${l.texto} · ${hora}` : `${l.texto} · no zero`;
      dica = `${l.estado === 'ok' ? 'Balança de conferência: ' : ''}${l.texto} (${hora})${
        foraDoZero ? '. Fora do zero: clique para ler de novo e zerar' : ''}. Clique para ler de novo.`;
    }
  }
  bal.hidden = !pode;
  bal.className = `controle-balanca ${classe}`.trim();
  if (botao.textContent !== texto) botao.textContent = texto;
  botao.title = dica;
  botao.dataset.proximo = proximo;
  botao.setAttribute('aria-disabled', String(!pode || lendo || Boolean(desconectadoEm)));
}
function usarBalancaCartao(id) {
  const c = caixas.get(id);
  if (!c || controle.id !== id) return;
  const botao = cards.get(id)?.querySelector('.controle-balanca button');
  if (!botao) return;
  if (botao.getAttribute('aria-disabled') === 'true') {
    return anunciar(desconectadoEm ? 'Sem conexão com o servidor: o pedido não chegaria ao caixa.' : 'Aguarde: o pedido à balança já foi feito.');
  }
  const zerar = botao.dataset.proximo === 'zerar';
  if (zerar && c.status !== 'livre') return anunciar(`A ${falado(c)} está com compra passando: só dá para zerar a balança com o self livre.`);
  if (!enviar({ tipo: zerar ? 'zerar_balanca' : 'ler_balanca', id })) return anunciar('Sem conexão com o servidor: o pedido não chegaria ao caixa.');
  anunciar(zerar ? `Zerando a balança de conferência da ${falado(c)}.` : `Lendo o peso da balança de conferência da ${falado(c)}.`);
  controle.rfb?.focus();
}

function controlarNoCartao(id) {
  if (controle.id === id) return controle.rfb?.focus();
  soltarControle();
  if (zoom.id) fecharZoom({ imediato: true });
  const card = cards.get(id);
  const c = caixas.get(id);
  if (!card || !c?.ip) return;
  clearTimeout(pausas.get(id));
  pausas.delete(id);
  // A última imagem da miniatura fica parada no lugar até a conexão com controle desenhar.
  congelarTela(card);
  desligarTela(id); // a miniatura (só imagem) sai; entra a conexão com controle
  controle.id = id;
  card.classList.add('controlando');
  const barra = barraControle(card);
  const alvo = card.querySelector('.tela');
  mensagemTela(card, '');
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  const rfb = new NoVNC.default(alvo, `${proto}://${location.host}/vnc/${encodeURIComponent(id)}`, { shared: true });
  rfb.viewOnly = false;
  rfb.scaleViewport = true;
  rfb.resizeSession = false;
  rfb.focusOnClick = true;
  rfb.qualityLevel = 8;
  rfb.compressionLevel = 2;
  controle.rfb = rfb;
  // Registrada como a tela do cartão: a miniatura nítida desenha dela e ligarTela não a troca.
  telas.set(id, { ip: c.ip, rfb, espera: 3000 });
  rfb.addEventListener('connect', () => {
    if (controle.rfb !== rfb) return;
    barra.querySelector('.controle-estado').textContent = 'Controlando';
    tirarCongelada(card);
    anunciar(`Controlando a ${falado(c)}: mouse e teclado vão para ela. Clique fora do cartão ou Esc para parar.`);
    rfb.focus();
  });
  rfb.addEventListener('disconnect', (e) => {
    if (controle.rfb !== rfb) return;
    soltarControle();
    anunciar(e.detail.clean ? `Controle da ${falado(c)} encerrado.` : `Não foi possível controlar a ${falado(c)} agora.`);
  });
  rfb.addEventListener('credentialsrequired', () => {
    anunciar('O caixa pede a senha VNC e o servidor não tem essa senha. Avise a TI.');
    rfb.disconnect();
  });
}

function soltarControle() {
  const id = controle.id;
  if (!id) return;
  controle.id = null;
  controle.rfb = null;
  const card = cards.get(id);
  if (card) congelarTela(card); // a imagem fica até a miniatura voltar
  desligarTela(id); // fecha a conexão com controle
  if (card) {
    card.classList.remove('controlando');
    const barra = card.querySelector('.controle-barra');
    if (barra) {
      observaBarra.unobserve(card);
      observaBarra.unobserve(barra.querySelector('.controle-estado'));
      barra.remove();
    }
    const bal = card.querySelector('.controle-balanca');
    if (bal) {
      observaBarra.unobserve(bal.querySelector('button'));
      bal.remove();
    }
    card.querySelector('[data-slot="tela"]')?.focus({ preventScroll: true });
  }
  retomarTela(id); // volta a miniatura (se o cartão estiver na vista)
}

// Clique em qualquer lugar fora do cartão controlado solta o controle. Em outro caixa, o
// clique solta este e o mesmo clique pega o outro (abrirCaixa).
document.addEventListener(
  'pointerdown',
  (e) => {
    if (!controle.id || e.button !== 0) return;
    const card = cards.get(controle.id);
    if (card?.contains(e.target)) return;
    soltarControle();
  },
  true,
);

// Esc fora da tela do caixa solta o controle (dentro dela a tecla vai para o caixa).
addEventListener(
  'keydown',
  (e) => {
    if (!controle.id || e.key !== 'Escape' || zoom.id) return;
    if (e.target.closest?.('.caixa.controlando .tela')) return;
    e.preventDefault();
    e.stopPropagation();
    soltarControle();
  },
  true,
);

// ------------------------------------------------------------------ caixa ampliado
// A tela cresce a partir da miniatura (animação FLIP) e abre uma conexão própria com
// mouse e teclado ligados. As miniaturas continuam só imagem.
const zoom = { id: null, rfb: null, animando: false, comAlerta: false, comDetalhe: false, compacto: false };
const movimentoReduzido = () => matchMedia('(prefers-reduced-motion: reduce)').matches;
const DURACAO_ZOOM = 320;
const ALTURA_BARRA = 52;
const ALTURA_ALERTA = 52;
const ALTURA_ALERTA_DETALHE = 72; // motivo + detalhe em duas linhas
const MARGEM_LUPA = 12;

// "Ao lado": o caixa fica numa coluna à direita, sem escurecer nem travar o resto; as outras
// telas se reorganizam no espaço que sobra e continuam clicáveis (clicar em outra troca o caixa
// da coluna). Self em pé: sempre ao lado (a tela é estreita e cabe bem na coluna). Self
// deitado: o fiscal escolhe no botão (lembrado neste computador). Em tela estreita, sempre no centro.
const ALTURA_BARRA_LADO = 92; // a barra quebra em duas linhas na coluna estreita
// Na coluna estreita a barra cresce com o que tem (ex.: TI com Ler/Zerar balança e o resultado):
// a janela conta a altura real, para nenhum botão cair por cima da tela do caixa.
function alturaBarraLado() {
  const barra = $('.zoom-barra');
  if (!$('#zoom').classList.contains('lado') || !barra) return ALTURA_BARRA_LADO;
  return Math.max(ALTURA_BARRA_LADO, Math.ceil(barra.scrollHeight));
}
const MARGEM_LADO = 12;
const LARGURA_MIN_LADO = 1000;
const zoomEmPe = () => Boolean(zoom.id && selfEmPe(caixas.get(zoom.id)));
const emLado = () => innerWidth >= LARGURA_MIN_LADO && zoomEmPe();

const LARGURA_MIN_COLUNA = 560; // abaixo disso a tela do caixa fica pequena para trabalhar
function geometriaLado(aspecto) {
  const barra = alturaBarraLado() + (zoom.comAlerta ? (zoom.comDetalhe ? ALTURA_ALERTA_DETALHE : ALTURA_ALERTA) : 0);
  // Usa a sobra do mosaico (menos as margens da coluna); no mínimo 560px, no máximo 42% do monitor.
  const teto = innerWidth * 0.42;
  const maxW = Math.min(teto, Math.max(Math.min(LARGURA_MIN_COLUNA, teto), sobraMosaico - 2 * MARGEM_LADO));
  const maxH = innerHeight - 2 * MARGEM_LADO - barra;
  const th = Math.min(maxH, maxW / aspecto);
  const tw = th * aspecto;
  const largura = Math.max(tw, Math.min(420, maxW));
  return {
    left: innerWidth - largura - MARGEM_LADO,
    top: MARGEM_LADO,
    largura,
    telaW: tw,
    telaH: th,
    telaX: (largura - tw) / 2,
    lupaW: 0,
    barra,
  };
}

// Liga/desliga a coluna do caixa: o painel abre espaço à direita e reorganiza as telas.
function aplicarModoZoom() {
  const lado = Boolean(zoom.id) && emLado();
  $('#zoom').classList.toggle('lado', lado);
  $('#zoom').setAttribute('aria-modal', String(!lado));
  const app = $('#app');
  const antes = app.classList.contains('com-caixa-ao-lado') ? app.style.getPropertyValue('--caixa-ao-lado') : '';
  if (lado) {
    const card = cards.get(zoom.id);
    const g = geometriaLado(parseFloat(card?.style.getPropertyValue('--aspecto')) || ASPECTO_PADRAO);
    app.style.setProperty('--caixa-ao-lado', `${Math.round(g.largura + 2 * MARGEM_LADO)}px`);
  }
  app.classList.toggle('com-caixa-ao-lado', lado);
  const depois = lado ? app.style.getPropertyValue('--caixa-ao-lado') : '';
  // Centro: o painel por trás fica inerte (Tab não sai da janela). Ao lado: tudo continua usável.
  fundoDoZoom(Boolean(zoom.id) && !lado);
  // Só reorganiza as telas quando o espaço da coluna mudou de verdade.
  if (antes !== depois) agendarAjuste();
}

// Compacto: a miniatura já mostrava que a tela não abre; a janela não ocupa o monitor todo
// só para dar a mesma notícia (se conectar, ela cresce).
function geometriaZoom(aspecto) {
  if (emLado()) return geometriaLado(aspecto);
  const barra = ALTURA_BARRA + (zoom.comAlerta ? (zoom.comDetalhe ? ALTURA_ALERTA_DETALHE : ALTURA_ALERTA) : 0);
  const maxW = zoom.compacto ? Math.min(680, innerWidth * 0.94) : innerWidth * 0.94;
  const maxH = (zoom.compacto ? Math.min(380, innerHeight * 0.6) : innerHeight * 0.94) - barra;
  let th = Math.min(maxH, maxW / aspecto);
  let tw = th * aspecto;
  // Self em pé (1080x1920 aparece a ~35%): o espaço ao lado vira uma lupa em tamanho real.
  let lupaW = 0;
  if (aspecto < 1 && !zoom.compacto) {
    const sobra = maxW - tw - 3 * MARGEM_LUPA;
    if (sobra >= 260) lupaW = Math.min(620, sobra);
  }
  // A barra precisa de espaço para título e botões, mesmo com self em pé (tela estreita).
  const largura = lupaW
    ? Math.max(tw + lupaW + 3 * MARGEM_LUPA, Math.min(720, innerWidth * 0.94))
    : Math.max(tw, Math.min(zoom.compacto ? 820 : 720, innerWidth * 0.94));
  return {
    left: (innerWidth - largura) / 2,
    top: (innerHeight - (th + barra)) / 2,
    largura,
    telaW: tw,
    telaH: th,
    telaX: lupaW ? MARGEM_LUPA : (largura - tw) / 2,
    lupaW,
    barra,
  };
}

// Aplica a geometria na janela (tamanho, tela e lupa).
function aplicarGeometriaZoom(g) {
  const janela = $('#zoomJanela');
  Object.assign(janela.style, { left: `${g.left}px`, top: `${g.top}px`, width: `${g.largura}px`, height: `${g.telaH + g.barra}px` });
  janela.style.setProperty('--tela-w', `${g.telaW}px`);
  janela.style.setProperty('--lupa-w', `${g.lupaW}px`);
  janela.style.setProperty('--lupa-topo', `${g.barra}px`);
  janela.classList.toggle('com-lupa', g.lupaW > 0);
  $('#zoomLupa').hidden = !g.lupaW;
}

function posicionarZoom() {
  if (!zoom.id || zoom.animando) return;
  const card = cards.get(zoom.id);
  const g = geometriaZoom(parseFloat(card?.style.getPropertyValue('--aspecto')) || ASPECTO_PADRAO);
  aplicarGeometriaZoom(g);
  aplicarModoZoom();
  reescalarZoom();
}

// O noVNC mede a área com getBoundingClientRect, que inclui o transform da animação de abrir:
// se o caixa conecta durante a animação, a imagem fica na escala da janela ainda pequena (e o
// ResizeObserver não percebe o fim do transform). Reaplicar scaleViewport refaz a escala.
function reescalarZoom() {
  const rfb = zoom.rfb;
  if (!rfb || zoom.animando) return;
  try {
    rfb.scaleViewport = true;
  } catch {}
}

// ---- Tela ampliada nítida e lupa
// Nítida: a mesma redução de alta qualidade das miniaturas, num canvas sobre o do noVNC
// (sem receber cliques: mouse e teclado continuam indo para o caixa).
// Lupa (self em pé): ao lado da tela, mostra em tamanho real (1 pixel do caixa = 1 pixel do
// monitor) a região onde está o mouse. Parada no último ponto quando o mouse sai da tela.
const lupa = { x: null, y: null };
function limparLupa() {
  lupa.x = lupa.y = null;
  $('#zoomLupaDica').hidden = false;
  const cv = $('#zoomLupaCanvas');
  cv.getContext('2d').clearRect(0, 0, cv.width, cv.height);
  $('#zoomNitida').hidden = true;
}
$('#zoomVnc').addEventListener(
  'mousemove',
  (e) => {
    const origem = zoom.rfb && $('#zoomVnc canvas');
    if (!origem?.width) return;
    const r = origem.getBoundingClientRect();
    if (!r.width || e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) return;
    lupa.x = ((e.clientX - r.left) / r.width) * origem.width;
    lupa.y = ((e.clientY - r.top) / r.height) * origem.height;
    desenharZoom();
  },
  true,
);
function desenharZoom() {
  const origem = zoom.rfb && !zoom.animando && $('#zoomVnc canvas');
  if (!origem?.width) return;
  const dpr = devicePixelRatio || 1;
  // Nítida, no mesmo lugar e tamanho do canvas do noVNC.
  const nitida = $('#zoomNitida');
  const r = origem.getBoundingClientRect();
  const base = $('#zoomNitida').parentElement.getBoundingClientRect();
  const w = Math.round(r.width * dpr), h = Math.round(r.height * dpr);
  if (w && h && w < origem.width) {
    Object.assign(nitida.style, { left: `${r.left - base.left}px`, top: `${r.top - base.top}px`, width: `${r.width}px`, height: `${r.height}px` });
    try {
      desenharNitida(origem, nitida, w, h);
      nitida.hidden = false;
    } catch {
      nitida.hidden = true;
    }
  } else nitida.hidden = true;
  // Lupa: região do tamanho do painel, centrada no mouse e presa às bordas da tela do caixa.
  if ($('#zoomLupa').hidden || lupa.x == null) return;
  const cv = $('#zoomLupaCanvas');
  const caixaLupa = $('#zoomLupa').getBoundingClientRect();
  const lw = Math.round(caixaLupa.width * dpr), lh = Math.round(caixaLupa.height * dpr);
  if (!lw || !lh) return;
  if (cv.width !== lw || cv.height !== lh) Object.assign(cv, { width: lw, height: lh });
  const sw = Math.min(origem.width, caixaLupa.width), sh = Math.min(origem.height, caixaLupa.height);
  const sx = Math.max(0, Math.min(origem.width - sw, lupa.x - sw / 2));
  const sy = Math.max(0, Math.min(origem.height - sh, lupa.y - sh / 2));
  const cx = cv.getContext('2d');
  cx.imageSmoothingQuality = 'high';
  cx.fillStyle = '#05070a';
  cx.fillRect(0, 0, lw, lh);
  cx.drawImage(origem, sx, sy, sw, sh, 0, 0, sw * dpr, sh * dpr);
  $('#zoomLupaDica').hidden = true;
}
setInterval(() => {
  if (zoom.id && !document.hidden) desenharZoom();
}, 150);

// Linha do alerta na tela ampliada: motivo, tempo, quem vai e a mesma ação do cartão.
function atualizarZoomAlerta() {
  const caixa = $('#zoomAlerta');
  if (!zoom.id) return;
  const c = caixas.get(zoom.id);
  const a = c?.alerta;
  const lib = liberando.get(zoom.id);
  const semSinal = c && alertaSemSinal(c);
  const travado = desconectadoEm || (guarda.get(zoom.id) || 0) > Date.now();
  let html = '';
  if (a && !liberados.has(zoom.id)) {
    const texto = lib
      ? `<span class="za-texto"><strong>${esc(a.rotulo)}</strong> <span class="za-apoio">Liberando em <span data-ate="${lib.ate}">${Math.ceil((lib.ate - Date.now()) / 1000)}</span>s</span></span>`
      : `<span class="za-texto"><strong>${esc(a.rotulo)}</strong>${a.prioridade >= 3 && !semSinal ? ' <span class="selo">Crítico</span>' : ''} <span class="tempo" data-desde="${Number(a.desde) || 0}">${duracao(relogio() - a.desde)}</span>${
          a.atendidoPor ? ' <span class="za-apoio">· a caminho</span>' : semSinal ? ' <span class="za-apoio">· não confirmado</span>' : ''
        }</span>`;
    const [acao, rotulo] = lib ? ['desfazer', 'Desfazer'] : a.atendidoPor || semSinal ? ['resolver', 'Liberar caixa'] : ['atender', 'Atender'];
    // O detalhe (ex.: "Bebida alcoólica — conferir documento") é o que o fiscal vai conferir.
    // Na tela pequena ele não cabe no cartão; aqui ele sempre aparece, numa segunda linha.
    const detalhe = a.mensagem ? `<span class="za-detalhe">${esc(a.mensagem)}</span>` : '';
    html = `<span class="za-bloco">${texto}${detalhe}</span><button class="za-acao" data-acao="${acao}"${travado && acao !== 'desfazer' ? ' aria-disabled="true"' : ''}>${rotulo}</button>`;
    caixa.className = `zoom-alerta ${grupoAlerta(a)}${a.prioridade >= 3 && !semSinal ? ' p3' : ''}${a.atendidoPor || lib || semSinal ? ' neutro' : ''}`;
  }
  if (caixa.dataset.html !== html) {
    const tinhaFoco = caixa.contains(document.activeElement);
    caixa.dataset.html = html;
    caixa.innerHTML = html;
    if (tinhaFoco) caixa.querySelector('button')?.focus();
  }
  caixa.hidden = !html;
  const comDetalhe = Boolean(html && a.mensagem);
  caixa.classList.toggle('com-detalhe', comDetalhe);
  // Alerta (ou o detalhe) apareceu ou sumiu com a tela aberta: a janela ajusta a altura.
  if (Boolean(html) !== zoom.comAlerta || comDetalhe !== zoom.comDetalhe) {
    zoom.comAlerta = Boolean(html);
    zoom.comDetalhe = comDetalhe;
    posicionarZoom();
  }
}
$('#zoomAlerta').addEventListener('click', (e) => {
  const b = e.target.closest('[data-acao]');
  if (!b || !zoom.id) return;
  if (b.getAttribute('aria-disabled') === 'true') return avisarTravado(zoom.id);
  acaoCaixa(zoom.id, b.dataset.acao);
});

// Transform que faz a área da tela ampliada coincidir com a miniatura no mosaico.
// Com origem no canto superior esquerdo da janela, um ponto (px, py) da janela vai para
// (left + dx + s·px, top + dy + s·py). Queremos o canto da área da tela, (ox, barra),
// sobre o canto da miniatura, com s = largura da miniatura / largura da tela ampliada.
function transformDaMiniatura(card, g) {
  const de = card.querySelector('.tela-wrap').getBoundingClientRect();
  const s = de.width / g.telaW;
  const ox = g.telaX;
  const dx = de.left - g.left - s * ox;
  const dy = de.top - g.top - s * g.barra;
  return `translate(${dx}px, ${dy}px) scale(${s})`;
}

function fundoDoZoom(inerte) {
  for (const el of [$('#lateral'), $('#cabecalho'), $('#principal'), $('#foraTela'), $('#pular')]) if (el) el.inert = inerte;
}

function abrirZoom(id) {
  const card = cards.get(id);
  const c = caixas.get(id);
  if (!card || !c?.ip || zoom.animando) return;
  if (zoom.id) fecharZoom({ imediato: true });

  zoom.id = id;
  zoom.comAlerta = false;
  zoom.comDetalhe = false;
  zoom.compacto = estadoTela.get(id) === 'falha';
  atualizarZoomAlerta(); // define se a janela tem a linha do alerta (antes de calcular o tamanho)
  atualizarZoomBalanca();
  // Ao lado: abre o espaço antes de medir a miniatura (as telas se reorganizam).
  aplicarModoZoom();
  if (emLado()) ajustarTelas();
  const aspecto = parseFloat(card.style.getPropertyValue('--aspecto')) || ASPECTO_PADRAO;
  const g = geometriaZoom(aspecto);
  const janela = $('#zoomJanela');
  aplicarGeometriaZoom(g);
  limparLupa();
  $('#zoomTitulo').textContent = nomeCaixa(c) + (nomesLojas[c.loja] ? ` · ${nomesLojas[c.loja]}` : '');

  // Prévia: a última imagem da miniatura, para a animação já mostrar o caixa.
  // (a miniatura pode ainda não ter imagem, ex.: cartão recém-criado ao trocar o filtro)
  const origem = card.querySelector('.tela canvas');
  const previa = $('#zoomPrevia');
  const temImagem = Boolean(origem && origem.width && origem.height);
  previa.hidden = !temImagem;
  if (temImagem) {
    previa.width = origem.width;
    previa.height = origem.height;
    try {
      previa.getContext('2d').drawImage(origem, 0, 0);
    } catch {
      previa.hidden = true;
    }
  }

  zoom.id = id;
  zoom.origemFoco = document.activeElement;
  $('#zoom').hidden = false;
  card.classList.add('ampliado');

  if (movimentoReduzido()) {
    janela.style.transform = 'none';
    $('#zoom').classList.add('aberto');
  } else {
    zoom.animando = true;
    janela.style.transition = 'none';
    janela.style.transform = transformDaMiniatura(card, g);
    janela.getBoundingClientRect(); // aplica a posição inicial antes de animar
    janela.style.transition = `transform ${DURACAO_ZOOM}ms cubic-bezier(.16, 1, .3, 1)`;
    janela.style.transform = 'none';
    $('#zoom').classList.add('aberto');
    setTimeout(() => {
      zoom.animando = false;
      reescalarZoom();
    }, DURACAO_ZOOM);
  }
  // Com alerta, o foco começa na ação do alerta (o que se veio fazer); sem alerta, no Fechar.
  ($('#zoomAlerta:not([hidden]) .za-acao') || $('#zoomFechar')).focus({ preventScroll: true });
  conectarZoom(id);
}

// Mensagem grande sobre a tela ampliada (falha), com "Tentar de novo" na barra.
function falhaZoom(texto, podeTentar = true) {
  $('#zoomEstado').textContent = 'Sem controle do caixa';
  $('#zoomMsg').textContent = texto;
  $('#zoomMsg').hidden = false;
  $('#zoomTentar').hidden = !podeTentar;
}

// Ctrl+Alt+Del travado continua no Tab (aria-disabled, como as outras travas): ao clicar, diz o motivo.
const ligarCad = (ligado) => {
  for (const b of ['#zoomCad', '#zoomAltF4']) $(b).setAttribute('aria-disabled', String(!ligado));
};

function conectarZoom(id) {
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  const alvo = $('#zoomVnc');
  const c = caixas.get(id);
  const onde = c ? `PDV ${pad3(c.pdv)}` : 'caixa';
  alvo.replaceChildren();
  $('#zoomMsg').hidden = true;
  $('#zoomTentar').hidden = true;
  ligarCad(false);
  $('#zoomEstado').textContent = 'Conectando com controle…';
  const rfb = new NoVNC.default(alvo, `${proto}://${location.host}/vnc/${encodeURIComponent(id)}`, { shared: true });
  rfb.viewOnly = false;
  rfb.scaleViewport = true;
  rfb.resizeSession = false;
  rfb.focusOnClick = true;
  // Uma conexão só (a do caixa aberto): JPEG quase sem perda, para a letra pequena da compra
  // continuar legível na tela e na lupa.
  rfb.qualityLevel = 9;
  rfb.compressionLevel = 2;
  zoom.rfb = rfb;
  let pediuSenha = false;
  rfb.addEventListener('connect', () => {
    if (zoom.rfb !== rfb) return;
    $('#zoomPrevia').hidden = true;
    // Na barra fica só o ponto (e a borda da janela); o texto vai só para o leitor de tela.
    $('#zoomEstado').textContent = '';
    anunciar('Controlando o caixa: mouse e teclado vão para ele.');
    $('#zoom').classList.add('controlando');
    ligarCad(true);
    // Abriu em modo compacto (a miniatura estava falhando) mas conectou: cresce para o normal.
    if (zoom.compacto) {
      zoom.compacto = false;
      posicionarZoom();
    }
    rfb.focus();
  });
  rfb.addEventListener('disconnect', (e) => {
    if (zoom.rfb !== rfb) return;
    zoom.rfb = null;
    $('#zoomNitida').hidden = true;
    $('#zoom').classList.remove('controlando');
    ligarCad(false);
    $('#zoomPrevia').hidden = false;
    if (pediuSenha) return;
    // A mensagem diz o próximo passo: tentar de novo daqui ou ir até o caixa.
    if (e.detail.clean) falhaZoom(`A conexão com o ${onde} foi encerrada. Tente de novo ou vá até o caixa.`);
    else falhaZoom(`Não foi possível controlar o ${onde} agora. Ele pode estar desligado ou fora da rede: vá até o caixa ou tente de novo.`);
  });
  rfb.addEventListener('credentialsrequired', () => {
    pediuSenha = true;
    falhaZoom('O caixa pede a senha VNC e o servidor não tem essa senha. Avise a TI.', false);
    rfb.disconnect();
  });
}
$('#zoomTentar').addEventListener('click', () => {
  if (zoom.id) conectarZoom(zoom.id);
});
// Esc fecha a tela ampliada quando o foco não está na tela do caixa (lá a tecla vai para o caixa).
addEventListener(
  'keydown',
  (e) => {
    if (!zoom.id) return;
    const naTela = e.target.closest?.('#zoomVnc');
    // Ao lado, o resto do painel continua em uso: Esc só fecha com o foco na janela do caixa.
    const foraDaJanela = emLado() && !e.target.closest?.('#zoomJanela');
    if (e.key === 'Escape' && !naTela && !foraDaJanela) {
      e.preventDefault();
      e.stopPropagation();
      fecharZoom();
    }
  },
  true,
);

function fecharZoom({ imediato = false } = {}) {
  if (!zoom.id) return;
  const id = zoom.id;
  const card = cards.get(id);
  // Geometria de agora (ao lado ou no centro), antes de soltar o caixa: a volta encolhe dela.
  const gFechar = card ? geometriaZoom(parseFloat(card.style.getPropertyValue('--aspecto')) || ASPECTO_PADRAO) : null;
  const rfb = zoom.rfb;
  zoom.rfb = null;
  zoom.id = null;
  try {
    rfb?.disconnect();
  } catch {}
  const janela = $('#zoomJanela');
  const terminar = () => {
    $('#zoom').hidden = true;
    $('#zoomVnc').replaceChildren();
    limparLupa();
    $('#zoomMsg').hidden = true;
    $('#zoomTentar').hidden = true;
    $('#zoomAlerta').hidden = true;
    $('#zoomAlerta').dataset.html = '';
    restaurarCad();
    $('#zoomBalanca').hidden = true;
    $('#zoomBalancaRes').hidden = true;
    $('#zoomZerar').hidden = true;
    restaurarZerar();
    zoom.comAlerta = false;
    zoom.comDetalhe = false;
    janela.style.transition = 'none';
    janela.style.transform = 'none';
    card?.classList.remove('ampliado');
    zoom.animando = false;
    aplicarModoZoom();
    const voltar = card?.querySelector('[data-slot="tela"]') || zoom.origemFoco;
    voltar?.focus?.({ preventScroll: true });
  };
  $('#zoom').classList.remove('aberto', 'controlando');
  if (imediato || movimentoReduzido() || !card) return terminar();

  // Volta encolhendo para o lugar do caixa no mosaico.
  $('#zoomPrevia').hidden = false;
  zoom.animando = true;
  janela.style.transition = `transform ${DURACAO_ZOOM - 60}ms cubic-bezier(.4, 0, .2, 1)`;
  janela.style.transform = transformDaMiniatura(card, gFechar);
  setTimeout(terminar, DURACAO_ZOOM - 40);
}

$('#zoomFechar').addEventListener('click', () => fecharZoom());
$('#zoomFundo').addEventListener('click', () => fecharZoom());
// Teclas especiais que o navegador não deixa passar (Ctrl+Alt+Del, Alt+F4 fecharia o próprio
// navegador). Podem reiniciar o caixa ou fechar o PDV de um cliente: pedem confirmação no
// próprio botão (sem a janela do navegador): o 1º clique pede confirmação por 5 s, o 2º envia.
// Alt+F4 fecha a janela da frente do caixa; se for o AcruxPDV, nada o relança sozinho.
const XK_ALT_L = 0xffe9, XK_F4 = 0xffc1;
const TECLAS_ESPECIAIS = {
  '#zoomCad': { nome: 'Ctrl+Alt+Del', enviar: (rfb) => rfb.sendCtrlAltDel() },
  '#zoomAltF4': {
    nome: 'Alt+F4',
    enviar: (rfb) => {
      rfb.sendKey(XK_ALT_L, 'AltLeft', true);
      rfb.sendKey(XK_F4, 'F4');
      rfb.sendKey(XK_ALT_L, 'AltLeft', false);
    },
  },
};
const timersTecla = {};
function restaurarTecla(sel) {
  clearTimeout(timersTecla[sel]);
  timersTecla[sel] = null;
  $(sel).textContent = TECLAS_ESPECIAIS[sel].nome;
  $(sel).classList.remove('confirmar');
}
function restaurarCad() {
  for (const sel in TECLAS_ESPECIAIS) restaurarTecla(sel);
}
for (const [sel, tecla] of Object.entries(TECLAS_ESPECIAIS)) {
  $(sel).addEventListener('click', () => {
    if (!zoom.rfb || $(sel).getAttribute('aria-disabled') === 'true') {
      return anunciar(`${tecla.nome} só funciona com o controle do caixa ligado.`);
    }
    if (!timersTecla[sel]) {
      restaurarCad();
      $(sel).textContent = `Confirmar ${tecla.nome}?`;
      $(sel).classList.add('confirmar');
      anunciar(`Clique de novo para enviar ${tecla.nome} para o ${$('#zoomTitulo').textContent}.`);
      timersTecla[sel] = setTimeout(() => restaurarTecla(sel), 5000);
      return;
    }
    restaurarTecla(sel);
    tecla.enviar(zoom.rfb);
    anunciar(`${tecla.nome} enviado.`);
  });
}
addEventListener('resize', posicionarZoom);

// "Ler balança" (agente 1.28+): peso da balança de conferência agora, lido pelo agente do caixa.
// Só em self conectado; o agente recusa se o self não estiver livre. O resultado vale 10 min.
const MINUTOS_LEITURA = 10;
function erroBalancaCurto(texto = '') {
  if (/^Não zerei.*(em uso|começou a ser usado|não está livre)/i.test(texto)) return 'Self em uso: não zerei';
  if (/não está livre/i.test(texto)) return 'Self em uso: leia livre ou em Retire há 2 min';
  if (/instável/i.test(texto)) return 'Peso instável: leia de novo';
  if (/ajudante/i.test(texto)) return 'Ajudante da balança parado';
  if (/versão|1\.28/i.test(texto)) return 'Agente sem leitura (precisa 1.28)';
  if (/^O caixa não respondeu/i.test(texto)) return 'Caixa não respondeu';
  if (/balança.*não respondeu/i.test(texto)) return 'Balança não respondeu';
  if (/nenhuma porta|não está aberto|sem acesso/i.test(texto)) return 'Balança não encontrada';
  return texto;
}
function atualizarZoomBalanca() {
  const antes = zoom.id && emLado() ? alturaBarraLado() : 0;
  preencherZoomBalanca();
  // Apareceu/sumiu botão ou resultado da balança na coluna: a janela acompanha a altura da barra.
  if (antes && alturaBarraLado() !== antes) posicionarZoom();
}
function preencherZoomBalanca() {
  const c = zoom.id && caixas.get(zoom.id);
  const botao = $('#zoomBalanca');
  const res = $('#zoomBalancaRes');
  // Ler/zerar balança: todos os perfis (zerar só depois de uma leitura fora do zero, self livre).
  const pode = Boolean(c && c.tipo !== 'pdv' && c.online);
  botao.hidden = !pode;
  const l = c?.leituraBalanca;
  const recente = l && relogio() - l.em < MINUTOS_LEITURA * 60_000;
  const lendo = recente && l.estado === 'pedida';
  botao.setAttribute('aria-disabled', String(!pode || lendo || Boolean(desconectadoEm)));
  botao.textContent = lendo ? (l.zerar ? 'Zerando…' : 'Lendo…') : 'Ler balança';
  // Zerar: só depois de uma leitura fora do zero (o servidor confere de novo).
  const zerar = $('#zoomZerar');
  const foraDoZero = pode && recente && l.estado === 'ok' && Math.abs(l.kg) >= KG_PARA_ZERAR && !(l.zerar && l.zerou);
  // Com compra passando, o botão fica travado (o servidor e o caixa também recusam).
  const emUso = c?.status !== 'livre';
  if (!foraDoZero || emUso) restaurarZerar();
  zerar.hidden = !foraDoZero;
  zerar.setAttribute('aria-disabled', String(emUso));
  zerar.title = emUso
    ? 'O self está em uso (compra passando): só dá para zerar com ele livre'
    : 'Zera a balança de conferência (comando do dispositivo). Só com o prato vazio: pede confirmação';
  if (!pode || !recente) {
    res.hidden = true;
    return;
  }
  const hora = new Date(l.em - offsetRelogio).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
  res.className = `zoom-balanca ${l.estado}`;
  // Na barra vai o curto (a janela de um self em pé é estreita); o texto inteiro fica na dica.
  const kgCurto = (kg) => `${kg.toFixed(3).replace('.', ',')} kg`;
  const zerada = l.zerar && l.zerou && l.estado === 'ok';
  res.textContent = lendo
    ? l.zerar ? 'Zerando a balança…' : 'Lendo a balança…'
    : zerada ? `Zerada: ${l.kgAntes != null ? `${kgCurto(l.kgAntes)} → ` : ''}${l.texto} · ${hora}`
      : `${l.estado === 'ok' ? l.texto : erroBalancaCurto(l.texto)}${l.zerar && !l.zerou ? ' (não zerou)' : ''} · ${hora}`;
  res.title = lendo ? '' : `${l.estado === 'ok' ? 'Balança de conferência: ' : ''}${l.texto}${l.porta ? ` (${l.porta})` : ''}${
    foraDoZero ? '. Fora do zero: com o prato vazio, use "Zerar balança" (depois passe o código de tara no self).' : ''}`;
  res.classList.toggle('fora', foraDoZero);
  res.hidden = false;
}
$('#zoomBalanca').addEventListener('click', () => {
  const c = zoom.id && caixas.get(zoom.id);
  if (!c || $('#zoomBalanca').getAttribute('aria-disabled') === 'true') {
    return anunciar(desconectadoEm ? 'Sem conexão com o servidor: o pedido não chegaria ao caixa.' : 'Aguarde: a leitura da balança já foi pedida.');
  }
  if (!enviar({ tipo: 'ler_balanca', id: zoom.id })) return anunciar('Sem conexão com o servidor: o pedido não chegaria ao caixa.');
  anunciar(`Pedindo o peso da balança de conferência da ${falado(c)}.`);
});
// Zerar: o 1º clique pede confirmação por 6 s ("prato vazio?"), o 2º manda.
const KG_PARA_ZERAR = 0.05; // igual ao do servidor (server/index.js)
let zerarTimer = null;
function restaurarZerar() {
  clearTimeout(zerarTimer);
  zerarTimer = null;
  $('#zoomZerar').textContent = 'Zerar balança';
  $('#zoomZerar').classList.remove('confirmar');
}
$('#zoomZerar').addEventListener('click', () => {
  const c = zoom.id && caixas.get(zoom.id);
  if (!c) return;
  if (desconectadoEm) return anunciar('Sem conexão com o servidor: o pedido não chegaria ao caixa.');
  if (c.status !== 'livre') return anunciar(`A ${falado(c)} está com compra passando: só dá para zerar a balança com o self livre.`);
  if (!zerarTimer) {
    $('#zoomZerar').textContent = 'Prato vazio? Confirmar';
    $('#zoomZerar').classList.add('confirmar');
    anunciar(`Só zere com o prato da balança vazio. Clique de novo para zerar a balança da ${falado(c)}.`);
    zerarTimer = setTimeout(restaurarZerar, 6000);
    return;
  }
  restaurarZerar();
  if (!enviar({ tipo: 'zerar_balanca', id: zoom.id })) return anunciar('Sem conexão com o servidor: o pedido não chegaria ao caixa.');
  anunciar(`Zerando a balança de conferência da ${falado(c)}.`);
});

function atualizarTempos() {
  const t = relogio();
  if (zoom.id) atualizarZoomBalanca(); // a leitura some depois de MINUTOS_LEITURA
  if (controle.id) preencherBalancaCartao(); // resultado da leitura na aba do cartão
  for (const el of document.querySelectorAll('[data-desde]')) {
    el.textContent = duracao(t - Number(el.dataset.desde));
  }
  for (const el of document.querySelectorAll('[data-ate]')) {
    el.textContent = Math.max(0, Math.ceil((Number(el.dataset.ate) - Date.now()) / 1000));
  }
  if (desconectadoEm) $('#tempoQueda').textContent = duracao(Date.now() - desconectadoEm);
}

// Menu lateral recolhível: fica só uma coluna estreita com os números e os ícones, e as telas
// ganham a largura. Lembrado por computador. Ao terminar a animação, as telas se reajustam.
let menuAnimandoAte = 0;
function recolherMenu(recolhido, animar = true) {
  const app = $('#app');
  if (animar) {
    menuAnimandoAte = Date.now() + 450;
    setTimeout(conferirVista, 500);
  }
  if (!animar) app.classList.add('sem-animacao');
  app.classList.toggle('menu-recolhido', recolhido);
  const texto = recolhido ? 'Expandir menu' : 'Recolher menu';
  $('#btnMenu').setAttribute('aria-expanded', String(!recolhido));
  $('#btnMenu').setAttribute('aria-label', texto);
  $('#btnMenu').title = texto;
  if (!animar) {
    void $('#lateral').offsetWidth;
    app.classList.remove('sem-animacao');
  }
  agendarAjuste();
  setTimeout(agendarAjuste, 320);
}
// Sem preferência gravada: em monitor menor que 1600px (ex.: 1366x768) começa recolhida, para as
// telas ganharem a largura; em monitor grande começa aberta.
recolherMenu(lerPref('menuRecolhido', innerWidth < 1600 ? 'sim' : 'nao') === 'sim', false);
$('#btnMenu').addEventListener('click', () => {
  const recolhido = !$('#app').classList.contains('menu-recolhido');
  gravarPref('menuRecolhido', recolhido ? 'sim' : 'nao');
  recolherMenu(recolhido);
});

// Valor das vendas: escondido por padrão (a tela fica à vista na loja). "Ver vendas" mostra em
// todos os cartões; não é lembrado: ao abrir de novo o painel, volta escondido.
function atualizarBotaoVendas() {
  const texto = verVendas ? 'Ocultar vendas' : 'Ver vendas';
  $('#btnVendas .rot').textContent = texto;
  $('#btnVendas').title = verVendas ? 'Esconder o valor das vendas de hoje' : 'Mostrar o valor das vendas de hoje nos caixas';
  $('#btnVendas use').setAttribute('href', verVendas ? '#i-olho-fechado' : '#i-olho');
  $('#btnVendas').classList.toggle('ligado', verVendas);
}
$('#btnVendas').addEventListener('click', () => {
  verVendas = !verVendas;
  atualizarBotaoVendas();
  renderizarTudo();
});

window.temaTela?.ligar($('#btnTema'), (t) => { $('#anuncioCalmo').textContent = t; });

iniciar();

// ------------------------------------------------------------------ senhas (gerente)
// O servidor confere tudo: só gerente, e só fiscais vinculados à loja dele.
const senhas = {
  dlg: $('#dlgSenhas'),
  corpo: $('#dlgSenhasCorpo'),
  aviso: '',

  async abrir() {
    if (!senhas.dlg.open) senhas.dlg.showModal();
    senhas.corpo.innerHTML = '<p class="apoio">Carregando…</p>';
    let fiscais;
    try {
      const r = await fetch('/api/gerente/fiscais');
      if (r.status === 401) return location.reload();
      fiscais = await r.json();
      if (!r.ok) throw new Error(fiscais.erro);
    } catch (e) {
      senhas.corpo.innerHTML = `<p class="erro">${esc(e.message || 'Sem resposta do servidor.')}</p>`;
      return;
    }
    const linhas = fiscais
      .map(
        (u) => `<div class="linha-usuario">
          <div><strong>${esc(u.nome)}</strong><small>${esc(u.login)}${u.ativo ? '' : ' · desativado'}</small></div>
          <button type="button" data-trocar="${esc(u.login)}" data-nome="${esc(u.nome)}">Trocar senha</button>
        </div>`,
      )
      .join('');
    senhas.corpo.innerHTML = `
      ${senhas.aviso ? `<p class="ok" role="status">${esc(senhas.aviso)}</p>` : ''}
      <div class="linha-usuario">
        <div><strong>Minha senha</strong><small>${esc(eu.login)}</small></div>
        <button type="button" data-minha>Trocar a minha</button>
      </div>
      <h3>Fiscais da loja${eu.loja ? ` ${esc(eu.loja)}` : ''}</h3>
      ${linhas || '<p class="apoio">Nenhum fiscal vinculado à sua loja. Peça à TI para vincular os logins de fiscal à loja.</p>'}`;
    senhas.aviso = '';
  },

  formulario({ titulo, comAtual, enviar }) {
    senhas.corpo.innerHTML = `<form novalidate>
      <p class="apoio">${titulo}</p>
      <label ${comAtual ? '' : 'hidden'}>Sua senha atual <input name="atual" type="password" autocomplete="current-password"></label>
      <label>Nova senha <input name="nova" type="password" autocomplete="new-password" minlength="8" maxlength="200" required></label>
      <label>Repita a nova senha <input name="repetir" type="password" autocomplete="new-password" required></label>
      <p class="apoio">Pelo menos 8 caracteres, sem o login e sem sequências fáceis como 12345678.</p>
      <p class="erro" role="alert"></p>
      <div class="botoes"><button type="button" data-voltar>Voltar</button><button class="primario" type="submit">Salvar senha</button></div>
    </form>`;
    const form = senhas.corpo.querySelector('form');
    const erro = form.querySelector('.erro');
    (comAtual ? form.atual : form.nova).focus();
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      erro.textContent = '';
      if (comAtual && !form.atual.value) return (erro.textContent = 'Digite a sua senha atual.');
      if (form.nova.value.length < 8) return (erro.textContent = 'A senha precisa ter pelo menos 8 caracteres.');
      if (form.nova.value !== form.repetir.value) {
        form.repetir.value = '';
        form.repetir.focus();
        return (erro.textContent = 'As duas senhas novas não são iguais. Digite de novo.');
      }
      const botao = form.querySelector('[type=submit]');
      botao.disabled = true;
      try {
        const msg = await enviar(form);
        if (msg) {
          erro.textContent = msg;
          return;
        }
        senhas.abrir();
      } catch {
        erro.textContent = 'Sem resposta do servidor. Tente de novo.';
      } finally {
        botao.disabled = false;
      }
    });
  },

  async post(url, corpo) {
    const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(corpo) });
    if (r.status === 401) location.reload();
    const d = await r.json().catch(() => ({}));
    return r.ok ? null : d.erro || 'Não foi possível salvar a senha.';
  },
};

$('#btnSenhas').addEventListener('click', () => senhas.abrir());
$('#dlgSenhasFechar').addEventListener('click', () => senhas.dlg.close());
senhas.corpo.addEventListener('click', (e) => {
  if (e.target.closest('[data-voltar]')) return senhas.abrir();
  if (e.target.closest('[data-minha]')) {
    return senhas.formulario({
      titulo: 'Troque a sua senha. Seus outros acessos abertos (em outros computadores) vão sair.',
      comAtual: true,
      enviar: async (form) => {
        const msg = await senhas.post('/api/minha-senha', { atual: form.atual.value, nova: form.nova.value });
        if (!msg) senhas.aviso = 'Sua senha foi trocada.';
        return msg;
      },
    });
  }
  const b = e.target.closest('[data-trocar]');
  if (b) {
    const { trocar: login, nome } = b.dataset;
    senhas.formulario({
      titulo: `Nova senha para <b>${esc(nome)}</b> (${esc(login)}). Quem estiver usando este login vai precisar entrar de novo.`,
      comAtual: false,
      enviar: async (form) => {
        const msg = await senhas.post(`/api/gerente/fiscais/${encodeURIComponent(login)}/senha`, { senha: form.nova.value });
        if (!msg) senhas.aviso = `Senha de ${nome} trocada. Passe a nova senha para os fiscais.`;
        return msg;
      },
    });
  }
});

// ------------------------------------------------------------------ disposição dos caixas
// "Organizar" no título de cada loja: o fiscal (ou gerente/TI) escreve as fileiras como os
// caixas ficam na loja. O servidor confere se quem salva vê os caixas dessa loja.
const dispo = { dlg: $('#dlgDisposicao'), loja: null };
function abrirDisposicao(loja) {
  dispo.loja = loja;
  $('#dlgDisposicaoTitulo').textContent = `Organizar caixas · ${nomeLoja(loja)}`;
  $('#dispTexto').value = (disposicao[loja] || []).map((f) => f.join(' ')).join('\n');
  const pdvs = [...caixas.values()].filter((c) => c.loja === loja).map((c) => c.pdv).sort((a, b) => a - b);
  $('#dispCaixas').textContent = pdvs.length ? `Caixas desta loja: ${pdvs.join(', ')}` : '';
  $('#dispErro').textContent = '';
  dispo.dlg.showModal();
  $('#dispTexto').focus();
}
async function salvarDisposicao(texto) {
  $('#dispErro').textContent = '';
  try {
    const r = await fetch(`/api/disposicao/${dispo.loja}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ texto }),
    });
    if (r.status === 401) return location.reload();
    const d = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(d.erro || 'Não foi possível salvar.');
    // O servidor avisa todos os painéis; aqui já aplica sem esperar.
    disposicao = { ...disposicao };
    if (d.fileiras.length) disposicao[dispo.loja] = d.fileiras;
    else delete disposicao[dispo.loja];
    dispo.dlg.close();
    $('#anuncioCalmo').textContent = d.fileiras.length ? 'Disposição dos caixas salva.' : 'Caixas de volta à ordem normal.';
    renderizarTudo();
  } catch (e) {
    $('#dispErro').textContent = e.message;
  }
}
$('#principal').addEventListener('click', (e) => {
  const b = e.target.closest('[data-organizar]');
  if (b) abrirDisposicao(Number(b.dataset.organizar));
});
$('#formDisposicao').addEventListener('submit', (e) => {
  e.preventDefault();
  salvarDisposicao($('#dispTexto').value);
});
$('#dispNormal').addEventListener('click', () => salvarDisposicao(''));
$('#dlgDisposicaoFechar').addEventListener('click', () => dispo.dlg.close());
