import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import fs from 'node:fs';
import crypto from 'node:crypto';
import express from 'express';
import { WebSocketServer } from 'ws';
import { RAIZ, config } from './config.js';
import { estado, idCaixa, TIPOS_ALERTA } from './estado.js';
import { info, aviso, erro } from './log.js';
import { medirPedidos, iniciarVigia } from './vigia.js';
import { ligarReserva, ehReserva } from './reserva.js';
import { ligarVnc } from './vnc-proxy.js';
import * as usuarios from './usuarios.js';
import { estacoes, podeVer, tipoCaixa } from './estacoes.js';
import * as eventos from './eventos.js';
import * as zeroAuto from './zero-auto.js';
import { ligarAdmin } from './admin.js';
import { ligarNovidades } from './novidades.js';
import { ligarDuvidas, idsAnexos as anexosDuvidas } from './duvidas.js';
import { ligarPerguntas, idsAnexos as anexosPerguntas } from './perguntas.js';
import { ligarAnexos } from './anexos.js';
import * as atualizacao from './atualizacao.js';
import * as vozes from './vozes.js';
import * as redeCaixas from './rede-caixas.js';
import { ligarGerente } from './gerente.js';
import * as indicadores from './indicadores.js';
import * as operadores from './operadores.js';
import * as disposicao from './disposicao.js';
import * as vendasOperadoras from './vendas-operadoras.js';
import { cabecalhos, exigirMesmaOrigem, origemOk, Limitador, segredoIgual, textoLimpo, agenteLimpo } from './seguranca.js';

// ---------------------------------------------------------------- sessões do painel
const DURACAO_SESSAO = 12 * 60 * 60 * 1000;
// Sessões gravadas em disco: reiniciar o servidor não derruba o login das lojas.
const ARQ_SESSOES = path.join(RAIZ, 'data', 'sessoes.json');
const sessoes = new Map(); // token -> { login, nome, perfil, usuario, expira }
try {
  for (const [token, s] of Object.entries(JSON.parse(fs.readFileSync(ARQ_SESSOES, 'utf8')))) {
    if (s.expira > Date.now()) sessoes.set(token, s);
  }
} catch {}
function gravarSessoes() {
  const vivas = Object.fromEntries([...sessoes].filter(([, s]) => s.expira > Date.now()));
  fs.mkdirSync(path.dirname(ARQ_SESSOES), { recursive: true });
  fs.writeFile(ARQ_SESSOES, JSON.stringify(vivas), { mode: 0o600 }, () => {});
}

function lerCookie(req, nome) {
  const m = String(req.headers.cookie || '').match(new RegExp(`(?:^|;\\s*)${nome}=([^;]{1,200})`));
  if (!m) return null;
  // Cookie malformado (ex.: "%E0") não pode derrubar o servidor: vira "sem sessão".
  try {
    const valor = decodeURIComponent(m[1]);
    return /^[a-f0-9]{48}$/.test(valor) ? valor : null;
  } catch {
    return null;
  }
}

function sessaoDe(req) {
  const token = lerCookie(req, 'sessao');
  const s = token && sessoes.get(token);
  if (!s || s.expira < Date.now()) return null;
  // Usuário removido ou desativado perde o acesso na hora, mesmo com sessão aberta.
  if (!usuarios.podeEntrar(s.login)) {
    sessoes.delete(token);
    gravarSessoes();
    return null;
  }
  return s;
}

// "Ver como" (só TI): a sessão guarda o perfil escolhido em verComo e, enquanto ele existir,
// o painel trata a TI como esse fiscal (de uma estação) ou gerente (de uma loja), só para olhar.
// Toda ação fica recusada (pedidos que mudam algo, comandos aos caixas, tela com controle).
function sessaoEfetiva(s) {
  if (!s?.verComo || s.perfil !== 'admin') return s;
  const v = s.verComo;
  return { ...s, perfil: v.perfil, loja: v.perfil === 'gerente' ? v.loja : null, verComo: v };
}
function acessoPara(ip, s) {
  if (s?.verComo?.perfil === 'supervisor') return estacoes.acessoDaEstacao(s.verComo.estacao);
  return estacoes.acessoDe(ip, s);
}

/** Derruba as sessões de um usuário (senha trocada, desativado, removido). */
function encerrarSessoesDe(login, excetoToken = null) {
  let mudou = false;
  for (const [token, s] of sessoes) {
    if (s.login === login && token !== excetoToken) {
      sessoes.delete(token);
      mudou = true;
    }
  }
  if (mudou) gravarSessoes();
  // Painéis e telas abertos com essas sessões também fecham na hora.
  for (const wss of [wssPainel, wssVnc]) {
    for (const ws of wss.clients) {
      if (ws.sessao?.login === login && (!excetoToken || ws.token !== excetoToken)) ws.close(4003, 'Sessão encerrada');
    }
  }
}

/** Sessão válida, mesmo que o usuário ainda esteja com a senha provisória. */
function exigirLogin(req, res, next) {
  const real = sessaoDe(req);
  if (!real) return res.status(401).json({ erro: 'Não autenticado' });
  const s = sessaoEfetiva(real);
  req.sessaoReal = real;
  req.sessao = s;
  req.tokenSessao = lerCookie(req, 'sessao');
  req.acesso = acessoPara(ipDe(req), s);
  if (s.verComo && !['GET', 'HEAD'].includes(req.method) && req.path !== '/api/ver-como') {
    return res.status(403).json({ erro: 'Você está em "Ver como": só dá para olhar. Volte a ser TI para fazer alterações.' });
  }
  next();
}

/** Sessão válida e senha própria já criada: com a senha provisória, nada além de trocá-la. */
function exigirSessao(req, res, next) {
  exigirLogin(req, res, () => {
    if (usuarios.precisaTrocarSenha(req.sessao.login)) {
      return res.status(403).json({ erro: 'Crie a sua senha antes de continuar.', trocarSenha: true });
    }
    next();
  });
}

function exigirAdmin(req, res, next) {
  if (req.sessao.perfil !== 'admin') return res.status(403).json({ erro: 'Somente o nível TI / Administrador' });
  next();
}

// Bloqueio por tentativas erradas:
//  - por computador: 5 erros em 15 min = 5 min bloqueado;
//  - por login: 10 erros em 15 min (de qualquer computador) = 15 min bloqueado, contra quem
//    tenta adivinhar a senha de uma conta trocando de máquina.
const tentativasIp = new Limitador({ maximo: 5, janelaMs: 15 * 60e3, bloqueioMs: 5 * 60e3 });
const tentativasLogin = new Limitador({ maximo: 10, janelaMs: 15 * 60e3, bloqueioMs: 15 * 60e3 });
// Agente com token errado: 20 erros em 5 min = IP ignorado por 10 min.
const tentativasAgente = new Limitador({ maximo: 20, janelaMs: 5 * 60e3, bloqueioMs: 10 * 60e3 });

// ---------------------------------------------------------------- HTTP
const app = express();
app.disable('x-powered-by');
app.set('etag', false);
app.use(cabecalhos);
app.use(medirPedidos);
iniciarVigia();
// CSRF: pedidos que mudam algo (POST/PUT/PATCH/DELETE) só da própria página do painel.
app.use('/api', exigirMesmaOrigem);
// Pedidos pequenos no painel; a administração grava o cadastro inteiro de uma vez (maior).
const jsonPequeno = express.json({ limit: '32kb' });
const jsonAdmin = express.json({ limit: '512kb' });
app.use((req, res, next) =>
  (req.path.startsWith('/api/admin') || req.path === '/api/agente/historico' || req.path === '/api/agente/operadores' ? jsonAdmin : jsonPequeno)(req, res, next),
);

