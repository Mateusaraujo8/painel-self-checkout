// Tara da balança de conferência no começo do dia: o fiscal deve tarar com a balança vazia
// (código de tara) antes da primeira venda. Regra só do painel; o caixa não é bloqueado.
//   pendente: o self está ligado, ainda não teve tara manual hoje e não teve venda
//   atrasada: teve venda hoje e ainda não teve tara manual
//   null:     tarado hoje, PDV normal, ou o caixa está sem sinal
// "Hoje" é o dia do servidor (o mesmo dia que o AcruxPDV usa para o trace do caixa).

/** Data local AAAA-MM-DD de um horário em ms. */
export function diaDe(t) {
  const d = new Date(t);
  const dd = String(d.getDate()).padStart(2, '0');
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  return `${d.getFullYear()}-${mm}-${dd}`;
}

/** Situação da tara do dia de um caixa: 'pendente' | 'atrasada' | null. */
export function situacaoTaraDia(caixa, agora = Date.now()) {
  if (!caixa || caixa.tipo === 'pdv' || !caixa.online || caixa.status === 'fechado') return null;
  const hoje = diaDe(agora);
  if (caixa.ultimaTaraEm && diaDe(caixa.ultimaTaraEm) === hoje) return null;
  return (Number(caixa.vendasHoje) || 0) > 0 ? 'atrasada' : 'pendente';
}
