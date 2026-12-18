// Gerente no painel: vê os usuários Fiscal vinculados à loja dele e troca a senha deles.
// A própria senha ele troca por /api/minha-senha (pede a senha atual).
import * as usuarios from './usuarios.js';
import * as eventos from './eventos.js';
import { info } from './log.js';
import * as vendasDashboard from './vendas-dashboard.js';

/**
 * @param {import('express').Express} app
 * @param {{ exigirSessao: Function, encerrarSessoesDe: Function, ipDe: Function }} d
 */
export function ligarGerente(app, { exigirSessao, encerrarSessoesDe, ipDe }) {
  // A loja vem do cadastro atual (não da sessão), para valer na hora se a TI mudar.
  const exigirGerente = (req, res, next) => {
    // TI em "Ver como" gerente: usa a loja escolhida (as ações já são recusadas antes daqui).
    if (req.sessao.verComo?.perfil === 'gerente') {
      req.lojaGerente = req.sessao.verComo.loja;
      return next();
    }
    const eu = usuarios.listar().find((u) => u.login === req.sessao.login);
    if (eu?.perfil !== 'gerente' || !Number.isInteger(eu.loja)) {
      return res.status(403).json({ erro: 'Somente o Gerente da loja' });
    }
    req.lojaGerente = eu.loja;
    next();
  };
  const so = [exigirSessao, exigirGerente];
  const fiscaisDa = (loja) => usuarios.listar().filter((u) => u.perfil === 'supervisor' && u.loja === loja);

  app.get('/api/gerente/fiscais', so, (req, res) =>
    res.json(
      fiscaisDa(req.lojaGerente)
        .sort((a, b) => a.nome.localeCompare(b.nome))
        .map(({ login, nome, ativo, ultimoAcesso, trocarSenha }) => ({ login, nome, ativo, ultimoAcesso, trocarSenha })),
    ),
  );

  app.post('/api/gerente/fiscais/:login/senha', so, (req, res) => {
    const alvo = String(req.params.login).toLowerCase();
    // Usuário de outra loja, TI ou outro gerente: responde como se não existisse.
    if (!fiscaisDa(req.lojaGerente).some((u) => u.login === alvo)) {
      return res.status(404).json({ erro: 'Usuário não encontrado na sua loja' });
    }
    if (typeof req.body?.senha !== 'string') return res.status(400).json({ erro: 'Informe a senha' });
    try {
      usuarios.trocarSenha(alvo, req.body.senha);
    } catch (e) {
      return res.status(400).json({ erro: e.message });
    }
    // Quem estava logado com a senha antiga sai.
    encerrarSessoesDe(alvo);
    info(`Gerente ${req.sessao.login} trocou a senha de ${alvo}`);
    eventos.registrar('usuario', { usuario: req.sessao.login, ip: ipDe(req), detalhe: `trocou a senha de "${alvo}" (gerente da loja ${req.lojaGerente})` });
    res.json({ ok: true });
  });

  // Dashboard de vendas da loja do gerente (página /vendas): ranking dos caixas que mais e
  // menos venderam no período. Entram todos os caixas cadastrados da loja, mesmo sem venda.
  const PERIODOS = { hoje: 'Hoje', ontem: 'Ontem', '7d': 'Últimos 7 dias', '30d': 'Últimos 30 dias', mes: 'Este mês' };
  app.get('/api/gerente/vendas', so, (req, res) => {
    const periodo = Object.hasOwn(PERIODOS, req.query.periodo) ? req.query.periodo : 'hoje';
    const tipoPedido = ['self', 'pdv', 'todos'].includes(req.query.tipo) ? req.query.tipo : 'todos';
    const agora = new Date();
    const inicioHoje = new Date(agora.getFullYear(), agora.getMonth(), agora.getDate()).getTime();
    const dias = (n) => new Date(agora.getFullYear(), agora.getMonth(), agora.getDate() - n).getTime();
    let de = inicioHoje;
    let ate = agora.getTime();
    if (periodo === 'ontem') { de = dias(1); ate = inicioHoje - 1; }
    else if (periodo === '7d') de = dias(6);
    else if (periodo === '30d') de = dias(29);
    else if (periodo === 'mes') de = new Date(agora.getFullYear(), agora.getMonth(), 1).getTime();

    res.json(vendasDashboard.montar({ de, ate, loja: req.lojaGerente, tipo: tipoPedido, periodo, rotuloPeriodo: PERIODOS[periodo] }));
  });
}