// As páginas saem com "?v=<data do arquivo>" em cada CSS/JS. Assim, quando um arquivo muda,
// os navegadores das lojas baixam a versão nova sozinhos, sem precisar de Ctrl+F5.
const PUBLICO = path.join(RAIZ, 'public');
function versaoDe(arquivo) {
  try {
    return Math.floor(fs.statSync(path.join(PUBLICO, arquivo)).mtimeMs).toString(36);
  } catch {
    return '0';
  }
}
function servirPagina(arquivo) {
  return (req, res) => {
    const html = fs
      .readFileSync(path.join(PUBLICO, arquivo), 'utf8')
      .replace(/(href|src)="((?:vendor\/)?[\w.-]+\.(?:css|js))"/g, (_, attr, url) => `${attr}="${url}?v=${versaoDe(url)}"`);
    res.setHeader('Cache-Control', 'no-cache');
    res.type('html').send(html);
  };
}
const estaticos = express.static(PUBLICO, { setHeaders: (res) => res.setHeader('Cache-Control', 'no-cache') });
app.get(['/', '/index.html'], servirPagina('index.html'));
// Administração na mesma porta do painel, em /admin (só perfil TI / Administrador).
app.get('/admin', servirPagina('admin.html'));
// Vendas da loja (dashboard do Gerente). A página confere o perfil pela API.
app.get('/vendas', servirPagina('vendas.html'));
app.get('/admin/', (req, res) => res.redirect(301, '/admin'));
app.use(estaticos);

// Login, saída e "quem sou eu" (usados pelo painel e pela administração).
const comum = express.Router();
app.use(comum);

comum.get('/api/config', (req, res) => {
  res.json({ tiposAlerta: TIPOS_ALERTA, temUsuarios: usuarios.existeAlgum(), portaPainel: config.porta });
});

comum.post('/api/login', (req, res) => {
  const ip = ipDe(req);
  // Só texto simples: objeto/array no lugar de usuário ou senha é recusado.
  if (typeof req.body?.usuario !== 'string' || typeof req.body?.senha !== 'string') {
    return res.status(400).json({ erro: 'Informe usuário e senha' });
  }
  const login = textoLimpo(req.body.usuario, 40).toLowerCase();
  const senha = req.body.senha;
  if (!login || !senha || senha.length > 200) return res.status(400).json({ erro: 'Informe usuário e senha' });

  const ate = Math.max(tentativasIp.bloqueadoAte(ip), tentativasLogin.bloqueadoAte(login));
  if (ate) {
    const min = Math.ceil((ate - Date.now()) / 60000);
    return res.status(429).json({ erro: `Muitas tentativas erradas. Tente de novo em ${min} min.` });
  }

  const u = usuarios.autenticar(login, senha);
  if (!u) {
    if (tentativasIp.erro(ip)) aviso(`IP ${ip} bloqueado por 5 min após tentativas de login erradas`);
    if (tentativasLogin.erro(login)) aviso(`Login "${login}" bloqueado por 15 min após tentativas erradas`);
    aviso(`Login recusado para "${login}" (${ip})`);
    eventos.registrar('login_recusado', { usuario: login, ip });
    return res.status(401).json({ erro: 'Usuário ou senha inválido' });
  }
  tentativasIp.acerto(ip);
  tentativasLogin.acerto(login);

  const token = crypto.randomBytes(24).toString('hex');
  sessoes.set(token, { ...u, usuario: u.nome, expira: Date.now() + DURACAO_SESSAO });
  gravarSessoes();
  info(`Login no painel: ${u.login} (${ip})`);
  usuarios.marcarAcesso(u.login);
  eventos.registrar('login', { usuario: u.login, ip, detalhe: estacoes.acessoDe(ip, u).estacao || 'sem estação' });
  res.setHeader(
    'Set-Cookie',
    `sessao=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${DURACAO_SESSAO / 1000}${req.secure ? '; Secure' : ''}`,
  );
  res.json({ usuario: u.nome, trocarSenha: u.trocarSenha });
});

// O próprio usuário troca a senha. É o único pedido aceito enquanto ele está com a senha
// provisória do cadastro. Pede a senha atual: uma sessão esquecida aberta não basta.
comum.post('/api/minha-senha', exigirLogin, (req, res) => {
  const { atual, nova } = req.body || {};
  if (typeof atual !== 'string' || typeof nova !== 'string') return res.status(400).json({ erro: 'Informe a senha atual e a nova' });
  const login = req.sessao.login;
  // Fiscal só cria a própria senha no 1º acesso; depois, quem troca é o gerente da loja ou a TI.
  if (req.sessao.perfil === 'supervisor' && !usuarios.precisaTrocarSenha(login)) {
    return res.status(403).json({ erro: 'A senha do Fiscal é trocada pelo gerente da loja ou pela TI.' });
  }
  const ip = ipDe(req);
  const ate = Math.max(tentativasIp.bloqueadoAte(ip), tentativasLogin.bloqueadoAte(login));
  if (ate) {
    const min = Math.ceil((ate - Date.now()) / 60000);
    return res.status(429).json({ erro: `Muitas tentativas erradas. Tente de novo em ${min} min.` });
  }
  if (!usuarios.autenticar(login, atual)) {
    tentativasIp.erro(ip);
    tentativasLogin.erro(login);
    return res.status(400).json({ erro: 'A senha atual não confere.', campo: 'atual' });
  }
  if (nova === atual) return res.status(400).json({ erro: 'A nova senha precisa ser diferente da atual.', campo: 'nova' });
  try {
    usuarios.trocarSenha(login, nova);
  } catch (e) {
    return res.status(400).json({ erro: e.message, campo: 'nova' });
  }
  tentativasIp.acerto(ip);
  tentativasLogin.acerto(login);
  // Outras sessões abertas com a senha antiga caem; esta continua.
  encerrarSessoesDe(login, req.tokenSessao);
  info(`Senha trocada pelo próprio usuário: ${login} (${ip})`);
  eventos.registrar('usuario', { usuario: login, ip, detalhe: 'criou a própria senha' });
  res.json({ ok: true });
});

comum.post('/api/logout', (req, res) => {
  const token = lerCookie(req, 'sessao');
  const s = token && sessoes.get(token);
  if (s) eventos.registrar('saiu', { usuario: s.login, ip: ipDe(req) });
  if (token && sessoes.delete(token)) gravarSessoes();
  res.setHeader('Set-Cookie', 'sessao=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0');
  res.json({ ok: true });
});

comum.get('/api/eu', exigirLogin, (req, res) =>
  res.json({
    trocarSenha: usuarios.precisaTrocarSenha(req.sessao.login),
    usuario: req.sessao.usuario,
    login: req.sessao.login,
    perfil: req.sessao.perfil,
    loja: req.acesso.loja ?? null,
    ip: ipDe(req),
    estacao: req.acesso.estacao,
    veTodos: req.acesso.todos,
    verComo: req.sessao.verComo || null,
  }),
);

