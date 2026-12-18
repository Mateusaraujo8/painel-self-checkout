// Perguntas frequentes: respostas aprovadas pela TI (em geral guardadas a partir de uma
// dúvida respondida). Aparecem para quem está escrevendo uma dúvida parecida e, se o
// assistente com IA for ligado, entram no que ele sabe. Arquivo deste servidor:
// data/perguntas-frequentes.json (o gerar-pacote.ps1 não leva).
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { RAIZ } from './config.js';
import * as eventos from './eventos.js';
import { PERFIS } from './usuarios.js';
import * as anexos from './anexos.js';

const ARQUIVO = path.join(RAIZ, 'data', 'perguntas-frequentes.json');
const MAX_PERGUNTA = 300;
const MAX_RESPOSTA = 3000;

// Caracteres de controle (menos a quebra de linha) e os separadores de linha 2028/2029 viram espaço.
const CONTROLE = new RegExp(`[\\x00-\\x09\\x0b-\\x1f\\x7f-\\x9f${String.fromCharCode(0x2028, 0x2029)}]`, 'g');
const limpo = (v, max) => String(v ?? '').replace(/\r\n?/g, '\n').replace(CONTROLE, ' ').trim().slice(0, max);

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
    const d = JSON.parse(fs.readFileSync(ARQUIVO, 'utf8').trim() || '[]');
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
  fs.writeFileSync(tmp, JSON.stringify(lista, null, 2));
  fs.renameSync(tmp, ARQUIVO);
}

const perfisValidos = (p) => (Array.isArray(p) ? [...new Set(p.filter((x) => PERFIS.includes(x)))] : []);
/** Vazio = vale para todos os perfis. */
const valePara = (q, perfil) => !q.perfis?.length || perfil === 'admin' || q.perfis.includes(perfil);

// ---------------------------------------------------------------- busca por palavras
// Sem acentos, minúsculas, só letras e números. "Balança" e "balanca" viram a mesma palavra.
const normal = (t) =>
  String(t || '')
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
const VAZIAS = new Set(
  'a o e de da do das dos em no na nos nas um uma uns umas que se por para pra com sem como qual quais quando onde porque por que eu meu minha voce ele ela isso esse essa este esta aqui ali la mais menos muito pouco ja nao sim ao aos as os ou mas tem ter tenho faz fazer fica ficou quero preciso painel caixa caixas'.split(
    ' ',
  ),
);
const palavras = (t) => [...new Set(normal(t).split(' ').filter((p) => p.length >= 3 && !VAZIAS.has(p)))];
// Raiz curta: "zerar", "zerou" e "zerada" se encontram.
const raiz = (p) => p.slice(0, Math.max(4, Math.min(6, p.length - 1)));

/** As perguntas mais parecidas com o texto (até `limite`), para o perfil. */
export function buscar(texto, perfil, limite = 3) {
  const busca = palavras(texto);
  if (!busca.length) return [];
  const resultado = [];
  for (const q of ler()) {
    if (!valePara(q, perfil)) continue;
    const naPergunta = new Set(palavras(q.pergunta).map(raiz));
    const naResposta = new Set(palavras(q.resposta).map(raiz));
    let pontos = 0;
    for (const p of busca) {
      const r = raiz(p);
      if (naPergunta.has(r)) pontos += 2;
      else if (naResposta.has(r)) pontos += 1;
    }
    const nota = pontos / (2 * busca.length);
    if (nota >= 0.34) resultado.push({ q, nota });
  }
  return resultado
    .sort((a, b) => b.nota - a.nota || (b.q.usos || 0) - (a.q.usos || 0))
    .slice(0, limite)
    .map(({ q }) => publica(q));
}

const publica = (q) => ({ id: q.id, pergunta: q.pergunta, resposta: q.resposta, anexos: anexos.detalhes(q.anexos) });

/** Fotos e vídeos usados pelas perguntas (para a faxina dos anexos). */
export const idsAnexos = () => new Set(ler().flatMap((q) => q.anexos || []));

/** Todas as que o perfil vê (para o assistente e para a lista na janela). */
export function doPerfil(perfil) {
  return ler().filter((q) => valePara(q, perfil));
}

