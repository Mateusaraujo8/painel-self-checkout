// Fotos e vídeos das perguntas frequentes e das respostas da TI. Ficam em data/anexos/ deste
// servidor (o gerar-pacote.ps1 não leva) e só abrem para quem está logado no painel.
// O tipo é conferido pelo conteúdo do arquivo (não pelo nome): só JPEG, PNG, WebP, MP4/MOV e WebM.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { RAIZ } from './config.js';
import { info, aviso } from './log.js';

const PASTA = path.join(RAIZ, 'data', 'anexos');
const INDICE = path.join(PASTA, 'indice.json');
const MB = 1024 * 1024;
export const LIMITES = { imagem: 10 * MB, video: 100 * MB };
const ID = /^[a-f0-9]{16}$/;

/** Tipo pelo começo do arquivo. null = não é foto nem vídeo aceito. */
function tipoPeloConteudo(b) {
  if (b.length < 12) return null;
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return { tipo: 'imagem', mime: 'image/jpeg', ext: 'jpg' };
  if (b[0] === 0x89 && b.toString('latin1', 1, 4) === 'PNG') return { tipo: 'imagem', mime: 'image/png', ext: 'png' };
  if (b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP') return { tipo: 'imagem', mime: 'image/webp', ext: 'webp' };
  if (b.toString('latin1', 4, 8) === 'ftyp') {
    const marca = b.toString('latin1', 8, 12);
    if (marca === 'qt  ') return { tipo: 'video', mime: 'video/quicktime', ext: 'mov' };
    if (/^(heic|heix|mif1|msf1|avif)/.test(marca)) return null; // fotos HEIC/AVIF: o navegador do Windows não abre
    return { tipo: 'video', mime: 'video/mp4', ext: 'mp4' };
  }
  if (b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3) return { tipo: 'video', mime: 'video/webm', ext: 'webm' };
  return null;
}

// Fica em memória e só relê o índice quando ele muda (ou some) por fora do painel.
let indice = null;
let chave = '';
function ler() {
  let atual = 'sem-arquivo';
  try {
    const st = fs.statSync(INDICE);
    atual = `${st.mtimeMs}:${st.size}`;
  } catch {}
  if (indice && atual === chave) return indice;
  try {
    indice = JSON.parse(fs.readFileSync(INDICE, 'utf8'));
    if (!indice || typeof indice !== 'object' || Array.isArray(indice)) indice = {};
  } catch {
    indice = {};
  }
  chave = atual;
  return indice;
}
function gravar() {
  fs.mkdirSync(PASTA, { recursive: true });
  const tmp = INDICE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(indice, null, 2));
  fs.renameSync(tmp, INDICE);
}
const arquivoDe = (a) => path.join(PASTA, `${a.id}.${a.ext}`);

/** Dados públicos de um anexo (para a página). */
export const publico = (a) => ({ id: a.id, tipo: a.tipo, nome: a.nome, tamanho: a.tamanho });

/** Anexos válidos de uma lista de ids (ignora o que não existe), no máximo 10. */
export function validos(ids) {
  if (!Array.isArray(ids)) return [];
  const i = ler();
  return [...new Set(ids.filter((x) => typeof x === 'string' && ID.test(x) && i[x]))].slice(0, 10);
}
export const detalhes = (ids) => (ids || []).map((x) => ler()[x]).filter(Boolean).map(publico);

/**
 * Apaga os anexos que nenhuma pergunta ou resposta usa mais. `emUso` devolve o conjunto de
 * ids usados. Anexo recém-enviado (menos de 1 dia) fica, porque o formulário pode estar aberto.
 */
export function limpar(emUso) {
  const usados = emUso();
  const i = ler();
  let mudou = false;
  for (const a of Object.values(i)) {
    if (usados.has(a.id) || Date.now() - a.em < 864e5) continue;
    try {
      fs.unlinkSync(arquivoDe(a));
    } catch {}
    delete i[a.id];
    mudou = true;
    info(`Anexo sem uso apagado: ${a.nome} (${a.id})`);
  }
  if (mudou) gravar();
}

export function espacoUsado() {
  return Object.values(ler()).reduce((s, a) => s + (a.tamanho || 0), 0);
}