// "Ver como": a TI escolhe uma estação (fiscal) ou loja (gerente) e vê o painel como ela.
function exigirTiReal(req, res, next) {
  if (req.sessaoReal?.perfil !== 'admin') return res.status(403).json({ erro: 'Somente o nível TI / Administrador' });
  next();
}
comum.get('/api/ver-como/opcoes', exigirLogin, exigirTiReal, (req, res) => {
  const lojas = estacoes.dados.lojas || {};
  res.json({
    estacoes: estacoes.dados.estacoes.map((e) => ({ nome: e.nome, caixas: e.caixas.length })),
    lojas: Object.entries(lojas).map(([codigo, nome]) => ({ codigo: Number(codigo), nome })),
  });
});
comum.post('/api/ver-como', exigirLogin, exigirTiReal, (req, res) => {
  const { perfil, estacao, loja } = req.body || {};
  const s = sessoes.get(req.tokenSessao);
  if (!s) return res.status(401).json({ erro: 'Não autenticado' });
  let verComo;
  if (perfil === 'supervisor' && typeof estacao === 'string' && estacoes.dados.estacoes.some((e) => e.nome === estacao)) {
    verComo = { perfil, estacao, rotulo: `Fiscal · ${estacao}` };
  } else if (perfil === 'gerente' && Number.isInteger(loja) && (estacoes.dados.lojas || {})[loja]) {
    verComo = { perfil, loja, rotulo: `Gerente · Loja ${loja} ${estacoes.dados.lojas[loja]}` };
  } else return res.status(400).json({ erro: 'Escolha uma estação (fiscal) ou uma loja (gerente)' });
  s.verComo = verComo;
  gravarSessoes();
  info(`${s.login} (${ipDe(req)}) vendo o painel como ${verComo.rotulo}`);
  eventos.registrar('ver_como', { usuario: s.login, ip: ipDe(req), detalhe: verComo.rotulo });
  fecharPaineisDaSessao(req.tokenSessao);
  res.json({ ok: true, verComo });
});
comum.delete('/api/ver-como', exigirLogin, exigirTiReal, (req, res) => {
  const s = sessoes.get(req.tokenSessao);
  if (s?.verComo) {
    delete s.verComo;
    gravarSessoes();
    fecharPaineisDaSessao(req.tokenSessao);
  }
  res.json({ ok: true });
});
/** Painéis e telas abertos com esta sessão fecham: o navegador reconecta já com o novo perfil. */
function fecharPaineisDaSessao(token) {
  for (const wss of [wssPainel, wssVnc]) for (const ws of wss.clients) if (ws.token === token) ws.close(4004, 'Perfil mudou');
}
// Disposição dos caixas de uma loja (fileiras). Edita quem vê algum caixa da loja: o fiscal
// das estações dela, o gerente dela e a TI. Todos os painéis abertos recebem na hora.
app.get('/api/disposicao', exigirSessao, (req, res) => res.json(disposicao.todas()));
app.put('/api/disposicao/:loja', exigirSessao, (req, res) => {
  const loja = Number(req.params.loja);
  if (!Number.isInteger(loja) || loja < 1 || loja > 9999) return res.status(400).json({ erro: 'Loja inválida' });
  const pode = req.sessao.perfil === 'admin' || estado.lista().some((c) => c.loja === loja && podeVer(req.acesso, c));
  if (!pode) return res.status(403).json({ erro: 'Você não vê os caixas desta loja' });
  let fileiras;
  try {
    fileiras = disposicao.interpretar(req.body?.texto);
  } catch (e) {
    return res.status(400).json({ erro: e.message });
  }
  disposicao.gravar(loja, fileiras);
  info(`${req.sessao.login} mudou a disposição da loja ${loja}: ${fileiras.map((f) => f.join(' ')).join(' / ') || 'ordem normal'}`);
  eventos.registrar('disposicao', {
    usuario: req.sessao.login,
    ip: ipDe(req),
    loja,
    detalhe: fileiras.length ? fileiras.map((f) => f.join(' ')).join(' / ') : 'voltou à ordem normal',
  });
  res.json({ ok: true, fileiras });
});
app.get('/api/caixas', exigirSessao, (req, res) => res.json(estado.lista().filter((c) => podeVer(req.acesso, c))));

// Cadastro manual (sem agente): útil para acessar a tela de um caixa antes de instalar o agente.
app.post('/api/caixas', exigirSessao, exigirAdmin, (req, res) => {
  const { loja, pdv, ip, portaVnc, nome } = req.body || {};
  if (!Number.isInteger(loja) || !Number.isInteger(pdv) || !net.isIPv4(String(ip))) {
    return res.status(400).json({ erro: 'Informe loja, pdv (números) e ip (IPv4)' });
  }
  const id = idCaixa(loja, pdv);
  if (estado.obter(id)?.online) return res.status(409).json({ erro: 'Caixa já conectado pelo agente' });
  estado.registrar({ loja, pdv, ip, portaVnc, nome, versao: 'manual' });
  estado.atualizar(id, { online: false, conectado: false, ultimoContato: Date.now() });
  info(`Caixa ${id} (${ip}) cadastrado manualmente por ${req.sessao.login}`);
  res.json(estado.obter(id));
});

app.delete('/api/caixas/:id', exigirSessao, exigirAdmin, (req, res) => {
  const caixa = estado.obter(req.params.id);
  if (!caixa) return res.status(404).json({ erro: 'Caixa não encontrado' });
  if (caixa.online) return res.status(409).json({ erro: 'Caixa ainda conectado' });
  estado.remover(req.params.id);
  info(`Caixa ${req.params.id} removido por ${req.sessao.login}`);
  res.json({ ok: true });
});

const servidor = http.createServer(app);

// ---------------------------------------------------------------- WebSockets
const wssAgente = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });
const wssPainel = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 });
const wssVnc = new WebSocketServer({ noServer: true });

servidor.on('upgrade', (req, socket, head) => {
  const { pathname, searchParams } = new URL(req.url, 'http://x');
  const recusar = (codigo, texto) => {
    socket.write(`HTTP/1.1 ${codigo} ${texto}\r\n\r\n`);
    socket.destroy();
  };

  if (pathname === '/ws/agente') {
    return wssAgente.handleUpgrade(req, socket, head, (ws) => wssAgente.emit('connection', ws, req));
  }
  // WebSocket do painel e da tela: só a partir da própria página do painel (bloqueia
  // "Cross-Site WebSocket Hijacking", um site de fora usando o login do fiscal).
  if (!origemOk(req)) {
    aviso(`WebSocket recusado: origem ${String(req.headers.origin).slice(0, 80)} (${ipDe(req)})`);
    return recusar(403, 'Forbidden');
  }
  const sessao = sessaoEfetiva(sessaoDe(req));
  if (!sessao) return recusar(401, 'Unauthorized');
  // Com a senha provisória, nem o painel ao vivo nem a tela dos caixas abrem.
  if (usuarios.precisaTrocarSenha(sessao.login)) return recusar(403, 'Forbidden');

  if (pathname === '/ws/painel') {
    return wssPainel.handleUpgrade(req, socket, head, (ws) => wssPainel.emit('connection', ws, req, sessao));
  }
  const m = pathname.match(/^\/vnc\/(\d+-\d+)$/);
  if (m) {
    const caixa = estado.obter(m[1]);
    if (!caixa) return recusar(404, 'Not Found');
    if (!podeVer(acessoPara(ipDe(req), sessao), caixa)) {
      aviso(`${sessao.login} (${ipDe(req)}) tentou abrir a tela do caixa ${caixa.id} sem permissão`);
      return recusar(403, 'Forbidden');
    }
    // Em "Ver como" a tela ampliada também é só imagem (sem teclado e mouse, sem registro).
    const miniatura = searchParams.get('modo') === 'miniatura' || Boolean(sessao.verComo);
    return wssVnc.handleUpgrade(req, socket, head, (ws) => wssVnc.emit('connection', ws, req, sessao, caixa, miniatura));
  }
  recusar(404, 'Not Found');
});

function ipDe(req) {
  const ip = String(req.socket.remoteAddress || '').replace(/^::ffff:/, '');
  return ip === '::1' ? '127.0.0.1' : ip;
}

function compararVersao(a, b) {
  // parseInt: "1.28.2-perl" vale 1.28.2 (com Number, o "2-perl" virava 0).
  const pa = String(a).split('.').map((x) => parseInt(x, 10));
  const pb = String(b).split('.').map((x) => parseInt(x, 10));
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d) return Math.sign(d);
  }
  return 0;
}

// ---- Agentes (um por caixa)
const agentes = new Map(); // idCaixa -> ws

const filaComandos = new Map(); // idCaixa -> comandos para agentes HTTP (Linux/Python)

