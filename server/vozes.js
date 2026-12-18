// Vozes dos selfs (agente 1.30+). O AcruxPDV procura cada som primeiro em
// /c5client/AcruxPDV/resource/<nome>.mp3 e, se não achar, toca o que vem embutido no executável.
// O painel guarda as vozes da rede e cada agente confere essa pasta (ao iniciar e a cada 10 min):
// faltou ou mudou um arquivo (atualização do AcruxPDV, caixa formatado), baixa daqui e o ajudante
// root grava de novo. O agradecimento do fim da compra é por loja: agradecimento_loja<N>.mp3 vai
// para o caixa da loja N com o nome agradecimento.mp3 (sem o da loja, vale o agradecimento.mp3).
//
// Arquivos: vozes/ (vai no pacote do painel: as vozes padrão) e data/vozes/arquivos/ (enviados
// pela TI em Configurações › Vozes; o gerar-pacote.ps1 não leva). Enviado com o mesmo nome do
// padrão vale no lugar dele; "Voltar ao padrão" apaga o enviado.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { RAIZ } from './config.js';
import { info, aviso } from './log.js';
import * as eventos from './eventos.js';

const PASTA_PADRAO = path.join(RAIZ, 'vozes');
const PASTA_DADOS = path.join(RAIZ, 'data', 'vozes');
const PASTA_ENVIADOS = path.join(PASTA_DADOS, 'arquivos');
const ARQ_CONFIG = path.join(PASTA_DADOS, 'config.json');
const ARQ_INDICE = path.join(PASTA_DADOS, 'indice.json');
/** Nome aceito para uma voz (o mesmo filtro está no agente e no ajudante root). */
export const NOME = /^[a-z0-9_]{1,48}\.mp3$/;
const AGRADECIMENTO_LOJA = /^agradecimento_loja(\d{1,4})\.mp3$/;
export const LIMITE_BYTES = 2 * 1024 * 1024;
/** Situações que o agente manda (agente.py/agente.pl: vozes_estado). */
export const ESTADOS = ['ok', 'restaurando', 'restaurado', 'erro', 'desligado', 'sem_ajudante'];

/** MP3 pelo começo do arquivo: etiqueta ID3 ou quadro MPEG (0xFFEx). */
export function pareceMp3(b) {
  if (!b || b.length < 4) return false;
  if (b[0] === 0x49 && b[1] === 0x44 && b[2] === 0x33) return true;
  return b[0] === 0xff && (b[1] & 0xe0) === 0xe0;
}

// ---------------------------------------------------------------- configuração (liga/desliga)
function lerJson(arq, padrao) {
  try {
    const v = JSON.parse(fs.readFileSync(arq, 'utf8'));
    return v && typeof v === 'object' && !Array.isArray(v) ? v : padrao;
  } catch {
    return padrao;
  }
}
function gravarJson(arq, obj) {
  fs.mkdirSync(path.dirname(arq), { recursive: true });
  fs.writeFileSync(arq + '.tmp', JSON.stringify(obj, null, 2));
  fs.renameSync(arq + '.tmp', arq);
}
export function ligado() {
  return lerJson(ARQ_CONFIG, {}).ligado !== false;
}
export function ligar(valor, login) {
  const cfg = lerJson(ARQ_CONFIG, {});
  cfg.ligado = Boolean(valor);
  cfg.alteradoPor = login;
  cfg.alteradoEm = Date.now();
  gravarJson(ARQ_CONFIG, cfg);
}

// ---------------------------------------------------------------- arquivos
let cache = { chave: null, arquivos: new Map(), manifestos: new Map() };

function listar(pasta) {
  try {
    return fs.readdirSync(pasta).filter((n) => NOME.test(n));
  } catch {
    return [];
  }
}
function marcaDe(pasta) {
  return listar(pasta)
    .map((n) => {
      try {
        const s = fs.statSync(path.join(pasta, n));
        return `${n}:${s.size}:${s.mtimeMs}`;
      } catch {
        return n;
      }
    })
    .join('|');
}

