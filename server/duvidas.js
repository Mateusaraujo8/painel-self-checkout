// Dúvidas e sugestões: quem usa o painel escreve; a TI responde nas Configurações.
// Guardado em data/duvidas.json (deste servidor; não vai no pacote).
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { RAIZ } from './config.js';
import { info } from './log.js';
import * as eventos from './eventos.js';
import * as perguntas from './perguntas.js';
import * as assistente from './assistente.js';
import { versoesPara } from './novidades.js';
import * as anexos from './anexos.js';

const ARQUIVO = path.join(RAIZ, 'data', 'duvidas.json');
const TIPOS = { duvida: 'Dúvida', sugestao: 'Sugestão' };
const STATUS = ['aberta', 'respondida', 'resolvida'];
const MAX_TEXTO = 1500;
const MAX_POR_DIA = 20; // por usuário: evita encher o arquivo por engano
const MAX_GUARDADAS = 5000;

// Caracteres de controle (menos a quebra de linha) e os separadores de linha 2028/2029 viram espaço.
const SEPARADORES = String.fromCharCode(0x2028, 0x2029);
const CONTROLE = new RegExp(`[\\x00-\\x09\\x0b-\\x1f\\x7f-\\x9f${SEPARADORES}]`, 'g');
const textoLimpo = (v, max) =>
  String(v ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(CONTROLE, ' ')
    .trim()
    .slice(0, max);

// Fica em memória e só relê o arquivo quando ele muda (ou some) por fora do painel.
let lista = null;
let chave = '';
function ler() {
  let atual = 'sem-arquivo';
  try {
    const st = fs.statSync(ARQUIVO);
    atual = `${st.mtimeMs}:${st.size}`;
  } catch {}
  if (lista && atual === chave) return lista;
  try {
    const d = JSON.parse(fs.readFileSync(ARQUIVO, 'utf8').replace(/^﻿/, ''));
    lista = Array.isArray(d) ? d : [];
  } catch {
    lista = [];
  }
  chave = atual;
  return lista;
}
function gravar() {
  fs.mkdirSync(path.dirname(ARQUIVO), { recursive: true });
  const tmp = ARQUIVO + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(lista.slice(-MAX_GUARDADAS), null, 2));
  fs.renameSync(tmp, ARQUIVO);
}

const comAnexos = (respostas) => respostas.map((r) => (r.anexos?.length ? { ...r, anexos: anexos.detalhes(r.anexos) } : r));

/** Fotos e vídeos usados nas respostas (para a faxina dos anexos). */
export const idsAnexos = () => new Set(ler().flatMap((d) => d.respostas.flatMap((r) => r.anexos || [])));

/** O que o autor vê da própria mensagem (sem IP). */
const doAutor = (d) => ({
  id: d.id,
  tipo: d.tipo,
  texto: d.texto,
  em: d.em,
  status: d.status,
  respostas: comAnexos(d.respostas),
  ia: d.ia || null,
  pediuTi: Boolean(d.pediuTi),
  novaResposta: d.respostas.length > 0 && (d.lidaEm || 0) < d.respostas[d.respostas.length - 1].em,
});

