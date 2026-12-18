// Tema da tela (Escuro, Grafite, Preto ou Claro), escolhido em cada computador e guardado
// no navegador. Carregado no <head>, antes do CSS desenhar, para a página não piscar no
// tema errado. As cores de estado (alerta, venda, pagamento…) significam o mesmo em todos.
(function () {
  var TEMAS = [
    { id: 'escuro', nome: 'Escuro' },
    { id: 'grafite', nome: 'Grafite' },
    { id: 'preto', nome: 'Preto' },
    { id: 'claro', nome: 'Claro' },
  ];
  var raiz = document.documentElement;
  function valido(id) {
    for (var i = 0; i < TEMAS.length; i++) if (TEMAS[i].id === id) return TEMAS[i];
    return null;
  }
  function lido() {
    try { return valido(localStorage.getItem('tema')) || TEMAS[0]; } catch (e) { return TEMAS[0]; }
  }
  function aplicar(t) { raiz.dataset.tema = t.id; }
  aplicar(lido());

  var botoes = [];
  function rotular() {
    var t = valido(raiz.dataset.tema) || TEMAS[0];
    botoes.forEach(function (b) {
      var rot = b.querySelector('[data-tema-nome]');
      if (rot) rot.textContent = 'Tema: ' + t.nome;
      b.title = 'Tema da tela: ' + t.nome + '. Clique para trocar (fica guardado neste computador).';
      b.setAttribute('aria-label', 'Tema da tela: ' + t.nome + '. Trocar tema');
    });
  }
  // Botão: cada clique passa para o próximo tema.
  window.temaTela = {
    ligar: function (botao, anunciar) {
      if (!botao) return;
      botoes.push(botao);
      rotular();
      botao.addEventListener('click', function () {
        var atual = valido(raiz.dataset.tema) || TEMAS[0];
        var prox = TEMAS[(TEMAS.indexOf(atual) + 1) % TEMAS.length];
        aplicar(prox);
        try { localStorage.setItem('tema', prox.id); } catch (e) {}
        rotular();
        if (anunciar) anunciar('Tema ' + prox.nome);
      });
    },
  };
  // Outra aba (painel e /admin abertos juntos) trocou o tema: acompanha.
  addEventListener('storage', function (e) {
    if (e.key === 'tema') { aplicar(lido()); rotular(); }
  });
})();
