// Estado de todos os caixas — o equivalente à tabela tbCheckout do Acrux.
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { RAIZ, config } from './config.js';
import { info, aviso } from './log.js';
import * as eventos from './eventos.js';
import { diaDe, situacaoTaraDia } from './tara-dia.js';

const ARQUIVO = path.join(RAIZ, 'data', 'checkouts.json');

export const TIPOS_ALERTA = {
  ajuda: { rotulo: 'Cliente pediu ajuda', prioridade: 2 },
  chamado: { rotulo: 'Self chamou o fiscal', prioridade: 2 },
  fiscal: { rotulo: 'Pede senha do fiscal', prioridade: 2 },
  mensagem: { rotulo: 'Mensagem parada na tela', prioridade: 2 },
  idade: { rotulo: 'Produto com restrição de idade', prioridade: 2 },
  peso: { rotulo: 'Divergência de peso', prioridade: 2 },
  cancelamento: { rotulo: 'Cancelamento de item (precisa do fiscal)', prioridade: 2 },
  // Agente 1.23+: cartão recusado 2 vezes ou mais na mesma compra (cliente travado no self).
  pagamento: { rotulo: 'Pagamento recusado', prioridade: 2 },
  // Agente 1.24+: cartão aprovado e a venda não terminou (AcruxPDV travou/reiniciou depois de
  // cobrar): o self fica em "Pagamento do documento iniciado" com R$ 0,00. Fiscal: OK e Espaço.
  pagamento_preso: { rotulo: 'Venda parada após o cartão', prioridade: 2 },
  erro: { rotulo: 'Erro no caixa', prioridade: 3 },
  sem_papel: { rotulo: 'Impressora sem papel', prioridade: 1 },
  // A tara do fim da venda foi feita com peso em cima (sacola): a próxima venda começa errada.
  balanca: { rotulo: 'Balança ficou com peso', prioridade: 1 },
  // Agente 1.23+: a tara do fim da venda falhou 2 vezes seguidas (balança ou cabo com problema).
  balanca_falha: { rotulo: 'Balança não responde', prioridade: 1 },
  // Já vendeu hoje sem tara da balança de conferência (aberto pelo servidor, ver tara-dia.js).
  tara: { rotulo: 'Venda sem tara da balança', prioridade: 2 },
};

class Estado extends EventEmitter {
  constructor() {
    super();
    /** @type {Map<string, object>} */
    this.caixas = new Map();
    /** Alertas recebidos que ainda não apareceram (espera da balança). @type {Map<string, {tipo: string, desde: number}>} */
    this.pendentes = new Map();
    this.carregar();
    setInterval(() => this.varrerOffline(), 2000).unref();
  }

  static id(loja, pdv) {
    return `${Number(loja)}-${Number(pdv)}`;
  }

  carregar() {
    if (!fs.existsSync(ARQUIVO)) return;
    try {
      for (const c of JSON.parse(fs.readFileSync(ARQUIVO, 'utf8'))) {
        // Ao reiniciar o servidor, ninguém está conectado ainda.
        this.caixas.set(c.id, { ...c, online: false, conectado: false });
      }
      info(`${this.caixas.size} caixas carregados de data/checkouts.json`);
    } catch (e) {
      aviso(`Não foi possível ler ${ARQUIVO}: ${e.message}`);
    }
  }

  // Grava no máximo 1 s depois de uma mudança de verdade (alerta, cadastro, conexão). O sinal
  // de vida dos caixas (último contato, vendas do dia) espera até 30 s: com 100 caixas ele
  // regravava o arquivo quase todo segundo, gigabytes por dia num disco que já falhou (12/12).
  // (O timer não é reiniciado a cada mudança: com dezenas de agentes ele nunca dispararia.)
  salvar(atraso = 1000) {
    const quando = Date.now() + atraso;
    if (this._timerSalvar) {
      if (this._quandoSalvar <= quando) return;
      clearTimeout(this._timerSalvar);
    }
    this._quandoSalvar = quando;
    this._timerSalvar = setTimeout(() => {
      this._timerSalvar = null;
      try {
        fs.mkdirSync(path.dirname(ARQUIVO), { recursive: true });
        // Grava num temporário e troca: um desligamento no meio não corrompe a lista.
        const tmp = ARQUIVO + '.tmp';
        fs.writeFileSync(tmp, JSON.stringify([...this.caixas.values()]));
        fs.renameSync(tmp, ARQUIVO);
      } catch (e) {
        aviso(`Não foi possível gravar ${ARQUIVO}: ${e.message}`);
      }
    }, atraso);
  }