/** Map nome -> { nome, origem: 'padrao'|'enviado', caminho, bytes, sha256, em, por, padrao }. */
export function arquivos() {
  const chave = `${marcaDe(PASTA_PADRAO)}#${marcaDe(PASTA_ENVIADOS)}`;
  if (chave === cache.chave) return cache.arquivos;
  const indice = lerJson(ARQ_INDICE, {});
  const mapa = new Map();
  for (const [pasta, origem] of [
    [PASTA_PADRAO, 'padrao'],
    [PASTA_ENVIADOS, 'enviado'],
  ]) {
    for (const nome of listar(pasta)) {
      const caminho = path.join(pasta, nome);
      try {
        const st = fs.statSync(caminho);
        if (!st.isFile() || st.size > LIMITE_BYTES) continue;
        const dados = fs.readFileSync(caminho);
        const anterior = mapa.get(nome);
        mapa.set(nome, {
          nome,
          origem,
          caminho,
          bytes: st.size,
          sha256: crypto.createHash('sha256').update(dados).digest('hex'),
          em: origem === 'enviado' ? indice[nome]?.em || st.mtimeMs : null,
          por: origem === 'enviado' ? indice[nome]?.por || null : null,
          temPadrao: origem === 'enviado' ? Boolean(anterior) : true,
        });
      } catch (e) {
        aviso(`Vozes: não li ${caminho}: ${e.message}`);
      }
    }
  }
  cache = { chave, arquivos: mapa, manifestos: new Map() };
  return mapa;
}

/**
 * O que o caixa da loja `loja` deve ter na pasta resource do AcruxPDV:
 * [{ nome (no caixa), fonte (no painel), sha256, bytes }] e a versão (resumo do conjunto).
 */
export function manifesto(loja) {
  const todos = arquivos();
  const chave = String(loja || 0);
  if (cache.manifestos.has(chave)) return cache.manifestos.get(chave);
  const lista = [];
  for (const a of todos.values()) {
    if (AGRADECIMENTO_LOJA.test(a.nome)) continue;
    lista.push({ nome: a.nome, fonte: a.nome, sha256: a.sha256, bytes: a.bytes });
  }
  const daLoja = todos.get(`agradecimento_loja${Number(loja) || 0}.mp3`);
  if (daLoja) {
    const i = lista.findIndex((x) => x.nome === 'agradecimento.mp3');
    const item = { nome: 'agradecimento.mp3', fonte: daLoja.nome, sha256: daLoja.sha256, bytes: daLoja.bytes };
    if (i >= 0) lista[i] = item;
    else lista.push(item);
  }
  lista.sort((a, b) => a.nome.localeCompare(b.nome));
  const versao = crypto
    .createHash('sha256')
    .update(lista.map((x) => `${x.nome}:${x.sha256}`).join('\n'))
    .digest('hex')
    .slice(0, 16);
  const m = { versao, arquivos: lista };
  cache.manifestos.set(chave, m);
  return m;
}

/** Vai em toda resposta ao agente (config.vozes): ele só baixa a lista quando a versão muda. */
export function paraAgente(loja) {
  if (!ligado()) return { ligado: false };
  const m = manifesto(loja);
  return m.arquivos.length ? { ligado: true, versao: m.versao, total: m.arquivos.length } : { ligado: false };
}

/** Caminho do arquivo no painel (só nomes da lista). */
export function caminhoDe(nome) {
  return NOME.test(nome) ? arquivos().get(nome)?.caminho || null : null;
}

// ---------------------------------------------------------------- situação de cada caixa
const situacoes = new Map(); // idCaixa -> { estado, versao, faltando, texto, em, recebidoEm }

/** Situação que o agente mandou (já limpa pelo agenteLimpo). */
export function receber(id, v) {
  if (!v) return;
  const antes = situacoes.get(id);
  situacoes.set(id, { ...v, recebidoEm: Date.now() });
  // Registro de ações: só quando o caixa restaurou ou deu erro (não a cada envio).
  const mudou = !antes || antes.estado !== v.estado || antes.em !== v.em;
  if (mudou && (v.estado === 'restaurado' || v.estado === 'erro')) {
    const detalhe = v.estado === 'restaurado' ? `Vozes restauradas no caixa (${v.texto || 'arquivos gravados'})` : `Vozes: ${v.texto || 'erro'}`;
    (v.estado === 'erro' ? aviso : info)(`Caixa ${id}: ${detalhe}`);
    eventos.registrar('vozes', { usuario: 'agente', caixa: id, detalhe });
  }
}
export const situacao = (id) => situacoes.get(id) || null;

// ---------------------------------------------------------------- envio pela TI
function lerIndice() {
  return lerJson(ARQ_INDICE, {});
}

/** Grava uma voz enviada (dados já conferidos). */
export function gravarEnviado(nome, dados, login) {
  fs.mkdirSync(PASTA_ENVIADOS, { recursive: true });
  const destino = path.join(PASTA_ENVIADOS, nome);
  fs.writeFileSync(destino + '.enviando', dados);
  fs.renameSync(destino + '.enviando', destino);
  const indice = lerIndice();
  indice[nome] = { em: Date.now(), por: login, bytes: dados.length };
  gravarJson(ARQ_INDICE, indice);
  cache.chave = null;
}

