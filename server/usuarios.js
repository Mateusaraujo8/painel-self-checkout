// Usuários do painel, com senha guardada como hash scrypt em data/usuarios.json.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { RAIZ } from './config.js';

const ARQUIVO = path.join(RAIZ, 'data', 'usuarios.json');
// Três níveis: 'admin' = TI / Administrador (altera tudo); 'gerente' = Gerente (vê todos os
// caixas da loja dele, em qualquer computador); 'supervisor' = Fiscal (os caixas da estação).
// Os valores internos ficam iguais para não quebrar os logins existentes.
export const PERFIS = ['admin', 'gerente', 'supervisor'];
const APELIDOS = { ti: 'admin', administrador: 'admin', fiscal: 'supervisor' };
const ROTULOS = 'admin (TI), gerente ou supervisor (Fiscal)';

/** Loja do gerente: número inteiro positivo. Lança Error se não for. */
function lojaDe(loja) {
  const n = typeof loja === 'string' && /^\d{1,6}$/.test(loja.trim()) ? Number(loja) : loja;
  if (!Number.isInteger(n) || n < 1 || n > 999999) throw new Error('Informe a loja do gerente');
  return n;
}
const perfilDe = (p) => {
  const k = String(p || '').toLowerCase();
  return Object.hasOwn(APELIDOS, k) ? APELIDOS[k] : p;
};

// Logins que confundiriam objetos JavaScript ("__proto__" mudaria o protótipo da lista).
const RESERVADOS = new Set(['__proto__', 'constructor', 'prototype', 'hasownproperty', 'tostring', 'valueof']);

// O arquivo é consultado a cada pedido (para derrubar na hora quem foi desativado). Em vez de
// ler o disco toda vez, guarda o texto em memória e só relê quando o arquivo mudar.
let cache = { chave: '', texto: '' };
function textoDoArquivo() {
  let st;
  try {
    st = fs.statSync(ARQUIVO);
  } catch {
    return null;
  }
  const chave = `${st.mtimeMs}:${st.size}`;
  if (cache.chave !== chave) cache = { chave, texto: fs.readFileSync(ARQUIVO, 'utf8').replace(/^\uFEFF/, '') };
  return cache.texto;
}

/** Lista de usuários num objeto sem protótipo: chave "__proto__" ou "constructor" é só texto. */
function ler() {
  const lista = Object.create(null);
  const texto = textoDoArquivo();
  if (texto == null) return lista;
  const dados = JSON.parse(texto);
  for (const [k, v] of Object.entries(dados)) if (!RESERVADOS.has(k) && v && typeof v === 'object') lista[k] = v;
  return lista;
}

function gravar(lista) {
  fs.mkdirSync(path.dirname(ARQUIVO), { recursive: true });
  const tmp = ARQUIVO + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(lista, null, 2));
  fs.renameSync(tmp, ARQUIVO);
  cache = { chave: '', texto: '' }; // próxima leitura pega a versão nova
}

function hash(senha, sal = crypto.randomBytes(16)) {
  const h = crypto.scryptSync(String(senha), sal, 64);
  return `scrypt$${sal.toString('hex')}$${h.toString('hex')}`;
}

const normalizar = (login) => String(login || '').trim().toLowerCase();
// Nome de exibição: uma linha, sem caracteres de controle, até 60 caracteres.
const nomeLimpo = (nome) =>
  String(nome ?? '')
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, ' ')
    .trim()
    .slice(0, 60);

// Senhas fáceis demais de adivinhar (comparação sem maiúsculas/minúsculas).
const SENHAS_FRACAS = new Set([
  '12345678', '123456789', '1234567890', '87654321', '11111111', '00000000', 'password', 'senha123',
  'senha1234', 'mudar123', 'admin123', 'admin1234', 'qwerty123', 'abc12345', 'abcd1234', 'consinco',
]);

/** Regras para senha nova (as já existentes continuam valendo até serem trocadas). */
export function validarSenhaNova(senha, login = '') {
  if (typeof senha !== 'string') return 'Informe a senha';
  if (senha.length < 8) return 'A senha precisa ter pelo menos 8 caracteres';
  if (senha.length > 200) return 'A senha pode ter no máximo 200 caracteres';
  const minuscula = senha.toLowerCase();
  if (login && minuscula.includes(String(login).toLowerCase())) return 'A senha não pode conter o login';
  if (/^(.)\1+$/.test(senha)) return 'A senha não pode ser um caractere repetido';
  if (SENHAS_FRACAS.has(minuscula)) return 'Essa senha é muito comum. Escolha outra';
  return null;
}

export function listar() {
  return Object.entries(ler()).map(([login, u]) => ({
    login,
    nome: u.nome,
    perfil: u.perfil,
    // Gerente: loja que ele vê. Fiscal: loja a que pertence (o gerente dela troca a senha).
    loja: u.perfil !== 'admin' && Number.isInteger(u.loja) ? u.loja : null,
    criadoEm: u.criadoEm,
    ultimoAcesso: u.ultimoAcesso || null,
    ativo: u.ativo !== false,
    trocarSenha: u.trocarSenha === true,
  }));
}

export function existe(login) {
  return Boolean(ler()[normalizar(login)]);
}

/** Existe e não está desativado (sessões abertas de quem foi desativado caem). */
export function podeEntrar(login) {
  const u = ler()[normalizar(login)];
  return Boolean(u) && u.ativo !== false;
}

