// Monta um painel descartável para os testes: copia o código para uma pasta temporária, com
// data\ vazio, config.json e usuários de teste próprios, e sobe o servidor numa porta livre.
// Nada do data\, log\ ou config.json de verdade é lido ou alterado.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const PROJETO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const TOKEN = 'token-de-teste-somente-local-123';
export const SENHAS = { ti: 'Prova!Painel-2026', fiscal: 'Outra#Senha-2026' };
const COPIAR = ['server', 'public', 'agent', 'vozes', 'novidades.json', 'package.json'];

function portaLivre() {
  return new Promise((ok, falha) => {
    const s = net.createServer();
    s.once('error', falha);
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => ok(port));
    });
  });
}

/** opcoes.porta: porta fixa (senão, uma livre); opcoes.config: campos a mais no config.json. */
export { portaLivre };

export async function subirPainel(opcoes = {}) {
  const raiz = fs.mkdtempSync(path.join(os.tmpdir(), 'painel-teste-'));
  for (const item of COPIAR) fs.cpSync(path.join(PROJETO, item), path.join(raiz, item), { recursive: true });
  // node_modules por junção (não copia 100 MB); o Windows cria sem precisar de administrador.
  fs.symlinkSync(path.join(PROJETO, 'node_modules'), path.join(raiz, 'node_modules'), 'junction');
  fs.writeFileSync(path.join(raiz, 'config.json'), JSON.stringify({ tokenAgente: TOKEN, versaoMinimaAgente: '1.0.0', instalarAgente: { ligado: false }, ...opcoes.config }));

  // Usuários: uma TI e um fiscal (supervisor), já com a senha definitiva.
  const script = `
    import * as u from './server/usuarios.js';
    u.criar('ti.teste', { perfil: 'admin', nome: 'TI Teste' });
    u.trocarSenha('ti.teste', ${JSON.stringify(SENHAS.ti)});
    u.criar('fiscal.teste', { perfil: 'supervisor', nome: 'Fiscal Teste' });
    u.trocarSenha('fiscal.teste', ${JSON.stringify(SENHAS.fiscal)});
    process.exit(0);`;
  execFileSync(process.execPath, ['--input-type=module', '-e', script], { cwd: raiz, stdio: 'pipe' });

  const porta = opcoes.porta || (await portaLivre());
  const proc = spawn(process.execPath, ['server/index.js'], { cwd: raiz, env: { ...process.env, PORTA: String(porta) }, stdio: 'pipe' });
  let saida = '';
  proc.stdout.on('data', (d) => (saida += d));
  proc.stderr.on('data', (d) => (saida += d));
  const url = `http://127.0.0.1:${porta}`;

  for (let i = 0; ; i++) {
    try {
      if ((await fetch(url + '/')).ok) break;
    } catch {
      // ainda subindo
    }
    if (i > 100 || proc.exitCode !== null) throw new Error(`O painel não subiu.\n${saida}`);
    await new Promise((r) => setTimeout(r, 100));
  }

  const painel = {
    url,
    raiz,
    porta,
    lerLog() {
      const pasta = path.join(raiz, 'log');
      return fs.existsSync(pasta) ? fs.readdirSync(pasta).filter((f) => f.endsWith('.log')).map((f) => fs.readFileSync(path.join(pasta, f), 'utf8')).join('') : '';
    },
    /** Pedido como se viesse da página do painel (mesma origem), com ou sem sessão. */
    async pedir(caminho, { metodo = 'GET', corpo, cookie, cabecalhos = {} } = {}) {
      const r = await fetch(url + caminho, {
        method: metodo,
        headers: { origin: url, ...(corpo !== undefined && { 'content-type': 'application/json' }), ...(cookie && { cookie }), ...cabecalhos },
        body: corpo !== undefined ? JSON.stringify(corpo) : undefined,
      });
      const texto = await r.text();
      let json;
      try {
        json = JSON.parse(texto);
      } catch {
        json = undefined;
      }
      return { status: r.status, json, texto, headers: r.headers };
    },
    async entrar(usuario, senha) {
      const r = await painel.pedir('/api/login', { metodo: 'POST', corpo: { usuario, senha } });
      if (r.status !== 200) throw new Error(`Login de ${usuario} falhou: ${r.status} ${r.texto}`);
      return /sessao=[^;]+/.exec(r.headers.get('set-cookie'))[0];
    },
    /** Mensagem de um agente de caixa (o mesmo formato que o agente.py manda a cada 5 s). */
    agente(msg, token = TOKEN) {
      return painel.pedir('/api/agente', { metodo: 'POST', corpo: { versao: '1.30.1', ...msg }, cabecalhos: { authorization: `Bearer ${token}` } });
    },
    async descer() {
      proc.kill();
      await new Promise((r) => (proc.exitCode !== null ? r() : proc.once('exit', r)));
      try {
        fs.unlinkSync(path.join(raiz, 'node_modules')); // só a junção, nunca o conteúdo
        fs.rmSync(raiz, { recursive: true, force: true });
      } catch {
        // pasta temporária: o Windows limpa depois
      }
    },
  };
  return painel;
}