/** Apaga a voz enviada (volta a padrão, se houver). Devolve false se não havia enviada. */
export function apagarEnviado(nome) {
  const destino = path.join(PASTA_ENVIADOS, nome);
  if (!fs.existsSync(destino)) return false;
  fs.rmSync(destino, { force: true });
  const indice = lerIndice();
  delete indice[nome];
  gravarJson(ARQ_INDICE, indice);
  cache.chave = null;
  return true;
}

/**
 * Rotas da TI (Configurações › Vozes). `situacoesDosCaixas()` devolve os caixas para a tela.
 * @param {import('express').Express} app
 */
export function ligarVozes(app, { exigirSessao, exigirAdmin, ipDe, caixas }) {
  const so = [exigirSessao, exigirAdmin];
  const nomeOk = (req, res, next) => (NOME.test(req.params.nome) ? next() : res.status(400).json({ erro: 'Nome inválido (use letras minúsculas, números e _ , terminando em .mp3)' }));

  app.get('/api/admin/vozes', so, (req, res) => {
    // O que cada voz diz (vozes/falas.json, vai no pacote junto com as vozes padrão).
    const falas = lerJson(path.join(PASTA_PADRAO, 'falas.json'), {});
    const lista = [...arquivos().values()]
      .sort((a, b) => a.nome.localeCompare(b.nome))
      .map(({ caminho, ...a }) => ({ ...a, fala: typeof falas[a.nome] === 'string' ? falas[a.nome] : null }));
    res.json({
      ligado: ligado(),
      config: lerJson(ARQ_CONFIG, {}),
      arquivos: lista,
      caixas: caixas().map((c) => ({ ...c, vozes: situacao(c.id), esperado: paraAgente(c.loja).versao || null })),
    });
  });

  app.put('/api/admin/vozes/ligado', so, (req, res) => {
    const valor = req.body?.ligado === true;
    ligar(valor, req.sessao.login);
    info(`Vozes ${valor ? 'ligadas' : 'desligadas'} por ${req.sessao.login} (${ipDe(req)})`);
    eventos.registrar('vozes', { usuario: req.sessao.login, detalhe: valor ? 'Ligou a restauração das vozes nos selfs' : 'Desligou a restauração das vozes nos selfs' });
    res.json({ ok: true, ligado: valor });
  });

  // Ouvir no navegador (só logado como TI).
  app.get('/api/admin/vozes/arquivo/:nome', so, nomeOk, (req, res) => {
    const c = caminhoDe(req.params.nome);
    if (!c) return res.status(404).json({ erro: 'Voz não encontrada' });
    res.setHeader('Cache-Control', 'no-store');
    res.type('audio/mpeg');
    res.sendFile(c);
  });

  // Enviar (trocar ou acrescentar): o corpo do pedido é o próprio MP3.
  app.put('/api/admin/vozes/arquivo/:nome', so, nomeOk, (req, res) => {
    const declarado = Number(req.headers['content-length'] || 0);
    if (declarado > LIMITE_BYTES) return res.status(413).json({ erro: 'Arquivo grande demais (até 2 MB por voz)' });
    const partes = [];
    let total = 0;
    let parou = false;
    req.on('data', (p) => {
      if (parou) return;
      total += p.length;
      if (total > LIMITE_BYTES) {
        parou = true;
        req.resume();
        return res.status(413).json({ erro: 'Arquivo grande demais (até 2 MB por voz)' });
      }
      partes.push(p);
    });
    req.on('end', () => {
      if (parou) return;
      const dados = Buffer.concat(partes);
      if (!pareceMp3(dados)) return res.status(415).json({ erro: 'O arquivo não é um MP3' });
      try {
        gravarEnviado(req.params.nome, dados, req.sessao.login);
      } catch (e) {
        return res.status(500).json({ erro: `Não consegui gravar no servidor: ${e.message}` });
      }
      const detalhe = `Enviou a voz ${req.params.nome} (${Math.round(dados.length / 1024)} KB)`;
      info(`Vozes: ${req.sessao.login} (${ipDe(req)}) ${detalhe.toLowerCase()}`);
      eventos.registrar('vozes', { usuario: req.sessao.login, detalhe });
      res.json({ ok: true });
    });
    req.on('aborted', () => (parou = true));
  });

  app.delete('/api/admin/vozes/arquivo/:nome', so, nomeOk, (req, res) => {
    if (!apagarEnviado(req.params.nome)) return res.status(404).json({ erro: 'Essa voz não foi enviada pela TI (é a padrão)' });
    const detalhe = `Voltou a voz ${req.params.nome} ao padrão`;
    info(`Vozes: ${req.sessao.login} (${ipDe(req)}) ${detalhe.toLowerCase()}`);
    eventos.registrar('vozes', { usuario: req.sessao.login, detalhe });
    res.json({ ok: true });
  });
}
