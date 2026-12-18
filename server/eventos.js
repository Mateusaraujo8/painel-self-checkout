// Registro de ações estruturado (para a tela de administração).
// Um arquivo JSON Lines por mês em data/eventos/AAAA-MM.jsonl; guarda 12 meses.
// Complementa o log de texto (log/AAAA-MM-DD.log), que continua igual.
import fs from 'node:fs';
import path from 'node:path';
import { RAIZ } from './config.js';
import { aviso } from './log.js';

const PASTA = path.join(RAIZ, 'data', 'eventos');
const MESES_GUARDADOS = 12;

export const TIPOS_EVENTO = {
  login: 'Entrou',
  login_recusado: 'Entrada recusada',
  saiu: 'Saiu',
  alerta: 'Alerta aberto',
  atender: 'Atendeu',
  liberar: 'Liberou o caixa',
  alerta_fim: 'Alerta resolvido no caixa',
  tara_pendente: 'Caixa ligado sem tara da balança',
  tara_atrasada: 'Venda sem tara da balança',
  historico: 'Histórico recuperado de um caixa',
  tela: 'Abriu a tela com controle',
  tela_fim: 'Fechou a tela',
  tela_falha: 'Tentou abrir a tela (sem conexão)',
  tara_manual: 'Tara manual da balança (código de barras)',
  tara_auto: 'Tara automática da balança',
  tara_config: 'Mudou a tara automática',
  leitura_balanca: 'Leu a balança de conferência',
  zero_balanca: 'Zerou a balança de conferência',
  zero_auto_config: 'Mudou o zero automático da balança',
  atualizacao_agente: 'Atualização do agente pelo painel',
  vozes: 'Vozes dos selfs',
  instalar_agente: 'Instalou o agente pelo painel',
  cadastro: 'Mudou o cadastro',
  usuario: 'Mudou um usuário',
  disposicao: 'Mudou a disposição dos caixas',
  ver_como: 'Viu o painel como outro perfil',
  duvida: 'Enviou dúvida ou sugestão',
  duvida_resposta: 'Respondeu dúvida ou sugestão',
  pergunta_frequente: 'Mudou as perguntas frequentes',
};

const doMes = (t) => {
  const d = new Date(t);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
};

/**
 * Grava um evento. Campos comuns: usuario, ip, caixa ("16-13"), loja, detalhe.
 * Nunca recebe senhas.
 */
export function registrar(tipo, dados = {}) {
  const ev = { t: Date.now(), tipo, ...dados };
  if (ev.caixa && ev.loja == null) ev.loja = Number(String(ev.caixa).split('-')[0]);
  guardarNoIndice(ev);
  try {
    fs.mkdirSync(PASTA, { recursive: true });
    fs.appendFile(path.join(PASTA, `${doMes(ev.t)}.jsonl`), JSON.stringify(ev) + '\n', () => {});
  } catch (e) {
    aviso(`Não foi possível gravar o registro de ações: ${e.message}`);
  }
}

/**
 * Grava eventos com o horário em que aconteceram (recuperados dos logs dos caixas depois de
 * uma queda do painel). Ficam no arquivo do mês certo; a consulta ordena pelo horário.
 */
export function registrarComHorario(lista) {
  const porMes = new Map();
  for (const { t, tipo, ...dados } of lista) {
    const ev = { t, tipo, ...dados };
    if (ev.caixa && ev.loja == null) ev.loja = Number(String(ev.caixa).split('-')[0]);
    guardarNoIndice(ev);
    const mes = doMes(t);
    porMes.set(mes, (porMes.get(mes) || '') + JSON.stringify(ev) + '\n');
  }
  fs.mkdirSync(PASTA, { recursive: true });
  for (const [mes, texto] of porMes) fs.appendFileSync(path.join(PASTA, `${mes}.jsonl`), texto);
}

// Horários dos alertas por caixa, em memória. O histórico que cada caixa manda (30 dias ao
// iniciar o agente, 2 dias a cada 6 h e de novo quando falha) só precisa saber se o alerta já
// está no registro; reler e interpretar os arquivos do mês inteiro a cada caixa travava o
// servidor por minutos (12/12/2026). Montado uma vez, na primeira consulta.
let indiceAlertas = null; // Map caixa -> number[]

function guardarNoIndice(ev) {
  if (!indiceAlertas || ev.tipo !== 'alerta' || !ev.caixa || !Number.isFinite(ev.t)) return;
  let lista = indiceAlertas.get(ev.caixa);
  if (!lista) indiceAlertas.set(ev.caixa, (lista = []));
  lista.push(ev.t);
}

