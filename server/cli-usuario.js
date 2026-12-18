// Gerencia os usuários do painel pela linha de comando, no servidor.
//   npm run usuario -- criar joao [ti|gerente|fiscal] ["Nome Completo"] [loja]   (ti = TI / Administrador; gerente exige a loja)
//   npm run usuario -- senha joao
//   npm run usuario -- remover joao
//   npm run usuario -- listar
// "criar" gera uma senha provisória e mostra uma vez; no primeiro acesso a pessoa cria a dela.
// "senha" pede a senha no terminal (não aparece na tela) para não ficar no histórico.
import readline from 'node:readline';
import * as usuarios from './usuarios.js';

function perguntarSenha(texto) {
  return new Promise((ok) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    rl._writeToOutput = (s) => {
      if (s.startsWith(texto)) rl.output.write(texto);
    };
    rl.question(texto, (resp) => {
      rl.output.write('\n');
      rl.close();
      ok(resp);
    });
  });
}

async function senhaConfirmada() {
  // Permite automatizar: SENHA_USUARIO=... npm run usuario -- criar x
  if (process.env.SENHA_USUARIO) return process.env.SENHA_USUARIO;
  const a = await perguntarSenha('Senha: ');
  const b = await perguntarSenha('Repita a senha: ');
  if (a !== b) throw new Error('As senhas não conferem');
  return a;
}

const [acao, login, perfil, nome, loja] = process.argv.slice(2);
try {
  if (acao === 'criar' && login) {
    const senha = usuarios.criar(login, { perfil: perfil || 'supervisor', nome, loja });
    console.log(`Usuário "${login}" criado (${perfil || 'supervisor'}).`);
    console.log(`Senha provisória: ${senha}`);
    console.log('Passe a senha à pessoa. No primeiro acesso ela vai ter que criar a própria senha.');
  } else if (acao === 'senha' && login) {
    usuarios.trocarSenha(login, await senhaConfirmada());
    console.log(`Senha de "${login}" alterada.`);
  } else if (acao === 'remover' && login) {
    usuarios.remover(login);
    console.log(`Usuário "${login}" removido.`);
  } else if (acao === 'listar') {
    const l = usuarios.listar();
    if (!l.length) console.log('Nenhum usuário cadastrado.');
    for (const u of l) console.log(`${u.login.padEnd(20)} ${u.perfil.padEnd(11)} ${u.nome}`);
  } else {
    console.log('uso: npm run usuario -- criar LOGIN [ti|gerente|fiscal] ["Nome"] [loja] | senha LOGIN | remover LOGIN | listar');
    process.exitCode = 1;
  }
} catch (e) {
  console.error(`Erro: ${e.message}`);
  process.exitCode = 1;
}