  lista() {
    return [...this.caixas.values()].sort((a, b) => a.loja - b.loja || a.pdv - b.pdv);
  }

  obter(id) {
    return this.caixas.get(id);
  }

  /**
   * Tara do dia (ver tara-dia.js): marca a situação no caixa e registra no Registro de ações
   * uma vez por dia e por situação ("pendente" ao ligar sem tara, "atrasada" ao vender sem tara).
   */
  avaliarTara(caixa) {
    const agora = Date.now();
    const tara = situacaoTaraDia(caixa, agora);
    const hoje = diaDe(agora);
    const novo = { ...caixa, tara };
    if (tara && (caixa.taraAvisoDia !== hoje || caixa.taraAvisoFase !== tara)) {
      const tipo = tara === 'atrasada' ? 'tara_atrasada' : 'tara_pendente';
      const detalhe =
        tara === 'atrasada'
          ? 'Vendeu sem tarar a balança de conferência no dia'
          : 'Caixa ligado sem tara da balança de conferência no dia';
      eventos.registrar(tipo, { caixa: caixa.id, detalhe });
      info(`Tara do dia no caixa ${caixa.id}: ${tara}`);
      novo.taraAvisoDia = hoje;
      novo.taraAvisoFase = tara;
    }
    // Fila de alertas: só "atrasada" (já vendeu sem tara). O aviso "pendente" fica no cartão:
    // os selfs fechados também aparecem como livres, e a fila ficaria cheia sem ninguém no caixa.
    // Alerta do caixa (cliente, peso...) tem prioridade; o da tara volta quando ele acabar.
    // "Liberar" tira o alerta pelo resto do dia (o aviso no cartão continua até a tara).
    if (tara === 'atrasada' && !novo.alerta && novo.taraLiberadaDia !== hoje) {
      const def = TIPOS_ALERTA.tara;
      novo.alerta = {
        tipo: 'tara',
        rotulo: def.rotulo,
        prioridade: def.prioridade,
        mensagem: 'Já vendeu hoje sem tarar a balança de conferência. Tare com a balança vazia (código de tara).',
        desde: agora,
        atendidoPor: null,
      };
    } else if (tara !== 'atrasada' && novo.alerta?.tipo === 'tara') {
      novo.alerta = null;
    }
    return novo;
  }

  atualizar(id, mudancas, atrasoSalvar) {
    const atual = this.caixas.get(id);
    if (!atual) return;
    const novo = this.avaliarTara({ ...atual, ...mudancas });
    this.caixas.set(id, novo);
    this.emit('mudou', novo);
    this.salvar(atrasoSalvar);
    return novo;
  }

  registrar({ loja, pdv, nome, versao, ip, portaVnc }) {
    const id = Estado.id(loja, pdv);
    const anterior = this.caixas.get(id);
    const caixa = {
      status: 'livre',
      operador: null,
      alerta: null,
      vendasHoje: 0,
      totalHoje: 0,
      ...anterior,
      id,
      loja: Number(loja),
      pdv: Number(pdv),
      nome: nome || `PDV ${String(pdv).padStart(3, '0')}`,
      versao,
      ip,
      portaVnc: Number(portaVnc) || config.portaVncPadrao,
      online: true,
      conectado: true,
      ultimoContato: Date.now(),
    };
    this.caixas.set(id, caixa);
    this.emit('mudou', caixa);
    this.salvar();
    return caixa;
  }

  heartbeat(id, dados = {}) {
    const permitidos = ['status', 'operador', 'vendasHoje', 'totalHoje', 'fonteVendas', 'fiscal'];
    const mudancas = { ultimoContato: Date.now(), online: true };
    for (const k of permitidos) if (k in dados) mudancas[k] = dados[k];
    // Status e operador mudam pouco e importam ao reiniciar; o resto é só sinal de vida.
    const atual = this.caixas.get(id);
    const importante = !atual || atual.online !== true || ['status', 'operador', 'fiscal'].some((k) => k in mudancas && JSON.stringify(atual[k]) !== JSON.stringify(mudancas[k]));
    return this.atualizar(id, mudancas, importante ? 1000 : 30000);
  }