function enviarAoAgente(id, obj) {
  const ws = agentes.get(id);
  if (ws && ws.readyState === ws.OPEN) return ws.send(JSON.stringify(obj));
  const fila = filaComandos.get(id) || [];
  fila.push(obj);
  filaComandos.set(id, fila.slice(-20));
}

/**
 * Confere um agente. `msg` já passou por agenteLimpo (tipos e tamanhos garantidos).
 * Um caixa cadastrado no estacoes.json só é aceito vindo do IP cadastrado: um caixa invadido
 * não consegue se passar por outro (e desviar a tela/alertas dele).
 */
function validarAgente(msg, token, ip) {
  if (!segredoIgual(token, config.tokenAgente)) return 'token inválido';
  if (msg.loja == null || msg.pdv == null) return 'loja/pdv inválidos';
  if (compararVersao(msg.versao, config.versaoMinimaAgente) < 0) {
    return `versão ${msg.versao}, mínima exigida é ${config.versaoMinimaAgente}`;
  }
  const cadastrado = estacoes.caixasCadastrados().find((c) => c.loja === msg.loja && c.pdv === msg.pdv);
  if (cadastrado && cadastrado.ip !== ip) return `loja ${msg.loja} PDV ${msg.pdv} está cadastrado com o IP ${cadastrado.ip}`;
  return null;
}

// Taras manuais da balança (código de tara lido no self, agente 1.15+). O agente reenvia até
// o painel responder: guarda o horário da última registrada por caixa para não duplicar.
const ultimaTara = new Map();
function registrarTaras(id, taras) {
  const desde = ultimaTara.get(id) ?? 0;
  const novas = taras.filter((x) => x.t > desde).sort((a, b) => a.t - b.t);
  if (!novas.length) return;
  ultimaTara.set(id, novas.at(-1).t);
  // Tara do dia (tara-dia.js): a balança já foi tarada hoje.
  estado.atualizar(id, { ultimaTaraEm: novas.at(-1).t });
  const kgTxt = (kg) => (kg == null ? '' : ` · ${kg.toFixed(3).replace('.', ',')} kg`);
  const efeito = (x) =>
    x.comAlerta ? (x.ok === false ? ' · balança continuou com peso' : ' · resolveu "Balança ficou com peso"') : '';
  try {
    eventos.registrarComHorario(
      novas.map((x) => ({
        t: x.t,
        tipo: 'tara_manual',
        caixa: id,
        kg: x.kg,
        comAlerta: x.comAlerta,
        ok: x.ok,
        detalhe: `Tara pelo código de barras${kgTxt(x.kg)}${efeito(x)}`,
      })),
    );
  } catch (e) {
    aviso(`Não foi possível gravar as taras do caixa ${id}: ${e.message}`);
  }
  info(`Tara manual no caixa ${id}: ${novas.length} registrada(s)`);
}

// "Ler balança" (tela ampliada do painel, agente 1.28+): o painel pede, o comando vai na resposta
// do próximo POST do agente, ele lê a balança de conferência (só com o self livre) e manda o
// resultado no POST seguinte. Sem resposta em SEGUNDOS_LEITURA, o pedido vira erro.
const SEGUNDOS_LEITURA = 40;
const kgTexto = (kg) => `${kg.toFixed(3).replace('.', ',')} kg`;

// "Zerar balança" (agente 1.28.2+): só depois de uma leitura recente fora do zero (|peso| >= 50 g)
// e com confirmação no painel; o agente manda o comando "Z" do dispositivo Toledo e lê de novo.
const KG_PARA_ZERAR = 0.05;
const MINUTOS_PARA_ZERAR = 10;

function pedirLeituraBalanca(id, sessao, ip, zerar = false) {
  const caixa = estado.obter(id);
  if (!caixa || caixa.tipo === 'pdv' || !caixa.online) return;
  const ultima = caixa.leituraBalanca;
  if (ultima?.estado === 'pedida' && Date.now() - ultima.em < SEGUNDOS_LEITURA * 1000) return;
  if (zerar && !(ultima?.estado === 'ok' && Math.abs(ultima.kg) >= KG_PARA_ZERAR && Date.now() - ultima.em < MINUTOS_PARA_ZERAR * 60_000)) return;
  const pedido = Date.now();
  // Nunca zerar com compra passando: o zero mudaria o peso de quem está no caixa.
  if (zerar && caixa.status !== 'livre') {
    info(`Zero da balança do caixa ${id} recusado (${caixa.status}), pedido por ${sessao.login} (${ip})`);
    estado.atualizar(id, {
      leituraBalanca: { ...ultima, pedido, estado: 'erro', zerar: true, zerou: false, em: pedido, texto: 'Não zerei: o self está em uso (compra passando). Zere com ele livre' },
    });
    return;
  }
  estado.atualizar(id, {
    leituraBalanca: { pedido, estado: 'pedida', zerar, em: pedido, usuario: sessao.usuario, login: sessao.login, kgAntes: zerar ? ultima.kg : null },
  });
  enviarAoAgente(id, { tipo: 'comando', acao: zerar ? 'zerar_balanca' : 'ler_balanca', pedido, usuario: sessao.usuario });
  info(`${zerar ? 'Zero' : 'Leitura'} da balança do caixa ${id} pedido por ${sessao.login} (${ip})`);
  setTimeout(() => {
    const l = estado.obter(id)?.leituraBalanca;
    if (l?.pedido !== pedido || l.estado !== 'pedida') return;
    const minima = zerar ? '1.28.2' : '1.28';
    const texto = compararVersao(estado.obter(id)?.versao || '0', minima) < 0
      ? `O agente deste caixa não sabe ${zerar ? 'zerar' : 'ler'} a balança (precisa da versão ${minima})`
      : 'O caixa não respondeu ao pedido';
    estado.atualizar(id, { leituraBalanca: { ...l, estado: 'erro', texto, em: Date.now() } });
  }, SEGUNDOS_LEITURA * 1000).unref();
}

function receberLeituraBalanca(id, r) {
  const l = estado.obter(id)?.leituraBalanca;
  if (!l || l.pedido !== r.pedido || l.estado !== 'pedida') return;
  const ok = r.kg != null;
  // Zero: o agente devolve o peso lido logo depois do "Z" (zerou = mandou o comando).
  const zerou = l.zerar && r.zerou === true;
  const texto = ok ? kgTexto(r.kg) : r.texto || 'Sem resposta da balança';
  estado.atualizar(id, { leituraBalanca: { ...l, estado: ok ? 'ok' : 'erro', kg: r.kg, texto, porta: r.porta, zerou, em: Date.now() } });
  info(`Balança do caixa ${id}${l.zerar ? (zerou ? ' zerada' : ' NÃO zerada') : ''}: ${texto}${r.porta ? ` (${r.porta})` : ''}`);
  const antes = l.kgAntes == null ? '' : `${kgTexto(l.kgAntes)} → `;
  eventos.registrar(l.zerar ? 'zero_balanca' : 'leitura_balanca', {
    usuario: l.login || l.usuario, caixa: id, kg: r.kg, ...(l.zerar && { kgAntes: l.kgAntes }),
    detalhe: l.zerar
      ? zerou ? `Zerou a balança de conferência: ${antes}${ok ? texto : 'sem leitura depois'}` : `Não zerou a balança: ${r.texto || texto}`
      : ok ? `Balança de conferência: ${texto}` : `Não leu a balança: ${texto}`,
  });
}