export function ligarAnexos(app, { exigirSessao, exigirAdmin, emUso }) {
  // Envio: o corpo do pedido é o próprio arquivo (sem formulário), gravado direto no disco.
  app.post('/api/admin/anexos', exigirSessao, exigirAdmin, (req, res) => {
    const declarado = Number(req.headers['content-length'] || 0);
    if (declarado > LIMITES.video) return res.status(413).json({ erro: 'Arquivo grande demais (vídeo até 100 MB, foto até 10 MB)' });
    let nome = 'arquivo';
    try {
      nome = decodeURIComponent(String(req.headers['x-nome-arquivo'] || 'arquivo'));
    } catch {}
    nome = nome.replace(/[\\/:*?"<>|\x00-\x1f]/g, ' ').trim().slice(0, 120) || 'arquivo';

    fs.mkdirSync(PASTA, { recursive: true });
    const id = crypto.randomBytes(8).toString('hex');
    const tmp = path.join(PASTA, `${id}.enviando`);
    const saida = fs.createWriteStream(tmp, { flags: 'wx' });
    let inicio = Buffer.alloc(0);
    let tamanho = 0;
    let tipo = null;
    let falhou = null;
    const desistir = (codigo, erro) => {
      if (falhou) return;
      falhou = { codigo, erro };
      req.unpipe(saida);
      saida.destroy();
      req.resume(); // descarta o resto sem guardar
      fs.rm(tmp, { force: true }, () => {});
      if (!res.headersSent) res.status(codigo).json({ erro });
    };
    req.on('data', (parte) => {
      if (falhou) return;
      tamanho += parte.length;
      if (!tipo && inicio.length < 16) {
        inicio = Buffer.concat([inicio, parte]).subarray(0, 16);
        if (inicio.length >= 12) {
          tipo = tipoPeloConteudo(inicio);
          if (!tipo) return desistir(415, 'Formato não aceito. Use foto JPG, PNG ou WebP, ou vídeo MP4 (H.264) ou WebM.');
        }
      }
      if (tamanho > (tipo ? LIMITES[tipo.tipo] : LIMITES.video)) {
        desistir(413, tipo?.tipo === 'imagem' ? 'Foto grande demais (até 10 MB)' : 'Vídeo grande demais (até 100 MB)');
      }
    });
    req.pipe(saida);
    saida.on('error', () => desistir(500, 'Não consegui gravar o arquivo no servidor'));
    saida.on('finish', () => {
      if (falhou) return;
      if (!tipo || tamanho === 0) return desistir(415, 'Arquivo vazio ou formato não aceito');
      const a = { id, nome, tipo: tipo.tipo, mime: tipo.mime, ext: tipo.ext, tamanho, em: Date.now(), por: req.sessao.login };
      try {
        fs.renameSync(tmp, arquivoDe(a));
      } catch {
        return desistir(500, 'Não consegui gravar o arquivo no servidor');
      }
      ler()[id] = a;
      gravar();
      info(`Anexo enviado por ${req.sessao.login}: ${nome} (${a.mime}, ${(tamanho / MB).toFixed(1)} MB)`);
      res.json({ ok: true, anexo: publico(a) });
    });
    req.on('aborted', () => desistir(400, 'Envio interrompido'));
  });

  app.get('/api/admin/anexos/uso', exigirSessao, exigirAdmin, (req, res) => {
    res.json({ bytes: espacoUsado(), quantos: Object.keys(ler()).length });
  });

  // Abrir: só logado. Vídeos aceitam pedido por partes (o navegador avança e volta no vídeo).
  app.get('/api/anexos/:id', exigirSessao, (req, res) => {
    const a = ID.test(req.params.id) ? ler()[req.params.id] : null;
    if (!a) return res.status(404).json({ erro: 'Anexo não encontrado' });
    res.setHeader('Cache-Control', 'private, max-age=86400');
    res.setHeader('Content-Disposition', `inline; filename*=UTF-8''${encodeURIComponent(a.nome)}`);
    res.type(a.mime);
    res.sendFile(arquivoDe(a), (e) => {
      if (e && !res.headersSent) {
        aviso(`Anexo ${a.id} sumiu do disco`);
        res.status(404).end();
      }
    });
  });

  // Faxina: anexos que ninguém usa mais (pergunta removida, envio abandonado).
  const faxina = () => {
    try {
      limpar(emUso);
    } catch (e) {
      aviso(`Faxina dos anexos falhou: ${e.message}`);
    }
  };
  setTimeout(faxina, 60e3).unref();
  setInterval(faxina, 6 * 3600e3).unref();
}
