// Cria a chave SSH do instalador do painel ("Instalar agente" na Saúde dos agentes).
//
// É uma chave SÓ do servidor do painel, separada da chave da TI (painel_self_ed25519/rsa). Nos
// caixas ela fica restrita (ver agent/linux/instalar.sh): só funciona vindo dos IPs dos painéis
// e só roda o receber-instalacao.pl, que instala apenas arquivos assinados pela chave do Painel
// Self. Duas chaves: ed25519 (caixas novos) e RSA (Slackware 14, que não aceita ed25519).
//
// Uso (na pasta do projeto, uma vez só):
//   node deploy\chave-instalador.mjs
// Depois: node deploy\assinar-agente.mjs, e reinstale o agente nos caixas pelo instalar-todos.ps1
// (uma vez) para eles passarem a aceitar a chave. As privadas ficam em %USERPROFILE%\.ssh; para
// a produção, copie as duas (sem o .pub) para o servidor 36 (ver CLAUDE.md).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const RAIZ = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PUB = path.join(RAIZ, 'agent', 'linux', 'chave-instalador.pub');
const PASTA = path.join(os.homedir(), '.ssh');
const CHAVES = [
  ['painel_self_instalador_ed25519', 'ed25519', {}],
  ['painel_self_instalador_rsa', 'rsa', { bits: 3072 }],
];

let ssh2;
try {
  ssh2 = (await import('ssh2')).default;
} catch {
  console.error('Falta o módulo ssh2: rode npm install na pasta do projeto.');
  process.exit(1);
}

fs.mkdirSync(PASTA, { recursive: true });
const publicas = [];
for (const [nome, tipo, opcoes] of CHAVES) {
  const arq = path.join(PASTA, nome);
  if (fs.existsSync(arq)) {
    console.log(`${arq} já existe (mantida).`);
  } else {
    const k = ssh2.utils.generateKeyPairSync(tipo, { ...opcoes, comment: 'painel-self-instalador' });
    fs.writeFileSync(arq, k.private, { mode: 0o600 });
    fs.writeFileSync(`${arq}.pub`, `${k.public}\n`);
    console.log(`Criada: ${arq}`);
  }
  publicas.push(fs.readFileSync(`${arq}.pub`, 'utf8').trim());
}
fs.writeFileSync(PUB, `${publicas.join('\n')}\n`);
console.log(`Públicas em ${PUB}.\nAgora: node deploy\\assinar-agente.mjs`);