// Zero automático feito pelo agente (1.28.5+): registra uma vez (o agente repete até um painel receber).
const zerosAutomaticos = new Map();
function receberZeroAutomatico(id, z) {
  if (zerosAutomaticos.get(id) === z.id) return;
  zerosAutomaticos.set(id, z.id);
  const depois = z.kg != null ? kgTexto(z.kg) : z.texto || 'sem leitura depois';
  const antes = z.kgAntes == null ? '' : `${kgTexto(z.kgAntes)} → `;
  const porta = z.porta ? ` (${z.porta})` : '';
  if (!z.aceito) {
    aviso(`Balança do caixa ${id} NÃO aceitou o zero automático: ${antes}${depois}${porta}`);
    eventos.registrar('zero_balanca', {
      usuario: 'automático', caixa: id, kg: z.kg, kgAntes: z.kgAntes,
      detalhe: `Zero automático NÃO aceito pela balança (o alerta continua): ${antes}${depois}`,
    });
    return;
  }
  info(`Balança do caixa ${id} zerada automaticamente: ${antes}${depois}${porta}`);
  eventos.registrar('zero_balanca', {
    usuario: 'automático', caixa: id, kg: z.kg, kgAntes: z.kgAntes,
    detalhe: `Zero automático da balança de conferência (self livre): ${antes}${depois}`,
  });
}

// Agente por HTTP (polling): cada POST traz o estado completo do caixa e
// a resposta devolve os comandos pendentes. Usado pelo agente Python dos PDVs Linux.
ligarReserva(app, { ipDe });

app.post('/api/agente', (req, res) => {
  const ip = ipDe(req);
  if (tentativasAgente.bloqueadoAte(ip)) return res.status(429).json({ erro: 'muitas tentativas com token inválido' });
  const msg = agenteLimpo(req.body, TIPOS_ALERTA);
  const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  const motivo = validarAgente(msg, token, ip);
  if (motivo) {
    if (motivo === 'token inválido' && tentativasAgente.erro(ip)) aviso(`IP ${ip} bloqueado por 10 min: token de agente inválido`);
    aviso(`Conexão negada para IP ${ip}: ${motivo}`);
    return res.status(403).json({ erro: motivo });
  }
  const id = idCaixa(msg.loja, msg.pdv);
  const atual = estado.obter(id);
  if (!atual || !atual.online || atual.ip !== ip || atual.versao !== msg.versao) {
    estado.registrar({ ...msg, ip });
    if (!atual?.online) info(`Caixa ${id} conectado via HTTP (IP ${ip}, agente ${msg.versao})`);
  }
  // O caixa não achou o nome no próprio cache: usa a lista do painel (operadores.js).
  if (msg.operador) msg.operador = operadores.trocarCodigo(msg.operador);
  estado.heartbeat(id, msg);
  if (msg.taras?.length) registrarTaras(id, msg.taras);
  if (msg.leituraBalanca) receberLeituraBalanca(id, msg.leituraBalanca);
  if (msg.zeroAutomatico) receberZeroAutomatico(id, msg.zeroAutomatico);
  atualizacao.receber(id, msg.versao, msg.atualizacao);
  vozes.receber(id, msg.vozes);

  // O agente sempre manda o alerta atual (ou null); o servidor sincroniza.
  // Se há um "liberar" ainda não entregue, o alerta que veio é antigo: ignora.
  const caixa = estado.obter(id);
  const pdvNormal = caixa?.tipo === 'pdv';
  const liberacaoPendente = (filaComandos.get(id) || []).some((c) => c.acao === 'liberar');
  // PDV normal (com operador): só o pedido de senha do fiscal vira alerta. Qualquer outro tipo
  // (peso, mensagem, chamado) é situação de self e é descartado aqui.
  let alertaRecebido = pdvNormal && msg.alerta?.alerta !== 'fiscal' ? null : msg.alerta;
  // "Balança não esvaziou após o pagamento (X kg) há Ns": só aparece com N >= segundosEsperaRetirada.
  const retirada = alertaRecebido?.alerta === 'peso' && /esvaziou.* (\d+)s$/.exec(alertaRecebido.mensagem || '');
  if (retirada && Number(retirada[1]) < config.segundosEsperaRetirada && caixa.alerta?.tipo !== 'peso') alertaRecebido = null;
  if (liberacaoPendente) {
    // nada: o agente vai limpar o alerta ao receber o comando
  } else if (alertaRecebido?.alerta) {
    if (!caixa.alerta || caixa.alerta.tipo !== alertaRecebido.alerta) {
      estado.abrirAlerta(id, { tipo: alertaRecebido.alerta, mensagem: alertaRecebido.mensagem });
    }
  } else if (caixa.alerta?.tipo !== 'tara') {
    // Sem alerta no caixa: fecha o aberto (se houver) e descarta o que ainda estava em espera.
    // O alerta da tara é do servidor (tara-dia.js): o caixa não o conhece e não o fecha.
    estado.fecharAlerta(id, 'resolvido no caixa');
  }

  const comandos = filaComandos.get(id) || [];
  filaComandos.delete(id);
  // config: o que o painel definiu para este caixa. taraAuto "desligado" fica para os agentes
  // antigos (até a 1.13), que ainda sabem apertar a tara: assim nenhum deles tenta.
  res.json({
    id,
    comandos,
    intervalo: 5,
    // zeroAuto (agente 1.28.8+): ajustes do zero automático da balança (Configurações > Balança).
    // vozes (agente 1.30+): versão das vozes deste caixa; mudou, ele confere a pasta resource (vozes.js).
    config: {
      tipo: pdvNormal ? 'pdv' : 'self',
      taraAuto: 'desligado',
      zeroAuto: zeroAuto.paraAgente(),
      // Na reserva não manda vozes: ela não tem as enviadas pela TI e o caixa trocaria as dele
      // pelas padrão. Sem "vozes" daqui, o agente mantém o que já tem.
      ...(ehReserva ? {} : { vozes: pdvNormal ? { ligado: false } : vozes.paraAgente(msg.loja) }),
    },
  });
});

// Arquivo do agente para a atualização pedida pelo painel (agente 1.29+; ver atualizacao.js).
// Só com o token e de um IP de caixa conectado. O arquivo vai com a assinatura: o agente confere
// com a chave pública que ele traz e não instala nada que não tenha sido assinado.
app.get('/api/agente/arquivo/:nome', (req, res) => {
  const ip = ipDe(req);
  if (tentativasAgente.bloqueadoAte(ip)) return res.status(429).json({ erro: 'muitas tentativas com token inválido' });
  const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  if (!segredoIgual(token, config.tokenAgente)) {
    tentativasAgente.erro(ip);
    return res.status(403).json({ erro: 'token inválido' });
  }
  if (!estado.lista().some((c) => c.online && c.ip === ip)) return res.status(403).json({ erro: 'IP sem caixa conectado' });
  const nome = req.params.nome;
  const dados = nome === 'agente.py' || nome === 'agente.pl' ? atualizacao.paraDownload(nome) : null;
  if (!dados) return res.status(404).json({ erro: 'arquivo indisponível' });
  info(`Caixa ${ip} baixou ${nome} ${dados.versao}`);
  res.setHeader('Cache-Control', 'no-store');
  res.json(dados);
});

