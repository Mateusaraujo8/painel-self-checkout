// API da tela de administração (/admin). Tudo aqui exige perfil admin.
import fs from 'node:fs';
import path from 'node:path';
import { RAIZ, config } from './config.js';
import { info } from './log.js';
import * as usuarios from './usuarios.js';
import * as eventos from './eventos.js';
import * as indicadores from './indicadores.js';
import * as vendasDashboard from './vendas-dashboard.js';
import { estado, idCaixa } from './estado.js';
import { estacoes } from './estacoes.js';
import * as zeroAuto from './zero-auto.js';
import * as atualizacao from './atualizacao.js';
import * as vozes from './vozes.js';
import * as redeCaixas from './rede-caixas.js';
import * as instalarAgente from './instalar-agente.js';

// Versão do painel (package.json; o deploy\gerar-pacote.ps1 aumenta a cada pacote).
let VERSAO_PAINEL = null;
try {
  VERSAO_PAINEL = JSON.parse(fs.readFileSync(path.join(RAIZ, 'package.json'), 'utf8').replace(/^﻿/, '')).version || null;
} catch {}

// Versões de cada agente, lidas dos arquivos que vão no pacote (relidas quando o arquivo muda,
// sem reiniciar o painel): VERSAO (a mais nova) e MINIMO_PDV (a última que mudou algo para o
// PDV normal; sem ela, vale a VERSAO).
function versoesAtuais() {
  const a = atualizacao.arquivos();
  return { python: a['agente.py']?.versao || null, perl: a['agente.pl']?.versao || null };
}
function minimosPdv() {
  const a = atualizacao.arquivos();
  return {
    python: a['agente.py']?.minimoPdv || a['agente.py']?.versao || null,
    perl: a['agente.pl']?.minimoPdv || a['agente.pl']?.versao || null,
  };
}

function comparar(a, b) {
  const pa = String(a).replace(/-.*$/, '').split('.').map(Number);
  const pb = String(b).replace(/-.*$/, '').split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d) return Math.sign(d);
  }
  return 0;
}

/**
 * Caixa vendendo sem conseguir autorizar a NFC-e.
 *  - "travado": houve erro de envio à SEFAZ depois da última nota autorizada e já há venda
 *    sem nota há 2 min. Já aconteceu numa loja: depois de um "Connection reset" o AcruxPDV para
 *    de transmitir e as vendas seguintes saem sem número. Aviso rápido, para agir logo.
 *  - sem erro registrado: 3+ notas paradas há 5 min (rascunho isolado é venda abandonada).
 * A mesma regra roda no painel (painel.js, notasPendentes).
 */
export function problemaFiscal(c, agora = Date.now()) {
  const f = c.online ? c.fiscal : null;
  if (!f || !f.pendentes || !f.pendenteDesde) return null;
  const travado = f.errosEnvio > 0 && agora - f.pendenteDesde >= 2 * 60000;
  const parado = f.pendentes >= 3 && agora - f.pendenteDesde >= 5 * 60000;
  if (!travado && !parado) return null;
  return { pendentes: f.pendentes, desde: f.pendenteDesde, erros: f.errosEnvio || 0, ultimoErro: f.ultimoErro || null, travado };
}

// Versão que o caixa precisa ter: self, a mais nova; PDV normal, a mínima do PDV (uma versão
// que só mexe na balança/self não deixa os PDVs normais "desatualizados").
function atualDoTipo(versao, tipo) {
  const tabela = tipo === 'pdv' ? minimosPdv() : versoesAtuais();
  return /-perl$/.test(versao) ? tabela.perl : tabela.python;
}

/**
 * @param {import('express').Express} app
 * @param {{ exigirSessao: Function, exigirAdmin: Function, encerrarSessoesDe: Function, motivoTela: Map, ipDe: Function }} d
 */