export function ligarDuvidas(app, { exigirSessao, exigirAdmin, ipDe }) {
  // ---- quem usa o painel
  app.get('/api/duvidas', exigirSessao, (req, res) => {
    const minhas = ler().filter((d) => d.login === req.sessao.login).sort((a, b) => b.em - a.em);
    res.json({ itens: minhas.slice(0, 50).map(doAutor) });
  });

  app.post('/api/duvidas', exigirSessao, async (req, res) => {
    const tipo = req.body?.tipo;
    const texto = textoLimpo(req.body?.texto, MAX_TEXTO);
    if (!TIPOS[tipo]) return res.status(400).json({ erro: 'Escolha se é dúvida ou sugestão' });
    if (texto.length < 5) return res.status(400).json({ erro: 'Escreva a sua mensagem (pelo menos algumas palavras)' });
    const s = req.sessao;
    const desde = Date.now() - 864e5;
    if (ler().filter((d) => d.login === s.login && d.em > desde).length >= MAX_POR_DIA) {
      return res.status(429).json({ erro: 'Muitas mensagens hoje. Fale direto com a TI.' });
    }
    const d = {
      id: crypto.randomBytes(6).toString('hex'),
      tipo,
      texto,
      login: s.login,
      nome: s.usuario,
      perfil: s.perfil,
      loja: req.acesso.loja ?? s.loja ?? null,
      estacao: req.acesso.estacao || null,
      pagina: ['painel', 'vendas', 'admin'].includes(req.body?.pagina) ? req.body.pagina : 'painel',
      ip: ipDe(req),
      em: Date.now(),
      status: 'aberta',
      respostas: [],
      lidaEm: Date.now(),
    };
    ler().push(d);
    gravar();
    info(`${TIPOS[tipo]} de ${s.login} (${d.ip}): ${texto.slice(0, 80)}`);
    eventos.registrar('duvida', { usuario: s.login, ip: d.ip, detalhe: `${TIPOS[tipo]}: ${texto.slice(0, 120)}` });
    // Assistente com IA (desligado por padrão): responde na hora o que estiver no material.
    if (tipo === 'duvida' && assistente.ligado()) {
      const r = await assistente.responder({
        texto,
        perfil: s.perfil,
        loja: d.loja,
        perguntas: perguntas.doPerfil(s.perfil),
        novidades: versoesPara(s.perfil),
      });
      if (r?.sabe) {
        d.respostas.push({ texto: r.resposta, por: 'Assistente', ia: true, em: Date.now() });
        d.status = 'respondida';
        d.ia = 'respondeu';
      } else if (r) d.ia = 'encaminhou';
      d.lidaEm = Date.now();
      gravar();
    }
    res.json({ ok: true, item: doAutor(d) });
  });

  // A resposta do assistente não resolveu: volta a esperar a TI.
  app.post('/api/duvidas/:id/falar-com-ti', exigirSessao, (req, res) => {
    const d = ler().find((x) => x.id === req.params.id && x.login === req.sessao.login);
    if (!d) return res.status(404).json({ erro: 'Mensagem não encontrada' });
    d.status = 'aberta';
    d.pediuTi = true;
    gravar();
    res.json({ ok: true, item: doAutor(d) });
  });

  // O autor abriu a janela: as respostas deixam de contar como novas.
  app.post('/api/duvidas/lidas', exigirSessao, (req, res) => {
    let mudou = false;
    for (const d of ler()) {
      if (d.login === req.sessao.login && doAutor(d).novaResposta) {
        d.lidaEm = Date.now();
        mudou = true;
      }
    }
    if (mudou) gravar();
    res.json({ ok: true });
  });

  // ---- TI (Configurações)
  app.get('/api/admin/duvidas', exigirSessao, exigirAdmin, (req, res) => {
    const itens = [...ler()].sort((a, b) => b.em - a.em).map((d) => ({ ...d, respostas: comAnexos(d.respostas) }));
    res.json({ itens, tipos: TIPOS, assistente: assistente.situacao() });
  });

  app.post('/api/admin/duvidas/:id/responder', exigirSessao, exigirAdmin, (req, res) => {
    const d = ler().find((x) => x.id === req.params.id);
    if (!d) return res.status(404).json({ erro: 'Mensagem não encontrada' });
    const texto = textoLimpo(req.body?.texto, MAX_TEXTO);
    const resolver = req.body?.resolver === true;
    if (!texto && !resolver) return res.status(400).json({ erro: 'Escreva a resposta' });
    const ids = anexos.validos(req.body?.anexos);
    if (texto) {
      d.respostas.push({ texto, por: req.sessao.usuario, login: req.sessao.login, em: Date.now(), ...(ids.length ? { anexos: ids } : {}) });
      d.status = 'respondida';
    }
    if (resolver) d.status = 'resolvida';
    let faq = null;
    if (req.body?.faq && typeof req.body.faq === 'object') {
      try {
        faq = perguntas.criar({ ...req.body.faq, anexos: ids, origem: d.id }, req.sessao.login);
        d.faq = faq.id;
      } catch (e) {
        return res.status(400).json({ erro: `Pergunta frequente: ${e.message}` });
      }
    }
    gravar();
    eventos.registrar('duvida_resposta', {
      usuario: req.sessao.login,
      ip: ipDe(req),
      detalhe: `${texto ? 'respondeu' : 'marcou como resolvida'} a ${TIPOS[d.tipo].toLowerCase()} de ${d.login}`,
    });
    res.json({ ok: true, item: d });
  });

  app.post('/api/admin/duvidas/:id/status', exigirSessao, exigirAdmin, (req, res) => {
    const d = ler().find((x) => x.id === req.params.id);
    if (!d) return res.status(404).json({ erro: 'Mensagem não encontrada' });
    if (!STATUS.includes(req.body?.status)) return res.status(400).json({ erro: 'Situação inválida' });
    d.status = req.body.status;
    gravar();
    res.json({ ok: true, item: d });
  });
}

/** Quantas mensagens esperam a TI (para o número no menu das Configurações). */
export const abertas = () => ler().filter((d) => d.status === 'aberta').length;
