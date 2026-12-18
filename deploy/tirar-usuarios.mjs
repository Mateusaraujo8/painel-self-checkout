// Tira usuários (ex.: os de teste) do usuarios.json que vai no pacote. Usado pelo gerar-pacote.ps1:
//   node deploy\tirar-usuarios.mjs <caminho do usuarios.json> login1 login2 ...
import fs from 'node:fs';

const [arquivo, ...logins] = process.argv.slice(2);
if (!arquivo || !logins.length) {
  console.error('Uso: node tirar-usuarios.mjs <usuarios.json> login1 [login2 ...]');
  process.exit(1);
}
const texto = fs.readFileSync(arquivo, 'utf8').replace(/^﻿/, '');
const usuarios = JSON.parse(texto);
for (const l of logins) {
  const login = l.trim().toLowerCase();
  if (Object.hasOwn(usuarios, login)) {
    delete usuarios[login];
    console.log(`Usuário "${login}" fora do pacote.`);
  } else console.log(`Usuário "${login}" não estava no pacote.`);
}
fs.writeFileSync(arquivo, JSON.stringify(usuarios, null, 2));
