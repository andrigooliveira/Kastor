/* As telas do instalador e do desinstalador. Quem faz o trabalho é
   desktop-tauri/app/src/tela.rs; aqui só se pergunta e se mostra. */
const $ = (s) => document.querySelector(s), app = $('#app');
const call = (cmd, a) => window.__TAURI_INTERNALS__.invoke(cmd, a);
async function pede(name, arg = null) { const r = await call('tela', { name, arg }); if (r.error) throw new Error(r.error); return r.ok; }
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
const mb = (n) => n >= 1e9 ? (n / 1e9).toLocaleString('pt-BR', { maximumFractionDigits: 1 }) + ' GB' : Math.max(1, Math.ceil(n / 1e6)) + ' MB';
const qt = (n, um, muitos) => `${n.toLocaleString('pt-BR')} ${n === 1 ? um : muitos}`;
const I = (d) => `<svg viewBox="0 0 24 24" aria-hidden="true">${d}</svg>`;
const ic = {
  baixar: I('<path d="M12 3v12m-5-5 5 5 5-5M5 21h14"/>'), pasta: I('<path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"/>'), x: I('<path d="M18 6 6 18M6 6l12 12"/>'), menos: I('<path d="M5 12h14"/>'), ok: I('<path d="M20 6 9 17l-5-5"/>'),
  reparar: I('<path d="M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8"/><path d="M21 3v5h-5M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16"/><path d="M8 16H3v5"/>'),
  lixo: I('<path d="M3 6h18M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2M10 11v6M14 11v6"/>'),
  nuvem: I('<path d="m17 15-5.5 5.5L9 18"/><path d="M5 17.743A7 7 0 1 1 15.71 10h1.79a4.5 4.5 0 0 1 1.5 8.742"/>'),
};
const MARCA = '<svg class="marca" viewBox="0 0 102 101" aria-hidden="true"><path d="M43.9325 43.2979H7.69237C3.44359 43.2979 0 46.7351 0 50.9743V64.0506C0 68.2905 3.44442 71.727 7.69237 71.727H28.484V92.4805C28.484 96.7205 31.9284 100.157 36.1763 100.157H49.2797C53.5285 100.157 56.972 96.7197 56.972 92.4805V56.3113C56.972 49.1242 51.1336 43.2979 43.9316 43.2979H43.9325Z"/><path d="M38.5388 2.24862L29.2733 11.4949C26.2696 14.4924 26.2696 19.3532 29.2733 22.3516L38.5388 31.5979C41.5425 34.5954 46.4134 34.5954 49.4179 31.5979L64.1234 16.9228L49.4179 2.24862C46.4142 -0.748888 41.5433 -0.748888 38.5388 2.24862Z"/><path d="M84.2673 37.0259L69.5619 51.7009C66.5582 54.6984 66.5582 59.5592 69.5619 62.5576L78.8273 71.8039C81.8311 74.8014 86.702 74.8014 89.7065 71.8039L98.972 62.5576C101.976 59.5601 101.976 54.6992 98.972 51.7009L84.2665 37.0259H84.2673Z"/><path d="M98.9726 11.4949L89.7072 2.24862C86.7035 -0.748888 81.8326 -0.748888 78.828 2.24862L64.1226 16.9237L84.2672 37.0266L98.9726 22.3516C101.976 19.3541 101.976 14.4932 98.9726 11.4949Z"/></svg>';
let info, dir, travado = false, desde = 0;

/* Toda tela é: título e conteúdo em cima, e embaixo a mesma área de ações, com três
   lugares fixos. A ação principal fica sempre no primeiro. */
function tela(corpo, acoes, rodape = '') {
  desde = performance.now();
  app.innerHTML = `${MARCA}<header class="topo drag"><img class="logo white" src="rework_branco.svg" alt="reWork"><img class="logo black" src="rework_preto.svg" alt="reWork">
    <button class="icon" data-a="minimizar" aria-label="Minimizar">${ic.menos}</button>${travado ? '' : `<button class="icon" data-a="fechar" aria-label="Fechar">${ic.x}</button>`}</header>
    <main>${corpo}</main><div class="acoes">${acoes}</div><footer>${rodape}</footer>`;
  (app.querySelector('[autofocus]') || app.querySelector('h1')).focus();
}
const titulo = (h) => `<h1 tabindex="-1">${h}</h1>`;
const botao = (a, nome, icone = '', classe = '') => `<button class="btn ${classe}" data-a="${a}" ${classe ? 'autofocus' : ''}>${icone}${nome}</button>`;
const selo = `<div class="selo">${ic.ok}</div>`;