  abrirAlerta(id, { tipo, mensagem }) {
    const caixa = this.caixas.get(id);
    if (!caixa) return;
    const def = TIPOS_ALERTA[tipo] || TIPOS_ALERTA.erro;
    // Agente 1.25+: a tara do fim da venda ficou MAIS LEVE que o zero (cliente tirou muitas sacolas
    // do suporte que fica em cima da balança): mesmo tipo e prioridade, rótulo certo.
    const rotulo = tipo === 'balanca' && /mais leve/i.test(mensagem || '') ? 'Balança ficou mais leve' : def.rotulo;
    // Alertas com espera: só aparecem se continuarem por um tempo (o agente reenvia a cada 5 s;
    // se sumir antes, nunca aparece nem conta nos indicadores).
    //   balança: segundosEsperaBalanca
    //   senha do fiscal no PDV normal: segundosEsperaFiscalPdv
    const espera =
      tipo === 'balanca' ? config.segundosEsperaBalanca : tipo === 'fiscal' && caixa.tipo === 'pdv' ? config.segundosEsperaFiscalPdv : 0;
    if (espera > 0 && caixa.alerta?.tipo !== tipo) {
      const pend = this.pendentes.get(id);
      if (pend?.tipo !== tipo) {
        this.pendentes.set(id, { tipo, desde: Date.now() });
        return;
      }
      if (Date.now() - pend.desde < espera * 1000) return;
    }
    this.pendentes.delete(id);
    // Se já existe alerta aberto, mantém o horário original (fila por antiguidade).
    const continua = caixa.alerta && caixa.alerta.tipo !== 'tara';
    const desde = continua ? caixa.alerta.desde : Date.now();
    // O motivo mudou no mesmo atendimento (ex.: senha do fiscal -> cancelamento de item): quem
    // já está indo continua "a caminho". Antes voltava para o topo da fila como se ninguém
    // tivesse ido, e outro fiscal era chamado. Só um motivo mais grave pede atenção de novo.
    const manterAtendido = continua && caixa.alerta.atendidoPor && def.prioridade <= caixa.alerta.prioridade;
    const atendido = manterAtendido ? { atendidoPor: caixa.alerta.atendidoPor, atendidoEm: caixa.alerta.atendidoEm } : { atendidoPor: null };
    info(`Alerta ${tipo} no caixa ${id}: ${mensagem || rotulo}`);
    if (caixa.alerta?.tipo !== tipo) eventos.registrar('alerta', { caixa: id, alerta: tipo, detalhe: rotulo });
    return this.atualizar(id, {
      alerta: { tipo, rotulo, prioridade: def.prioridade, mensagem: mensagem || '', desde, ...atendido },
    });
  }

  atenderAlerta(id, usuario) {
    const caixa = this.caixas.get(id);
    if (!caixa?.alerta) return;
    info(`Alerta do caixa ${id} em atendimento por ${usuario}`);
    return this.atualizar(id, { alerta: { ...caixa.alerta, atendidoPor: usuario, atendidoEm: Date.now() } });
  }

  fecharAlerta(id, motivo) {
    this.pendentes.delete(id);
    const caixa = this.caixas.get(id);
    if (!caixa?.alerta) return;
    const duracao = Math.round((Date.now() - caixa.alerta.desde) / 1000);
    info(`Alerta do caixa ${id} encerrado (${motivo}) após ${duracao}s`);
    // Liberar pelo painel é registrado por quem liberou (index.js), com o usuário.
    if (motivo === 'resolvido no caixa') {
      eventos.registrar('alerta_fim', { caixa: id, alerta: caixa.alerta.tipo, segundos: duracao, detalhe: `${caixa.alerta.rotulo} · aberto por ${duracao}s` });
    }
    const eraTara = caixa.alerta.tipo === 'tara';
    return this.atualizar(id, { alerta: null, ...(eraTara && { taraLiberadaDia: diaDe(Date.now()) }) });
  }

  desconectou(id) {
    this.atualizar(id, { conectado: false });
  }

  remover(id) {
    if (this.caixas.delete(id)) {
      this.emit('removido', id);
      this.salvar();
    }
  }

  varrerOffline() {
    const limite = Date.now() - config.segundosOffline * 1000;
    for (const c of this.caixas.values()) {
      if (c.online && c.ultimoContato < limite) {
        aviso(`Sem conexão loja ${c.loja} PDV ${c.pdv} IP ${c.ip}`);
        this.atualizar(c.id, { online: false });
      }
    }
  }
}

export const estado = new Estado();
export const idCaixa = Estado.id;