// Vozes do self (agente 1.30+; ver vozes.js): a lista de arquivos da loja do caixa e cada arquivo.
// Só com o token e de um IP de caixa conectado; a loja é a do caixa desse IP (não a pedida).
function agenteDoIp(req, res) {
  const ip = ipDe(req);
  if (tentativasAgente.bloqueadoAte(ip)) {
    res.status(429).json({ erro: 'muitas tentativas com token inválido' });
    return null;
  }
  const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  if (!segredoIgual(token, config.tokenAgente)) {
    tentativasAgente.erro(ip);
    res.status(403).json({ erro: 'token inválido' });
    return null;
  }
  // O agente diz loja e PDV (vários caixas atrás do mesmo IP); vale só se for um caixa conectado deste IP.
  const loja = Number(req.query.loja);
  const pdv = Number(req.query.pdv);
  const doIp = estado.lista().filter((c) => c.online && c.ip === ip);
  const caixa = doIp.find((c) => c.loja === loja && c.pdv === pdv) || (doIp.length === 1 ? doIp[0] : null);
  if (!caixa) {
    res.status(403).json({ erro: 'IP sem caixa conectado' });
    return null;
  }
  return caixa;
}
app.get('/api/agente/vozes', (req, res) => {
  const caixa = agenteDoIp(req, res);
  if (!caixa) return;
  res.setHeader('Cache-Control', 'no-store');
  if (!vozes.ligado() || caixa.tipo === 'pdv') return res.json({ ligado: false, arquivos: [] });
  res.json({ ligado: true, ...vozes.manifesto(caixa.loja) });
});
app.get('/api/agente/vozes/arquivo/:nome', (req, res) => {
  const caixa = agenteDoIp(req, res);
  if (!caixa) return;
  const c = vozes.caminhoDe(String(req.params.nome));
  if (!c) return res.status(404).json({ erro: 'voz não encontrada' });
  res.setHeader('Cache-Control', 'no-store');
  res.type('audio/mpeg');
  res.sendFile(c);
});

// Histórico do caixa (recuperação depois de queda do painel): vendas de cada dia pelas notas
// NFC-e e os "Self chamou o fiscal" do log diário do AcruxPDV, com o horário original.
// Nomes das operadoras que o agente achou no cache do AcruxPDV (agente 1.17+): só código e nome.
app.post('/api/agente/operadores', (req, res) => {
  const ip = ipDe(req);
  if (tentativasAgente.bloqueadoAte(ip)) return res.status(429).json({ erro: 'muitas tentativas com token inválido' });
  const msg = agenteLimpo(req.body, TIPOS_ALERTA);
  const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  const motivo = validarAgente(msg, token, ip);
  if (motivo) {
    if (motivo === 'token inválido') tentativasAgente.erro(ip);
    return res.status(403).json({ erro: motivo });
  }
  const novos = operadores.juntar(req.body?.nomes, `caixa ${idCaixa(msg.loja, msg.pdv)}`);
  res.json({ ok: true, novos });
});

app.post('/api/agente/historico', (req, res) => {
  const ip = ipDe(req);
  if (tentativasAgente.bloqueadoAte(ip)) return res.status(429).json({ erro: 'muitas tentativas com token inválido' });
  const corpo = req.body || {};
  const msg = agenteLimpo(corpo, TIPOS_ALERTA);
  const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  const motivo = validarAgente(msg, token, ip);
  if (motivo) {
    if (motivo === 'token inválido') tentativasAgente.erro(ip);
    return res.status(403).json({ erro: motivo });
  }
  // Formato estrito: até 400 dias, números dentro da faixa, horários dentro do próprio dia.
  if (!Array.isArray(corpo.dias) || corpo.dias.length > 400) return res.status(400).json({ erro: 'dias inválidos' });
  const dias = [];
  for (const d of corpo.dias) {
    if (!d || typeof d !== 'object' || !/^\d{4}-\d{2}-\d{2}$/.test(String(d.dia))) continue;
    const inicio = new Date(`${d.dia}T00:00:00`).getTime();
    if (!Number.isFinite(inicio) || inicio > Date.now() || inicio < Date.now() - 400 * 864e5) continue;
    const vendas = Number.isInteger(d.vendas) && d.vendas >= 0 && d.vendas <= 100_000 ? d.vendas : null;
    const total = typeof d.total === 'number' && d.total >= 0 && d.total <= 1e9 ? Math.round(d.total * 100) / 100 : null;
    const chamados = (Array.isArray(d.chamados) ? d.chamados.slice(0, 500) : [])
      .filter((c) => Array.isArray(c) && Number.isFinite(c[0]) && c[0] >= inicio - 3600e3 && c[0] < inicio + 25 * 3600e3)
      .map(([ini, fim]) => [Math.round(ini), Number.isFinite(fim) && fim >= ini && fim - ini < 24 * 3600e3 ? Math.round(fim) : null]);
    // Contingência (agente 1.9+): notas do dia que ficaram sem autorização no caixa.
    const contingencia = Number.isInteger(d.contingencia) && d.contingencia >= 0 && d.contingencia <= 100_000 ? d.contingencia : null;
    const valorCont = typeof d.valorContingencia === 'number' && d.valorContingencia >= 0 && d.valorContingencia <= 1e9 ? Math.round(d.valorContingencia * 100) / 100 : null;
    // Por operadora (agente 1.19+): { código: [notas, valor] } das NFC-e autorizadas do dia.
    let operadoras = null;
    if (d.operadoras && typeof d.operadoras === 'object' && !Array.isArray(d.operadoras)) {
      operadoras = {};
      for (const [cod, x] of Object.entries(d.operadoras).slice(0, 300)) {
        if (!/^\d{1,9}$/.test(cod) || !Array.isArray(x)) continue;
        const [n, v] = x;
        if (!Number.isInteger(n) || n < 0 || n > 100_000 || typeof v !== 'number' || !(v >= 0) || v > 1e9) continue;
        operadoras[String(Number(cod))] = [n, Math.round(v * 100) / 100];
      }
    }
    // Turnos (agente 1.20+): [operadora, abertura, encerramento, notas, valor, 1ª nota, última nota].
    const ms = (x) => (Number.isFinite(x) && x >= inicio - 864e5 && x < inicio + 2 * 864e5 ? Math.round(x) : null);
    const turnos = Array.isArray(d.turnos)
      ? d.turnos
          .slice(0, 200)
          .filter((x) => Array.isArray(x) && Number.isInteger(x[0]) && x[0] >= 0 && x[0] < 1e9 && Number.isInteger(x[3]) && x[3] >= 0 && x[3] <= 100_000 && typeof x[4] === 'number' && x[4] >= 0 && x[4] <= 1e9)
          .map((x) => [x[0], ms(x[1]), ms(x[2]), x[3], Math.round(x[4] * 100) / 100, ms(x[5]), ms(x[6])])
      : null;
    dias.push({
      dia: d.dia,
      // Agente 1.22+: vendas/total do banco do AcruxPDV (cupons válidos, já com a contingência).
      fonte: d.fonte === 'banco' && vendas != null ? 'banco' : null,
      operadoras,
      turnos,
      vendas,
      total: vendas == null ? null : total,
      contingencia,
      valorContingencia: contingencia == null ? null : valorCont,
      chamados,
    });
  }
  const id = idCaixa(msg.loja, msg.pdv);
  let r;
  try {
    r = indicadores.receberHistorico(id, dias);
    r.diasOperadoras = vendasOperadoras.receberDoCaixa(id, dias);
  } catch (e) {
    erro(`Histórico do caixa ${id}: ${e.message}`);
    return res.status(500).json({ erro: 'falha ao gravar o histórico' });
  }
  if (r.diasVendas || r.chamados) {
    info(`Histórico do caixa ${id}: ${r.diasVendas} dia(s) de vendas atualizados, ${r.chamados} chamado(s) recuperado(s)`);
    eventos.registrar('historico', { caixa: id, ip, detalhe: `${dias.length} dias lidos: ${r.diasVendas} de vendas atualizados, ${r.chamados} chamados recuperados` });
  }
  res.json({ ok: true, ...r });
});