export function ligarAdmin(app, { exigirSessao, exigirAdmin, encerrarSessoesDe, motivoTela, ipDe, enviarAoAgente }) {
  const so = [exigirSessao, exigirAdmin];
  // Login na URL só no formato de login (nada de "../", espaços ou "__proto__").
  app.param('login', (req, res, next, valor) =>
    /^[a-z0-9][a-z0-9._-]{0,39}$/i.test(valor) && !/^(__proto__|constructor|prototype)$/i.test(valor)
      ? next()
      : res.status(400).json({ erro: 'Login inválido' }),
  );
  const quem = (req) => ({ usuario: req.sessao.login, ip: ipDe(req) });

  app.get('/api/admin/resumo', so, (req, res) => {
    res.json({
      servidor: req.headers.host,
      // "teste" ou "producao" (config.json); sem a chave, o menu mostra só o endereço.
      ambiente: ['teste', 'producao'].includes(config.ambiente) ? config.ambiente : null,
      porta: config.porta,
      versao: VERSAO_PAINEL,
      versoesAgente: versoesAtuais(),
      eu: { login: req.sessao.login, nome: req.sessao.usuario },
    });
  });

  // ------------------------------------------------------------ saúde dos agentes
  app.get('/api/admin/saude', so, (req, res) => {
    const cad = estacoes.cadastro();
    const nomesLojas = Object.fromEntries(cad.lojas.map((l) => [l.codigo, l.nome]));
    const estacoesDoIp = new Map();
    for (const e of cad.estacoes) for (const ip of e.caixas) estacoesDoIp.set(ip, [...(estacoesDoIp.get(ip) || []), e.nome]);
    const cadastrados = new Set(cad.caixas.map((c) => c.ip));
    const agora = Date.now();
    const caixas = estado.lista().map((c) => {
      const manual = c.versao === 'manual';
      const atual = manual ? null : atualDoTipo(c.versao, c.tipo);
      const tela = motivoTela.get(c.id);
      let situacao;
      // PDV normal (com operador) não tem agente: não é problema, é o esperado.
      if (manual && c.tipo === 'pdv') situacao = 'pdv';
      else if (manual) situacao = 'nunca';
      else if (!c.online) situacao = 'sem_contato';
      else if (atual && comparar(c.versao, atual) < 0) situacao = 'desatualizado';
      else situacao = 'ok';
      return {
        id: c.id,
        loja: c.loja,
        pdv: c.pdv,
        nomeLoja: nomesLojas[c.loja] || '',
        ip: c.ip,
        versao: manual ? null : c.versao,
        versaoAtual: atual,
        online: Boolean(c.online),
        ultimoContato: manual ? null : c.ultimoContato,
        situacao,
        telaErro: tela && agora - tela.em < 5 * 60000 ? tela.texto : null,
        fiscal: problemaFiscal(c, agora),
        cadastrado: cadastrados.has(c.ip),
        tipo: c.tipo === 'pdv' ? 'pdv' : 'self',
        estacoes: estacoesDoIp.get(c.ip) || [],
        alerta: c.alerta ? c.alerta.rotulo : null,
        // Atualização pelo painel (agente 1.29+): pedido em andamento/último e se dá para pedir.
        atualizacao: atualizacao.situacao(c.id),
        semAtualizar: situacao === 'desatualizado' ? atualizacao.motivoParaNao(c) : null,
        // Sem contato mas com a porta SSH aberta: caixa ligado e agente parado ou apagado (formatado).
        // PDV normal sem agente também: ligado na rede = dá para instalar o agente.
        rede: situacao === 'sem_contato' || situacao === 'nunca' || situacao === 'pdv' ? redeCaixas.situacao(c.ip) : null,
        // "Instalar agente" pelo painel (ver instalar-agente.js): pedido em andamento ou último resultado.
        instalacao: instalarAgente.situacao(c.ip, manual ? 0 : c.ultimoContato),
        // Vozes do self (agente 1.30+): ok, restaurando, erro...
        vozes: c.tipo === 'pdv' ? null : vozes.situacao(c.id),
      };
    });
    const inst = instalarAgente.disponivel();
    res.json({ agora, caixas, instalador: { ok: inst.ok, motivo: inst.motivo || null, versao: instalarAgente.versaoPacote() } });
  });

  // Instalar o agente pelo painel (agente parado ou que não sobe). Pede a senha do próprio
  // usuário de novo: sessão esquecida aberta não instala nada. 5 erros = 15 min bloqueado.
  const errosSenhaInstalar = new Map(); // login -> { n, ate }
  app.post('/api/admin/instalar-agente', so, (req, res) => {
    const inst = instalarAgente.disponivel();
    if (!inst.ok) return res.status(409).json({ erro: inst.motivo });
    const login = req.sessao.login;
    const bloqueio = errosSenhaInstalar.get(login);
    if (bloqueio?.ate > Date.now()) return res.status(429).json({ erro: 'Muitas senhas erradas. Tente de novo em alguns minutos.' });
    if (!usuarios.autenticar(login, typeof req.body?.senhaPainel === 'string' ? req.body.senhaPainel : '')) {
      const n = (bloqueio?.n || 0) + 1;
      errosSenhaInstalar.set(login, { n: n >= 5 ? 0 : n, ate: n >= 5 ? Date.now() + 15 * 60_000 : 0 });
      eventos.registrar('instalar_agente', { ...quem(req), detalhe: 'Senha do painel errada ao pedir instalação do agente' });
      return res.status(403).json({ erro: 'Senha do painel incorreta.' });
    }
    errosSenhaInstalar.delete(login);
    const ids = Array.isArray(req.body?.ids) ? req.body.ids.filter((x) => typeof x === 'string' && /^\d{1,4}-\d{1,3}$/.test(x)).slice(0, 200) : [];
    if (!ids.length) return res.status(400).json({ erro: 'Nenhum caixa informado' });
    const caixas = [];
    const vistos = new Set();
    for (const id of ids) {
      const c = estado.obter(id);
      if (!c || !/^\d{1,3}(\.\d{1,3}){3}$/.test(c.ip || '') || vistos.has(c.ip)) continue;
      // Agente funcionando: aqui não (para isso existe o "Atualizar").
      if (c.online && c.versao !== 'manual') continue;
      vistos.add(c.ip);
      caixas.push({ id: c.id, loja: c.loja, pdv: c.pdv, ip: c.ip });
    }
    if (!caixas.length) return res.status(400).json({ erro: 'Nenhum desses caixas precisa de instalação (o agente já está conectado)' });
    const n = instalarAgente.pedir(caixas, { login });
    info(`Instalar agente pedido por ${login} (${ipDe(req)}): ${n} caixa(s)`);
    res.json({ ok: true, pedidos: n });
  });

  // Atualizar o agente de um ou vários caixas pelo painel (ver atualizacao.js).
  app.post('/api/admin/atualizar-agentes', so, (req, res) => {
    const ids = Array.isArray(req.body?.ids) ? req.body.ids.filter((x) => typeof x === 'string' && /^\d{1,4}-\d{1,3}$/.test(x)).slice(0, 500) : [];
    if (!ids.length) return res.status(400).json({ erro: 'Nenhum caixa informado' });
    const resultado = ids.map((id) => {
      const caixa = estado.obter(id);
      const motivo = atualizacao.pedir(caixa, req.sessao.login, enviarAoAgente);
      return { id, ok: !motivo, motivo };
    });
    info(`Atualização de agente pedida por ${req.sessao.login} (${ipDe(req)}): ${resultado.filter((r) => r.ok).length} de ${ids.length} caixa(s)`);
    res.json({ resultado });
  });

  // ------------------------------------------------------------ lojas, caixas e estações
  app.get('/api/admin/cadastro', so, (req, res) => res.json(estacoes.cadastro()));

  app.put('/api/admin/cadastro', so, (req, res) => {
    const antes = estacoes.cadastro();
    let depois;
    try {
      depois = estacoes.salvar(req.body || {}, String(req.body?.versao || ''));
    } catch (e) {
      return res.status(e.conflito ? 409 : 400).json({ erro: e.message });
    }
    // Caixas que saíram do cadastro: some do painel se o agente estiver desligado;
    // com agente ligado ele continua aparecendo (e o aviso explica como desinstalar).
    const ficaram = new Set(depois.caixas.map((c) => c.ip));
    const comAgente = [];
    for (const c of antes.caixas) {
      if (ficaram.has(c.ip)) continue;
      const id = idCaixa(c.loja, c.pdv);
      const vivo = estado.obter(id);
      if (vivo?.online) comAgente.push({ id, ip: c.ip });
      else if (vivo) estado.remover(id);
    }
    const resumo = String(req.body?.resumo || '').slice(0, 500) || 'cadastro salvo';
    info(`Cadastro (estacoes.json) alterado por ${req.sessao.login}: ${resumo}`);
    eventos.registrar('cadastro', { ...quem(req), detalhe: resumo });
    res.json({ cadastro: depois, comAgente });
  });

  // ------------------------------------------------------------ zero automático da balança
  app.get('/api/admin/zero-auto', so, (req, res) => res.json({ ...zeroAuto.obter(), padrao: zeroAuto.PADRAO, limites: zeroAuto.LIMITES }));

  app.put('/api/admin/zero-auto', so, (req, res) => {
    const antes = zeroAuto.obter();
    let depois;
    try {
      depois = zeroAuto.salvar(req.body || {});
    } catch (e) {
      return res.status(400).json({ erro: e.message });
    }
    const txt = (z) => `${z.ligado ? 'ligado' : 'desligado'}, ${z.minG} a ${z.maxG} g, livre há ${z.segundosLivre} s`;
    const detalhe = `Zero automático da balança: ${txt(antes)} → ${txt(depois)}`;
    info(`${detalhe} (por ${req.sessao.login})`);
    eventos.registrar('zero_auto_config', { ...quem(req), detalhe });
    res.json(depois);
  });

  // ------------------------------------------------------------ usuários
  const admins = () => usuarios.listar().filter((u) => u.perfil === 'admin' && u.ativo);
  const falha = (res, e, codigo = 400) => res.status(codigo).json({ erro: e.message || String(e) });

  app.get('/api/admin/usuarios', so, (req, res) => res.json(usuarios.listar().sort((a, b) => a.login.localeCompare(b.login))));

  app.post('/api/admin/usuarios', so, (req, res) => {
    const { login, nome, perfil, loja } = req.body || {};
    if ([login, perfil].some((v) => typeof v !== 'string') || (nome != null && typeof nome !== 'string') || (loja != null && !Number.isInteger(loja))) {
      return falha(res, new Error('Informe login e perfil'));
    }
    let senha;
    try {
      // A senha é gerada no servidor e volta só nesta resposta: não fica em log nem no Registro.
      senha = usuarios.criar(login, { nome: String(nome || '').trim() || undefined, perfil, loja });
    } catch (e) {
      return falha(res, e);
    }
    eventos.registrar('usuario', { ...quem(req), detalhe: `criou "${String(login).toLowerCase()}" (${perfil}${loja != null ? ` da loja ${loja}` : ''}), com senha provisória` });
    res.setHeader('Cache-Control', 'no-store');
    res.json({ ok: true, login: String(login).trim().toLowerCase(), senha });
  });

  app.patch('/api/admin/usuarios/:login', so, (req, res) => {
    const alvo = req.params.login.toLowerCase();
    const atual = usuarios.listar().find((u) => u.login === alvo);
    if (!atual) return falha(res, new Error('Usuário não existe'), 404);
    const { nome, perfil, loja, ativo } = req.body || {};
    // Tipos exatos: "false" (texto) não pode virar "ativo".
    if ((nome !== undefined && typeof nome !== 'string') || (perfil !== undefined && typeof perfil !== 'string') || (loja != null && !Number.isInteger(loja)) || (ativo !== undefined && typeof ativo !== 'boolean')) {
      return falha(res, new Error('Dados inválidos'));
    }
    const perdeAdmin = atual.perfil === 'admin' && atual.ativo && ((perfil && perfil !== 'admin') || ativo === false);
    if (perdeAdmin && admins().length <= 1) return falha(res, new Error('Este é o único usuário TI / Administrador ativo. Crie outro antes.'));
    if (alvo === req.sessao.login && (ativo === false || (perfil && perfil !== 'admin'))) {
      return falha(res, new Error('Você não pode desativar nem rebaixar a sua própria conta.'));
    }
    try {
      usuarios.atualizar(alvo, { nome, perfil, loja, ativo });
    } catch (e) {
      return falha(res, e);
    }
    const depois = usuarios.listar().find((u) => u.login === alvo);
    const mudouLoja = depois.loja !== atual.loja;
    const mudancas = [
      nome !== undefined && nome !== atual.nome && `nome "${nome}"`,
      perfil && perfil !== atual.perfil && `perfil ${perfil}`,
      mudouLoja && (depois.loja != null ? `loja ${depois.loja}` : 'sem loja'),
      ativo !== undefined && ativo !== atual.ativo && (ativo ? 'reativou' : 'desativou'),
    ].filter(Boolean);
    // Desativado, com perfil ou loja mudados: as sessões abertas caem (entra de novo com o acesso certo).
    if (ativo === false || (perfil && perfil !== atual.perfil) || (mudouLoja && depois.perfil === 'gerente')) encerrarSessoesDe(alvo);
    if (mudancas.length) eventos.registrar('usuario', { ...quem(req), detalhe: `${alvo}: ${mudancas.join(', ')}` });
    res.json({ ok: true });
  });

  app.post('/api/admin/usuarios/:login/senha', so, (req, res) => {
    const alvo = req.params.login.toLowerCase();
    if (typeof req.body?.senha !== 'string') return falha(res, new Error('Informe a senha'));
    try {
      usuarios.trocarSenha(alvo, req.body.senha);
    } catch (e) {
      return falha(res, e);
    }
    // Senha trocada: quem estava logado com a senha antiga sai (menos a própria sessão de quem trocou).
    encerrarSessoesDe(alvo, alvo === req.sessao.login ? req.tokenSessao : null);
    eventos.registrar('usuario', { ...quem(req), detalhe: `trocou a senha de "${alvo}"` });
    res.json({ ok: true });
  });

  app.delete('/api/admin/usuarios/:login', so, (req, res) => {
    const alvo = req.params.login.toLowerCase();
    const atual = usuarios.listar().find((u) => u.login === alvo);
    if (!atual) return falha(res, new Error('Usuário não existe'), 404);
    if (alvo === req.sessao.login) return falha(res, new Error('Você não pode remover a sua própria conta.'));
    if (atual.perfil === 'admin' && atual.ativo && admins().length <= 1) {
      return falha(res, new Error('Este é o único usuário TI / Administrador ativo. Crie outro antes.'));
    }
    try {
      usuarios.remover(alvo);
    } catch (e) {
      return falha(res, e);
    }
    encerrarSessoesDe(alvo);
    eventos.registrar('usuario', { ...quem(req), detalhe: `removeu "${alvo}"` });
    res.json({ ok: true });
  });

  // ------------------------------------------------------------ registro de ações
  app.get('/api/admin/eventos', so, (req, res) => {
    // Filtros só no formato esperado; qualquer outra coisa é ignorada (não vira busca).
    const q = req.query;
    const s = (v) => (typeof v === 'string' ? v : '');
    const tipo = Object.hasOwn(eventos.TIPOS_EVENTO, s(q.tipo)) ? s(q.tipo) : undefined;
    const usuario = /^[a-z0-9._-]{1,40}$/.test(s(q.usuario)) ? s(q.usuario) : undefined;
    const loja = /^\d{1,4}$/.test(s(q.loja)) ? s(q.loja) : undefined;
    const caixa = /^\d{1,4}-\d{1,3}$/.test(s(q.caixa)) ? s(q.caixa) : undefined;
    const numeroOu = (v) => (/^\d{1,15}$/.test(s(v)) ? Number(v) : undefined);
    const de = numeroOu(q.de);
    const ate = numeroOu(q.ate);
    // Resumo (cartões do topo): quantas ações de cada tipo no período inteiro, com os mesmos
    // filtros menos o tipo. Só quando pedido (a 1ª página), não no "Carregar mais antigos".
    let resumo;
    if (q.resumo === '1') {
      resumo = {};
      for (const ev of eventos.consultar({ de, ate, usuario, loja, caixa, semLimite: true })) resumo[ev.tipo] = (resumo[ev.tipo] || 0) + 1;
    }
    res.json({
      tipos: eventos.TIPOS_EVENTO,
      eventos: eventos.consultar({ de, ate, tipo, usuario, loja, caixa, limite: numeroOu(q.limite) }),
      ...(resumo ? { resumo } : {}),
    });
  });
  // ------------------------------------------------------------ indicadores (dashboard)
  app.get('/api/admin/indicadores', so, (req, res) => {
    const s = (v) => (typeof v === 'string' ? v : '');
    const num = (v) => (/^\d{1,15}$/.test(s(v)) ? Number(v) : undefined);
    const ate = num(req.query.ate) ?? Date.now();
    const de = num(req.query.de) ?? ate - 864e5;
    if (de > ate || ate - de > 400 * 864e5) return res.status(400).json({ erro: 'Período inválido (máximo de 400 dias)' });
    const loja = /^\d{1,4}$/.test(s(req.query.loja)) ? Number(req.query.loja) : undefined;
    const tipo = ['pdv', 'todos'].includes(s(req.query.tipo)) ? s(req.query.tipo) : 'self';
    res.json(indicadores.calcular({ de, ate, loja, tipo }));
  });

  // Vendas (o mesmo dashboard do Gerente): uma loja ou, sem loja, a rede toda.
  app.get('/api/admin/vendas', so, (req, res) => {
    const s = (v) => (typeof v === 'string' ? v : '');
    const num = (v) => (/^\d{1,15}$/.test(s(v)) ? Number(v) : undefined);
    const ate = num(req.query.ate) ?? Date.now();
    const de = num(req.query.de) ?? ate - 864e5;
    if (de > ate || ate - de > 400 * 864e5) return res.status(400).json({ erro: 'Período inválido (máximo de 400 dias)' });
    const loja = /^\d{1,4}$/.test(s(req.query.loja)) ? Number(req.query.loja) : null;
    const tipo = ['self', 'pdv'].includes(s(req.query.tipo)) ? s(req.query.tipo) : 'todos';
    res.json(vendasDashboard.montar({ de, ate, loja, tipo, periodo: s(req.query.periodo).slice(0, 10) }));
  });

  app.get('/api/admin/eventos/usuarios', so, (req, res) => {
    const nomes = new Set([...usuarios.listar().map((u) => u.login), ...eventos.usuariosNoRegistro()]);
    res.json([...nomes].sort());
  });
}
