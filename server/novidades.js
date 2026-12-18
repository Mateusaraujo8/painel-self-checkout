// "Novidades" do painel: o que mudou em cada versão, mostrado uma vez a cada usuário depois da
// atualização, com um tour que aponta onde fica cada coisa na tela.
//
// O texto fica em novidades.json (raiz do projeto). Entradas novas são escritas com
// "versao": "próxima"; o deploy\gerar-pacote.ps1 troca pela versão do pacote e põe a data.
// No servidor de teste, "próxima" vale como a versão seguinte à do package.json, para dar
// para conferir o tour antes de gerar o pacote.
import fs from 'node:fs';
import path from 'node:path';
import { RAIZ } from './config.js';
import { aviso } from './log.js';
import * as usuarios from './usuarios.js';
import { estacoes, tipoCaixa } from './estacoes.js';

const ARQUIVO = path.join(RAIZ, 'novidades.json');
// "todas": o item aponta para algo que existe em qualquer página (ex.: o botão Novidades).
const PAGINAS = new Set(['painel', 'vendas', 'admin', 'todas']);
// Quem enxerga cada página: Configurações só a TI; Vendas da loja só o Gerente.
const PERFIS_DA_PAGINA = { admin: ['admin'], vendas: ['gerente'] };

const partes = (v) => String(v).split('.').map((n) => Number(n) || 0);
export function comparar(a, b) {
  const x = partes(a);
  const y = partes(b);
  for (let i = 0; i < 3; i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) - (y[i] || 0);
  return 0;
}

function versaoPainel() {
  try {
    return JSON.parse(fs.readFileSync(path.join(RAIZ, 'package.json'), 'utf8').replace(/^﻿/, '')).version || '0.0.0';
  } catch {
    return '0.0.0';
  }
}
const seguinte = (v) => {
  const [a, b, c] = partes(v);
  return `${a}.${b}.${c + 1}`;
};

let cache = { chave: '', lista: [] };
function lerArquivo() {
  let st;
  try {
    st = fs.statSync(ARQUIVO);
  } catch {
    return [];
  }
  const chave = `${st.mtimeMs}:${st.size}`;
  if (cache.chave === chave) return cache.lista;
  let lista = [];
  try {
    const dados = JSON.parse(fs.readFileSync(ARQUIVO, 'utf8').replace(/^﻿/, ''));
    lista = Array.isArray(dados) ? dados : [];
  } catch (e) {
    aviso(`novidades.json inválido: ${e.message}`);
  }
  cache = { chave, lista };
  return lista;
}

const texto = (v, max) => (typeof v === 'string' ? v.trim().slice(0, max) : '');

/** Versões com os itens que o perfil enxerga, da mais nova para a mais antiga. */
export function versoesPara(perfil, modelos = null) {
  const atual = versaoPainel();
  const out = [];
  for (const v of lerArquivo()) {
    if (!v || typeof v !== 'object') continue;
    const proxima = v.versao === 'próxima' || v.versao === 'proxima';
    const versao = proxima ? seguinte(atual) : texto(v.versao, 20);
    if (!/^\d+\.\d+\.\d+$/.test(versao)) continue;
    // Só aparece o que já está instalado (ou "próxima", que só existe no teste).
    if (!proxima && comparar(versao, atual) > 0) continue;
    const itens = (Array.isArray(v.itens) ? v.itens : [])
      .filter((i) => i && typeof i === 'object')
      .map((i) => ({
        titulo: texto(i.titulo, 80),
        texto: texto(i.texto, 600),
        pagina: PAGINAS.has(i.pagina) ? i.pagina : 'painel',
        secao: texto(i.secao, 30),
        alvo: texto(i.alvo, 120),
        // Só para quem vê self desse modelo (cadastro das lojas: Formato do self).
        modelo: i.modelo === 'em-pe' || i.modelo === 'deitado' ? i.modelo : '',
        onde: texto(i.onde, 80), // texto de onde fica, quando o alvo não aparece na tela
        perfis: Array.isArray(i.perfis) ? i.perfis.filter((p) => usuarios.PERFIS.includes(p)) : null,
      }))
      .filter((i) => i.titulo && (!i.perfis?.length || i.perfis.includes(perfil)))
      .filter((i) => !PERFIS_DA_PAGINA[i.pagina] || PERFIS_DA_PAGINA[i.pagina].includes(perfil))
      .filter((i) => !i.modelo || !modelos || modelos.has(i.modelo))
      .map(({ perfis, ...i }) => i);
    if (itens.length) out.push({ versao, data: texto(v.data, 10), teste: proxima, titulo: texto(v.titulo, 80), itens });
  }
  return out.sort((a, b) => comparar(b.versao, a.versao));
}

/**
 * Modelos de self que a pessoa enxerga: 'em-pe' e/ou 'deitado', pelo cadastro das lojas.
 * null = vê todas as lojas (TI, ou computador liberado para ver tudo): não filtra.
 */
export function modelosDe(sessao, acesso) {
  if (sessao.perfil === 'admin' || acesso.todos) return null;
  const selfs = estacoes.caixasCadastrados().filter((c) => tipoCaixa(c) === 'self');
  const lojas = new Set(
    sessao.perfil === 'gerente' ? [acesso.loja] : selfs.filter((c) => acesso.ips.has(c.ip)).map((c) => c.loja),
  );
  const emPe = estacoes.lojasSelfEmPe();
  const modelos = new Set();
  for (const l of lojas) if (selfs.some((c) => c.loja === l)) modelos.add(emPe.has(l) ? 'em-pe' : 'deitado');
  return modelos;
}

export function ligarNovidades(app, { exigirSessao }) {
  // pendentes: versões que o usuário ainda não viu. Quem nunca viu nenhuma (usuário novo ou
  // primeira atualização com novidades) recebe o histórico inteiro do perfil dele.
  app.get('/api/novidades', exigirSessao, (req, res) => {
    const versoes = versoesPara(req.sessao.perfil, modelosDe(req.sessao, req.acesso));
    const vista = usuarios.novidadesVistas(req.sessao.login);
    // Em "Ver como" a TI vê o que um usuário novo desse perfil veria (e nada é marcado).
    const pendentes = req.sessao.verComo ? versoes : vista ? versoes.filter((v) => comparar(v.versao, vista) > 0) : versoes;
    res.json({ versao: versaoPainel(), pendentes: pendentes.map((v) => v.versao), versoes });
  });

  app.post('/api/novidades/vistas', exigirSessao, (req, res) => {
    const versoes = versoesPara(req.sessao.perfil, modelosDe(req.sessao, req.acesso));
    const maior = versoes[0]?.versao;
    const vista = usuarios.novidadesVistas(req.sessao.login);
    if (maior && (!vista || comparar(maior, vista) > 0)) usuarios.marcarNovidades(req.sessao.login, maior);
    res.json({ ok: true });
  });
}