wssAgente.on('connection', (ws, req) => {
  const ip = ipDe(req);
  let id = null;
  const envia = (obj) => ws.readyState === ws.OPEN && ws.send(JSON.stringify(obj));
  const fecha = (motivo) => {
    aviso(`Conexão negada para IP ${ip}: ${motivo}`);
    envia({ tipo: 'recusado', motivo });
    ws.close(4001, motivo.slice(0, 100));
  };
  const timerOla = setTimeout(() => !id && fecha('não se identificou a tempo'), 5000);

  ws.on('message', (bruto) => {
    let msg;
    try {
      msg = JSON.parse(bruto);
    } catch {
      return;
    }

    if (!msg || typeof msg !== 'object') return;
    if (!id) {
      if (msg.tipo !== 'ola') return fecha('primeira mensagem deve ser "ola"');
      if (tentativasAgente.bloqueadoAte(ip)) return fecha('muitas tentativas com token inválido');
      const limpo = agenteLimpo(msg, TIPOS_ALERTA);
      const motivo = validarAgente(limpo, msg.token, ip);
      if (motivo) {
        if (motivo === 'token inválido') tentativasAgente.erro(ip);
        return fecha(motivo);
      }
      clearTimeout(timerOla);
      id = idCaixa(limpo.loja, limpo.pdv);
      agentes.get(id)?.close(4002, 'Substituído por nova conexão');
      agentes.set(id, ws);
      estado.registrar({ ...limpo, ip });
      info(`Caixa ${id} conectado (IP ${ip}, agente ${limpo.versao})`);
      return envia({ tipo: 'bemvindo', id });
    }

    switch (msg.tipo) {
      case 'heartbeat': {
        const limpo = agenteLimpo(msg, TIPOS_ALERTA);
        if (limpo.operador) limpo.operador = operadores.trocarCodigo(limpo.operador);
        estado.heartbeat(id, limpo);
        break;
      }
      case 'alerta': {
        const a = agenteLimpo({ alerta: { alerta: msg.alerta, mensagem: msg.mensagem } }, TIPOS_ALERTA).alerta;
        if (a) estado.abrirAlerta(id, { tipo: a.alerta, mensagem: a.mensagem });
        break;
      }
      case 'alerta_fim':
        estado.fecharAlerta(id, 'resolvido no caixa');
        break;
    }
  });

  ws.on('close', () => {
    clearTimeout(timerOla);
    if (id && agentes.get(id) === ws) {
      agentes.delete(id);
      estado.desconectou(id);
      info(`Caixa ${id} desconectou`);
    }
  });
  ws.on('error', () => {});
});

// ---- Painéis (navegadores dos supervisores)
// Cada painel só recebe os caixas que o computador dele pode ver.
function enviarInicial(ws) {
  ws.acesso = acessoPara(ws.ip, ws.sessao);
  const caixas = estado.lista().filter((c) => podeVer(ws.acesso, c));
  ws.send(
    JSON.stringify({ tipo: 'inicial', caixas, agora: Date.now(), estacao: ws.acesso.estacao, lojas: estacoes.dados.lojas || {}, selfEmPe: [...estacoes.lojasSelfEmPe()], disposicao: disposicao.todas() }),
  );
}

estado.on('mudou', (caixa) => {
  for (const ws of wssPainel.clients) {
    if (ws.readyState !== ws.OPEN) continue;
    ws.send(JSON.stringify(podeVer(ws.acesso, caixa) ? { tipo: 'caixa', caixa } : { tipo: 'removido', id: caixa.id }));
  }
});
estado.on('removido', (id) => {
  for (const ws of wssPainel.clients) if (ws.readyState === ws.OPEN) ws.send(JSON.stringify({ tipo: 'removido', id }));
});

// Caixas listados no estacoes.json aparecem mesmo antes de o agente ser instalado.
function cadastrarCaixasDasEstacoes() {
  for (const c of estacoes.caixasCadastrados()) {
    const id = idCaixa(c.loja, c.pdv);
    const tipo = tipoCaixa(c);
    let atual = estado.obter(id);
    if (!atual?.online && !(atual && atual.ip === c.ip && atual.nome === (c.nome || atual.nome) && (atual.portaVnc === (c.portaVnc || atual.portaVnc)))) {
      estado.registrar({ loja: c.loja, pdv: c.pdv, ip: c.ip, nome: c.nome, portaVnc: c.portaVnc, versao: atual?.versao || 'manual' });
      atual = estado.atualizar(id, { online: false, conectado: false, ultimoContato: atual?.ultimoContato || Date.now() });
    }
    // Self ou PDV normal (o painel separa os dois para a TI).
    if (atual && atual.tipo !== tipo) estado.atualizar(id, { tipo });
  }
}
cadastrarCaixasDasEstacoes();
disposicao.avisos.on('mudou', (d) => {
  for (const ws of wssPainel.clients) if (ws.readyState === ws.OPEN) ws.send(JSON.stringify({ tipo: 'disposicao', disposicao: d }));
});
estacoes.on('mudou', () => {
  cadastrarCaixasDasEstacoes();
  for (const ws of wssPainel.clients) if (ws.readyState === ws.OPEN) enviarInicial(ws);
});

wssPainel.on('connection', (ws, req, sessao) => {
  ws.sessao = sessao;
  ws.token = lerCookie(req, 'sessao');
  ws.ip = ipDe(req);
  enviarInicial(ws);

  ws.on('message', (bruto) => {
    let msg;
    try {
      msg = JSON.parse(bruto);
    } catch {
      return;
    }
    if (!msg || typeof msg !== 'object' || typeof msg.id !== 'string') return;
    // A sessão pode ter acabado (expirou, usuário desativado) com a conexão ainda aberta.
    if (!sessoes.has(ws.token) || sessao.expira < Date.now() || !usuarios.podeEntrar(sessao.login)) {
      return ws.close(4003, 'Sessão encerrada');
    }
    const caixa = estado.obter(msg.id);
    if (!caixa || !podeVer(ws.acesso, caixa)) return;
    if (sessao.verComo) {
      // Só olhar: nada chega ao caixa. Ler/zerar balança responde com o aviso no próprio botão.
      if (msg.tipo === 'ler_balanca' || msg.tipo === 'zerar_balanca') {
        const em = Date.now();
        const texto = 'Em "Ver como" só dá para olhar: a balança não foi lida';
        ws.send(JSON.stringify({ tipo: 'caixa', caixa: { ...caixa, leituraBalanca: { pedido: em, em, estado: 'erro', zerar: msg.tipo === 'zerar_balanca', texto } } }));
      }
      return;
    }
    if (msg.tipo === 'atender') {
      if (caixa.alerta) eventos.registrar('atender', { usuario: sessao.login, ip: ws.ip, caixa: msg.id, alerta: caixa.alerta.tipo, detalhe: caixa.alerta.rotulo });
      estado.atenderAlerta(msg.id, sessao.usuario);
      enviarAoAgente(msg.id, { tipo: 'comando', acao: 'atendimento_a_caminho', usuario: sessao.usuario });
    } else if (msg.tipo === 'resolver') {
      if (caixa.alerta) {
        const s = Math.round((Date.now() - caixa.alerta.desde) / 1000);
        eventos.registrar('liberar', { usuario: sessao.login, ip: ws.ip, caixa: msg.id, alerta: caixa.alerta.tipo, segundos: s, detalhe: `${caixa.alerta.rotulo} · aberto por ${s}s` });
      }
      estado.fecharAlerta(msg.id, `resolvido por ${sessao.usuario}`);
      enviarAoAgente(msg.id, { tipo: 'comando', acao: 'liberar', usuario: sessao.usuario });
    } else if (msg.tipo === 'ler_balanca') {
      // Ler e zerar: todos os perfis (zerar só depois de uma leitura fora do zero, com o self
      // livre; pedirLeituraBalanca confere e o Registro guarda quem pediu).
      pedirLeituraBalanca(msg.id, sessao, ws.ip);
    } else if (msg.tipo === 'zerar_balanca') {
      pedirLeituraBalanca(msg.id, sessao, ws.ip, true);
    }
  });
  ws.on('error', () => {});
});

