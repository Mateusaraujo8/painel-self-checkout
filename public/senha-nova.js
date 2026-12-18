// Primeiro acesso: quem entrou com a senha provisória do cadastro precisa criar a própria
// antes de usar o painel ou as Configurações. O servidor também bloqueia o resto até a troca.
const $ = (s) => document.querySelector(s);

/**
 * Mostra a tela "Crie a sua senha" e resolve quando a senha nova for salva.
 * `provisoria`: a senha que a pessoa acabou de digitar no login. Sem ela (página recarregada),
 * o campo da senha provisória aparece para ser preenchido.
 */
export function pedirSenhaNova({ nome = '', provisoria = '' } = {}) {
  const tela = $('#telaSenha');
  const form = $('#formSenha');
  const campoAtual = $('#senhaAtualCampo');
  const erro = $('#erroSenha');
  form.reset();
  erro.textContent = '';
  $('#senhaQuem').textContent = nome ? `Olá, ${nome}. ` : '';
  campoAtual.hidden = Boolean(provisoria);
  form.atual.required = !provisoria;
  $('#telaLogin').hidden = true;
  tela.hidden = false;
  (provisoria ? form.nova : form.atual).focus();

  return new Promise((pronto) => {
    const enviar = async (e) => {
      e.preventDefault();
      erro.textContent = '';
      const atual = provisoria || form.atual.value;
      const nova = form.nova.value;
      if (nova !== form.repetir.value) {
        erro.textContent = 'As duas senhas novas não são iguais. Digite de novo.';
        form.repetir.value = '';
        form.repetir.focus();
        return;
      }
      const botao = form.querySelector('button[type=submit]');
      botao.disabled = true;
      try {
        const r = await fetch('/api/minha-senha', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ atual, nova }),
        });
        const corpo = await r.json().catch(() => ({}));
        if (r.status === 401) return location.reload(); // sessão terminou: volta ao login
        if (!r.ok) {
          erro.textContent = corpo.erro || 'Não foi possível salvar a senha.';
          if (corpo.campo === 'atual') {
            // A provisória guardada não valeu (ex.: a TI gerou outra): pede para digitar.
            provisoria = '';
            campoAtual.hidden = false;
            form.atual.required = true;
            form.atual.value = '';
            form.atual.focus();
          } else {
            form.nova.select();
            form.nova.focus();
          }
          return;
        }
        form.removeEventListener('submit', enviar);
        form.reset();
        tela.hidden = true;
        pronto();
      } catch {
        erro.textContent = 'Sem resposta do servidor. Tente de novo.';
      } finally {
        botao.disabled = false;
      }
    };
    form.addEventListener('submit', enviar);
  });
}

// "Sair" na tela de senha nova: encerra a sessão e volta ao login.
document.querySelector('#btnSairSenha')?.addEventListener('click', async () => {
  await fetch('/api/logout', { method: 'POST' });
  location.reload();
});