function montarIndiceAlertas() {
  const mapa = new Map();
  let arquivos = [];
  try {
    arquivos = fs.readdirSync(PASTA).filter((f) => /^\d{4}-\d{2}\.jsonl$/.test(f));
  } catch {}
  for (const f of arquivos) {
    let texto;
    try {
      texto = fs.readFileSync(path.join(PASTA, f), 'utf8');
    } catch {
      continue;
    }
    for (const linha of texto.split('\n')) {
      if (!linha.includes('"tipo":"alerta"')) continue;
      try {
        const ev = JSON.parse(linha);
        if (ev.tipo !== 'alerta' || !ev.caixa || !Number.isFinite(ev.t)) continue;
        let lista = mapa.get(ev.caixa);
        if (!lista) mapa.set(ev.caixa, (lista = []));
        lista.push(ev.t);
      } catch {}
    }
  }
  indiceAlertas = mapa;
}

/** Horários dos alertas (abertos) do caixa no intervalo [de, ate], sem ler os arquivos. */
export function alertasDoCaixa(caixa, de, ate) {
  if (!indiceAlertas) montarIndiceAlertas();
  return (indiceAlertas.get(caixa) || []).filter((t) => t >= de && t <= ate);
}

function mesesEntre(de, ate) {
  const meses = [];
  const d = new Date(de);
  d.setDate(1);
  d.setHours(0, 0, 0, 0);
  while (d.getTime() <= ate) {
    meses.push(doMes(d.getTime()));
    d.setMonth(d.getMonth() + 1);
  }
  return meses;
}

/**
 * Eventos do mais novo para o mais antigo.
 * Filtros: de/ate (ms), tipo, usuario, loja, caixa, limite (até 1000).
 */
export function consultar({ de, ate, tipo, usuario, loja, caixa, limite = 200, semLimite = false } = {}) {
  ate = Number(ate) || Date.now();
  de = Number(de) || ate - 7 * 864e5;
  // A tela do Registro pede no máximo 1000 por vez; os Indicadores (uso interno) leem tudo.
  limite = semLimite ? Infinity : Math.min(Math.max(Number(limite) || 200, 1), 1000);
  const resultado = [];
  for (const mes of mesesEntre(de, ate).reverse()) {
    let linhas;
    try {
      linhas = fs.readFileSync(path.join(PASTA, `${mes}.jsonl`), 'utf8').split('\n');
    } catch {
      continue;
    }
    // O arquivo pode ter eventos fora de ordem (recuperados depois): junta e ordena pelo horário.
    const doMesFiltrado = [];
    for (const linha of linhas) {
      if (!linha) continue;
      let ev;
      try {
        ev = JSON.parse(linha);
      } catch {
        continue;
      }
      if (ev.t > ate || ev.t < de) continue;
      if (tipo && ev.tipo !== tipo) continue;
      if (usuario && ev.usuario !== usuario) continue;
      if (loja && ev.loja !== Number(loja)) continue;
      if (caixa && ev.caixa !== caixa) continue;
      doMesFiltrado.push(ev);
    }
    doMesFiltrado.sort((a, b) => b.t - a.t);
    for (const ev of doMesFiltrado) {
      resultado.push(ev);
      if (resultado.length >= limite) return resultado;
    }
  }
  return resultado;
}

/** Horário do evento mais antigo guardado (para dizer "dados desde ..."). */
export function primeiroRegistro() {
  try {
    const mes = fs.readdirSync(PASTA).filter((f) => /^\d{4}-\d{2}\.jsonl$/.test(f)).sort()[0];
    if (!mes) return null;
    // Menor horário do mês mais antigo (eventos recuperados podem estar no fim do arquivo).
    let menor = Infinity;
    for (const linha of fs.readFileSync(path.join(PASTA, mes), 'utf8').split('\n')) {
      const m = linha.match(/^\{"t":(\d+)/);
      if (m && Number(m[1]) < menor) menor = Number(m[1]);
    }
    return Number.isFinite(menor) ? menor : null;
  } catch {
    return null;
  }
}

/** Usuários que aparecem no registro (para o filtro). */
export function usuariosNoRegistro() {
  const nomes = new Set();
  for (const ev of consultar({ de: Date.now() - 90 * 864e5, limite: 1000 })) if (ev.usuario) nomes.add(ev.usuario);
  return [...nomes].sort();
}

function limpar() {
  try {
    const limite = new Date();
    limite.setMonth(limite.getMonth() - MESES_GUARDADOS);
    const corte = doMes(limite.getTime());
    for (const f of fs.readdirSync(PASTA)) {
      const m = f.match(/^(\d{4}-\d{2})\.jsonl$/);
      if (m && m[1] < corte) fs.unlinkSync(path.join(PASTA, f));
    }
  } catch {}
}
limpar();
setInterval(limpar, 864e5).unref();
