import fs from 'node:fs';
import path from 'node:path';
import { RAIZ } from './config.js';

const pasta = path.join(RAIZ, 'log');
fs.mkdirSync(pasta, { recursive: true });

// Logs diários (AAAA-MM-DD.log) ficam 90 dias; antes cresciam ~1 MB por dia para sempre.
const DIAS_GUARDADOS = 90;
function apagarAntigos() {
  try {
    const corte = new Date(Date.now() - DIAS_GUARDADOS * 864e5);
    const p = (n) => String(n).padStart(2, '0');
    const limite = `${corte.getFullYear()}-${p(corte.getMonth() + 1)}-${p(corte.getDate())}.log`;
    for (const f of fs.readdirSync(pasta)) {
      if (/^\d{4}-\d{2}-\d{2}\.log$/.test(f) && f < limite) fs.unlinkSync(path.join(pasta, f));
    }
  } catch {
    // Sem permissão ou arquivo em uso: tenta de novo na próxima vez.
  }
}
setTimeout(apagarAntigos, 60e3).unref();
setInterval(apagarAntigos, 12 * 3600e3).unref();

// Rodando escondido (tarefa agendada), a saída do node vai para log\console.log, que repetia
// cada linha do log diário e só crescia. Agora só vai para a tela quando há uma tela; o
// console.log fica com o que o próprio Node escreve (erros que derrubam o painel).
const naTela = Boolean(process.stdout.isTTY);

function arquivoDoDia() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return path.join(pasta, `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}.log`);
}

export function log(nivel, mensagem) {
  // Uma linha por evento: quebras de linha e caracteres de controle vindos de fora (login
  // digitado, mensagem de agente) não conseguem forjar linhas falsas no log.
  const limpa = String(mensagem).replace(/[\r\n]+/g, ' | ').replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, ' ');
  const linha = `${new Date().toISOString()} [${nivel}] ${limpa}`;
  if (naTela) console.log(linha);
  fs.appendFile(arquivoDoDia(), linha + '\n', () => {});
}

export const info = (m) => log('INFO', m);
export const aviso = (m) => log('AVISO', m);
export const erro = (m) => log('ERRO', m);
