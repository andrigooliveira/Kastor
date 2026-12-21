/* Liga a interface (desktop/ui, a mesma do app em Electron) a esta casca:
   window.rw, arrastar a janela pelo topo e os botões de minimizar e fechar. */
(() => {
  if (window.rw) return;
  const call = (cmd, args) => window.__TAURI_INTERNALS__.invoke(cmd, args), on = { state: [], go: [] }, early = {};
  window.rw = {
    do: (name, arg) => call('act', { name, arg: arg ?? {} }),
    onState: (fn) => { on.state.push(fn); if (early.state) fn(early.state); },
    onGo: (fn) => { on.go.push(fn); if (early.go) { fn(early.go); early.go = null; } }
  };
  Object.defineProperty(window, '__rw', { value: (kind, v) => { if (!on[kind].length) early[kind] = v; for (const fn of on[kind]) fn(v); } });

  addEventListener('mousedown', (e) => {
    if (e.button === 0 && e.target.closest('.drag') && !e.target.closest('button, input, a, label, select, textarea')) { e.preventDefault(); call('drag'); }
  });
  addEventListener('contextmenu', (e) => { if (!e.target.closest('input, textarea')) e.preventDefault(); });
  addEventListener('DOMContentLoaded', () => {
    const st = document.createElement('style');
    st.textContent = `.rw-win{position:fixed;top:0;right:0;z-index:99;display:flex}
      .rw-win button{width:46px;height:40px;border:0;background:none;color:inherit;opacity:.75;display:grid;place-items:center;padding:0;border-radius:0;cursor:default}
      .rw-win button:hover{background:color-mix(in srgb,currentColor 10%,transparent);opacity:1}
      .rw-win button.x:hover{background:#c42b1c;color:#fff}
      .rw-win svg{width:10px;height:10px;stroke:currentColor;fill:none;stroke-width:1}`;
    document.head.append(st);
    const box = document.createElement('div');
    box.className = 'rw-win';
    for (const [cls, label, d, cmd] of [['', 'Minimizar', 'M0 5h10', 'minimize'], ['x', 'Fechar', 'M0 0l10 10M10 0L0 10', 'hide']]) {
      const b = document.createElement('button');
      b.className = cls; b.title = label; b.setAttribute('aria-label', label); b.tabIndex = -1;
      b.innerHTML = `<svg viewBox="0 0 10 10"><path d="${d}"/></svg>`;
      b.onclick = () => call(cmd);
      box.append(b);
    }
    document.body.append(box);
  });
})();
