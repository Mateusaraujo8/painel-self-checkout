// Assina os arquivos do agente (agent/linux/agente.py e agente.pl) para a "Atualizar" do painel.
//
// O painel fala com os caixas por HTTP: sem assinatura, qualquer um no meio do caminho (ou um
// painel invadido) poderia mandar código para os caixas, e o ajudante da balança roda como root.
// O agente só instala um arquivo assinado com a chave abaixo, que fica SÓ nesta máquina (fora do
// projeto e do pacote). A chave pública vai embutida no próprio agente (CHAVE_ATUALIZACAO).
//
// Uso (na pasta do projeto), depois de mudar o agente:
//   node deploy\assinar-agente.mjs            -> grava agent\linux\assinaturas.json
//   node deploy\assinar-agente.mjs --conferir -> só diz se as assinaturas valem para os arquivos atuais
//   node deploy\assinar-agente.mjs --gerar    -> cria a chave (uma vez só; não sobrescreve)
// Também assina o pacote do "Instalar agente" (agente, instalar.sh, conf, receber-instalacao.pl e
// chave-instalador.pub), quando a chave do instalador existe (node deploy\chave-instalador.mjs).
// O deploy\gerar-pacote.ps1 roda este script antes de montar o pacote.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const RAIZ = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PASTA = path.join(RAIZ, 'agent', 'linux');
const PRIVADA = path.join(os.homedir(), '.ssh', 'painel_self_assinatura_agente.pem');
const PUBLICA = path.join(PASTA, 'chave-atualizacao.pem');
const SAIDA = path.join(PASTA, 'assinaturas.json');
const ARQUIVOS = ['agente.py', 'agente.pl'];
// "Instalar agente" pelo painel: o receber-instalacao.pl do caixa só instala estes arquivos se
// todos tiverem assinatura (fica em assinaturas.json, chave "instalacao").
const INSTALACAO = ['agente.py', 'agente.pl', 'agente.conf', 'instalar.sh', 'painel-self-agente.service', 'receber-instalacao.pl', 'chave-instalador.pub'];

const sair = (texto) => {
  console.error(texto);
  process.exit(1);
};

if (process.argv.includes('--gerar')) {
  if (fs.existsSync(PRIVADA)) sair(`A chave já existe (${PRIVADA}). Não sobrescrevo: os agentes instalados confiam nela.`);
  const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 3072, publicExponent: 65537 });
  fs.mkdirSync(path.dirname(PRIVADA), { recursive: true });
  fs.writeFileSync(PRIVADA, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
  fs.writeFileSync(PUBLICA, publicKey.export({ type: 'spki', format: 'pem' }).replace(/\r/g, ''));
  const n = Buffer.from(publicKey.export({ format: 'jwk' }).n, 'base64url').toString('hex');
  console.log(`Chave criada: ${PRIVADA}\nPública: ${PUBLICA}\nCHAVE_ATUALIZACAO (módulo, hex):\n${n}`);
  process.exit(0);
}

if (!fs.existsSync(PUBLICA)) sair(`Falta ${PUBLICA} (crie a chave com --gerar).`);
const publica = crypto.createPublicKey(fs.readFileSync(PUBLICA));
const modulo = Buffer.from(publica.export({ format: 'jwk' }).n, 'base64url').toString('hex');

function dadosDe(nome) {
  const bytes = fs.readFileSync(path.join(PASTA, nome));
  if (bytes.includes(13)) sair(`${nome} tem fim de linha CRLF: converta para LF antes de assinar.`);
  const texto = bytes.toString('utf8');
  const versao = texto.match(/\bVERSAO\s*=\s*'([^']+)'/)?.[1];
  if (!versao) sair(`${nome}: não achei VERSAO.`);
  // O agente confere com a chave que ele mesmo traz: ela tem de ser a desta máquina.
  const embutida = texto.match(/\bCHAVE_ATUALIZACAO\s*=\s*'([0-9a-f]+)'/)?.[1];
  if (embutida !== modulo) sair(`${nome}: CHAVE_ATUALIZACAO não é a chave pública de ${PUBLICA}.`);
  return { bytes, versao, sha256: crypto.createHash('sha256').update(bytes).digest('hex') };
}

function bytesInstalacao(nome) {
  const bytes = fs.readFileSync(path.join(PASTA, nome));
  if (bytes.includes(13)) sair(`${nome} tem fim de linha CRLF: converta para LF antes de assinar.`);
  if (nome === 'receber-instalacao.pl' && bytes.toString('utf8').match(/my \$CHAVE = '([0-9a-f]+)'/)?.[1] !== modulo) {
    sair(`receber-instalacao.pl: a chave embutida não é a de ${PUBLICA}.`);
  }
  return bytes;
}
const temInstalador = fs.existsSync(path.join(PASTA, 'chave-instalador.pub'));

if (process.argv.includes('--conferir')) {
  const atuais = fs.existsSync(SAIDA) ? JSON.parse(fs.readFileSync(SAIDA, 'utf8')) : {};
  let ok = true;
  for (const nome of ARQUIVOS) {
    const d = dadosDe(nome);
    const a = atuais[nome];
    const vale = a && a.sha256 === d.sha256 && crypto.verify('sha256', d.bytes, publica, Buffer.from(a.assinatura, 'base64'));
    console.log(`${nome} ${d.versao}: ${vale ? 'assinatura OK' : 'SEM assinatura válida'}`);
    ok &&= Boolean(vale);
  }
  if (temInstalador) {
    for (const nome of INSTALACAO) {
      const bytes = bytesInstalacao(nome);
      const a = atuais.instalacao?.[nome];
      const vale = a && a.sha256 === crypto.createHash('sha256').update(bytes).digest('hex') && crypto.verify('sha256', bytes, publica, Buffer.from(a.assinatura, 'base64'));
      console.log(`instalação: ${nome}: ${vale ? 'assinatura OK' : 'SEM assinatura válida'}`);
      ok &&= Boolean(vale);
    }
  }
  process.exit(ok ? 0 : 1);
}

if (!fs.existsSync(PRIVADA)) sair(`Falta a chave privada ${PRIVADA}: só a máquina que tem a chave assina o agente.`);
const privada = crypto.createPrivateKey(fs.readFileSync(PRIVADA));
const assinaturas = {};
for (const nome of ARQUIVOS) {
  const d = dadosDe(nome);
  const assinatura = crypto.sign('sha256', d.bytes, privada);
  if (!crypto.verify('sha256', d.bytes, publica, assinatura)) sair('A chave privada não corresponde à pública.');
  assinaturas[nome] = { versao: d.versao, sha256: d.sha256, assinatura: assinatura.toString('base64') };
  console.log(`${nome} ${d.versao}: assinado`);
}
if (temInstalador) {
  assinaturas.instalacao = {};
  for (const nome of INSTALACAO) {
    const bytes = bytesInstalacao(nome);
    assinaturas.instalacao[nome] = {
      sha256: crypto.createHash('sha256').update(bytes).digest('hex'),
      assinatura: crypto.sign('sha256', bytes, privada).toString('base64'),
    };
  }
  console.log(`Instalação pelo painel: ${INSTALACAO.length} arquivos assinados`);
} else {
  console.log('Instalação pelo painel: sem agent\\linux\\chave-instalador.pub (crie com node deploy\\chave-instalador.mjs); não assinada.');
}
fs.writeFileSync(SAIDA, JSON.stringify(assinaturas, null, 2) + '\n');
