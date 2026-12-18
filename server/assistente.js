// Assistente com IA (Claude, da Anthropic) para as Dúvidas: responde na hora usando o manual
// (docs/manual-painel.md), as perguntas frequentes aprovadas pela TI e as novidades. O que ele
// não souber vai para a TI, como hoje.
//
// DESLIGADO por padrão. Para ligar, no config.json do servidor (nunca no pacote):
//   "assistente": { "ativo": true, "chave": "sk-ant-...", "modelo": "claude-opus-5-5" }
// e reiniciar o painel. O servidor precisa de saída para https://api.anthropic.com.
// Opcionais: "esforco" ("low" | "medium" | "high"), "limiteDiario" (perguntas por dia; acima
// disso tudo vai direto para a TI). Modelos mais baratos: "claude-sonnet-5-5", "claude-haiku-5-5".
//
// O que vai para a Anthropic: o manual, as perguntas frequentes, as novidades, o texto da
// dúvida e o perfil/loja de quem perguntou. Nunca senhas, IPs ou dados dos caixas.
import fs from 'node:fs';
import path from 'node:path';
import { RAIZ, config } from './config.js';
import { info, aviso } from './log.js';

const PADRAO = { ativo: false, chave: '', modelo: 'claude-opus-5-5', esforco: 'low', limiteDiario: 200 };
const ARQ_MANUAL = path.join(RAIZ, 'docs', 'manual-painel.md');
// Modelos que aceitam o "fallback" do servidor (se um filtro de segurança recusar, outro
// modelo responde na mesma chamada).
const COM_FALLBACK = new Set(['claude-opus-5-5', 'claude-opus-5', 'claude-fable-5-2', 'claude-fable-5-1', 'claude-sonnet-5-5']);

const opcoes = () => ({ ...PADRAO, ...(config.assistente || {}) });
const chave = () => String(opcoes().chave || '').trim();

let usadas = { dia: '', n: 0 };
const hoje = () => new Date().toISOString().slice(0, 10);

/** Para a tela das Configurações (nunca devolve a chave). */
export function situacao() {
  const o = opcoes();
  return {
    ativo: Boolean(o.ativo && chave()),
    temChave: Boolean(chave()),
    modelo: o.modelo,
    limiteDiario: o.limiteDiario,
    usadasHoje: usadas.dia === hoje() ? usadas.n : 0,
    manual: fs.existsSync(ARQ_MANUAL),
  };
}
export const ligado = () => situacao().ativo;

let cliente = null;
async function obterCliente() {
  if (cliente) return cliente;
  // Só carrega a biblioteca quando o assistente é ligado.
  const { default: Anthropic } = await import('@anthropic-ai/sdk');
  cliente = new Anthropic({ apiKey: chave(), timeout: 30_000, maxRetries: 1 });
  return cliente;
}

const ROTULO_PERFIL = { admin: 'TI / Administrador', gerente: 'Gerente', supervisor: 'Fiscal' };

function montarSistema({ perguntas, novidades }) {
  let manual = '';
  try {
    manual = fs.readFileSync(ARQ_MANUAL, 'utf8');
  } catch {}
  const faq = perguntas.length
    ? perguntas
        .map((q) => `P: ${q.pergunta}\nR: ${q.resposta}${q.anexos?.length ? '\n(Esta pergunta frequente tem foto ou vídeo: indique que a pessoa veja "Perguntas frequentes" na janela de Dúvidas.)' : ''}`)
        .join('\n\n')
    : '(nenhuma ainda)';
  const nov = novidades.length
    ? novidades.map((v) => `Versão ${v.versao}: ${v.itens.map((i) => `${i.titulo}: ${i.texto}`).join(' | ')}`).join('\n')
    : '(nenhuma)';
  return [
    'Você é o assistente de dúvidas do Painel Checkout, o painel que fiscais, gerentes e a TI de uma rede de supermercados usam para acompanhar os self-checkouts e PDVs das lojas.',
    'Responda em português do Brasil, em linguagem simples, curta e direta (no máximo uns 6 a 8 frases), como quem explica para um fiscal de loja.',
    'Use SOMENTE o que está no manual, nas perguntas frequentes e nas novidades abaixo. Não invente botões, telas, alertas nem procedimentos.',
    'Se a resposta não estiver nesse material, se for um problema num caixa específico, um pedido de senha, ou algo que só a TI resolve, responda com sabe = false e uma frase curta dizendo que a dúvida foi passada para a TI.',
    'Nunca peça nem repita senhas. Não dê instruções para mexer em configurações do sistema dos caixas.',
    '',
    '<manual>',
    manual,
    '</manual>',
    '',
    '<perguntas_frequentes>',
    faq,
    '</perguntas_frequentes>',
    '',
    '<novidades>',
    nov,
    '</novidades>',
  ].join('\n');
}

const FORMATO = {
  type: 'json_schema',
  schema: {
    type: 'object',
    properties: {
      sabe: { type: 'boolean', description: 'true se a resposta está no material; false se a dúvida deve ir para a TI' },
      resposta: { type: 'string', description: 'A resposta para quem perguntou' },
    },
    required: ['sabe', 'resposta'],
    additionalProperties: false,
  },
};

/**
 * Tenta responder a dúvida. Devolve { sabe, resposta } ou null (desligado, limite do dia,
 * erro, recusa): nesses casos a dúvida segue para a TI como sempre.
 * @param {{ texto: string, perfil: string, loja: number|null, perguntas: object[], novidades: object[] }} d
 */
export async function responder({ texto, perfil, loja, perguntas = [], novidades = [] }) {
  if (!ligado()) return null;
  const o = opcoes();
  if (usadas.dia !== hoje()) usadas = { dia: hoje(), n: 0 };
  if (usadas.n >= Number(o.limiteDiario || 0)) {
    aviso(`Assistente: limite de ${o.limiteDiario} perguntas por dia atingido; dúvida vai para a TI`);
    return null;
  }
  usadas.n++;
  try {
    const c = await obterCliente();
    const pedido = {
      model: o.modelo,
      max_tokens: 2000,
      // O material fica em cache entre as perguntas (paga bem menos a partir da segunda).
      system: [{ type: 'text', text: montarSistema({ perguntas, novidades }), cache_control: { type: 'ephemeral' } }],
      messages: [
        {
          role: 'user',
          content: `Quem pergunta: ${ROTULO_PERFIL[perfil] || 'Fiscal'}${loja ? ` da loja ${loja}` : ''}.\n\nDúvida:\n${texto}`,
        },
      ],
      output_config: { effort: o.esforco || 'low', format: FORMATO },
    };
    const r = COM_FALLBACK.has(o.modelo)
      ? await c.beta.messages.create({ ...pedido, betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' })
      : await c.messages.create(pedido);
    if (r.stop_reason === 'refusal' || r.stop_reason === 'max_tokens') return null;
    const bloco = r.content.find((b) => b.type === 'text');
    const dados = JSON.parse(bloco?.text || '{}');
    if (typeof dados.sabe !== 'boolean' || typeof dados.resposta !== 'string' || !dados.resposta.trim()) return null;
    info(`Assistente respondeu (${dados.sabe ? 'sabia' : 'passou para a TI'}; ${r.usage?.input_tokens ?? '?'}+${r.usage?.cache_read_input_tokens ?? 0} tokens de entrada)`);
    return { sabe: dados.sabe, resposta: dados.resposta.trim().slice(0, 3000) };
  } catch (e) {
    aviso(`Assistente com IA falhou (a dúvida vai para a TI): ${e?.status || ''} ${e?.message || e}`);
    return null;
  }
}
