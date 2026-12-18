// Vendas da loja (página /vendas do Gerente): período, tipo de caixa e o dashboard
// (vendas-painel.js, o mesmo da aba Indicadores do /admin). Os dados vêm de
// /api/gerente/vendas, que só responde para o Gerente e só com a loja dele.
'use strict';
const $ = (s) => document.querySelector(s);
const pad3 = (n) => String(n).padStart(3, '0');

function lerPref(chave, padrao) {
  try { return localStorage.getItem(`vendas.${chave}`) || padrao; } catch { return padrao; }
}
function gravarPref(chave, valor) {
  try { localStorage.setItem(`vendas.${chave}`, valor); } catch { /* sem armazenamento: só não lembra */ }
}

const escolha = {
  periodo: lerPref('periodo', 'hoje'),
  tipo: lerPref('tipo', 'todos'),
};
let timer = null;
const painel = window.VendasPainel.criar($('#painelVendas'), {
  medida: lerPref('medida', 'valor'),
  aoTrocarMedida: (m) => gravarPref('medida', m),
});

function marcar(grupo, attr, valor) {
  for (const b of document.querySelectorAll(`${grupo} button`)) b.setAttribute('aria-pressed', String(b.dataset[attr] === valor));
}

async function carregar() {
  clearTimeout(timer);
  try {
    const r = await fetch(`/api/gerente/vendas?periodo=${encodeURIComponent(escolha.periodo)}&tipo=${encodeURIComponent(escolha.tipo)}`);
    if (r.status === 401) return location.replace('/');
    const dados = await r.json().catch(() => ({}));
    if (r.status === 403) {
      if (dados.trocarSenha) return location.replace('/');
      return mostrarErro('Esta página é só para o Gerente da loja.');
    }
    if (!r.ok) throw new Error(dados.erro || `Erro ${r.status}`);
    $('#erro').hidden = true;
    $('#nomeLoja').textContent = `Loja ${pad3(dados.loja)}${dados.nomeLoja ? ` · ${dados.nomeLoja}` : ''} · ${dados.rotuloPeriodo}`;
    document.title = `Vendas · Loja ${pad3(dados.loja)} · Painel Checkout`;
    $('#tipos').hidden = !dados.temPdvNormal;
    marcar('#periodos', 'periodo', dados.periodo);
    const hora = new Date(dados.atualizadoEm).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
    $('#atualizado').textContent = dados.periodo === 'ontem' ? 'Dia fechado' : `Atualizado às ${hora} · a cada minuto`;
    painel.desenhar(dados);
  } catch (e) {
    mostrarErro(`Não foi possível carregar as vendas (${e.message}). Tentando de novo em 1 minuto.`);
  }
  // Período que inclui hoje: atualiza sozinho a cada minuto.
  if (escolha.periodo !== 'ontem') timer = setTimeout(carregar, 60_000);
}

function mostrarErro(texto) {
  $('#erro').textContent = texto;
  $('#erro').hidden = false;
}

function ligarGrupo(grupo, attr, chave) {
  marcar(grupo, attr, escolha[chave]);
  $(grupo).addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b || b.disabled || escolha[chave] === b.dataset[attr]) return;
    escolha[chave] = b.dataset[attr];
    gravarPref(chave, escolha[chave]);
    marcar(grupo, attr, escolha[chave]);
    carregar();
  });
}
ligarGrupo('#periodos', 'periodo', 'periodo');
ligarGrupo('#tipos', 'tipo', 'tipo');
window.temaTela?.ligar($('#btnTema'));
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && escolha.periodo !== 'ontem') carregar();
});

carregar();