// Mantém conexões vivas e derruba as mortas.
setInterval(() => {
  for (const wss of [wssAgente, wssPainel]) {
    for (const ws of wss.clients) {
      if (ws.vivo === false) {
        ws.terminate();
        continue;
      }
      ws.vivo = false;
      ws.ping();
    }
  }
}, 15000).unref();
for (const wss of [wssAgente, wssPainel]) {
  wss.on('connection', (ws) => {
    ws.vivo = true;
    ws.on('pong', () => (ws.vivo = true));
  });
}

// ---- Proxy VNC: WebSocket (noVNC no navegador) <-> TCP (servidor VNC do caixa)
// Miniaturas do painel: só imagem, sem teclado/mouse. Erros de miniatura são registrados
// no máximo uma vez por minuto por caixa, porque cada painel aberto reconecta sozinho.
const ultimoErroMiniatura = new Map();
const motivoTela = new Map(); // idCaixa -> { em, texto } (texto pensado para o fiscal)

function motivoParaFiscal(m) {
  if (/pede senha VNC/.test(m)) return 'A tela deste caixa pede senha e o servidor não tem a senha VNC. Avise a TI.';
  if (/Senha VNC recusada/.test(m)) return 'O caixa recusou a senha VNC do servidor. Avise a TI.';
  if (/ECONNREFUSED/.test(m)) return 'O caixa recusou a conexão de tela (VNC desligado?). Avise a TI.';
  if (/tempo esgotado|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH/.test(m)) return 'O caixa não respondeu. Ele pode estar desligado ou fora da rede.';
  return 'Não foi possível abrir a tela deste caixa.';
}

app.get('/api/telas/:id/motivo', exigirSessao, (req, res) => {
  const caixa = estado.obter(req.params.id);
  if (!caixa || !podeVer(req.acesso, caixa)) return res.status(404).json({});
  const m = motivoTela.get(req.params.id);
  res.json(m && Date.now() - m.em < 5 * 60000 ? { texto: m.texto } : {});
});

wssVnc.on('connection', (ws, req, sessao, caixa, miniatura) => {
  ws.sessao = sessao;
  ws.token = lerCookie(req, 'sessao');
  const destino = `${caixa.ip}:${caixa.portaVnc}`;
  const opcoes = { host: caixa.ip, porta: caixa.portaVnc, senha: config.senhaVnc, somenteVer: miniatura };
  if (miniatura) {
    ws.on('message', () => motivoTela.delete(caixa.id));
    ligarVnc(ws, opcoes, (m) => {
      motivoTela.set(caixa.id, { em: Date.now(), texto: motivoParaFiscal(m) });
      if (Date.now() - (ultimoErroMiniatura.get(caixa.id) || 0) < 60000) return;
      ultimoErroMiniatura.set(caixa.id, Date.now());
      aviso(`Miniatura VNC ${caixa.id} (${destino}): ${m}`);
    });
    return;
  }
  info(`Acesso remoto ao caixa ${caixa.id} (${destino}) por ${sessao.login} (${ipDe(req)})`);
  // "Abriu a tela" só entra no registro quando a tela do caixa começa a chegar ao navegador
  // (primeiro dado enviado). Se a conexão falhar antes, fica "Tentou abrir a tela (sem conexão)".
  let inicio = null;
  let motivoFalha = '';
  const enviarOriginal = ws.send.bind(ws);
  ws.send = (...args) => {
    if (inicio == null) {
      inicio = Date.now();
      eventos.registrar('tela', { usuario: sessao.login, ip: ipDe(req), caixa: caixa.id });
    }
    return enviarOriginal(...args);
  };
  ligarVnc(ws, opcoes, (m) => {
    motivoFalha = m;
    erro(`VNC ${destino}: ${m}`);
  });
  ws.on('close', () => {
    info(`Fim do acesso remoto ao caixa ${caixa.id} por ${sessao.login}`);
    if (inicio != null) {
      eventos.registrar('tela_fim', { usuario: sessao.login, ip: ipDe(req), caixa: caixa.id, detalhe: `${Math.round((Date.now() - inicio) / 1000)}s com a tela aberta` });
    } else {
      eventos.registrar('tela_falha', { usuario: sessao.login, ip: ipDe(req), caixa: caixa.id, detalhe: motivoFalha ? motivoParaFiscal(motivoFalha) : 'a conexão foi fechada antes de a tela abrir' });
    }
  });
});

ligarAdmin(app, { exigirSessao, exigirAdmin, encerrarSessoesDe, motivoTela, ipDe, enviarAoAgente });
ligarNovidades(app, { exigirSessao });
ligarDuvidas(app, { exigirSessao, exigirAdmin, ipDe });
ligarPerguntas(app, { exigirSessao, exigirAdmin, ipDe });
ligarAnexos(app, { exigirSessao, exigirAdmin, emUso: () => new Set([...anexosPerguntas(), ...anexosDuvidas()]) });
ligarGerente(app, { exigirSessao, encerrarSessoesDe, ipDe });
vozes.ligarVozes(app, {
  exigirSessao,
  exigirAdmin,
  ipDe,
  caixas: () => {
    const nomes = Object.fromEntries(estacoes.cadastro().lojas.map((l) => [l.codigo, l.nome]));
    return estado
      .lista()
      .filter((c) => c.tipo !== 'pdv' && c.versao !== 'manual')
      .map((c) => ({ id: c.id, loja: c.loja, pdv: c.pdv, ip: c.ip, nomeLoja: nomes[c.loja] || '', online: Boolean(c.online), versao: c.versao }))
      .sort((a, b) => a.loja - b.loja || a.pdv - b.pdv);
  },
});
redeCaixas.iniciar(() => estado.lista());

// Rota desconhecida da API: resposta curta, sem detalhes.
app.use('/api', (req, res) => res.status(404).json({ erro: 'Não encontrado' }));
// Qualquer erro (JSON malformado, corpo grande demais, falha interna): resposta genérica.
// Os detalhes vão só para o log do servidor, nunca para o navegador.
app.use((err, req, res, next) => {
  if (res.headersSent) return next(err);
  if (err.type === 'entity.too.large') return res.status(413).json({ erro: 'Pedido grande demais' });
  if (err.type === 'entity.parse.failed' || err instanceof SyntaxError) return res.status(400).json({ erro: 'Pedido inválido' });
  erro(`Erro em ${req.method} ${textoLimpo(req.path, 100)}: ${textoLimpo(err.stack || err.message, 500)}`);
  res.status(500).json({ erro: 'Erro interno. Tente de novo.' });
});

// Conexões lentas de propósito (slowloris) não seguram o servidor.
servidor.headersTimeout = 20_000;
servidor.requestTimeout = 30_000;
servidor.keepAliveTimeout = 5_000;

// Último recurso: um erro inesperado vai para o log em vez de derrubar o painel inteiro.
process.on('uncaughtException', (e) => erro(`Erro não tratado: ${textoLimpo(e.stack || e.message, 800)}`));
process.on('unhandledRejection', (e) => erro(`Promessa rejeitada: ${textoLimpo(e?.stack || e, 800)}`));

// Porta ocupada (ex.: outra instância ainda saindo): tenta de novo a cada 5 s em vez de ficar
// parado sem atender. Assim o serviço assume a porta assim que ela ficar livre.
servidor.on('error', (e) => {
  if (e.code !== 'EADDRINUSE') return erro(`Servidor HTTP: ${e.message}`);
  aviso(`Porta ${config.porta} ocupada; tentando de novo em 5 s`);
  setTimeout(() => servidor.listen(config.porta), 5000);
});

servidor.listen(config.porta, () => {
  info(`Painel em http://localhost:${config.porta}`);
  if (config.tokenAgente === 'troque-este-token') aviso('Usando token de agente padrão. Defina "tokenAgente" no config.json.');
  if (!usuarios.existeAlgum()) aviso('Nenhum usuário cadastrado. Crie um com: npm run usuario -- criar LOGIN admin');
});
