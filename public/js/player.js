/* ═══ Reprodutor de vídeo ═══ no jeito do YouTube: barra de tempo com prévia do
   quadro, volume, velocidade, miniplayer e tela cheia. Tocar duas vezes nas
   laterais pula 10 s no celular. Teclas: espaço/K, J/L, setas, M, F, 0 a 9.
   story: endereço da folha de quadros (só reWork Arquivos tem). */
const _vpTime = (s) => {
  s = Math.max(0, Math.floor(s || 0));
  const h = Math.floor(s / 3600), m = Math.floor(s / 60) % 60, x = String(s % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${x}` : `${m}:${x}`;
};
const VP_RATES = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 1.75, 2];
function rwPlayer(host, src, { poster, story, onError } = {}) {
  const btn = (cls, title, icons) => `<button type="button" class="rwp-btn ${cls}" title="${title}" aria-label="${title}">${icons.split(' ').map(i => `<i data-lucide="${i}"></i>`).join('')}</button>`;
  host.innerHTML = `<div class="rwp is-paused" tabindex="-1">
    <video src="${esc(src)}" ${poster ? `poster="${esc(poster)}"` : ''} playsinline preload="metadata"></video>
    <div class="rwp-wait" aria-hidden="true"></div>
    <div class="rwp-flash" aria-hidden="true"></div>
    <div class="rwp-bar">
      <div class="rwp-seek" role="slider" tabindex="0" aria-label="Barra de tempo" aria-valuemin="0">
        <div class="rwp-tip" aria-hidden="true"><span class="rwp-shot" hidden></span><b translate="no"></b></div>
        <div class="rwp-track"><i class="rwp-buf"></i><i class="rwp-hov"></i><i class="rwp-cur"></i></div><i class="rwp-dot"></i>
      </div>
      <div class="rwp-row">
        ${btn('rwp-play', 'Reproduzir', 'play pause rotate-ccw')}
        <div class="rwp-vol">${btn('rwp-mute', 'Desativar som', 'volume-2 volume-1 volume-x')}<input type="range" min="0" max="1" step="0.05" aria-label="Volume"></div>
        <span class="rwp-time" translate="no"><span>0:00</span> / <span>0:00</span></span>
        <span class="rwp-gap"></span>
        ${btn('rwp-set', 'Configurações', 'settings')}
        ${document.pictureInPictureEnabled ? btn('rwp-pip', 'Miniplayer', 'picture-in-picture-2') : ''}
        ${btn('rwp-full', 'Tela cheia', 'maximize minimize')}
      </div>
    </div>
    <div class="rwp-menu" role="menu" hidden>
      <button type="button" role="menuitemcheckbox" data-loop><span>Repetir</span><i data-lucide="check"></i></button>
      <div class="rwp-menu-t">Velocidade</div>
      <div class="rwp-rates">${VP_RATES.map(r => `<button type="button" role="menuitemradio" data-rate="${r}">${r === 1 ? 'Normal' : `<span translate="no">${r.toLocaleString(LOCALE)}×</span>`}</button>`).join('')}</div>
    </div>
  </div>`;
  const root = host.firstElementChild, v = root.querySelector('video'), q = (s) => root.querySelector(s);
  const seek = q('.rwp-seek'), tip = q('.rwp-tip'), shot = q('.rwp-shot'), menu = q('.rwp-menu'), vol = q('.rwp-vol input'), [tNow, tEnd] = root.querySelectorAll('.rwp-time span');
  const label = (b, t) => { b.title = t; b.setAttribute('aria-label', t); };
  const dur = () => (Number.isFinite(v.duration) ? v.duration : 0);
  let idle, frames = null, drag = false, touch = false, lastTap = 0, tapTimer;

  /* ── Controles à vista ── somem enquanto toca e ninguém mexe. */
  const wake = () => {
    root.classList.remove('is-idle');
    clearTimeout(idle);
    idle = setTimeout(() => { if (!v.paused && !drag && menu.hidden && !root.querySelector('.rwp-bar :focus-visible')) root.classList.add('is-idle'); }, 2600);
  };
  const flash = (icon, side = '', text = '') => {
    const f = q('.rwp-flash');
    f.className = 'rwp-flash ' + side;
    f.innerHTML = `<i data-lucide="${icon}"></i>${text ? `<b translate="no">${text}</b>` : ''}`;
    paintIcons(f);
    void f.offsetWidth; // recomeça a animação
    f.classList.add('on');
  };
  const toggle = (show = true) => { if (v.paused || v.ended) { v.play().catch(() => {}); if (show) flash('play'); } else { v.pause(); if (show) flash('pause'); } };
  const jump = (s) => { v.currentTime = Math.min(Math.max(v.currentTime + s, 0), dur()); flash(s < 0 ? 'rewind' : 'fast-forward', s < 0 ? 'left' : 'right', `${Math.abs(s)} s`); paint(); wake(); };
  const setVol = (x) => { v.volume = Math.min(Math.max(x, 0), 1); v.muted = v.volume === 0; };
  const mute = () => { if (v.muted && !v.volume) v.volume = 0.5; v.muted = !v.muted; };
  const isFull = () => document.fullscreenElement === root;
  const full = () => {
    if (isFull()) return document.exitFullscreen();
    if (root.requestFullscreen) root.requestFullscreen().catch(() => {});
    else if (v.webkitEnterFullscreen) v.webkitEnterFullscreen(); // iPhone: só o vídeo vai para tela cheia
  };
  const openMenu = (on) => { menu.hidden = !on; q('.rwp-set').setAttribute('aria-expanded', on); wake(); };

  /* ── Tempo ── */
  function paint() {
    const d = dur(), p = d ? v.currentTime / d : 0;
    seek.style.setProperty('--p', p);
    tNow.textContent = _vpTime(v.currentTime); tEnd.textContent = _vpTime(d);
    seek.setAttribute('aria-valuemax', Math.round(d)); seek.setAttribute('aria-valuenow', Math.round(v.currentTime));
    seek.setAttribute('aria-valuetext', `${_vpTime(v.currentTime)} / ${_vpTime(d)}`);
    let b = 0;
    for (let i = 0; i < v.buffered.length; i++) if (v.buffered.start(i) <= v.currentTime + 0.5) b = Math.max(b, v.buffered.end(i));
    seek.style.setProperty('--b', d ? b / d : 0);
  }
  const loop = () => { if (!root.isConnected) return; paint(); if (!v.paused) requestAnimationFrame(loop); };
  const at = (ev) => { const r = seek.getBoundingClientRect(); return Math.min(Math.max((ev.clientX - r.left) / r.width, 0), 1); };
  function hover(ev) {
    const p = at(ev), r = seek.getBoundingClientRect(), t = p * dur();
    seek.style.setProperty('--h', p);
    tip.querySelector('b').textContent = _vpTime(t);
    if (frames) {
      const i = Math.min(Math.floor(t / frames.step), frames.count - 1), [w, h] = frames.box;
      shot.style.backgroundPosition = `-${(i % frames.cols) * w}px -${Math.floor(i / frames.cols) * h}px`;
    }
    const half = tip.offsetWidth / 2;
    tip.style.left = Math.min(Math.max(p * r.width, half), r.width - half) + 'px';
  }
  seek.addEventListener('pointerenter', hover);
  seek.addEventListener('pointermove', ev => { hover(ev); if (drag) { v.currentTime = at(ev) * dur(); paint(); } });
  seek.addEventListener('pointerdown', ev => { if (ev.button) return; drag = true; seek.setPointerCapture(ev.pointerId); root.classList.add('is-drag'); v.currentTime = at(ev) * dur(); hover(ev); paint(); });
  const drop = () => { drag = false; root.classList.remove('is-drag'); wake(); };
  seek.addEventListener('pointerup', drop);
  seek.addEventListener('pointercancel', drop);

  /* A folha de quadros leva alguns segundos na 1ª vez: pede de novo até ficar pronta. */
  async function loadStory(tries = 0) {
    if (!story || !root.isConnected) return;
    const r = await fetch(story).catch(() => null);
    if (r && r.status === 503 && tries < 20) return setTimeout(() => loadStory(tries + 1), 3000);
    if (!r || !r.ok) return;
    const meta = await r.json(), img = new Image();
    img.onload = () => {
      frames = { ...meta, box: [img.naturalWidth / meta.cols, img.naturalHeight / meta.rows] };
      Object.assign(shot.style, { width: frames.box[0] + 'px', height: frames.box[1] + 'px', backgroundImage: `url("${img.src}")` });
      shot.hidden = false;
    };
    img.src = story + '&img=1';
  }

  /* ── Vídeo ── */
  v.addEventListener('loadedmetadata', () => { if (v.videoWidth) root.style.setProperty('--ar', v.videoWidth / v.videoHeight); paint(); loadStory(); });
  v.addEventListener('play', () => { root.classList.remove('is-paused', 'is-ended'); label(q('.rwp-play'), 'Pausar'); wake(); loop(); });
  v.addEventListener('pause', () => { root.classList.add('is-paused'); label(q('.rwp-play'), 'Reproduzir'); wake(); });
  v.addEventListener('ended', () => { root.classList.add('is-ended'); label(q('.rwp-play'), 'Assistir de novo'); });
  v.addEventListener('seeking', () => root.classList.remove('is-ended'));
  for (const e of ['waiting', 'seeking']) v.addEventListener(e, () => root.classList.add('is-wait'));
  for (const e of ['playing', 'seeked', 'canplay']) v.addEventListener(e, () => root.classList.remove('is-wait'));
  for (const e of ['progress', 'seeked', 'timeupdate']) v.addEventListener(e, paint);
  v.addEventListener('volumechange', () => {
    const x = v.muted ? 0 : v.volume;
    vol.value = x; vol.style.setProperty('--p', x);
    root.dataset.vol = x === 0 ? 'off' : x < 0.5 ? 'low' : 'on';
    label(q('.rwp-mute'), x ? 'Desativar som' : 'Ativar som');
    localStorage.setItem('rw-player-vol', JSON.stringify([v.volume, v.muted]));
  });
  v.addEventListener('ratechange', () => menu.querySelectorAll('[data-rate]').forEach(b => b.setAttribute('aria-checked', Number(b.dataset.rate) === v.playbackRate)));
  v.addEventListener('error', () => onError && onError());

  /* ── Cliques ── mouse: clicar pausa, dois cliques abrem em tela cheia.
     Toque: um mostra os controles, dois nas laterais pulam 10 s. */
  root.addEventListener('pointermove', wake);
  root.addEventListener('pointerleave', () => { if (!v.paused && !drag && menu.hidden) root.classList.add('is-idle'); });
  root.addEventListener('pointerdown', ev => { touch = ev.pointerType === 'touch'; });
  v.addEventListener('click', ev => {
    if (!menu.hidden) return openMenu(false);
    if (!touch) return toggle();
    const r = v.getBoundingClientRect(), x = (ev.clientX - r.left) / r.width, now = Date.now();
    if (now - lastTap < 300 && (x < 0.35 || x > 0.65)) { clearTimeout(tapTimer); lastTap = now; return jump(x < 0.5 ? -10 : 10); }
    lastTap = now;
    const shown = !root.classList.contains('is-idle');
    tapTimer = setTimeout(() => { if (v.paused) toggle(); else if (shown) root.classList.add('is-idle'); else wake(); }, 300);
  });
  v.addEventListener('dblclick', () => { if (!touch) full(); });
  q('.rwp-play').onclick = () => toggle(false);
  q('.rwp-mute').onclick = mute;
  q('.rwp-full').onclick = full;
  q('.rwp-set').onclick = () => openMenu(menu.hidden);
  if (q('.rwp-pip')) q('.rwp-pip').onclick = () => (document.pictureInPictureElement ? document.exitPictureInPicture() : v.requestPictureInPicture()).catch(() => {});
  vol.oninput = () => setVol(Number(vol.value));
  menu.onclick = (ev) => {
    const b = ev.target.closest('button');
    if (!b) return;
    if (b.dataset.rate) { v.playbackRate = Number(b.dataset.rate); openMenu(false); }
    else { v.loop = !v.loop; b.setAttribute('aria-checked', v.loop); }
  };
  // Depois de clicar num botão, o espaço volta a ser do vídeo, não do botão.
  root.addEventListener('click', ev => { if (ev.detail && ev.target.closest('button, input')) root.focus({ preventScroll: true }); });
  const onFull = () => { if (!root.isConnected) return document.removeEventListener('fullscreenchange', onFull); root.classList.toggle('is-full', isFull()); label(q('.rwp-full'), isFull() ? 'Sair da tela cheia' : 'Tela cheia'); };
  document.addEventListener('fullscreenchange', onFull);

  /* ── Teclado ── */
  const onKey = (ev) => {
    if (!root.isConnected) return document.removeEventListener('keydown', onKey, true);
    if (ev.ctrlKey || ev.metaKey || ev.altKey) return;
    const k = ev.key.toLowerCase(), own = ev.target.closest?.('.att-preview-overlay button, .att-preview-overlay a');
    if (k === 'escape') { if (!menu.hidden) { openMenu(false); ev.stopPropagation(); } return; }
    if ((k === ' ' || k === 'enter') && own) return;
    if (ev.target === vol && /^(arrow|home|end|page)/.test(k)) return;
    const act = {
      ' ': () => toggle(), k: () => toggle(), j: () => jump(-10), l: () => jump(10), arrowleft: () => jump(-5), arrowright: () => jump(5),
      arrowup: () => setVol(v.volume + 0.05), arrowdown: () => setVol(v.volume - 0.05), m: mute, f: full,
      home: () => { v.currentTime = 0; }, end: () => { v.currentTime = dur(); }
    }[k] || (/^\d$/.test(k) && (() => { v.currentTime = dur() * Number(k) / 10; }));
    if (!act) return;
    ev.preventDefault(); ev.stopPropagation();
    act(); wake();
  };
  document.addEventListener('keydown', onKey, true);

  let saved = null;
  try { saved = JSON.parse(localStorage.getItem('rw-player-vol')); } catch {}
  if (Array.isArray(saved)) { v.volume = Math.min(Math.max(Number(saved[0]) || 0, 0), 1); v.muted = !!saved[1]; }
  v.dispatchEvent(new Event('volumechange'));
  v.dispatchEvent(new Event('ratechange'));
  paintIcons(root);
  root.focus({ preventScroll: true });
  v.play().catch(() => {}); // navegador barrou: fica o botão de reproduzir
  return root;
}