const telas = {
  inicio() {
    const i = info.installed;
    tela(titulo(i ? 'O reWork já está instalado' : 'Instalar o reWork'),
      botao('local', 'Instalar', ic.baixar, 'main') + (i ? botao('reparar', 'Reparar', ic.reparar) + botao('remover', 'Desinstalar', ic.lixo) : ''),
      `Versão ${info.version}`);
  },
  local(erro = '') {
    tela(titulo('Onde instalar?')
      + `<input id="dir" type="text" aria-label="Local de instalação" spellcheck="false" value="${esc(dir)}" ${erro ? 'aria-invalid="true" aria-describedby="nota"' : ''}>${erro ? `<p id="nota" class="err" role="alert">${esc(erro)}</p>` : ''}`,
      botao('instalar', 'Instalar', ic.baixar, 'main') + botao('procurar', 'Escolher outra pasta', ic.pasta) + botao('inicio', 'Voltar'));
  },
  andando(h) {
    tela(titulo(h), '<div class="andamento"><div class="barra" role="progressbar" aria-label="Andamento" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0"><i></i></div><div class="passo"><span id="passo" role="status"></span><span id="pct">0%</span></div></div>');
  },
  pronto(reparo) {
    tela(selo + titulo(reparo ? 'reWork reparado' : 'Instalação completa!'), botao('iniciar', 'Iniciar o reWork', '', 'main') + botao('fechar', 'Fechar'));
  },
  remover() {
    tela(titulo('Desinstalar o reWork?')
      + (info.home ? '<label class="caixa"><input type="checkbox" id="apagar"><span><b>Apagar também os arquivos deste computador</b><span id="conta" role="status"></span></span></label>' : '')
      + `<div class="nota">${ic.nuvem}<span>Nada é apagado na nuvem.</span></div>`,
      botao('desinstalar', 'Desinstalar', ic.lixo, 'apagar').replace('autofocus', '') + botao(info.mode === 'uninstall' ? 'fechar' : 'inicio', 'Cancelar'));
  },
  removido(r) {
    tela(selo + titulo('reWork desinstalado')
      + (r.kept ? `<div class="nota"><span>${qt(r.kept, 'item ficou', 'itens ficaram')} neste computador, porque ainda não ${r.kept === 1 ? 'estava' : 'estavam'} no reWork.</span></div>` : ''),
      botao('fechar', 'Fechar', '', 'main') + (r.kept ? botao('ver', 'Ver o que ficou', ic.pasta) : ''));
  },
  erro(h, e, volta) {
    tela(titulo(h) + `<p class="err" role="alert">${esc(e.message)}</p>`, botao(volta, 'Tentar de novo', '', 'main') + botao('fechar', 'Fechar'));
  },
};

const espera = (ms) => new Promise(r => setTimeout(r, ms));
window.__passo = (n, texto) => {
  const b = $('.barra'); if (!b) return;
  b.setAttribute('aria-valuenow', n); b.firstElementChild.style.transform = `scaleX(${n / 100})`; $('#pct').textContent = n + '%';
  if ($('#passo').textContent !== texto) $('#passo').textContent = texto;
};
async function anda(h, pedido, arg, fim, falha) {
  travado = true; telas.andando(h);
  let r, erro;
  try { r = await pede(pedido, arg); await espera(500); } catch (e) { erro = e; }
  travado = false; info = await pede('info');
  erro ? falha(erro) : fim(r);
}
const acoes = {
  inicio: () => telas.inicio(), local: () => telas.local(), remover: () => telas.remover(),
  minimizar: () => call('minimize'), fechar: () => pede('close'), ver: () => pede('kept'),
  procurar: async () => { dir = $('#dir').value; const p = await pede('pick'); if (p) { dir = p; telas.local(); } },
  instalar: () => { dir = $('#dir')?.value ?? dir; return anda('Instalando o reWork', 'install', dir, () => telas.pronto(), (e) => telas.local(e.message)); },
  reparar: () => anda('Reparando o reWork', 'repair', null, () => telas.pronto(true), (e) => telas.erro('Não deu para reparar', e, 'reparar')),
  desinstalar: () => anda('Desinstalando o reWork', 'uninstall', !!$('#apagar')?.checked, (r) => telas.removido(r), (e) => telas.erro('Não deu para desinstalar', e, 'remover')),
  iniciar: () => pede('start').catch(e => telas.erro('O reWork não abriu', e, 'iniciar')),
};
document.addEventListener('click', (e) => { const b = e.target.closest('[data-a]'); if (b && (performance.now() - desde > 350 || !b.closest('.acoes'))) acoes[b.dataset.a](); }); // no mesmo ponto, um clique duplo não vale por duas telas
document.addEventListener('mousedown', (e) => { if (e.button === 0 && e.target.closest('.drag') && !e.target.closest('button')) call('drag'); });
document.addEventListener('keydown', (e) => { if (e.key === 'Enter' && e.target.id === 'dir') acoes.instalar(); });
document.addEventListener('contextmenu', (e) => { if (!e.target.matches('input[type=text]')) e.preventDefault(); });
document.addEventListener('change', async (e) => {
  if (e.target.id !== 'apagar') return;
  const c = $('#conta');
  if (!e.target.checked) { c.textContent = ''; return; }
  c.textContent = 'Contando os arquivos...';
  let texto;
  try {
    const r = await pede('count');
    texto = [r.files && qt(r.files, 'arquivo', 'arquivos') + (r.bytes ? ', ' + mb(r.bytes) : ''), r.kept.length && qt(r.kept.length, 'não enviado fica', 'não enviados ficam')].filter(Boolean).join('. ');
  } catch (x) { texto = 'Não deu para contar: ' + x.message; }
  if (e.target.checked) c.textContent = texto;
});
(async () => { info = await pede('info'); dir = info.dir; info.mode === 'uninstall' ? telas.remover() : telas.inicio(); })();
