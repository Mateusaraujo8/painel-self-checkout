// Dados do dashboard de vendas: a página /vendas (Gerente, a loja dele) e a aba Indicadores do
// /admin (TI, uma loja ou a rede toda). Ranking dos caixas que mais e menos venderam, PDV normal
// x self, turnos das operadoras e a soma por operadora. Entram todos os caixas cadastrados,
// mesmo sem venda.
import * as indicadores from './indicadores.js';
import { estacoes } from './estacoes.js';
import * as vendasOperadoras from './vendas-operadoras.js';

const diaDe = (ms) => {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

/**
 * @param {{ de: number, ate: number, loja: number|null, tipo: 'self'|'pdv'|'todos', periodo?: string, rotuloPeriodo?: string }} p
 *   loja null = todas as lojas (só a TI).
 */
export function montar({ de, ate, loja, tipo, periodo = '', rotuloPeriodo = '' }) {
  const cad = estacoes.cadastro();
  const doEscopo = cad.caixas.filter((c) => loja == null || c.loja === loja);
  const temPdvNormal = doEscopo.some((c) => c.tipo === 'pdv');
  const temSelf = doEscopo.some((c) => c.tipo !== 'pdv');
  const r = indicadores.calcular({ de, ate, loja: loja ?? undefined, tipo });
  const vendidos = new Map(r.porCaixa.map((c) => [`${c.loja}-${c.pdv}`, c]));
  const nomesLojas = Object.fromEntries(cad.lojas.map((l) => [l.codigo, l.nome]));
  const caixas = doEscopo
    .filter((c) => tipo === 'todos' || (c.tipo === 'pdv') === (tipo === 'pdv'))
    .map((c) => {
      const v = vendidos.get(`${c.loja}-${c.pdv}`);
      return {
        loja: c.loja,
        pdv: c.pdv,
        tipo: c.tipo === 'pdv' ? 'pdv' : 'self',
        vendas: v?.vendas || 0,
        total: v?.total || 0,
        semValor: !!v?.semValor,
      };
    });

  // Operadoras e turnos: só PDV normal. Caixa que vendeu num dia sem as notas por operadora
  // (agente antes da 1.19) ou sem os turnos (antes da 1.20) entra na lista de pendentes.
  function porOperadora() {
    const pdvs = doEscopo.filter((c) => c.tipo === 'pdv');
    if (tipo === 'self' || !pdvs.length) return { operadoras: null, turnos: null };
    const ehPdv = new Set(pdvs.map((c) => `${c.loja}-${c.pdv}`));
    const deDia = diaDe(de);
    const ateDia = diaDe(ate);
    const ops = vendasOperadoras.daLoja(loja, deDia, ateDia, ehPdv);
    const turnos = vendasOperadoras.turnosDaLoja(loja, deDia, ateDia, ehPdv);
    const semNotas = new Set();
    const semTurnos = new Set();
    for (const [d, porCaixa] of Object.entries(indicadores.vendasNoPeriodo(deDia, ateDia))) {
      for (const [id, x] of Object.entries(porCaixa)) {
        if (!ehPdv.has(id) || !(x.v > 0)) continue;
        if (!ops.comNotas.has(`${d}|${id}`)) semNotas.add(id);
        if (!turnos.comTurnos.has(`${d}|${id}`)) semTurnos.add(id);
      }
    }
    const lista = (s) => [...s].map((id) => id.split('-').map(Number)).sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    return {
      turnos: turnos.lista,
      turnosPendentes: lista(semTurnos),
      operadoras: ops.lista,
      operadorasPendentes: lista(semNotas),
      operadorasDesde: vendasOperadoras.inicio(),
    };
  }

  return {
    loja,
    nomeLoja: loja == null ? '' : nomesLojas[loja] || '',
    // Várias lojas: a página mostra "Loja 001 · PDV 004" em vez de só "PDV 004".
    variasLojas: new Set(doEscopo.map((c) => c.loja)).size > 1,
    nomesLojas,
    periodo,
    rotuloPeriodo,
    de,
    ate,
    tipo,
    temPdvNormal: temPdvNormal && temSelf,
    atualizadoEm: Date.now(),
    totais: r.vendas,
    porDia: r.porDia.map(({ dia, vendas, total }) => ({ dia, vendas, total })),
    caixas,
    ...porOperadora(),
  };
}