export function criar({ pergunta, resposta, perfis, anexos: ids, origem = null }, quem) {
  const p = limpo(pergunta, MAX_PERGUNTA);
  const r = limpo(resposta, MAX_RESPOSTA);
  if (p.length < 5) throw new Error('Escreva a pergunta');
  if (r.length < 2) throw new Error('Escreva a resposta');
  const q = {
    id: crypto.randomBytes(6).toString('hex'),
    pergunta: p,
    resposta: r,
    perfis: perfisValidos(perfis),
    anexos: anexos.validos(ids),
    origem,
    por: quem,
    criadaEm: Date.now(),
    usos: 0,
  };
  ler().push(q);
  gravar();
  return q;
}

export function ligarPerguntas(app, { exigirSessao, exigirAdmin, ipDe }) {
  // ---- quem usa o painel
  app.get('/api/perguntas', exigirSessao, (req, res) => {
    const texto = typeof req.query.q === 'string' ? req.query.q.slice(0, 500) : '';
    if (texto) return res.json({ itens: buscar(texto, req.sessao.perfil) });
    const todas = doPerfil(req.sessao.perfil).sort((a, b) => (b.usos || 0) - (a.usos || 0) || b.criadaEm - a.criadaEm);
    res.json({ itens: todas.map(publica) });
  });

  // "Isso resolveu": conta para a TI saber quais respostas mais ajudam.
  app.post('/api/perguntas/:id/ajudou', exigirSessao, (req, res) => {
    const q = ler().find((x) => x.id === req.params.id);
    if (!q) return res.status(404).json({ erro: 'Pergunta não encontrada' });
    q.usos = (q.usos || 0) + 1;
    q.ultimoUso = Date.now();
    gravar();
    res.json({ ok: true });
  });

  // ---- TI
  app.get('/api/admin/perguntas', exigirSessao, exigirAdmin, (req, res) => {
    const itens = [...ler()].sort((a, b) => (b.usos || 0) - (a.usos || 0) || b.criadaEm - a.criadaEm);
    res.json({ itens: itens.map((q) => ({ ...q, anexos: anexos.detalhes(q.anexos) })), espaco: anexos.espacoUsado() });
  });

  app.post('/api/admin/perguntas', exigirSessao, exigirAdmin, (req, res) => {
    try {
      const q = criar(req.body || {}, req.sessao.login);
      eventos.registrar('pergunta_frequente', { usuario: req.sessao.login, ip: ipDe(req), detalhe: `guardou: ${q.pergunta.slice(0, 100)}` });
      res.json({ ok: true, item: q });
    } catch (e) {
      res.status(400).json({ erro: e.message });
    }
  });

  app.put('/api/admin/perguntas/:id', exigirSessao, exigirAdmin, (req, res) => {
    const q = ler().find((x) => x.id === req.params.id);
    if (!q) return res.status(404).json({ erro: 'Pergunta não encontrada' });
    const p = limpo(req.body?.pergunta, MAX_PERGUNTA);
    const r = limpo(req.body?.resposta, MAX_RESPOSTA);
    if (p.length < 5 || r.length < 2) return res.status(400).json({ erro: 'Escreva a pergunta e a resposta' });
    Object.assign(q, {
      pergunta: p,
      resposta: r,
      perfis: perfisValidos(req.body?.perfis),
      anexos: anexos.validos(req.body?.anexos),
      editadaEm: Date.now(),
      editadaPor: req.sessao.login,
    });
    gravar();
    eventos.registrar('pergunta_frequente', { usuario: req.sessao.login, ip: ipDe(req), detalhe: `editou: ${p.slice(0, 100)}` });
    res.json({ ok: true, item: q });
  });

  app.delete('/api/admin/perguntas/:id', exigirSessao, exigirAdmin, (req, res) => {
    const i = ler().findIndex((x) => x.id === req.params.id);
    if (i < 0) return res.status(404).json({ erro: 'Pergunta não encontrada' });
    const [q] = lista.splice(i, 1);
    gravar();
    eventos.registrar('pergunta_frequente', { usuario: req.sessao.login, ip: ipDe(req), detalhe: `removeu: ${q.pergunta.slice(0, 100)}` });
    res.json({ ok: true });
  });
}