/** Muda nome, perfil, loja (gerente) e/ou ativo. */
export function atualizar(login, { nome, perfil, loja, ativo } = {}) {
  login = normalizar(login);
  const lista = ler();
  const u = lista[login];
  if (!u) throw new Error(`Usuário "${login}" não existe`);
  if (perfil !== undefined) {
    perfil = perfilDe(perfil);
    if (!PERFIS.includes(perfil)) throw new Error(`Perfil deve ser: ${ROTULOS}`);
    u.perfil = perfil;
  }
  if (u.perfil === 'gerente') u.loja = lojaDe(loja !== undefined && loja !== null ? loja : u.loja);
  else if (u.perfil === 'admin') delete u.loja;
  else if (loja === null || loja === '') delete u.loja; // Fiscal: loja opcional
  else if (loja !== undefined) u.loja = lojaDe(loja);
  if (nome !== undefined) {
    const n = nomeLimpo(nome);
    if (!n) throw new Error('Informe o nome');
    u.nome = n;
  }
  if (ativo !== undefined) u.ativo = Boolean(ativo);
  gravar(lista);
}

export function marcarAcesso(login) {
  login = normalizar(login);
  const lista = ler();
  if (!lista[login]) return;
  lista[login].ultimoAcesso = new Date().toISOString();
  gravar(lista);
}

export function existeAlgum() {
  return Object.keys(ler()).length > 0;
}

// Senha provisória: 3 grupos de 4 (ex.: "k7Pm-x3Qa-9wTe"), sem caracteres que se confundem
// ao ditar ou ler no papel (0/O, 1/l/I). ~68 bits de aleatoriedade.
const ALFABETO_SENHA = 'abcdefghjkmnpqrstuvwxyzABCDEFGHJKMNPQRSTUVWXYZ23456789';
export function gerarSenha(login = '') {
  for (;;) {
    const grupos = [0, 1, 2].map(() =>
      Array.from({ length: 4 }, () => ALFABETO_SENHA[crypto.randomInt(ALFABETO_SENHA.length)]).join(''),
    );
    const senha = grupos.join('-');
    if (!validarSenhaNova(senha, login)) return senha;
  }
}

/**
 * Cria o usuário com uma senha provisória gerada aqui e devolve essa senha (mostrada uma vez
 * só para quem criou). No primeiro login ele é obrigado a criar a própria senha.
 */
export function criar(login, { nome, perfil = 'supervisor', loja } = {}) {
  login = normalizar(login);
  perfil = perfilDe(perfil);
  if (!/^[a-z0-9][a-z0-9._-]{1,29}$/.test(login)) {
    throw new Error('Login deve ter de 2 a 30 letras minúsculas, números, ponto, hífen ou _ (começando por letra ou número)');
  }
  if (RESERVADOS.has(login)) throw new Error('Esse login não pode ser usado');
  if (!PERFIS.includes(perfil)) throw new Error(`Perfil deve ser: ${ROTULOS}`);
  if (perfil === 'gerente') loja = lojaDe(loja);
  else if (perfil === 'supervisor' && loja != null && loja !== '') loja = lojaDe(loja);
  else loja = undefined;
  const lista = ler();
  if (lista[login]) throw new Error(`Usuário "${login}" já existe`);
  const senha = gerarSenha(login);
  lista[login] = {
    nome: nomeLimpo(nome) || login,
    perfil,
    ...(loja !== undefined ? { loja } : {}),
    senha: hash(senha),
    trocarSenha: true,
    criadoEm: new Date().toISOString(),
  };
  gravar(lista);
  return senha;
}

/** Ainda está com a senha provisória (não pode usar o painel até criar a própria). */
export function precisaTrocarSenha(login) {
  return ler()[normalizar(login)]?.trocarSenha === true;
}

export function trocarSenha(login, senha) {
  login = normalizar(login);
  const erroSenha = validarSenhaNova(senha, login);
  if (erroSenha) throw new Error(erroSenha);
  const lista = ler();
  if (!lista[login]) throw new Error(`Usuário "${login}" não existe`);
  lista[login].senha = hash(senha);
  lista[login].senhaTrocadaEm = new Date().toISOString();
  delete lista[login].trocarSenha;
  gravar(lista);
}

export function remover(login) {
  login = normalizar(login);
  const lista = ler();
  if (!lista[login]) throw new Error(`Usuário "${login}" não existe`);
  delete lista[login];
  gravar(lista);
}

// Hash fixo para gastar o mesmo tempo quando o usuário não existe.
const HASH_FALSO = hash(crypto.randomBytes(8).toString('hex'));

/** Retorna { login, nome, perfil, loja } se a senha confere, senão null. */
export function autenticar(login, senha) {
  login = normalizar(login);
  const u = ler()[login];
  const guardado = /^scrypt\$[0-9a-f]{32}\$[0-9a-f]{128}$/.test(u?.senha || '') ? u.senha : HASH_FALSO;
  const [, salHex, hHex] = guardado.split('$');
  const calculado = crypto.scryptSync(String(senha || '').slice(0, 200), Buffer.from(salHex, 'hex'), 64);
  const ok = crypto.timingSafeEqual(calculado, Buffer.from(hHex, 'hex'));
  return ok && u && guardado === u.senha && u.ativo !== false
    ? { login, nome: u.nome, perfil: u.perfil, loja: u.perfil === 'gerente' ? u.loja : null, trocarSenha: u.trocarSenha === true }
    : null;
}

/** Maior versão de novidades que o usuário já viu (null = nunca abriu nenhuma). */
export function novidadesVistas(login) {
  const u = ler()[normalizar(login)];
  return typeof u?.novidadesVistas === 'string' ? u.novidadesVistas : null;
}

export function marcarNovidades(login, versao) {
  login = normalizar(login);
  const lista = ler();
  if (!lista[login] || lista[login].novidadesVistas === versao) return;
  lista[login].novidadesVistas = versao;
  gravar(lista);
}
