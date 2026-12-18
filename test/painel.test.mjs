// Testes básicos do painel: sobem o servidor de verdade numa pasta temporária e conferem os
// caminhos principais (páginas, login, permissões, agente, alertas, histórico e relatórios).
// Rodar: npm test   (o gerar-pacote.ps1 roda antes de montar o zip)
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { subirPainel, SENHAS, TOKEN } from './ambiente.mjs';

let p;
let ti;
let fiscal;
const esperar = (ms) => new Promise((r) => setTimeout(r, ms));

before(async () => {
  p = await subirPainel();
  ti = await p.entrar('ti.teste', SENHAS.ti);
  fiscal = await p.entrar('fiscal.teste', SENHAS.fiscal);
});
after(async () => {
  await p?.descer();
});

test('páginas abrem', async () => {
  for (const pagina of ['/', '/admin', '/vendas']) {
    const r = await p.pedir(pagina);
    assert.equal(r.status, 200, pagina);
    assert.match(r.texto, /<html/i, pagina);
  }
});

test('login: senha errada é recusada e sem sessão a API não responde', async () => {
  const errado = await p.pedir('/api/login', { metodo: 'POST', corpo: { usuario: 'fiscal.teste', senha: 'nao-e-essa-123' } });
  assert.equal(errado.status, 401);
  const semSessao = await p.pedir('/api/caixas');
  assert.equal(semSessao.status, 401);
  const comSessao = await p.pedir('/api/caixas', { cookie: fiscal });
  assert.equal(comSessao.status, 200);
});

test('pedido de outra origem é recusado (CSRF)', async () => {
  const r = await p.pedir('/api/login', { metodo: 'POST', corpo: { usuario: 'ti.teste', senha: SENHAS.ti }, cabecalhos: { origin: 'http://site-estranho.example' } });
  assert.equal(r.status, 403);
});

test('fiscal não entra nas rotas da TI', async () => {
  for (const rota of ['/api/admin/indicadores', '/api/admin/eventos', '/api/admin/vendas']) {
    const r = await p.pedir(rota, { cookie: fiscal });
    assert.ok([401, 403].includes(r.status), `${rota} deu ${r.status}`);
    const daTi = await p.pedir(rota, { cookie: ti });
    assert.equal(daTi.status, 200, `${rota} para a TI`);
  }
});

test('agente com token errado é recusado', async () => {
  const r = await p.agente({ loja: 99, pdv: 1 }, 'token-errado');
  assert.equal(r.status, 403);
});

test('agente conecta e o caixa aparece no painel', async () => {
  const r = await p.agente({ loja: 99, pdv: 1, status: 'livre' });
  assert.equal(r.status, 200, r.texto);
  assert.equal(r.json.id, '99-1');
  assert.equal(r.json.config.tipo, 'self');
  const caixas = (await p.pedir('/api/caixas', { cookie: ti })).json;
  const caixa = caixas.find((c) => c.id === '99-1');
  assert.ok(caixa, 'caixa 99-1 na lista');
  assert.equal(caixa.online, true);
});

test('alerta abre, fecha e vai para o Registro', async () => {
  const antes = Date.now() - 1000;
  await p.agente({ loja: 99, pdv: 1, alerta: { alerta: 'fiscal', mensagem: 'Teste: pediu a senha do fiscal' } });
  let caixa = (await p.pedir('/api/caixas', { cookie: ti })).json.find((c) => c.id === '99-1');
  assert.equal(caixa.alerta?.tipo, 'fiscal');

  await p.agente({ loja: 99, pdv: 1, alerta: null });
  caixa = (await p.pedir('/api/caixas', { cookie: ti })).json.find((c) => c.id === '99-1');
  assert.equal(caixa.alerta, null);

  const reg = await p.pedir(`/api/admin/eventos?caixa=99-1&de=${antes}&ate=${Date.now() + 1000}&resumo=1`, { cookie: ti });
  assert.equal(reg.status, 200);
  const tipos = reg.json.eventos.map((e) => e.tipo);
  assert.ok(tipos.includes('alerta'), `tipos: ${tipos}`);
  assert.ok(tipos.includes('alerta_fim'), `tipos: ${tipos}`);
  assert.ok(reg.json.resumo.alerta >= 1);
});

test('histórico do agente é aceito e entra nos Indicadores', async () => {
  const d = new Date(Date.now() - 864e5);
  const dia = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  const inicio = new Date(`${dia}T10:00:00`).getTime();
  const de = new Date(`${dia}T00:00:00`).getTime();
  const ate = de + 864e5 - 1;
  const enviar = () =>
    p.pedir('/api/agente/historico', {
      metodo: 'POST',
      corpo: { loja: 99, pdv: 1, versao: '1.30.1', dias: [{ dia, vendas: 42, total: 1234.5, chamados: [[inicio, inicio + 45_000]] }] },
      cabecalhos: { authorization: `Bearer ${TOKEN}` },
    });
  const alertasDoDia = async () =>
    (await p.pedir(`/api/admin/eventos?caixa=99-1&tipo=alerta&de=${de}&ate=${ate}`, { cookie: ti })).json.eventos.length;

  const r = await enviar();
  assert.equal(r.status, 200, r.texto);
  assert.equal(await alertasDoDia(), 1, 'o chamado do histórico virou alerta no Registro');
  const ind1 = await p.pedir(`/api/admin/indicadores?de=${de}&ate=${ate}`, { cookie: ti });
  assert.equal(ind1.status, 200, ind1.texto);

  // Mandar o mesmo histórico de novo não pode duplicar nada (o agente reenvia a cada 6 h).
  assert.equal((await enviar()).status, 200);
  assert.equal(await alertasDoDia(), 1, 'reenvio do histórico duplicou o alerta');
  const ind2 = await p.pedir(`/api/admin/indicadores?de=${de}&ate=${ate}`, { cookie: ti });
  assert.deepEqual(ind2.json, ind1.json, 'reenvio do histórico mudou os Indicadores');
});

test('Indicadores e Vendas recusam período acima de 400 dias', async () => {
  const ate = Date.now();
  for (const rota of ['indicadores', 'vendas']) {
    const r = await p.pedir(`/api/admin/${rota}?de=${ate - 401 * 864e5}&ate=${ate}`, { cookie: ti });
    assert.equal(r.status, 400, rota);
  }
});

test('fiscal não cadastra caixa', async () => {
  const r = await p.pedir('/api/caixas', { metodo: 'POST', corpo: { loja: 98, pdv: 1 }, cookie: fiscal });
  assert.ok([401, 403].includes(r.status), `fiscal criando caixa deu ${r.status}`);
});

test('nenhum erro no log do servidor', async () => {
  await esperar(300);
  const erros = p.lerLog().split('\n').filter((l) => l.includes('[ERRO]'));
  assert.deepEqual(erros, []);
});
