/* ═════════════════════════════════════════════════════════════════════
   reWork Console — front-end (/console)
   SPA pequena em JS puro: entrada (senha + código do app autenticador),
   visão geral, organizações, lista de espera, superadmins e auditoria.
   Fala só com /api/console/* (sessão própria, cookie rework_console).
   ═════════════════════════════════════════════════════════════════════ */
(function () {
  'use strict';

  const $app = document.getElementById('app');
  const state = { me: null, status: null, counts: null, charts: [], wl: { items: [], filter: 'new', selected: null } };

  /* ── Utilidades ── */
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const icon = (name, cls) => `<i data-lucide="${name}"${cls ? ` class="${cls}"` : ''}></i>`;
  const paint = () => { try { window.lucide && lucide.createIcons(); } catch (_) {} };
  const nf = new Intl.NumberFormat('pt-BR');
  const num = (n) => nf.format(Number(n) || 0);
  const hrs = (n) => `${new Intl.NumberFormat('pt-BR', { maximumFractionDigits: 1 }).format(Number(n) || 0)} h`;
  const initials = (n) => String(n || '?').trim().split(/\s+/).filter(Boolean).slice(0, 2).map(w => w[0]).join('').toUpperCase() || '?';
  const MONTHS = ['jan', 'fev', 'mar', 'abr', 'mai', 'jun', 'jul', 'ago', 'set', 'out', 'nov', 'dez'];
  // País e idioma das organizações (lista e nomes vêm do i18n.js, em português).
  const I = window.I18N;
  const countryName = (c) => (c && I ? I.countryName(c, 'pt-BR') : (c || '—'));
  const LANG_NAME = { pt: 'português', en: 'inglês' };
  const countryOptions = (sel) => (I ? I.COUNTRIES.map(c => [c, countryName(c)]).sort((a, b) => a[1].localeCompare(b[1], 'pt-BR')) : [])
    .map(([c, nm]) => `<option value="${c}"${c === sel ? ' selected' : ''}>${esc(nm)}</option>`).join('');
  function dateTime(iso) {
    if (!iso) return '—';
    const d = new Date(iso);
    return `${d.getDate()} ${MONTHS[d.getMonth()]} ${d.getFullYear()}, ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  }
  function rel(iso) {
    if (!iso) return 'nunca';
    const s = Math.max(0, Math.floor((Date.now() - Date.parse(iso)) / 1000));
    if (s < 60) return 'agora';
    const m = Math.floor(s / 60); if (m < 60) return `há ${m} min`;
    const h = Math.floor(m / 60); if (h < 24) return `há ${h} h`;
    const d = Math.floor(h / 24); if (d < 30) return `há ${d} ${d === 1 ? 'dia' : 'dias'}`;
    const mo = Math.floor(d / 30); if (mo < 12) return `há ${mo} ${mo === 1 ? 'mês' : 'meses'}`;
    return `há ${Math.floor(d / 365)} ano(s)`;
  }
  function bytes(n) {
    if (n == null) return '—';
    const u = ['B', 'KB', 'MB', 'GB', 'TB']; let i = 0; let v = n;
    while (v >= 1024 && i < u.length - 1) { v /= 1024; i++; }
    return `${new Intl.NumberFormat('pt-BR', { maximumFractionDigits: v < 10 ? 1 : 0 }).format(v)} ${u[i]}`;
  }
  function duration(sec) {
    const d = Math.floor(sec / 86400), h = Math.floor((sec % 86400) / 3600), m = Math.floor((sec % 3600) / 60);
    return d ? `${d} d ${h} h` : h ? `${h} h ${m} min` : `${m} min`;
  }

  async function api(path, opts = {}) {
    let res;
    try {
      res = await fetch('/api' + path, {
        method: opts.method || 'GET', credentials: 'same-origin',
        headers: opts.body ? { 'Content-Type': 'application/json' } : undefined,
        body: opts.body ? JSON.stringify(opts.body) : undefined
      });
    } catch {
      throw Object.assign(new Error('Sem conexão com o servidor.'), { status: 0 });
    }
    let data = null;
    try { data = await res.json(); } catch {}
    if (res.status === 401 && path.startsWith('/console/') && !opts.auth) {
      state.me = null;
      go('/console/entrar', true);
      throw Object.assign(new Error('Sessão expirada.'), { status: 401, silent: true });
    }
    if (!res.ok) throw Object.assign(new Error((data && data.error) || `Erro ${res.status}`), { status: res.status, data });
    return data;
  }
  function toast(msg, isError) {
    const box = document.getElementById('c-toasts');
    const el = document.createElement('div');
    el.className = 'c-toast' + (isError ? ' is-error' : '');
    el.textContent = msg;
    box.appendChild(el);
    setTimeout(() => el.remove(), 3200);
  }
  async function copy(text, what) {
    try { await navigator.clipboard.writeText(text); toast(`${what || 'Texto'} copiado.`); }
    catch { toast('Não foi possível copiar.', true); }
  }
  function fail(e) { if (!e.silent) toast(e.message, true); }

  /* ── Rotas ── */
  function go(path, replace) {
    if (location.pathname + location.search !== path) history[replace ? 'replaceState' : 'pushState'](null, '', path);
    route();
  }
  window.addEventListener('popstate', route);
  document.addEventListener('click', (ev) => {
    const a = ev.target.closest('a[data-link]');
    if (!a || ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.button !== 0) return;
    ev.preventDefault();
    document.querySelector('.c-shell')?.classList.remove('is-menu-open');
    go(a.getAttribute('href'));
  });

  async function route() {
    state.charts = [];
    const p = location.pathname.replace(/\/+$/, '') || '/console';
    if (!state.status) {
      try { state.status = await api('/console/status', { auth: true }); }
      catch (e) { $app.innerHTML = authCard('Console indisponível', esc(e.message), ''); return; }
    }
    const act = p.match(/^\/console\/ativar\/([A-Za-z0-9_-]+)$/);
    if (act) return renderActivate(act[1]);
    const rst = p.match(/^\/console\/redefinir\/([A-Za-z0-9_-]+)$/);
    if (rst) return renderReset(rst[1]);
    if (p === '/console/recuperar' && !state.status.setupNeeded) return renderRecover();
    if (!state.me && state.status.signedIn !== false) {
      try { state.me = await api('/console/me', { auth: true }); } catch { state.me = null; }
      state.status.signedIn = !!state.me;
    }
    if (!state.me) {
      return renderLogin();
    }
    if (p === '/console/entrar' || p === '/console/configurar') return go(firstAllowed(), true);
    const areaOf = { '/console': 'overview', '/console/organizacoes': 'orgs', '/console/lista-de-espera': 'waitlist', '/console/suporte': 'support', '/console/pagamentos': 'billing', '/console/planos': 'billing', '/console/auditoria': 'audit' };
    const area = areaOf[p] || (p.startsWith('/console/organizacoes/') ? 'orgs' : p.startsWith('/console/suporte/') ? 'support' : null);
    if (area && !canArea(area)) { if (firstAllowed() !== p) return go(firstAllowed(), true); }
    const org = p.match(/^\/console\/organizacoes\/([\w-]+)$/);
    if (p === '/console') return pageOverview();
    if (p === '/console/organizacoes') return pageOrgs();
    if (org) return pageOrg(org[1]);
    if (p === '/console/lista-de-espera') return pageWaitlist();
    if (p === '/console/suporte') return pageSupport();
    const sup = p.match(/^\/console\/suporte\/([\w-]+)$/);
    if (sup) return pageSupportTicket(sup[1]);
    if (p === '/console/pagamentos') return pageBilling();
    if (p === '/console/planos') return pagePlans();
    if (p === '/console/administradores') return pageAdmins();
    if (p === '/console/auditoria') return pageAudit();
    go(firstAllowed(), true);
  }

  /* ═════════════ Entrada ═════════════ */
  function authCard(title, sub, body) {
    return `<div class="c-auth"><div class="c-auth-card">
      <div class="c-auth-brand"><img src="/rework_logo.svg" alt=""><span class="c-brand-name">reWork</span><span class="c-brand-tag">Console</span></div>
      <h1 class="c-auth-title">${title}</h1>
      ${sub ? `<p class="c-auth-sub">${sub}</p>` : ''}
      ${body}
    </div></div>`;
  }
  function fieldError(form, field, msg) {
    form.querySelectorAll('.is-invalid').forEach(el => el.classList.remove('is-invalid'));
    const input = field && form.querySelector(`[name="${field}"]`);
    if (input) { input.classList.add('is-invalid'); input.focus(); }
    form.querySelector('.c-error').textContent = msg || '';
  }
  function busy(btn, on, label) {
    if (on) { btn.dataset.label = btn.textContent; btn.textContent = label || 'Aguarde…'; btn.disabled = true; }
    else { btn.textContent = btn.dataset.label || btn.textContent; btn.disabled = false; }
  }

  function renderLogin() {
    if (location.pathname !== '/console/entrar') history.replaceState(null, '', '/console/entrar');
    $app.innerHTML = authCard('Entrar no console', 'Painel da plataforma. Acesso só para superadmins.', `
      <form id="f-login" novalidate>
        <div class="c-field"><label class="c-label" for="l-email">E-mail</label><input class="c-input" id="l-email" name="email" type="text" inputmode="email" autocomplete="username" autocapitalize="off" spellcheck="false" required></div>
        <div class="c-field"><label class="c-label" for="l-pass">Senha</label><input class="c-input" id="l-pass" name="password" type="password" autocomplete="current-password" required></div>
        <div class="c-error" role="alert"></div>
        <button class="c-btn c-btn--primary c-btn--block" type="submit">Continuar</button>
      </form>
      <p class="c-auth-foot"><a href="#" id="go-forgot">Esqueci a senha</a> · <a href="/console/recuperar" id="go-recover">Perdi o acesso</a></p>`);
    document.getElementById('go-forgot').addEventListener('click', (e) => { e.preventDefault(); renderForgot(); });
    document.getElementById('go-recover').addEventListener('click', (e) => { e.preventDefault(); history.pushState(null, '', '/console/recuperar'); renderRecover(); });
    const f = document.getElementById('f-login');
    setTimeout(() => f.email.focus(), 30);
    f.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const btn = f.querySelector('button[type=submit]');
      if (!f.email.value.trim() || !f.password.value) return fieldError(f, !f.email.value.trim() ? 'email' : 'password', 'Informe e-mail e senha.');
      busy(btn, true, 'Verificando…');
      try {
        const r = await api('/console/login', { method: 'POST', body: { email: f.email.value, password: f.password.value }, auth: true });
        if (r.step === 'done') afterVerify(r);
        else if (r.step === 'enroll') renderEnroll(r);
        else renderCode(r.ticket);
      } catch (e) { busy(btn, false); fieldError(f, 'password', e.message); }
    });
  }

  function codeForm(id, label) {
    return `<form id="${id}" novalidate>
      <div class="c-field"><label class="c-label" for="${id}-code">${label}</label>
        <input class="c-input c-code-input" id="${id}-code" name="code" inputmode="numeric" autocomplete="one-time-code" maxlength="6" pattern="[0-9]*" placeholder="000000"></div>
      <div class="c-error" role="alert"></div>
      <button class="c-btn c-btn--primary c-btn--block" type="submit">Confirmar</button>
    </form>`;
  }
  function bindCode(formId, ticket) {
    const f = document.getElementById(formId);
    const input = f.code;
    setTimeout(() => input.focus(), 30);
    input.addEventListener('input', () => {
      input.value = input.value.replace(/\D/g, '').slice(0, 6);
      if (input.value.length === 6) f.requestSubmit();
    });
    f.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const btn = f.querySelector('button[type=submit]');
      if (input.value.length !== 6) return fieldError(f, 'code', 'Digite os 6 números do app.');
      busy(btn, true, 'Confirmando…');
      try {
        const r = await api('/console/login/verify', { method: 'POST', body: { ticket, code: input.value }, auth: true });
        afterVerify(r);
      } catch (e) {
        busy(btn, false);
        if (e.data && e.data.restart) { toast(e.message, true); return renderLogin(); }
        input.value = '';
        fieldError(f, 'code', e.message);
      }
    });
  }
  function afterVerify(r) {
    state.me = r.admin; state.status = null;
    const enter = () => { history.replaceState(null, '', '/console'); route(); };
    if (r.recoveryCodes) return renderRecoveryCodes(r.recoveryCodes, enter);
    if (r.usedRecovery) {
      const left = r.admin.recoveryLeft;
      toast(left <= 3 ? `Código de recuperação usado. Restam ${left}. Gere novos em Superadmins.` : `Código de recuperação usado. Restam ${left}.`, left <= 3);
    }
    enter();
  }
  function renderCode(ticket) {
    $app.innerHTML = authCard('Código de verificação', 'Abra o app autenticador no celular e digite o código do reWork Console.', `
      ${codeForm('f-code', 'Código de 6 dígitos')}
      <p class="c-auth-foot"><a href="#" id="use-recovery">Perdi o celular: usar um código de recuperação</a><br><a href="/console/entrar" id="back-login">Voltar</a></p>`);
    document.getElementById('back-login').addEventListener('click', (e) => { e.preventDefault(); renderLogin(); });
    document.getElementById('use-recovery').addEventListener('click', (e) => { e.preventDefault(); renderRecoveryLogin(ticket); });
    bindCode('f-code', ticket);
  }
  function renderRecoveryLogin(ticket) {
    $app.innerHTML = authCard('Código de recuperação', 'Use um dos códigos que você guardou ao cadastrar o app. Cada código vale uma vez.', `
      <form id="f-rc" novalidate>
        <div class="c-field"><label class="c-label" for="rc-code">Código de recuperação</label>
          <input class="c-input mono" id="rc-code" name="code" autocomplete="off" spellcheck="false" placeholder="xxxx-xxxx" style="height:48px;font-size:18px;letter-spacing:.12em;text-align:center"></div>
        <div class="c-error" role="alert"></div>
        <button class="c-btn c-btn--primary c-btn--block" type="submit">Entrar</button>
      </form>
      <p class="c-auth-foot"><a href="#" id="back-code">Voltar para o código do app</a></p>`);
    document.getElementById('back-code').addEventListener('click', (e) => { e.preventDefault(); renderCode(ticket); });
    const f = document.getElementById('f-rc');
    setTimeout(() => f.code.focus(), 30);
    f.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const btn = f.querySelector('button[type=submit]');
      const code = f.code.value.trim();
      if (code.replace(/[^a-z0-9]/gi, '').length !== 8) return fieldError(f, 'code', 'O código tem 8 caracteres, no formato xxxx-xxxx.');
      busy(btn, true, 'Verificando…');
      try {
        const r = await api('/console/login/verify', { method: 'POST', body: { ticket, code }, auth: true });
        afterVerify(r);
      } catch (e) {
        busy(btn, false);
        if (e.data && e.data.restart) { toast(e.message, true); return renderLogin(); }
        fieldError(f, 'code', e.message);
      }
    });
  }
  /* Mostra os códigos de recuperação uma única vez (depois do cadastro do app
     ou ao gerar novos). `done` segue o fluxo quando a pessoa confirma. */
  function recoveryCodesHTML(codes) {
    return `<div class="c-codes">${codes.map(c => `<code>${esc(c)}</code>`).join('')}</div>
      <div class="c-actions" style="margin-bottom:16px">
        <button class="c-btn c-btn--sm" type="button" data-rc-copy>${icon('copy')}Copiar</button>
        <button class="c-btn c-btn--sm" type="button" data-rc-download>${icon('download')}Baixar .txt</button>
      </div>`;
  }
  function bindRecoveryCodes(root, codes) {
    const text = `reWork Console — códigos de recuperação\n${state.me ? state.me.email : ''}\nGerados em ${dateTime(new Date().toISOString())}\n\nCada código vale uma vez. Guarde num lugar seguro (gerenciador de senhas).\n\n${codes.join('\n')}\n`;
    root.querySelector('[data-rc-copy]').addEventListener('click', () => copy(codes.join('\n'), 'Códigos'));
    root.querySelector('[data-rc-download]').addEventListener('click', () => {
      const a = document.createElement('a');
      a.href = URL.createObjectURL(new Blob([text], { type: 'text/plain' }));
      a.download = 'rework-console-codigos-de-recuperacao.txt';
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    });
  }
  function renderRecoveryCodes(codes, done) {
    $app.innerHTML = authCard('Guarde seus códigos de recuperação', 'Se perder o celular, cada um destes códigos substitui o código do app uma vez. Eles não aparecem de novo.', `
      ${recoveryCodesHTML(codes)}
      <label class="c-check"><input type="checkbox" id="rc-ok"> Guardei os códigos num lugar seguro</label>
      <button class="c-btn c-btn--primary c-btn--block" id="rc-continue" disabled>Entrar no console</button>`);
    paint();
    bindRecoveryCodes($app, codes);
    const ok = document.getElementById('rc-ok'), btn = document.getElementById('rc-continue');
    ok.addEventListener('change', () => { btn.disabled = !ok.checked; });
    btn.addEventListener('click', done);
  }

  function renderForgot() {
    const emailOn = state.status && state.status.emailEnabled;
    $app.innerHTML = authCard('Esqueci a senha', emailOn
      ? 'Mandamos um link para criar uma senha nova. O código do app autenticador continua sendo pedido na entrada.'
      : 'O envio de e-mail não está configurado neste servidor, então a senha não pode ser redefinida por e-mail.', emailOn ? `
      <form id="f-forgot" novalidate>
        <div class="c-field"><label class="c-label" for="fg-email">E-mail do console</label><input class="c-input" id="fg-email" name="email" type="email" autocomplete="username"></div>
        <div class="c-error" role="alert"></div>
        <button class="c-btn c-btn--primary c-btn--block" type="submit">Enviar link</button>
      </form>
      <p class="c-auth-foot"><a href="/console/entrar" data-back>Voltar</a></p>` : `
      <p class="c-auth-sub">Peça para outro superadmin gerar um novo link de ativação em <b>Superadmins</b>. Se você é o único, use a <a href="/console/recuperar" data-recover>recuperação pelo servidor</a>.</p>
      <p class="c-auth-foot"><a href="/console/entrar" data-back>Voltar</a></p>`);
    $app.querySelector('[data-back]').addEventListener('click', (e) => { e.preventDefault(); renderLogin(); });
    $app.querySelector('[data-recover]')?.addEventListener('click', (e) => { e.preventDefault(); history.pushState(null, '', '/console/recuperar'); renderRecover(); });
    const f = document.getElementById('f-forgot');
    if (!f) return;
    setTimeout(() => f.email.focus(), 30);
    f.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const btn = f.querySelector('button[type=submit]');
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(f.email.value.trim())) return fieldError(f, 'email', 'Informe um e-mail válido.');
      busy(btn, true, 'Enviando…');
      try {
        await api('/console/forgot', { method: 'POST', body: { email: f.email.value }, auth: true });
        $app.innerHTML = authCard('Confira seu e-mail', `Se <b>${esc(f.email.value.trim())}</b> for de um superadmin, o link chega em alguns minutos e vale por 1 hora. Confira também o spam.`, `<a class="c-btn c-btn--block" href="/console/entrar">Voltar para a entrada</a>`);
      } catch (e) { busy(btn, false); fieldError(f, 'email', e.message); }
    });
  }

  async function renderReset(token) {
    let info;
    try { info = await api('/console/reset/' + encodeURIComponent(token), { auth: true }); }
    catch (e) { $app.innerHTML = authCard('Link indisponível', esc(e.message), `<a class="c-btn c-btn--block" href="/console/entrar">Ir para a entrada</a>`); return; }
    const min = info.passwordMin || 12;
    $app.innerHTML = authCard('Nova senha', `Crie a nova senha do console para ${esc(info.email)}. Na entrada, o código do app continua sendo pedido.`, `
      <form id="f-reset" novalidate>
        <div class="c-field"><label class="c-label" for="r-pass">Nova senha</label><input class="c-input" id="r-pass" name="password" type="password" autocomplete="new-password" placeholder="Mínimo de ${min} caracteres"></div>
        <div class="c-field"><label class="c-label" for="r-pass2">Repita a senha</label><input class="c-input" id="r-pass2" name="password2" type="password" autocomplete="new-password"></div>
        <div class="c-error" role="alert"></div>
        <button class="c-btn c-btn--primary c-btn--block" type="submit">Salvar nova senha</button>
      </form>`);
    const f = document.getElementById('f-reset');
    setTimeout(() => f.password.focus(), 30);
    f.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const btn = f.querySelector('button[type=submit]');
      if (f.password.value.length < min) return fieldError(f, 'password', `A senha precisa ter pelo menos ${min} caracteres.`);
      if (f.password.value !== f.password2.value) return fieldError(f, 'password2', 'As senhas não conferem.');
      busy(btn, true, 'Salvando…');
      try {
        await api('/console/reset/' + encodeURIComponent(token), { method: 'POST', body: { password: f.password.value }, auth: true });
        history.replaceState(null, '', '/console/entrar');
        renderLogin();
        toast('Senha redefinida. Entre com a nova senha.');
      } catch (e) { busy(btn, false); fieldError(f, e.data && e.data.field, e.message); }
    });
  }

  function renderRecover() {
    const on = state.status && state.status.recoveryEnabled;
    $app.innerHTML = authCard('Recuperar pelo servidor', 'Último recurso, para quando ninguém consegue entrar: redefine a senha e o app autenticador de um superadmin.', on ? `
      <form id="f-recover" novalidate>
        <div class="c-field"><label class="c-label" for="rv-token">Código de recuperação do servidor</label><input class="c-input mono" id="rv-token" name="token" autocomplete="off" spellcheck="false"><span class="c-hint">O valor de CONSOLE_RECOVERY_TOKEN. Cada valor funciona uma vez.</span></div>
        <div class="c-field"><label class="c-label" for="rv-email">E-mail do superadmin</label><input class="c-input" id="rv-email" name="email" type="email" autocomplete="username"></div>
        <div class="c-error" role="alert"></div>
        <button class="c-btn c-btn--primary c-btn--block" type="submit">Gerar link de acesso</button>
      </form>
      <p class="c-auth-foot"><a href="/console/entrar" data-back>Voltar</a></p>` : `
      <ol class="c-steps">
        <li><span>No servidor, defina a variável <code class="mono">CONSOLE_RECOVERY_TOKEN</code> com um código longo e aleatório (16 caracteres ou mais).</span></li>
        <li><span>Reinicie o servidor e volte a esta tela.</span></li>
        <li><span>Informe o código e o e-mail: sai um link para criar senha nova e cadastrar o app de novo.</span></li>
        <li><span>Depois, apague a variável. Cada valor só funciona uma vez.</span></li>
      </ol>
      <p class="c-auth-foot"><a href="/console/entrar" data-back>Voltar</a></p>`);
    $app.querySelector('[data-back]').addEventListener('click', (e) => { e.preventDefault(); history.replaceState(null, '', '/console/entrar'); renderLogin(); });
    const f = document.getElementById('f-recover');
    if (!f) return;
    setTimeout(() => f.token.focus(), 30);
    f.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const btn = f.querySelector('button[type=submit]');
      busy(btn, true, 'Verificando…');
      try {
        const r = await api('/console/recover', { method: 'POST', body: { token: f.token.value.trim(), email: f.email.value }, auth: true });
        $app.innerHTML = authCard('Acesso liberado', `Abra o link abaixo para ${esc(String(r.name).split(' ')[0])} criar a senha nova e cadastrar o app. Ele vale por 48 horas. Depois, apague <code class="mono">CONSOLE_RECOVERY_TOKEN</code> do servidor.`, `
          <div class="c-linkbox">${esc(r.link)}</div>
          <a class="c-btn c-btn--primary c-btn--block" style="margin-top:14px" href="${esc(r.link)}">Abrir agora</a>`);
      } catch (e) { busy(btn, false); fieldError(f, e.data && e.data.field, e.message); }
    });
  }
  function renderEnroll(p) {
    $app.innerHTML = authCard('Proteja seu acesso', 'O console pede um código do celular em toda entrada. Cadastre agora o app autenticador.', `
      <ol class="c-steps">
        <li><span>Abra um app autenticador (Google Authenticator, Authy, 1Password…).</span></li>
        <li><span>Escaneie o QR code abaixo, ou digite a chave.</span></li>
        <li><span>Confirme com o código que o app mostrar.</span></li>
      </ol>
      <div class="c-qr" aria-label="QR code para o app autenticador">${p.qr}</div>
      <div class="c-secret"><code>${esc(p.secret)}</code><button class="c-btn c-btn--sm" type="button" id="copy-secret">${icon('copy')}Copiar</button></div>
      ${codeForm('f-enroll', 'Código que apareceu no app')}`);
    document.getElementById('copy-secret').addEventListener('click', () => copy(p.secret.replace(/\s/g, ''), 'Chave'));
    paint();
    bindCode('f-enroll', p.ticket);
  }

  async function renderActivate(token) {
    let info;
    try { info = await api('/console/activate/' + encodeURIComponent(token), { auth: true }); }
    catch (e) {
      $app.innerHTML = authCard('Link indisponível', esc(e.message), `<a class="c-btn c-btn--block" href="/console/entrar">Ir para a entrada</a>`);
      return;
    }
    const min = info.passwordMin || 12;
    $app.innerHTML = authCard(`Olá, ${esc(String(info.name).split(' ')[0])}`, `Crie a senha do seu acesso ao console (${esc(info.email)}).`, `
      <form id="f-act" novalidate>
        <div class="c-field"><label class="c-label" for="a-pass">Senha</label><input class="c-input" id="a-pass" name="password" type="password" autocomplete="new-password" placeholder="Mínimo de ${min} caracteres"></div>
        <div class="c-field"><label class="c-label" for="a-pass2">Repita a senha</label><input class="c-input" id="a-pass2" name="password2" type="password" autocomplete="new-password"></div>
        <div class="c-error" role="alert"></div>
        <button class="c-btn c-btn--primary c-btn--block" type="submit">Continuar</button>
      </form>`);
    const f = document.getElementById('f-act');
    setTimeout(() => f.password.focus(), 30);
    f.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const btn = f.querySelector('button[type=submit]');
      if (f.password.value.length < min) return fieldError(f, 'password', `A senha precisa ter pelo menos ${min} caracteres.`);
      if (f.password.value !== f.password2.value) return fieldError(f, 'password2', 'As senhas não conferem.');
      busy(btn, true, 'Salvando…');
      try {
        const r = await api('/console/activate/' + encodeURIComponent(token), { method: 'POST', body: { password: f.password.value }, auth: true });
        history.replaceState(null, '', '/console/entrar');
        renderEnroll(r);
      } catch (e) { busy(btn, false); fieldError(f, e.data && e.data.field, e.message); }
    });
  }

  /* ═════════════ Estrutura ═════════════ */
  const NAV = [
    { key: 'overview', href: '/console', label: 'Visão geral', icon: 'layout-dashboard' },
    { key: 'orgs', href: '/console/organizacoes', label: 'Organizações', icon: 'building-2' },
    { key: 'waitlist', href: '/console/lista-de-espera', label: 'CRM', icon: 'kanban', count: () => state.counts && state.counts.new },
    { key: 'support', href: '/console/suporte', label: 'Suporte', icon: 'life-buoy', count: () => state.supportOpen },
    { key: 'billing', href: '/console/pagamentos', label: 'Pagamentos', icon: 'credit-card' },
    { key: 'plans', area: 'billing', href: '/console/planos', label: 'Planos', icon: 'layers' },
    { key: 'admins', href: '/console/administradores', label: 'Equipe e cargos', icon: 'shield-check' },
    { key: 'audit', href: '/console/auditoria', label: 'Auditoria', icon: 'scroll-text' },
  ];
  /* Cargo da conta (state.me.perms): o menu só mostra o que ela pode ver; nas
     áreas só de leitura, um aviso no topo (o servidor recusa as mudanças). */
  const AREA_OF_NAV = { plans: 'billing' };
  const canArea = (area, level) => { area = AREA_OF_NAV[area] || area; const p = state.me && state.me.perms && state.me.perms[area]; return p === 'edit' || (level !== 'edit' && p === 'view'); };
  const canEdit = (area) => area === 'admins' ? !!(state.me && state.me.isSuper) : canArea(AREA_OF_NAV[area] || area, 'edit');
  const firstAllowed = () => (NAV.find(n => canArea(n.key)) || NAV[0]).href;
  function shell(active, content) {
    const theme = document.documentElement.getAttribute('data-theme');
    const readOnly = active && active !== 'admins' && canArea(active) && !canEdit(active);
    $app.innerHTML = `<div class="c-shell">
      <aside class="c-side" aria-label="Navegação do console">
        <div class="c-side-brand"><img src="/rework_logo.svg" alt=""><span class="c-brand-name">reWork</span><span class="c-brand-tag">Console</span></div>
        <nav class="c-nav">${NAV.filter(n => n.key === 'admins' || canArea(n.key)).map(n => {
          const c = n.count ? n.count() : 0;
          const label = n.key === 'admins' && !canArea('admins') ? 'Minha conta' : n.label;
          return `<a href="${n.href}" data-link class="${n.key === active ? 'is-active' : ''}"${n.key === active ? ' aria-current="page"' : ''}>${icon(n.icon)}${label}${c ? `<span class="c-nav-count">${c}</span>` : ''}</a>`;
        }).join('')}</nav>
        <div class="c-side-foot">
          <div class="c-me"><div class="c-me-name">${esc(state.me.name)}</div><div class="c-me-mail">${esc(state.me.roleName || '')} · ${esc(state.me.email)}</div></div>
          <button class="c-icon-btn" id="c-theme" title="${theme === 'light' ? 'Tema escuro' : 'Tema claro'}" aria-label="Trocar tema">${icon(theme === 'light' ? 'moon' : 'sun')}</button>
          <button class="c-icon-btn" id="c-logout" title="Sair" aria-label="Sair">${icon('log-out')}</button>
        </div>
      </aside>
      <div class="c-body">
        <div class="c-mobilebar">
          <button class="c-icon-btn" id="c-menu" aria-label="Abrir menu">${icon('menu')}</button>
          <img src="/rework_logo.svg" alt=""><span class="c-brand-name">reWork</span><span class="c-brand-tag">Console</span>
        </div>
        ${state.me.twoFactorExempt ? `<div class="c-banner c-banner--warn c-shell-banner" role="status">${icon('shield-alert')}<div><b>Você está no acesso padrão do console</b> (admin/admin123, sem verificação em duas etapas). Crie o seu superadmin pessoal e depois desative este acesso em <a href="/console/administradores" data-link>Superadmins</a>.</div></div>` : ''}
        ${readOnly ? `<div class="c-banner c-shell-banner" role="status">${icon('eye')}<div>Seu cargo (<b>${esc(state.me.roleName || '')}</b>) só permite <b>ver</b> esta área.</div></div>` : ''}
        <main class="c-main" id="c-main">${content}</main>
      </div>
    </div>`;
    document.getElementById('c-theme').addEventListener('click', () => {
      const next = document.documentElement.getAttribute('data-theme') === 'light' ? 'dark' : 'light';
      document.documentElement.setAttribute('data-theme', next);
      try { localStorage.setItem('rework-console-theme', next); } catch (_) {}
      route();
    });
    document.getElementById('c-logout').addEventListener('click', async () => {
      try { await api('/console/logout', { method: 'POST', auth: true }); } catch (_) {}
      state.me = null; state.status = null;
      go('/console/entrar', true);
    });
    document.getElementById('c-menu').addEventListener('click', () => document.querySelector('.c-shell').classList.toggle('is-menu-open'));
    document.querySelector('.c-shell').addEventListener('click', (e) => {
      const sh = e.currentTarget;
      if (sh.classList.contains('is-menu-open') && !e.target.closest('.c-side') && !e.target.closest('#c-menu')) sh.classList.remove('is-menu-open');
    });
    paint();
    return document.getElementById('c-main');
  }
  function pageHead(title, sub, actions, crumb) {
    return `<div class="c-page-head"><div>
      ${crumb ? `<a class="c-crumb" href="${crumb.href}" data-link>${icon('arrow-left')}${esc(crumb.label)}</a>` : ''}
      <h1 class="c-page-title">${title}</h1>${sub ? `<p class="c-page-sub">${sub}</p>` : ''}</div>
      ${actions ? `<div class="c-actions">${actions}</div>` : ''}</div>`;
  }
  const skel = (h, w) => `<div class="c-skel" style="height:${h}px;${w ? `width:${w}` : ''}"></div>`;
  function kpi(label, iconName, value, foot) {
    return `<div class="c-kpi"><div class="c-kpi-label">${icon(iconName)}${label}</div><div class="c-kpi-value">${value}</div>${foot ? `<div class="c-kpi-foot">${foot}</div>` : ''}</div>`;
  }
  function errorBlock(main, e, retry) {
    main.innerHTML += `<div class="c-card"><div class="c-empty">${icon('triangle-alert')}<div>${esc(e.message)}</div><button class="c-btn c-btn--sm" style="margin-top:12px" id="c-retry">Tentar de novo</button></div></div>`;
    paint();
    document.getElementById('c-retry').addEventListener('click', retry);
  }

  /* ── Gráfico de barras (uma série; hover com tooltip; tabela pra leitor de tela) ── */
  function barChart(host, data, opts) {
    const draw = () => {
      if (!host.isConnected) return;
      const W = Math.max(280, host.clientWidth), H = opts.height || 180;
      const padL = 32, padR = 4, padT = 10, padB = 24;
      const n = data.length;
      const rawMax = Math.max(0, ...data.map(d => d.value));
      const step = rawMax <= 4 ? 1 : Math.ceil(rawMax / 4 / (rawMax > 40 ? 10 : rawMax > 20 ? 5 : 1)) * (rawMax > 40 ? 10 : rawMax > 20 ? 5 : 1);
      const max = Math.max(step * 4, rawMax <= 4 ? 4 : 0) || 4;
      const plotW = W - padL - padR, plotH = H - padT - padB;
      const col = plotW / n;
      const gap = 2;
      const bw = Math.max(2, col - gap);
      const y = (v) => padT + plotH - (v / max) * plotH;
      let svg = `<svg viewBox="0 0 ${W} ${H}" height="${H}" role="img" aria-label="${esc(opts.title)}">`;
      for (let t = 0; t <= max; t += step) {
        const yy = Math.round(y(t)) + .5;
        svg += `<line class="grid" x1="${padL}" x2="${W - padR}" y1="${yy}" y2="${yy}"/><text class="axis" x="${padL - 8}" y="${yy + 4}" text-anchor="end">${num(t)}</text>`;
      }
      const every = n <= 12 ? 1 : Math.max(1, Math.ceil(n / (W < 480 ? 4 : 7)));
      data.forEach((d, i) => {
        const x = padL + i * col + gap / 2;
        const h = (d.value / max) * plotH;
        const top = padT + plotH - h;
        if (h > 0) {
          const r = Math.min(4, bw / 2, h);
          svg += `<path class="bar" data-i="${i}" d="M${x},${padT + plotH} V${top + r} Q${x},${top} ${x + r},${top} H${x + bw - r} Q${x + bw},${top} ${x + bw},${top + r} V${padT + plotH} Z"/>`;
        }
        if (i % every === 0 || i === n - 1) svg += `<text class="axis" x="${x + bw / 2}" y="${H - 6}" text-anchor="middle">${esc(d.short)}</text>`;
        svg += `<rect class="hit" data-i="${i}" x="${padL + i * col}" y="${padT}" width="${col}" height="${plotH}"/>`;
      });
      svg += '</svg>';
      host.innerHTML = `<div class="c-chart">${svg}<div class="c-tip" hidden></div></div>
        <table class="sr-only"><caption>${esc(opts.title)}</caption><tr><th>Período</th><th>${esc(opts.valueName)}</th></tr>${data.map(d => `<tr><td>${esc(d.label)}</td><td>${esc(opts.format(d.value))}</td></tr>`).join('')}</table>`;
      const wrap = host.querySelector('.c-chart');
      const tip = wrap.querySelector('.c-tip');
      wrap.addEventListener('mousemove', (ev) => {
        const hit = ev.target.closest('.hit');
        wrap.querySelectorAll('.bar.is-on').forEach(b => b.classList.remove('is-on'));
        if (!hit) { tip.hidden = true; wrap.classList.remove('is-hovering'); return; }
        const i = Number(hit.dataset.i);
        const d = data[i];
        wrap.classList.add('is-hovering');
        wrap.querySelector(`.bar[data-i="${i}"]`)?.classList.add('is-on');
        tip.innerHTML = `<b>${esc(opts.format(d.value))}</b><span>${esc(d.label)}</span>`;
        tip.hidden = false;
        const scale = wrap.clientWidth / W;
        tip.style.left = `${(padL + i * col + col / 2) * scale}px`;
        tip.style.top = `${Math.min(y(d.value), padT + plotH - 2) * scale}px`;
      });
      wrap.addEventListener('mouseleave', () => { tip.hidden = true; wrap.classList.remove('is-hovering'); wrap.querySelectorAll('.bar.is-on').forEach(b => b.classList.remove('is-on')); });
    };
    draw();
    state.charts.push(draw);
  }
  let _rt;
  window.addEventListener('resize', () => { clearTimeout(_rt); _rt = setTimeout(() => state.charts.forEach(fn => fn()), 120); });
  function dailyData(series) {
    return series.map(s => {
      const [yy, mm, dd] = s.date.split('-').map(Number);
      return { value: s.value, short: `${dd}/${String(mm).padStart(2, '0')}`, label: `${dd} ${MONTHS[mm - 1]} ${yy}` };
    });
  }

  /* ═════════════ Visão geral ═════════════ */
  // Etapas do funil do CRM (na ordem do quadro). As antigas só aparecem na auditoria.
  const STATUS = {
    new: { label: 'Novo', cls: 'c-pill--accent' },
    contacted: { label: 'Contato feito', cls: 'c-pill--info' },
    demo: { label: 'Demonstração', cls: 'c-pill--info' },
    proposal: { label: 'Proposta', cls: 'c-pill--warn' },
    trial: { label: 'Em teste', cls: 'c-pill--accent' },
    won: { label: 'Cliente', cls: 'c-pill--good' },
    lost: { label: 'Perdido', cls: '' },
    reviewing: { label: 'Em análise', cls: 'c-pill--info' },
    approved: { label: 'Aprovado', cls: 'c-pill--good' },
    rejected: { label: 'Recusado', cls: '' }
  };
  const STAGE_ORDER = ['new', 'contacted', 'demo', 'proposal', 'trial', 'won', 'lost'];
  const TEAM = { '1-5': '1 a 5 pessoas', '6-15': '6 a 15 pessoas', '16-50': '16 a 50 pessoas', '51-200': '51 a 200 pessoas', '200+': 'Mais de 200' };
  const SOURCE = { indicacao: 'Indicação', google: 'Google', instagram: 'Instagram', linkedin: 'LinkedIn', evento: 'Evento', outro: 'Outro', upsell: 'Pedido de Enterprise (já é cliente)' };
  const statusPill = (s) => `<span class="c-pill ${(STATUS[s] || {}).cls || ''}">${esc((STATUS[s] || { label: s }).label)}</span>`;
  const INTEGRATIONS = { smtp: 'E-mail (SMTP)', discordBot: 'Bot do Discord', discordLogin: 'Login com Discord', googleLogin: 'Login com Google', google: 'Google Agenda' };

  async function pageOverview() {
    const main = shell('overview', pageHead('Visão geral', 'Tudo o que acontece na plataforma, em um lugar.') +
      `<div class="c-kpis">${[1, 2, 3, 4, 5].map(() => `<div class="c-kpi">${skel(12, '60%')}<div style="height:10px"></div>${skel(26, '40%')}</div>`).join('')}</div>
       <div class="c-grid-2"><div class="c-card"><div class="c-card-body">${skel(200)}</div></div><div class="c-card"><div class="c-card-body">${skel(200)}</div></div></div>`);
    let d;
    try { d = await api('/console/overview'); }
    catch (e) { if (e.silent) return; main.innerHTML = pageHead('Visão geral'); return errorBlock(main, e, pageOverview); }
    state.counts = d.waitlist.counts;
    if (d.support) setSupportCount(d.support.open);
    const o = d.totals, s = d.system;
    const nav = document.querySelector('.c-nav a[href="/console/lista-de-espera"]');
    if (nav && state.counts.new && !nav.querySelector('.c-nav-count')) nav.insertAdjacentHTML('beforeend', `<span class="c-nav-count">${state.counts.new}</span>`);
    main.innerHTML = pageHead('Visão geral', 'Tudo o que acontece na plataforma, em um lugar.') + `
      <div class="c-kpis">
        ${kpi('Organizações', 'building-2', num(d.orgs.total), `${num(d.orgs.items.filter(x => x.owner).length)} com dono ativo`)}
        ${kpi('Pessoas ativas', 'users', num(o.active30), `de ${num(o.people)} · ${num(o.active7)} nos últimos 7 dias`)}
        ${kpi('Demandas abertas', 'kanban-square', num(o.demandsOpen), `30 dias: ${num(o.created30)} novas, ${num(o.completed30)} concluídas`)}
        ${kpi('Horas apontadas', 'clock', hrs(o.hours30), 'Últimos 30 dias')}
        ${kpi('CRM', 'kanban', num(d.waitlist.counts.new), `${d.waitlist.counts.new === 1 ? 'lead novo' : 'leads novos'} · ${num((d.waitlist.counts.contacted || 0) + (d.waitlist.counts.demo || 0) + (d.waitlist.counts.proposal || 0))} em negociação · ${num(d.waitlist.counts.trial || 0)} em teste`)}
      </div>
      <div class="c-grid-2">
        <div class="c-stack">
          <section class="c-card">
            <div class="c-card-head"><div><div class="c-card-title">Demandas criadas por dia</div><div class="c-card-sub">Últimos 30 dias, todas as organizações</div></div></div>
            <div class="c-card-body"><div id="ch-created"></div></div>
          </section>
          <section class="c-card">
            <div class="c-card-head"><div class="c-card-title">Organizações</div><a class="c-btn c-btn--sm c-btn--ghost" href="/console/organizacoes" data-link>Ver todas${icon('arrow-right')}</a></div>
            ${orgTable(d.orgs.items, true)}
          </section>
        </div>
        <div class="c-stack">
          <section class="c-card">
            <div class="c-card-head"><div class="c-card-title">Pedidos recentes</div><a class="c-btn c-btn--sm c-btn--ghost" href="/console/lista-de-espera" data-link>Abrir lista${icon('arrow-right')}</a></div>
            ${d.waitlist.latest.length ? d.waitlist.latest.map(r => `
              <a class="c-wl-item" href="/console/lista-de-espera?id=${esc(r.id)}" data-link style="text-decoration:none;color:inherit">
                <span class="c-avatar">${esc(initials(r.name))}</span>
                <span class="c-wl-main"><span class="c-wl-top"><span class="c-wl-name">${esc(r.company)}</span>${statusPill(r.status)}</span>
                <span class="c-wl-meta" style="display:block">${esc(r.name)} · ${esc(TEAM[r.teamSize] || r.teamSize)} · ${rel(r.createdAt)}</span></span>
              </a>`).join('') : `<div class="c-empty">${icon('inbox')}<div>Nenhum pedido ainda. O formulário público fica em <a href="/acesso" target="_blank" rel="noopener">/acesso</a>.</div></div>`}
          </section>
          <section class="c-card">
            <div class="c-card-head"><div class="c-card-title">Sistema</div><span class="c-pill c-pill--good">${icon('circle-check')}No ar</span></div>
            <div class="c-card-body">
              <dl class="c-dl">
                <dt>Versão</dt><dd class="mono">${esc(String(s.build).slice(0, 7))}</dd>
                <dt>No ar há</dt><dd>${duration(s.uptimeSec)}</dd>
                <dt>Memória</dt><dd>${num(s.memoryMb)} MB</dd>
                <dt>Banco de dados</dt><dd>${bytes(s.dbBytes)}</dd>
                <dt>Arquivos enviados</dt><dd>${bytes(s.uploadsBytes)} · ${num(s.uploadsFiles || 0)}</dd>
                <dt>Sessões ativas no reWork</dt><dd>${num(s.sessions)}</dd>
                <dt>Node</dt><dd class="mono">${esc(s.node)}</dd>
              </dl>
              <div class="c-integrations">${Object.entries(INTEGRATIONS).map(([k, label]) => s.integrations[k]
                ? `<span class="c-pill c-pill--good">${icon('check')}${label}</span>`
                : `<span class="c-pill">${icon('minus')}${label}: desligado</span>`).join('')}</div>
            </div>
          </section>
        </div>
      </div>`;
    paint();
    barChart(document.getElementById('ch-created'), dailyData(d.series.created), { title: 'Demandas criadas por dia, últimos 30 dias', valueName: 'Demandas', format: v => `${num(v)} ${v === 1 ? 'demanda' : 'demandas'}` });
  }

  /* ── Planos e limites ── */
  // Teste: mostra o prazo (ou que ainda não começou) no próprio selo.
  function planPill(p) {
    if (p.trial) {
      if (p.readOnly) return `<span class="c-pill c-pill--bad">${icon('lock')}Teste vencido</span>`;
      if (!p.trialEndsAt) return `<span class="c-pill c-pill--warn">Teste · aguardando o dono</span>`;
      return `<span class="c-pill c-pill--warn">Teste · ${p.trialDaysLeft === 1 ? '1 dia' : `${num(p.trialDaysLeft)} dias`}</span>`;
    }
    return `<span class="c-pill ${p.id === 'custom' ? 'c-pill--info' : 'c-pill--accent'}">${esc(p.name)}</span>`;
  }
  const gb = (n) => `${new Intl.NumberFormat('pt-BR', { maximumFractionDigits: 3 }).format(n)} GB`;
  const planLimits = (p) => [
    p.users == null ? 'pessoas sem limite' : `até ${num(p.users)} pessoas`,
    p.storageGb == null ? 'armazenamento sem limite' : gb(p.storageGb),
    p.fileMb == null ? 'arquivos no teto do servidor' : `arquivos até ${num(p.fileMb)} MB`
  ].join(' · ');
  const trialLine = (p) => !p.trial ? '' : p.readOnly
    ? `Teste venceu em ${dateTime(p.trialEndsAt).split(',')[0]}: a organização está só para consulta até você escolher um plano.`
    : p.trialEndsAt ? `Teste até ${dateTime(p.trialEndsAt).split(',')[0]} (${p.trialDaysLeft === 1 ? 'falta 1 dia' : `faltam ${num(p.trialDaysLeft)} dias`}). Depois fica só para consulta.`
    : 'O teste começa quando o dono aceitar o convite.';
  // Pessoas: mostra "usados / limite" quando há limite.
  const seatsCell = (o) => o.usage && o.usage.plan.users != null
    ? `${num(o.usage.seats.used)}<span class="c-of"> / ${num(o.usage.plan.users)}</span>` : num(o.members);
  function usageMeter(label, used, limit, fmt, foot) {
    const pct = limit ? Math.min(100, (used / limit) * 100) : 0;
    const tone = !limit ? '' : used >= limit ? ' is-full' : pct >= 85 ? ' is-high' : '';
    return `<div class="c-usage${tone}">
      <div class="c-usage-top"><span class="c-usage-label">${label}</span><span class="c-usage-num"><b>${fmt(used)}</b>${limit != null ? ` de ${fmt(limit)}` : ' · sem limite'}</span></div>
      <div class="c-usage-bar" role="progressbar" aria-label="${esc(label)}" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${Math.round(pct)}"><span style="width:${limit ? Math.max(pct, used > 0 ? 1.5 : 0) : 0}%"></span></div>
      ${foot ? `<div class="c-usage-foot">${foot}</div>` : ''}
    </div>`;
  }
  const TEAM_PLAN = { '1-5': 'essencial', '6-15': 'equipe', '16-50': 'agencia', '51-200': 'custom', '200+': 'custom' };

  /* compact: versão enxuta pra coluna da visão geral. */
  function orgTable(items, compact) {
    if (!items.length) return `<div class="c-empty">${icon('building-2')}<div>Nenhuma organização.</div></div>`;
    const cols = compact
      ? [['Pessoas', o => num(o.members)], ['Abertas', o => num(o.demandsOpen)], ['Horas 30d', o => hrs(o.hours30)]]
      : [['Pessoas', seatsCell], ['Ativas 30d', o => num(o.active30)], ['Arquivos', o => bytes(o.usage ? o.usage.storage.bytes : 0)], ['Abertas', o => num(o.demandsOpen)], ['Horas 30d', o => hrs(o.hours30)]];
    return `<div class="c-table-wrap"><table class="c-table">
      <thead><tr><th>Organização</th>${compact ? '' : '<th>Plano</th>'}${cols.map(([h]) => `<th class="num">${h}</th>`).join('')}<th>Última atividade</th></tr></thead>
      <tbody>${items.map(o => `<tr class="is-link" data-href="/console/organizacoes/${esc(o.id)}">
        <td><div class="c-cell-main">${esc(o.name)}</div><div class="c-cell-sub">${o.owner ? esc(o.owner.name) : (o.ownerInvite ? '<span class="c-pill c-pill--warn">Aguardando o dono</span>' : 'Sem dono')} · desde ${o.createdAt ? dateTime(o.createdAt).split(',')[0] : '—'}</div></td>
        ${compact ? '' : `<td>${o.usage ? planPill(o.usage.plan) : '—'}</td>`}
        ${cols.map(([, fn]) => `<td class="num">${fn(o)}</td>`).join('')}<td style="white-space:nowrap">${rel(o.lastActivityAt)}</td></tr>`).join('')}</tbody>
    </table></div>`;
  }
  function deletedTable(items) {
    return `<div class="c-table-wrap"><table class="c-table">
      <thead><tr><th>Organização</th><th>Excluída</th><th class="num">Pessoas</th><th>Apagada de vez em</th></tr></thead>
      <tbody>${items.map(x => `<tr class="is-link" data-href="/console/organizacoes/${esc(x.id)}">
        <td><div class="c-cell-main">${esc(x.name)}</div><div class="c-cell-sub">${x.owner ? esc(x.owner.name) : 'Sem dono'}</div></td>
        <td style="white-space:nowrap">${rel(x.deletedAt)}${x.deletedBy ? `<div class="c-cell-sub">por ${esc(x.deletedBy)}</div>` : ''}</td>
        <td class="num">${num(x.members)}</td>
        <td style="white-space:nowrap"><span class="c-pill ${x.daysLeft <= 3 ? 'c-pill--bad' : 'c-pill--warn'}">${x.daysLeft === 0 ? 'hoje' : x.daysLeft === 1 ? '1 dia' : `${x.daysLeft} dias`}</span><div class="c-cell-sub">${dateTime(x.purgeAt).split(',')[0]}</div></td></tr>`).join('')}</tbody>
    </table></div>`;
  }
  document.addEventListener('click', (ev) => {
    const tr = ev.target.closest('tr[data-href]');
    if (tr && !ev.target.closest('a,button')) go(tr.dataset.href);
  });

  /* ═════════════ Organizações ═════════════ */
  async function pageOrgs() {
    const main = shell('orgs', pageHead('Organizações', 'Quem usa o reWork e como está usando.') + `<div class="c-card"><div class="c-card-body">${skel(120)}</div></div>`);
    let d;
    try { d = await api('/console/orgs'); }
    catch (e) { if (e.silent) return; main.innerHTML = pageHead('Organizações'); return errorBlock(main, e, pageOrgs); }
    state.plans = d.plans;
    main.innerHTML = pageHead('Organizações', 'Quem usa o reWork e como está usando. Organizações novas nascem da lista de espera.') + `<section class="c-card">${orgTable(d.items)}</section>
      ${(d.deleted || []).length ? `<section class="c-card" style="margin-top:16px">
        <div class="c-card-head"><div><div class="c-card-title">Excluídas</div><div class="c-card-sub">Ninguém acessa. Os dados ficam guardados por 30 dias e dá para restaurar; depois disso somem de vez.</div></div></div>
        ${deletedTable(d.deleted)}</section>` : ''}`;
    paint();
  }

  const ACCESS = { owner: ['Dono', 'c-pill--accent'], admin: ['Admin', 'c-pill--accent'], mod: ['Moderador', 'c-pill--info'], equipe: ['Membro', ''], free: ['Freelancer', 'c-pill--warn'] };
  async function pageOrg(id) {
    const main = shell('orgs', pageHead('Organização', '', '', { href: '/console/organizacoes', label: 'Organizações' }) + `<div class="c-kpis">${[1, 2, 3, 4, 5].map(() => `<div class="c-kpi">${skel(40)}</div>`).join('')}</div>`);
    let d;
    try { d = await api('/console/orgs/' + encodeURIComponent(id)); }
    catch (e) { if (e.silent) return; main.innerHTML = pageHead('Organização', '', '', { href: '/console/organizacoes', label: 'Organizações' }); return errorBlock(main, e, () => pageOrg(id)); }
    state.plans = d.plans;
    if (d.deleted) return renderDeletedOrg(main, id, d.deleted);
    const o = d.org;
    const months = d.hoursByMonth.map(m => { const [yy, mm] = m.key.split('-').map(Number); return { value: m.value, short: MONTHS[mm - 1], label: `${MONTHS[mm - 1]} ${yy}` }; });
    const ownerLine = o.owner
      ? `Dono: <b>${esc(o.owner.name)}</b>${o.owner.email ? ` (${esc(o.owner.email)})` : ''}`
      : o.ownerInvite ? `Aguardando ${esc(o.ownerInvite.email)} aceitar o convite de dono${o.ownerInvite.expired ? ' (convite vencido)' : ''}` : 'Sem dono';
    const ownerBtn = `<button class="c-btn c-btn--sm" id="org-locale-btn">${icon('globe')}País e idioma</button>` + (d.members.some(m => m.active) ? `<button class="c-btn c-btn--sm" id="org-owner-btn">${icon('crown')}Trocar dono</button>` : '');
    const localeLine = `${esc(countryName(o.country || 'BR'))} · ${LANG_NAME[o.effectiveLang] || o.effectiveLang}${o.lang ? ' (fixado)' : ''}`;
    main.innerHTML = pageHead(esc(o.name), `${ownerLine} · ${localeLine} · desde ${o.createdAt ? dateTime(o.createdAt).split(',')[0] : '—'} · última atividade ${rel(o.lastActivityAt)}`, ownerBtn, { href: '/console/organizacoes', label: 'Organizações' }) + `
      <div class="c-kpis">
        ${kpi('Pessoas', 'users', num(o.members), `${num(o.admins)} admins · ${num(o.freelancers)} freelancers · ${num(o.deactivated)} desativadas`)}
        ${kpi('Ativas em 30 dias', 'activity', num(o.active30), `${num(o.active7)} nos últimos 7 dias`)}
        ${kpi('Equipes e clientes', 'layers', `${num(o.squads)} · ${num(o.clients)}`, `${num(o.projects)} projetos`)}
        ${kpi('Demandas', 'kanban-square', num(o.demandsTotal), `${num(o.demandsOpen)} abertas agora`)}
        ${kpi('Horas apontadas', 'clock', hrs(o.hoursTotal), `${hrs(o.hours30)} nos últimos 30 dias`)}
      </div>
      ${planCard(o)}
      ${billingCard(d.billing)}
      ${filesCard(d.files)}
      <div class="c-grid-2" style="margin-bottom:16px">
        <section class="c-card"><div class="c-card-head"><div><div class="c-card-title">Demandas criadas por dia</div><div class="c-card-sub">Últimos 30 dias</div></div></div><div class="c-card-body"><div id="ch-org-created"></div></div></section>
        <section class="c-card"><div class="c-card-head"><div><div class="c-card-title">Horas apontadas por mês</div><div class="c-card-sub">Últimos 6 meses</div></div></div><div class="c-card-body"><div id="ch-org-hours"></div></div></section>
      </div>
      <section class="c-card" style="margin-bottom:16px">
        <div class="c-card-head"><div class="c-card-title">Equipes</div><span class="c-card-sub">${num(d.squads.length)} equipes</span></div>
        <div class="c-table-wrap"><table class="c-table"><thead><tr><th>Equipe</th><th class="num">Pessoas</th><th class="num">Clientes</th><th class="num">Abertas</th><th class="num">Total de demandas</th></tr></thead>
        <tbody>${d.squads.map(s => `<tr><td><span class="c-dot" style="background:${esc(s.color)};margin-right:8px"></span>${esc(s.name)}</td><td class="num">${num(s.members)}</td><td class="num">${num(s.clients)}</td><td class="num">${num(s.open)}</td><td class="num">${num(s.total)}</td></tr>`).join('')}</tbody></table></div>
      </section>
      <section class="c-card">
        <div class="c-card-head"><div class="c-card-title">Pessoas</div><input class="c-input" id="m-search" placeholder="Buscar por nome ou e-mail" style="max-width:260px;height:32px" aria-label="Buscar pessoas"></div>
        <div class="c-table-wrap"><table class="c-table"><thead><tr><th>Nome</th><th>Área · cargo</th><th>Acesso</th><th>Equipes</th><th>Último acesso</th><th>Situação</th></tr></thead><tbody id="m-body"></tbody></table></div>
      </section>
      <section class="c-card c-danger" style="margin-top:16px">
        <div class="c-card-head"><div class="c-card-title">Dados e exclusão</div></div>
        <div class="c-danger-row">
          <div><div class="c-danger-title">Baixar backup</div><div class="c-hint">Arquivo JSON com equipes, clientes, projetos, fluxos, demandas, documentos e a lista de pessoas. O cofre de senhas não entra.</div></div>
          <a class="c-btn c-btn--sm" href="/api/console/orgs/${esc(o.id)}/export" download>${icon('download')}Baixar backup</a>
        </div>
        <div class="c-danger-row">
          <div><div class="c-danger-title">Excluir organização</div><div class="c-hint">${o.isDefault ? 'É a organização principal desta instalação: não pode ser excluída.' : 'Ninguém mais entra, na hora. Os dados ficam guardados por 30 dias (dá para restaurar aqui) e depois são apagados de vez.'}</div></div>
          <button class="c-btn c-btn--sm c-btn--danger" id="org-del-btn" ${o.isDefault ? 'disabled' : ''}>${icon('trash-2')}Excluir…</button>
        </div>
      </section>`;
    const body = document.getElementById('m-body');
    const renderMembers = (q) => {
      const t = String(q || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
      const list = d.members.filter(m => !t || `${m.name} ${m.email || ''} ${m.username}`.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').includes(t));
      body.innerHTML = list.length ? list.map(m => {
        const [al, ac] = ACCESS[m.access] || ACCESS.equipe;
        return `<tr style="${m.active ? '' : 'opacity:.55'}"><td><div class="c-cell-main">${esc(m.name)}</div><div class="c-cell-sub">${esc(m.email || '@' + m.username)}</div></td>
          <td>${esc([m.role, m.position].filter(Boolean).join(' · ') || '—')}</td>
          <td><span class="c-pill ${ac}">${al}</span></td>
          <td class="c-cell-sub">${m.access === 'admin' ? 'Todos' : esc(m.squads.join(', ') || '—')}</td>
          <td>${rel(m.lastSeenAt)}</td>
          <td>${m.active ? '<span class="c-pill c-pill--good">Ativa</span>' : '<span class="c-pill">Desativada</span>'}</td></tr>`;
      }).join('') : `<tr><td colspan="6"><div class="c-empty">Ninguém encontrado.</div></td></tr>`;
    };
    renderMembers('');
    document.getElementById('m-search').addEventListener('input', (e) => renderMembers(e.target.value));
    document.getElementById('org-owner-btn')?.addEventListener('click', () => {
      const cands = d.members.filter(m => m.active && m.access !== 'owner');
      const m = modal('Trocar o dono', `<form id="f-owner" novalidate>
          <p style="font-size:13.5px;color:var(--text-dim);margin-bottom:14px">Use quando o dono saiu da empresa ou perdeu o acesso. O dono atual vira administrador.</p>
          <div class="c-field"><label class="c-label" for="ow-user">Novo dono</label>
            <select class="c-select" id="ow-user" name="userId"><option value="">Escolha…</option>${cands.map(x => `<option value="${esc(x.id)}">${esc(x.name)}${x.email ? ` · ${esc(x.email)}` : ''}</option>`).join('')}</select></div>
          <div class="c-error" role="alert"></div></form>`,
        `<button class="c-btn" data-close>Cancelar</button><button class="c-btn c-btn--primary" id="ow-go">Trocar dono</button>`);
      m.el.querySelector('#ow-go').addEventListener('click', async (ev) => {
        const f = m.el.querySelector('#f-owner');
        if (!f.userId.value) return fieldError(f, 'userId', 'Escolha uma pessoa.');
        busy(ev.currentTarget, true, 'Trocando…');
        try { await api(`/console/orgs/${encodeURIComponent(id)}/owner`, { method: 'POST', body: { userId: f.userId.value } }); m.close(); toast('Dono trocado.'); pageOrg(id); }
        catch (e) { busy(ev.currentTarget, false); fieldError(f, 'userId', e.message); }
      });
    });
    document.getElementById('org-locale-btn').addEventListener('click', () => {
      const m = modal('País e idioma', `<form id="f-locale" novalidate>
          <div class="c-field"><label class="c-label" for="lc-country">País</label>
            <select class="c-select" id="lc-country" name="country">${countryOptions(o.country || 'BR')}</select></div>
          <div class="c-field"><label class="c-label" for="lc-lang">Idioma padrão</label>
            <select class="c-select" id="lc-lang" name="lang">
              <option value=""${!o.lang ? ' selected' : ''}>Pelo país</option>
              <option value="pt"${o.lang === 'pt' ? ' selected' : ''}>Português</option>
              <option value="en"${o.lang === 'en' ? ' selected' : ''}>Inglês</option>
            </select>
            <span class="c-hint">Vale para quem não escolheu um idioma no próprio perfil.</span></div>
          <div class="c-error" role="alert"></div></form>`,
        `<button class="c-btn" data-close>Cancelar</button><button class="c-btn c-btn--primary" id="lc-go">Salvar</button>`);
      m.el.querySelector('#lc-go').addEventListener('click', async (ev) => {
        const f = m.el.querySelector('#f-locale');
        busy(ev.currentTarget, true, 'Salvando…');
        try { await api(`/console/orgs/${encodeURIComponent(id)}/locale`, { method: 'PUT', body: { country: f.country.value, lang: f.lang.value || null } }); m.close(); toast('País e idioma salvos.'); pageOrg(id); }
        catch (e) { busy(ev.currentTarget, false); fieldError(f, (e.data && e.data.field) || 'country', e.message); }
      });
    });
    document.getElementById('org-plan-btn').addEventListener('click', () => planModal(o, () => pageOrg(id)));
    document.getElementById('org-del-btn')?.addEventListener('click', () => deleteOrgModal(o, id));
    document.getElementById('org-files-btn')?.addEventListener('click', () => filesModal(o, d.files, () => pageOrg(id)));
    paint();
    barChart(document.getElementById('ch-org-created'), dailyData(d.series.created), { title: 'Demandas criadas por dia', valueName: 'Demandas', format: v => `${num(v)} ${v === 1 ? 'demanda' : 'demandas'}`, height: 170 });
    barChart(document.getElementById('ch-org-hours'), months, { title: 'Horas apontadas por mês', valueName: 'Horas', format: hrs, height: 170 });
  }

  /* reWork Arquivos: liga por organização, sem mexer no servidor. */
  function filesCard(f) {
    const low = f.freeBytes != null && f.freeBytes < f.minFreeBytes;
    const line = !f.available ? 'Indisponível: a configuração do servidor está errada.'
      : f.byEnv ? 'Ligado pela configuração do servidor. Só muda por lá.'
      : f.on ? 'A organização guarda arquivos por cliente e por equipe.'
      : f.files ? 'Os arquivos continuam guardados e voltam ao ligar de novo.' : 'Pastas por cliente e por equipe, no lugar do Google Drive.';
    const stat = (label, value, foot) => `<div><div class="c-hint">${label}</div><div class="c-cell-main">${value}</div><div class="c-hint">${foot}</div></div>`;
    const h = f.health, bad = h ? h.bad : 0;
    const PROBLEM = { sumiu: 'sumiu do disco', corrompido: 'estragou no disco' };
    return `<section class="c-card" style="margin-bottom:16px">
      <div class="c-card-head"><div><div class="c-card-title">reWork Arquivos</div><div class="c-card-sub"><span class="c-pill ${f.on ? 'c-pill--good' : ''}">${f.on ? 'Ligado' : 'Desligado'}</span><span style="margin-left:8px">${line}</span></div></div>
        ${f.available && !f.byEnv ? `<button class="c-btn c-btn--sm${f.on ? '' : ' c-btn--primary'}" id="org-files-btn">${icon('power')}${f.on ? 'Desligar' : 'Ligar'}</button>` : ''}</div>
      ${f.available ? `<div class="c-card-body">
        <div class="c-usage-grid">
          ${stat('Guardado', bytes(f.bytes), `${num(f.files)} ${f.files === 1 ? 'arquivo' : 'arquivos'}`)}
          ${stat('Livre no servidor', f.freeBytes == null ? '—' : bytes(f.freeBytes), `Envios param quando sobrarem menos de ${bytes(f.minFreeBytes)}`)}
          ${h && h.files ? stat('Conferência', bad ? `${num(bad)} com problema` : 'Tudo certo', `Cada arquivo é relido toda semana · última ${rel(new Date(h.last).toISOString())}`) : ''}
        </div>
        ${bad ? `<div class="c-banner c-banner--bad" style="margin:14px 0 0">${icon('triangle-alert')}<div><b>${bad === 1 ? 'Um arquivo precisa ser enviado de novo.' : `${num(bad)} arquivos precisam ser enviados de novo.`}</b> Envie o original na mesma pasta: ele conserta o que estragou.
          <ul style="margin:8px 0 0;padding-left:18px">${h.items.map(i => `<li>${esc(i.name)}${i.area ? ` (${esc(i.area)})` : ''}: ${PROBLEM[i.problem] || esc(i.problem)}</li>`).join('')}${bad > h.items.length ? `<li>e mais ${num(bad - h.items.length)}</li>` : ''}</ul></div></div>` : ''}
        ${low ? `<div class="c-banner c-banner--bad" style="margin:14px 0 0">${icon('triangle-alert')}<div>O servidor está sem espaço: novos arquivos são recusados.</div></div>` : ''}
        ${f.on && !f.backup ? `<div class="c-banner c-banner--warn" style="margin:14px 0 0">${icon('triangle-alert')}<div>Sem cópia de segurança. Se o disco do servidor falhar, os arquivos se perdem.</div></div>` : ''}
      </div>` : ''}
    </section>`;
  }
  function filesModal(o, f, done) {
    const on = !f.on, ask = on && !f.backup, text = 'font-size:13.5px;color:var(--text-dim);margin-bottom:14px';
    const m = modal(on ? 'Ligar o reWork Arquivos' : 'Desligar o reWork Arquivos', `<form id="f-files" novalidate>
        <p style="${text}">${on
          ? `O item Arquivos aparece no menu da organização ${esc(o.name)} assim que cada pessoa recarregar a página. O espaço usado conta no limite do plano.`
          : `O item Arquivos some do menu da organização ${esc(o.name)} e os links de pastas param de abrir. Nada é apagado: ao ligar de novo, tudo volta.`}</p>
        ${ask ? `<div class="c-field"><label style="display:flex;gap:10px;align-items:flex-start;font-size:13.5px;cursor:pointer"><input type="checkbox" name="noBackup" style="margin-top:3px"><span>Entendi que não há cópia de segurança: se o disco do servidor falhar, os arquivos se perdem.</span></label></div>` : ''}
        <div class="c-error" role="alert"></div></form>`,
      `<button class="c-btn" data-close>Cancelar</button><button class="c-btn ${on ? 'c-btn--primary' : 'c-btn--danger'}" id="fl-go">${on ? 'Ligar' : 'Desligar'}</button>`);
    m.el.querySelector('#fl-go').addEventListener('click', async (ev) => {
      const btn = ev.currentTarget, form = m.el.querySelector('#f-files');
      if (ask && !form.noBackup.checked) return fieldError(form, 'noBackup', 'Marque a confirmação para continuar.');
      busy(btn, true, on ? 'Ligando…' : 'Desligando…');
      try { await api(`/console/orgs/${encodeURIComponent(o.id)}/files`, { method: 'PUT', body: { on, noBackup: ask } }); m.close(); toast(on ? 'reWork Arquivos ligado.' : 'reWork Arquivos desligado.'); done(); }
      catch (e) { busy(btn, false); fieldError(form, 'noBackup', e.message); }
    });
  }

  function planCard(o) {
    const u = o.usage, p = u.plan;
    const seatsFoot = `${num(u.seats.members)} ${u.seats.members === 1 ? 'pessoa ativa' : 'pessoas ativas'}${u.seats.pending ? ` + ${num(u.seats.pending)} ${u.seats.pending === 1 ? 'convite pendente' : 'convites pendentes'}` : ''}`;
    return `<section class="c-card" style="margin-bottom:16px">
      <div class="c-card-head"><div><div class="c-card-title">Plano e limites</div><div class="c-card-sub">${planPill(p)}${p.trial ? `<span class="c-pill" style="margin-left:6px">${esc(p.name)}</span>` : ''}<span style="margin-left:8px">${esc(planLimits(p))}</span></div></div>
        <button class="c-btn c-btn--sm" id="org-plan-btn">${icon('sliders-horizontal')}Mudar plano</button></div>
      <div class="c-card-body">
        ${p.trial ? `<div class="c-banner ${p.readOnly ? 'c-banner--bad' : 'c-banner--warn'}" style="margin:0 0 14px">${icon(p.readOnly ? 'lock' : 'hourglass')}<div>${esc(trialLine(p))}</div></div>` : ''}
        <div class="c-usage-grid">
          ${usageMeter('Pessoas', u.seats.used, p.users, num, seatsFoot)}
          ${usageMeter('Armazenamento', u.storage.bytes, p.storageBytes, bytes, `${num(u.storage.files)} ${u.storage.files === 1 ? 'arquivo' : 'arquivos'} · atualiza a cada 10 min`)}
        </div>
        ${(p.users != null && u.seats.used >= p.users) || (p.storageBytes != null && u.storage.bytes >= p.storageBytes)
          ? `<div class="c-banner c-banner--warn" style="margin:14px 0 0">${icon('triangle-alert')}<div>Limite atingido: ${p.users != null && u.seats.used >= p.users ? 'novos convites e reativações ficam bloqueados' : ''}${p.users != null && u.seats.used >= p.users && p.storageBytes != null && u.storage.bytes >= p.storageBytes ? ' e ' : ''}${p.storageBytes != null && u.storage.bytes >= p.storageBytes ? 'novos arquivos são recusados' : ''}. Ninguém perde acesso nem dados.</div></div>` : ''}
      </div>
    </section>`;
  }
  function planModal(o, done) {
    const cur = o.usage.plan;
    const plans = state.plans || [];
    let sel = cur.id;
    const optHTML = (p) => `<label class="c-plan-opt">
        <input type="radio" name="planId" value="${esc(p.id)}"${p.id === sel ? ' checked' : ''}>
        <span class="c-plan-opt-main"><span class="c-plan-opt-name">${esc(p.name)}${p.id === cur.id ? '<span class="c-pill" style="margin-left:8px">Atual</span>' : ''}</span>
        <span class="c-plan-opt-sub">${p.id === 'custom' ? 'Você define os limites (caminho do Enterprise)' : esc(planLimits(p)) + (p.trial ? ` · ${p.trialDays || 30} dias, depois só consulta` : '') + (p.archived ? ' · fora da venda' : '')}</span></span></label>`;
    const m = modal('Mudar plano', `<form id="f-plan" novalidate>
        <div class="c-plan-opts">${plans.filter(x => !x.archived || x.id === cur.id).map(optHTML).join('')}</div>
        <div id="plan-trial" class="c-plan-custom"${((plans || []).find(x => x.id === sel) || {}).trial ? '' : ' hidden'}>
          <div class="c-field" style="grid-column:1/-1"><label class="c-label" for="pl-days">Dias de teste a partir de hoje</label><input class="c-input" id="pl-days" name="trialDays" type="number" min="0" max="365" step="1" inputmode="numeric" placeholder="${cur.trial && cur.trialEndsAt ? `Manter o prazo atual (${dateTime(cur.trialEndsAt).split(',')[0]})` : `Padrão: ${((plans || []).find(x => x.trial) || {}).trialDays || 30} dias`}">
            <span class="c-hint">${cur.trial && cur.readOnly ? 'Informe os dias para reabrir o teste.' : 'Use para estender o teste de quem está avaliando. 0 encerra o teste agora.'}</span></div>
        </div>
        <div id="plan-custom" class="c-plan-custom c-plan-custom--3"${sel === 'custom' ? '' : ' hidden'}>
          <div class="c-field"><label class="c-label" for="pl-users">Pessoas</label><input class="c-input" id="pl-users" name="users" type="number" min="1" step="1" inputmode="numeric" placeholder="Sem limite" value="${cur.id === 'custom' && cur.users != null ? cur.users : ''}"></div>
          <div class="c-field"><label class="c-label" for="pl-storage">Armazenamento (GB)</label><input class="c-input" id="pl-storage" name="storageGb" type="number" min="1" step="0.5" inputmode="decimal" placeholder="Sem limite" value="${cur.id === 'custom' && cur.storageGb != null ? cur.storageGb : ''}"></div>
          <div class="c-field"><label class="c-label" for="pl-file">Por arquivo (MB)</label><input class="c-input" id="pl-file" name="fileMb" type="number" min="1" step="1" inputmode="numeric" placeholder="Teto do servidor" value="${cur.id === 'custom' && cur.fileMb != null ? cur.fileMb : ''}"></div>
          <p class="c-hint" style="grid-column:1/-1;margin-top:-6px">Em branco = sem limite (o arquivo segue o teto do servidor).</p>
        </div>
        <div id="plan-warn"></div>
        <div class="c-error" role="alert"></div></form>`,
      `<button class="c-btn" data-close>Cancelar</button><button class="c-btn c-btn--primary" id="pl-go">Salvar plano</button>`);
    m.el.querySelector('.c-modal').classList.add('c-modal--wide');
    const f = m.el.querySelector('#f-plan');
    const limitsNow = () => {
      if (sel !== 'custom') return plans.find(p => p.id === sel);
      const v = (x) => (x === '' ? null : Number(x));
      return { users: v(f.users.value), storageGb: v(f.storageGb.value) };
    };
    const warn = () => {
      const l = limitsNow() || {};
      const msgs = [];
      if (l.users != null && o.usage.seats.used > l.users) msgs.push(`a organização já ocupa ${num(o.usage.seats.used)} lugares (acima de ${num(l.users)})`);
      if (l.storageGb != null && o.usage.storage.bytes > l.storageGb * 1024 ** 3) msgs.push(`já usa ${bytes(o.usage.storage.bytes)} de arquivos (acima de ${gb(l.storageGb)})`);
      f.querySelector('#plan-warn').innerHTML = msgs.length
        ? `<div class="c-banner c-banner--warn" style="margin:4px 0 12px">${icon('triangle-alert')}<div>Abaixo do uso atual: ${msgs.join(' e ')}. Ninguém perde acesso nem arquivos, mas novos convites e envios ficam bloqueados até voltar ao limite.</div></div>` : '';
      paint();
    };
    f.addEventListener('change', (e) => {
      if (e.target.name === 'planId') { sel = e.target.value; f.querySelector('#plan-custom').hidden = sel !== 'custom'; f.querySelector('#plan-trial').hidden = !((plans || []).find(x => x.id === sel) || {}).trial; }
      warn();
    });
    f.addEventListener('input', warn);
    warn();
    const go = async () => {
      const btn = m.el.querySelector('#pl-go');
      busy(btn, true, 'Salvando…');
      const body = { planId: sel };
      if (sel === 'custom') { body.users = f.users.value === '' ? null : Number(f.users.value); body.storageGb = f.storageGb.value === '' ? null : Number(f.storageGb.value); body.fileMb = f.fileMb.value === '' ? null : Number(f.fileMb.value); }
      if (((plans || []).find(x => x.id === sel) || {}).trial && f.trialDays.value !== '') body.trialDays = Number(f.trialDays.value);
      try { await api(`/console/orgs/${encodeURIComponent(o.id)}/plan`, { method: 'PUT', body }); m.close(); toast('Plano atualizado.'); done(); }
      catch (e) { busy(btn, false); fieldError(f, e.data && e.data.field, e.message); }
    };
    m.el.querySelector('#pl-go').addEventListener('click', go);
    f.addEventListener('submit', (e) => { e.preventDefault(); go(); });
  }
  /* Confirmação digitando o nome (excluir / apagar de vez). */
  function confirmNameModal({ title, intro, name, button, withReason, run }) {
    const m = modal(title, `<form id="f-conf" novalidate>
        <div style="font-size:13.5px;color:var(--text-dim);margin-bottom:14px">${intro}</div>
        ${withReason ? `<div class="c-field"><label class="c-label" for="cf-reason">Motivo (opcional, fica na auditoria)</label><textarea class="c-textarea" id="cf-reason" name="reason" maxlength="500" rows="2" placeholder="Ex.: cliente cancelou, pediu para encerrar a conta"></textarea></div>` : ''}
        <div class="c-field"><label class="c-label" for="cf-name">Digite <b>${esc(name)}</b> para confirmar</label><input class="c-input" id="cf-name" name="confirm" autocomplete="off" spellcheck="false"></div>
        <div class="c-error" role="alert"></div></form>`,
      `<button class="c-btn" data-close>Cancelar</button><button class="c-btn c-btn--danger-solid" id="cf-go" disabled>${esc(button)}</button>`);
    const f = m.el.querySelector('#f-conf');
    const btn = m.el.querySelector('#cf-go');
    const same = () => f.confirm.value.trim().toLowerCase() === String(name).trim().toLowerCase();
    f.confirm.addEventListener('input', () => { btn.disabled = !same(); });
    setTimeout(() => f.confirm.focus(), 30);
    const go = async () => {
      if (!same()) return;
      busy(btn, true, 'Aguarde…');
      try { await run({ confirm: f.confirm.value, reason: withReason ? f.reason.value : undefined }); m.close(); }
      catch (e) { busy(btn, false); btn.disabled = !same(); fieldError(f, e.data && e.data.field, e.message); }
    };
    btn.addEventListener('click', go);
    f.addEventListener('submit', (e) => { e.preventDefault(); go(); });
  }
  function deleteOrgModal(o, id) {
    confirmNameModal({
      title: 'Excluir organização', name: o.name, button: 'Excluir organização', withReason: true,
      intro: `<p style="margin-bottom:8px"><b>${num(o.members)} ${o.members === 1 ? 'pessoa perde' : 'pessoas perdem'} o acesso na hora.</b> Quem também faz parte de outra organização continua entrando nela.</p>
        <p>Os dados ficam guardados por <b>30 dias</b>: nesse prazo dá para restaurar tudo ou baixar o backup aqui no console. Depois, somem de vez (junto com as contas que não fazem parte de outra organização).</p>`,
      run: async (b) => {
        await api(`/console/orgs/${encodeURIComponent(id)}/delete`, { method: 'POST', body: b });
        toast('Organização excluída. Fica guardada por 30 dias.');
        pageOrg(id);
      }
    });
  }
  function renderDeletedOrg(main, id, x) {
    const crumb = { href: '/console/organizacoes', label: 'Organizações' };
    main.innerHTML = pageHead(esc(x.name), `Excluída ${rel(x.deletedAt)}${x.deletedBy ? ` por ${esc(x.deletedBy)}` : ''}`, '', crumb) + `
      <div class="c-banner c-banner--bad">${icon('archive')}<div><b>Ninguém acessa esta organização.</b> Os dados ficam guardados até <b>${dateTime(x.purgeAt)}</b> (${x.daysLeft === 0 ? 'hoje' : x.daysLeft === 1 ? 'falta 1 dia' : `faltam ${x.daysLeft} dias`}) e depois são apagados de vez.</div></div>
      <section class="c-card">
        <div class="c-card-body">
          <dl class="c-dl c-dl--left">
            <dt>Dono</dt><dd>${x.owner ? `${esc(x.owner.name)}${x.owner.email ? ` · ${esc(x.owner.email)}` : ''}` : '—'}</dd>
            <dt>Pessoas</dt><dd>${num(x.members)}</dd>
            <dt>Plano</dt><dd>${esc(x.plan.name)} · ${esc(planLimits(x.plan))}</dd>
            <dt>Criada em</dt><dd>${x.createdAt ? dateTime(x.createdAt).split(',')[0] : '—'}</dd>
            <dt>Excluída em</dt><dd>${dateTime(x.deletedAt)}${x.deletedBy ? ` por ${esc(x.deletedBy)}` : ''}</dd>
            ${x.reason ? `<dt>Motivo</dt><dd>${esc(x.reason)}</dd>` : ''}
          </dl>
        </div>
        <div class="c-danger-row">
          <div><div class="c-danger-title">Restaurar</div><div class="c-hint">Volta tudo como estava: pessoas, equipes, demandas, arquivos e plano.</div></div>
          <button class="c-btn c-btn--sm c-btn--primary" id="org-restore">${icon('rotate-ccw')}Restaurar</button>
        </div>
        <div class="c-danger-row">
          <div><div class="c-danger-title">Baixar backup</div><div class="c-hint">Arquivo JSON com tudo o que é da organização.</div></div>
          <a class="c-btn c-btn--sm" href="/api/console/orgs/${esc(id)}/export" download>${icon('download')}Baixar backup</a>
        </div>
        <div class="c-danger-row">
          <div><div class="c-danger-title">Apagar agora</div><div class="c-hint">Não espera os 30 dias. Não dá para desfazer.</div></div>
          <button class="c-btn c-btn--sm c-btn--danger" id="org-purge">${icon('trash-2')}Apagar de vez…</button>
        </div>
      </section>`;
    paint();
    document.getElementById('org-restore').addEventListener('click', async (e) => {
      busy(e.currentTarget, true, 'Restaurando…');
      try { await api(`/console/orgs/${encodeURIComponent(id)}/restore`, { method: 'POST' }); toast('Organização restaurada.'); pageOrg(id); }
      catch (err) { busy(e.currentTarget, false); fail(err); }
    });
    document.getElementById('org-purge').addEventListener('click', () => confirmNameModal({
      title: 'Apagar de vez', name: x.name, button: 'Apagar de vez',
      intro: `<p>Apaga agora, sem esperar os 30 dias: itens, convites, notificações, arquivos que só ela usava e as contas que não fazem parte de outra organização. <b>Não dá para desfazer.</b> Se quiser guardar uma cópia, baixe o backup antes.</p>`,
      run: async (b) => {
        const r = await api(`/console/orgs/${encodeURIComponent(id)}`, { method: 'DELETE', body: b });
        toast(`Apagada de vez: ${num(r.items)} itens, ${num(r.accounts)} contas, ${num(r.files)} arquivos.`);
        go('/console/organizacoes');
      }
    }));
  }

  /* ═════════════ CRM (antiga lista de espera) ═════════════
     Leads do formulário público pelo funil de vendas. Quadro (kanban, com
     arrastar e soltar entre etapas) ou lista com abas; nos dois, o detalhe do
     lead fica ao lado, com as etapas, "Aprovar e criar organização" e as
     anotações. Mudar de etapa também dá pelo detalhe (teclado). */
  function crmView() { try { return localStorage.getItem('rework-console-crm-view') === 'list' ? 'list' : 'board'; } catch (_) { return 'board'; } }
  function setCrmView(v) { state.wl.view = v; try { localStorage.setItem('rework-console-crm-view', v); } catch (_) {} }
  const CRM_HEAD_SUB = 'Leads que pediram acesso pelo formulário público, do primeiro contato até virar cliente.';
  const crmHead = () => pageHead('CRM', CRM_HEAD_SUB, `<div class="c-actions">
      <div class="c-seg" role="radiogroup" aria-label="Visualização">
        <label class="c-seg-opt"><input type="radio" name="crm-view" value="board"${state.wl.view === 'board' ? ' checked' : ''}><span>${icon('kanban')}Quadro</span></label>
        <label class="c-seg-opt"><input type="radio" name="crm-view" value="list"${state.wl.view === 'list' ? ' checked' : ''}><span>${icon('list')}Lista</span></label>
      </div>
      <a class="c-btn c-btn--sm" href="/acesso" target="_blank" rel="noopener">${icon('external-link')}Ver formulário</a></div>`);
  async function pageWaitlist() {
    const params = new URLSearchParams(location.search);
    if (!state.wl.view) state.wl.view = crmView();
    const main = shell('waitlist', crmHead() + `<div class="c-card"><div class="c-card-body">${skel(160)}</div></div>`);
    let d;
    try { d = await api('/console/access-requests'); }
    catch (e) { if (e.silent) return; return errorBlock(main, e, pageWaitlist); }
    state.wl.items = d.items; state.counts = d.counts; state.plans = d.plans;
    const wanted = params.get('id');
    if (wanted) {
      const r = d.items.find(x => x.id === wanted);
      if (r) { state.wl.selected = r.id; if (state.wl.view === 'list') state.wl.filter = r.status; }
    } else if (state.wl.view === 'board') state.wl.selected = null;
    renderWaitlist(main);
  }
  const leadCard = (r) => `<span class="c-avatar">${esc(initials(r.name))}</span>
    <span class="c-wl-main"><span class="c-wl-top"><span class="c-wl-name">${esc(r.company)}</span><span class="c-wl-when">${rel(r.updatedAt || r.createdAt)}</span></span>
    <span class="c-wl-meta" style="display:block">${esc(r.name)} · ${esc(TEAM[r.teamSize] || r.teamSize)}</span>
    ${r.kind === 'upsell' ? `<span class="c-crm-upsell">${icon('trending-up')}Upsell · Enterprise</span>` : ''}
    ${r.orgId && !r.orgPurgedAt ? `<span class="c-crm-org">${icon('building-2')}${esc(r.orgName || 'Organização')}</span>` : ''}</span>`;
  function renderWaitlist(main) {
    const { items } = state.wl;
    const edit = canEdit('waitlist');
    const counts = { all: items.length, ...state.counts };
    const sel = items.find(r => r.id === state.wl.selected);
    let body;
    if (!items.length) {
      body = `<div class="c-card"><div class="c-empty">${icon('inbox')}<div>Nenhum lead ainda.</div><div class="c-hint" style="margin-top:6px">Divulgue o formulário: <a href="/acesso" target="_blank" rel="noopener">${esc(location.origin)}/acesso</a></div></div></div>`;
    } else if (state.wl.view === 'board') {
      const col = (k) => {
        const list = items.filter(r => r.status === k).sort((a, b) => String(b.updatedAt || b.createdAt).localeCompare(String(a.updatedAt || a.createdAt)));
        return `<section class="c-crm-col${k === 'lost' ? ' is-lost' : ''}" data-stage="${k}" aria-label="${esc(STATUS[k].label)}">
          <div class="c-crm-col-head"><span class="c-crm-dot ${STATUS[k].cls}"></span>${esc(STATUS[k].label)}<span class="c-tab-count">${num(list.length)}</span></div>
          <div class="c-crm-cards">${list.map(r => `<button class="c-crm-card${r.id === state.wl.selected ? ' is-active' : ''}" data-id="${esc(r.id)}"${edit ? ' draggable="true"' : ''}>${leadCard(r)}</button>`).join('') || '<div class="c-crm-empty">Solte aqui</div>'}</div>
        </section>`;
      };
      body = `<div class="c-crm${sel ? ' has-detail' : ''}">
        <div class="c-crm-board">${STAGE_ORDER.map(col).join('')}</div>
        ${sel ? `<section class="c-card c-detail c-crm-drawer" id="wl-detail"><button class="c-icon-btn c-crm-close" data-close-detail aria-label="Fechar">${icon('x')}</button>${detailHTML(sel)}</section>` : ''}
      </div>`;
    } else {
      const tabs = [...STAGE_ORDER.map(k => [k, STATUS[k].label]), ['all', 'Todos']];
      const list = items.filter(r => state.wl.filter === 'all' || r.status === state.wl.filter);
      if (!list.some(r => r.id === state.wl.selected)) state.wl.selected = list[0] ? list[0].id : null;
      const s2 = items.find(r => r.id === state.wl.selected);
      body = `<div class="c-tabs" role="tablist">${tabs.map(([k, l]) => `<button class="c-tab${state.wl.filter === k ? ' is-active' : ''}" role="tab" aria-selected="${state.wl.filter === k}" data-filter="${k}">${l}<span class="c-tab-count">${num(counts[k] || 0)}</span></button>`).join('')}</div>
        <div class="c-wl">
          <section class="c-card c-wl-list">${list.length ? list.map(r => `<button class="c-wl-item${r.id === state.wl.selected ? ' is-active' : ''}" data-id="${esc(r.id)}">${leadCard(r)}</button>`).join('') : `<div class="c-empty">Nenhum lead nesta etapa.</div>`}</section>
          <section class="c-card c-detail" id="wl-detail">${s2 ? detailHTML(s2) : `<div class="c-empty">Escolha um lead.</div>`}</section>
        </div>`;
    }
    main.innerHTML = crmHead() + body;
    paint();
    main.querySelectorAll('input[name="crm-view"]').forEach(inp => inp.addEventListener('change', () => { setCrmView(inp.value); if (inp.value === 'list' && sel) state.wl.filter = sel.status; renderWaitlist(main); }));
    main.querySelectorAll('[data-filter]').forEach(b => b.addEventListener('click', () => { state.wl.filter = b.dataset.filter; state.wl.selected = null; renderWaitlist(main); }));
    main.querySelectorAll('.c-wl-item[data-id], .c-crm-card[data-id]').forEach(b => b.addEventListener('click', () => {
      state.wl.selected = b.dataset.id;
      history.replaceState(null, '', '/console/lista-de-espera?id=' + b.dataset.id);
      renderWaitlist(main);
      if (window.innerWidth < 1180) document.getElementById('wl-detail')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }));
    main.querySelector('[data-close-detail]')?.addEventListener('click', () => { state.wl.selected = null; history.replaceState(null, '', '/console/lista-de-espera'); renderWaitlist(main); });
    if (state.wl.view === 'board' && edit) bindBoardDrag(main);
    const cur = items.find(r => r.id === state.wl.selected);
    if (cur && document.getElementById('wl-detail')) bindDetail(main, cur);
    const nav = document.querySelector('.c-nav a[href="/console/lista-de-espera"] .c-nav-count');
    if (nav) { if (state.counts.new) nav.textContent = state.counts.new; else nav.remove(); }
  }
  // Muda a etapa (quadro, detalhe) e acerta as contagens.
  async function moveLead(main, id, stage, btn) {
    const i = state.wl.items.findIndex(x => x.id === id);
    if (i < 0 || state.wl.items[i].status === stage) return;
    if (btn) busy(btn, true, 'Salvando…');
    try {
      const upd = await api('/console/access-requests/' + encodeURIComponent(id), { method: 'PATCH', body: { status: stage } });
      const prev = state.wl.items[i].status;
      state.wl.items[i] = upd;
      if (prev !== upd.status) { state.counts[prev]--; state.counts[upd.status]++; }
      if (state.wl.view === 'list' && state.wl.filter !== 'all') state.wl.filter = upd.status;
      toast(`${upd.company} → ${STATUS[upd.status].label}.`);
      renderWaitlist(main);
    } catch (e) { if (btn) busy(btn, false); fail(e); renderWaitlist(main); }
  }
  function bindBoardDrag(main) {
    let dragId = null;
    main.querySelectorAll('.c-crm-card[draggable]').forEach(c => {
      c.addEventListener('dragstart', (e) => { dragId = c.dataset.id; c.classList.add('is-dragging'); e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', dragId); });
      c.addEventListener('dragend', () => { c.classList.remove('is-dragging'); main.querySelectorAll('.c-crm-col.is-over').forEach(x => x.classList.remove('is-over')); });
    });
    main.querySelectorAll('.c-crm-col').forEach(col => {
      col.addEventListener('dragover', (e) => { if (!dragId) return; e.preventDefault(); e.dataTransfer.dropEffect = 'move'; col.classList.add('is-over'); });
      col.addEventListener('dragleave', (e) => { if (!col.contains(e.relatedTarget)) col.classList.remove('is-over'); });
      col.addEventListener('drop', (e) => {
        e.preventDefault(); col.classList.remove('is-over');
        const id = dragId || e.dataTransfer.getData('text/plain'); dragId = null;
        if (id) moveLead(main, id, col.dataset.stage);
      });
    });
  }
  function detailHTML(r) {
    const fact = (k, v) => v ? `<div><div class="c-fact-k">${k}</div><div class="c-fact-v">${v}</div></div>` : '';
    const site = r.website ? (/^https?:\/\//i.test(r.website) ? r.website : 'https://' + r.website) : '';
    const edit = canEdit('waitlist');
    return `<div class="c-detail-head"><span class="c-avatar">${esc(initials(r.name))}</span>
        <div style="flex:1;min-width:0"><div class="c-detail-name">${esc(r.company)}</div><div class="c-detail-company">${esc(r.name)}${r.role ? ` · ${esc(r.role)}` : ''}</div></div>${statusPill(r.status)}</div>
      <div class="c-detail-section"><div class="c-facts">
        ${fact('E-mail', `<a href="mailto:${esc(r.email)}">${esc(r.email)}</a>`)}
        ${fact('Telefone', esc(r.phone))}
        ${fact('País', r.country ? esc(countryName(r.country)) : '')}
        ${r.kind === 'upsell' ? fact('Pedido', 'Enterprise · upsell') : ''}
        ${r.kind === 'upsell' ? fact('Plano atual', esc(r.currentPlan || '')) : ''}
        ${r.kind === 'upsell' && r.people ? fact('Pessoas', num(r.people)) : fact('Tamanho da equipe', esc(TEAM[r.teamSize] || r.teamSize))}
        ${fact('Como conheceu', esc(SOURCE[r.source] || ''))}
        ${fact('Site', site ? `<a href="${esc(site)}" target="_blank" rel="noopener noreferrer">${esc(r.website)}</a>` : '')}
        ${fact('Pedido em', `${dateTime(r.createdAt)}${r.submissions > 1 ? ` · enviado ${r.submissions}×` : ''}`)}
      </div></div>
      ${r.message ? `<div class="c-detail-section"><div class="c-section-label">${r.kind === 'upsell' ? 'O que precisam' : 'O que querem organizar'}</div><div class="c-quote">${esc(r.message)}</div></div>` : ''}
      <div class="c-detail-section"><div class="c-section-label">Etapa</div>
        <div class="c-crm-stages" role="group" aria-label="Mudar etapa">${STAGE_ORDER.map(k => `<button class="c-btn c-btn--sm${k === r.status ? ' is-current' : ''}${k === 'lost' ? ' c-btn--ghost' : ''}" data-status="${k}"${k === r.status || !edit ? ' disabled' : ''}${k === r.status ? ' aria-current="step"' : ''}>${esc(STATUS[k].label)}</button>`).join('')}</div>
        <div class="c-actions" style="margin-top:10px"><button class="c-btn c-btn--sm c-btn--ghost" data-copy="${esc(r.email)}">${icon('copy')}Copiar e-mail</button></div>
        ${r.orgId
          ? (r.orgPurgedAt
            ? `<p class="c-hint" style="margin-top:10px">${icon('building-2')} A organização ${esc(r.orgName || '')} foi apagada de vez em ${dateTime(r.orgPurgedAt).split(',')[0]}.</p>`
            : `<p class="c-hint" style="margin-top:10px">${icon('building-2')} Organização <a href="/console/organizacoes/${esc(r.orgId)}" data-link>${esc(r.orgName || 'criada')}</a>: o convite de dono foi para ${esc(r.email)}.${r.status === 'won' ? ' Já é cliente pagante.' : ''}</p>`)
          : r.status !== 'lost' && edit ? `<button class="c-btn c-btn--primary c-btn--sm" style="margin-top:10px" data-create-org>${icon('building-2')}Aprovar e criar organização</button>
             <p class="c-hint" style="margin-top:8px">Cria a organização com uma equipe "Geral", manda o convite de dono para ${esc(r.email)} e move o lead para Em teste.</p>` : ''}
      </div>
      <div class="c-detail-section"><div class="c-section-label">Anotações</div>
        ${edit ? `<form id="wl-note" novalidate><textarea class="c-textarea" name="note" placeholder="Contexto, próxima conversa, impressões…" maxlength="2000"></textarea>
        <div style="display:flex;justify-content:flex-end;margin-top:8px"><button class="c-btn c-btn--sm" type="submit">Adicionar anotação</button></div></form>` : ''}
        ${r.notes && r.notes.length ? `<ul class="c-timeline">${r.notes.slice().reverse().map(n => n.kind === 'status'
          ? `<li class="is-status"><div><div class="c-tl-text">${esc(n.by)} mudou para <b>${esc((STATUS[n.to] || { label: n.to }).label)}</b></div><div class="c-tl-meta">${dateTime(n.at)}</div></div></li>`
          : `<li><div><div class="c-tl-text">${esc(n.text)}</div><div class="c-tl-meta">${esc(n.by)} · ${dateTime(n.at)}</div></div></li>`).join('')}</ul>` : ''}
      </div>`;
  }
  function bindDetail(main, r) {
    main.querySelectorAll('#wl-detail [data-status]').forEach(b => b.addEventListener('click', () => moveLead(main, r.id, b.dataset.status, b)));
    main.querySelector('[data-create-org]')?.addEventListener('click', () => {
      const m = modal('Aprovar e criar organização', `<form id="f-org" novalidate>
          <div class="c-field"><label class="c-label" for="org-name">Nome da organização</label><input class="c-input" id="org-name" name="name" maxlength="80" value="${esc(r.company)}"></div>
          <div class="c-field"><label class="c-label" for="org-country">País</label>
            <select class="c-select" id="org-country" name="country">${countryOptions(r.country || 'BR')}</select>
            <span class="c-hint">Define o idioma da organização (Brasil e Portugal em português, os outros em inglês). Dá para mudar depois.</span></div>
          <div class="c-field"><label class="c-label" for="org-plan">Plano</label>
            <select class="c-select" id="org-plan" name="planId">${(state.plans || []).filter(p => !p.archived).map(p => `<option value="${esc(p.id)}"${p.trial ? ' selected' : ''}>${esc(p.name)} · ${esc(p.id === 'custom' ? 'sem limites (ajuste depois)' : p.trial ? `${p.trialDays || 30} dias grátis` : planLimits(p))}</option>`).join('')}</select>
            <span class="c-hint">O teste começa quando o dono aceitar o convite. Tamanho da equipe informado: ${esc(TEAM[r.teamSize] || r.teamSize)}${TEAM_PLAN[r.teamSize] ? ` (plano provável depois: ${esc(((state.plans || []).find(p => p.id === TEAM_PLAN[r.teamSize]) || {}).name || '')})` : ''}.</span></div>
          <p class="c-hint">Criamos a organização com uma equipe "Geral" e o fluxo padrão, e <b>${esc(r.name)}</b> recebe o convite para criar a conta como dono.</p>
          <div class="c-error" role="alert" style="margin-top:10px"></div></form>`,
        `<button class="c-btn" data-close>Cancelar</button><button class="c-btn c-btn--primary" id="org-go">Criar e convidar</button>`);
      const f = m.el.querySelector('#f-org');
      setTimeout(() => f.name.select(), 30);
      const go = async () => {
        const btn = m.el.querySelector('#org-go');
        busy(btn, true, 'Criando…');
        try {
          const out = await api(`/console/access-requests/${encodeURIComponent(r.id)}/create-org`, { method: 'POST', body: { name: f.name.value, country: f.country.value, planId: f.planId ? f.planId.value : undefined } });
          m.close();
          const i = state.wl.items.findIndex(x => x.id === r.id);
          const prev = state.wl.items[i].status;
          state.wl.items[i] = out.request;
          if (prev !== out.request.status) { state.counts[prev]--; state.counts[out.request.status]++; }
          if (state.wl.view === 'list' && state.wl.filter !== 'all') state.wl.filter = out.request.status;
          state.wl.selected = r.id;
          renderWaitlist(main);
          if (out.emailSent) toast(`Organização criada. Convite enviado para ${r.email}.`);
          else linkModal('Organização criada', `O envio de e-mail não está configurado. Mande este link para ${esc(r.name)} criar a conta como dono de ${esc(out.org.name)}:`, out.link);
        } catch (e) { busy(btn, false); fieldError(f, e.data && e.data.field, e.message); }
      };
      m.el.querySelector('#org-go').addEventListener('click', go);
      f.addEventListener('submit', (e) => { e.preventDefault(); go(); });
    });
    main.querySelector('[data-copy]')?.addEventListener('click', (e) => copy(e.currentTarget.dataset.copy, 'E-mail'));
    const f = document.getElementById('wl-note');
    f?.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const text = f.note.value.trim();
      if (!text) return f.note.focus();
      const btn = f.querySelector('button');
      busy(btn, true, 'Salvando…');
      try {
        const upd = await api('/console/access-requests/' + encodeURIComponent(r.id), { method: 'PATCH', body: { note: text } });
        const i = state.wl.items.findIndex(x => x.id === r.id);
        state.wl.items[i] = upd;
        renderWaitlist(main);
      } catch (e) { busy(btn, false); fail(e); }
    });
  }

  /* ═════════════ Superadmins ═════════════ */
  function modal(title, body, foot) {
    const back = document.createElement('div');
    back.className = 'c-modal-back';
    back.innerHTML = `<div class="c-modal" role="dialog" aria-modal="true" aria-label="${esc(title)}"><div class="c-modal-head"><div class="c-modal-title">${esc(title)}</div><button class="c-icon-btn" data-close aria-label="Fechar">${icon('x')}</button></div><div class="c-modal-body">${body}</div>${foot ? `<div class="c-modal-foot">${foot}</div>` : ''}</div>`;
    document.body.appendChild(back);
    const close = () => { back.remove(); document.removeEventListener('keydown', onKey); };
    const onKey = (e) => { if (e.key === 'Escape') close(); };
    document.addEventListener('keydown', onKey);
    back.addEventListener('click', (e) => { if (e.target === back || e.target.closest('[data-close]')) close(); });
    paint();
    return { el: back, close };
  }
  function linkModal(title, text, link) {
    const m = modal(title, `<p style="font-size:13.5px;color:var(--text-dim)">${text}</p><div class="c-linkbox">${esc(link)}</div><p class="c-hint">Vale por 48 horas e só pode ser usado uma vez.</p>`,
      `<button class="c-btn" data-close>Fechar</button><button class="c-btn c-btn--primary" id="m-copy">${icon('copy')}Copiar link</button>`);
    m.el.querySelector('#m-copy').addEventListener('click', () => { copy(link, 'Link'); m.close(); });
  }
  /* ═════════════ Suporte (chamados) ═════════════ */
  const SUP_STATUS = { open: ['Aguardando a equipe', 'c-pill--warn'], answered: ['Respondido', 'c-pill--info'], closed: ['Resolvido', ''] };
  const supPill = (s) => { const [l, c] = SUP_STATUS[s] || [s, '']; return `<span class="c-pill ${c}">${l}</span>`; };
  const supFilter = { value: 'active' };
  function setSupportCount(n) {
    state.supportOpen = n;
    const a = document.querySelector('.c-nav a[href="/console/suporte"]');
    if (!a) return;
    a.querySelector('.c-nav-count')?.remove();
    if (n) a.insertAdjacentHTML('beforeend', `<span class="c-nav-count">${n}</span>`);
  }

  async function pageSupport() {
    const main = shell('support', pageHead('Suporte', 'Chamados abertos pelas pessoas no reWork. Quem espera resposta aparece primeiro.') + `<div class="c-card"><div class="c-card-body">${skel(160)}</div></div>`);
    let d;
    try { d = await api('/console/support?status=' + encodeURIComponent(supFilter.value)); }
    catch (e) { if (e.silent) return; return errorBlock(main, e, pageSupport); }
    setSupportCount(d.counts.open);
    const tabs = [['active', 'Em andamento', d.counts.open + d.counts.answered], ['open', 'Aguardando a equipe', d.counts.open], ['answered', 'Respondidos', d.counts.answered], ['closed', 'Resolvidos', d.counts.closed]];
    main.innerHTML = pageHead('Suporte', 'Chamados abertos pelas pessoas no reWork. Quem espera resposta aparece primeiro.') + `
      ${!d.emailEnabled ? `<div class="c-banner c-banner--warn" style="margin-bottom:16px">${icon('mail-x')}<div>O envio de e-mail não está configurado no servidor: os avisos de chamado novo não saem por e-mail. Acompanhe por aqui.</div></div>`
        : !d.staffEmails ? `<div class="c-banner c-banner--warn" style="margin-bottom:16px">${icon('mail-x')}<div>Nenhum superadmin ativo tem e-mail cadastrado, então os avisos não saem por e-mail.</div></div>` : ''}
      <div class="c-tabs" role="tablist">${tabs.map(([k, l, n]) => `<button class="c-tab${supFilter.value === k ? ' is-active' : ''}" role="tab" aria-selected="${supFilter.value === k}" data-sup="${k}">${l}<span class="c-tab-count">${num(n)}</span></button>`).join('')}</div>
      <section class="c-card">${d.items.length ? `<div class="c-table-wrap"><table class="c-table">
        <thead><tr><th>Chamado</th><th>Quem abriu</th><th>Organização</th><th>Situação</th><th>Atualizado</th></tr></thead>
        <tbody>${d.items.map(t => `<tr class="c-row-link" data-go="/console/suporte/${esc(t.id)}">
          <td><a href="/console/suporte/${esc(t.id)}" data-link class="c-cell-main">${t.unread ? '<span class="c-dot c-dot--accent" style="margin-right:6px"></span>' : ''}#${t.number} · ${esc(t.subject)}</a><div class="c-cell-sub">${esc(t.categoryLabel)} · ${t.lastFrom === 'staff' ? 'Equipe' : 'Cliente'}: ${esc(t.preview)}</div></td>
          <td><div class="c-cell-main">${esc(t.userName)}</div><div class="c-cell-sub">@${esc(t.username)}${t.email ? ' · ' + esc(t.email) : ''}</div></td>
          <td>${esc(t.orgName)}</td>
          <td>${supPill(t.status)}</td>
          <td>${rel(t.updatedAt)}</td></tr>`).join('')}</tbody></table></div>`
        : `<div class="c-empty">${icon('life-buoy')}<div>Nenhum chamado aqui.</div></div>`}</section>`;
    paint();
    main.querySelectorAll('[data-sup]').forEach(b => b.addEventListener('click', () => { supFilter.value = b.dataset.sup; pageSupport(); }));
    main.querySelectorAll('tr[data-go]').forEach(tr => tr.addEventListener('click', (e) => { if (!e.target.closest('a')) go(tr.dataset.go); }));
  }

  async function pageSupportTicket(id) {
    const crumb = { href: '/console/suporte', label: 'Suporte' };
    const main = shell('support', pageHead('Chamado', '', '', crumb) + `<div class="c-card"><div class="c-card-body">${skel(200)}</div></div>`);
    let t;
    try { t = await api('/console/support/' + encodeURIComponent(id)); }
    catch (e) { if (e.silent) return; return errorBlock(main, e, () => pageSupportTicket(id)); }
    const fileUrl = (f) => `/api/console/support/${encodeURIComponent(t.id)}/files/${encodeURIComponent(f.id)}`;
    const ctx = t.context || {};
    const ua = String(ctx.userAgent || '');
    const browser = /Edg\//.test(ua) ? 'Edge' : /Chrome\//.test(ua) ? 'Chrome' : /Firefox\//.test(ua) ? 'Firefox' : /Safari\//.test(ua) ? 'Safari' : 'Outro';
    const os = /Windows/.test(ua) ? 'Windows' : /Mac OS X/.test(ua) ? 'macOS' : /Android/.test(ua) ? 'Android' : /iPhone|iPad/.test(ua) ? 'iOS' : /Linux/.test(ua) ? 'Linux' : '';
    const ROLE = { owner: 'Dono', admin: 'Administrador', mod: 'Moderador', equipe: 'Membro', free: 'Freelancer' };
    const msgHTML = (m) => `<div class="c-sup-msg${m.from === 'staff' ? ' is-staff' : ''}">
        <div class="c-sup-msg-head"><b>${m.from === 'staff' ? esc(m.staffName || 'Equipe') + ' <span class="c-pill c-pill--accent">Equipe</span>' : esc(m.authorName)}</b><span>${dateTime(m.at)}</span></div>
        <div class="c-quote c-sup-body">${esc(m.body)}</div>
        ${(m.files || []).length ? `<div class="c-sup-files">${m.files.map(f => f.type.startsWith('image/')
          ? `<a class="c-sup-img" href="${fileUrl(f)}" target="_blank" rel="noopener" title="${esc(f.name)}"><img src="${fileUrl(f)}" alt="${esc(f.name)}" loading="lazy"></a>`
          : `<a class="c-btn c-btn--sm" href="${fileUrl(f)}" target="_blank" rel="noopener">${icon('file-text')}${esc(f.name)}</a>`).join('')}</div>` : ''}
      </div>`;
    main.innerHTML = pageHead(`#${t.number} · ${esc(t.subject)}`, `${esc(t.categoryLabel)} · aberto ${rel(t.createdAt)}`, supPill(t.status) + `<button class="c-btn c-btn--sm c-btn--danger" id="sup-del">${icon('trash-2')}Excluir…</button>`, crumb) + `
      <div class="c-sup-grid">
        <div class="c-sup-main">
          <div class="c-sup-thread">${t.messages.map(msgHTML).join('')}</div>
          <section class="c-card" style="margin-top:14px"><div class="c-card-body">
            <form id="f-sup" novalidate>
              <div class="c-field"><label class="c-label" for="sup-msg">Responder para ${esc(t.userName.split(' ')[0])}</label>
                <textarea class="c-input c-textarea" id="sup-msg" name="message" rows="5" placeholder="A resposta vai por e-mail (${esc(t.email || 'sem e-mail cadastrado')}) e aparece no sino do app."></textarea></div>
              <div class="c-error" role="alert"></div>
              <div class="c-actions" style="margin-top:10px;justify-content:flex-end">
                <button type="button" class="c-btn c-btn--sm" id="sup-reply-close">${icon('check')}Responder e resolver</button>
                <button type="submit" class="c-btn c-btn--sm c-btn--primary" id="sup-reply">${icon('send')}Responder</button>
              </div>
            </form>
          </div></section>
        </div>
        <aside class="c-sup-side">
          <section class="c-card"><div class="c-card-body">
            <div class="c-section-label">Quem abriu</div>
            <dl class="c-dl c-dl--left" style="margin-top:10px">
              <dt>Nome</dt><dd>${esc(t.userName)}</dd>
              <dt>Usuário</dt><dd>@${esc(t.username)}</dd>
              <dt>E-mail</dt><dd>${t.email ? `<a href="mailto:${esc(t.email)}">${esc(t.email)}</a>` : '—'}</dd>
              <dt>Organização</dt><dd><a href="/console/organizacoes/${esc(t.orgId)}" data-link>${esc(t.orgName)}</a></dd>
              <dt>Plano</dt><dd>${esc(t.orgPlan || ctx.plan || '—')}</dd>
              <dt>Acesso</dt><dd>${esc(ROLE[ctx.role] || ctx.role || '—')}</dd>
            </dl>
            ${t.otherTickets ? `<p class="c-hint" style="margin-top:10px">${t.otherTickets} ${t.otherTickets === 1 ? 'outro chamado' : 'outros chamados'} dessa pessoa.</p>` : ''}
          </div></section>
          <section class="c-card" style="margin-top:12px"><div class="c-card-body">
            <div class="c-section-label">Contexto</div>
            <dl class="c-dl c-dl--left" style="margin-top:10px">
              <dt>Página</dt><dd class="mono">${esc(ctx.path || '—')}</dd>
              <dt>Navegador</dt><dd>${esc(browser)}${os ? ' · ' + esc(os) : ''}</dd>
              <dt>Tela</dt><dd>${esc(ctx.screen || '—')}</dd>
              <dt>Versão</dt><dd class="mono">${esc(ctx.build ? String(ctx.build).slice(0, 7) : '—')}</dd>
            </dl>
          </div></section>
          <section class="c-card" style="margin-top:12px"><div class="c-card-body">
            <div class="c-section-label">Situação</div>
            <select class="c-select" id="sup-status" style="margin-top:10px">${Object.entries(SUP_STATUS).map(([k, [l]]) => `<option value="${k}"${t.status === k ? ' selected' : ''}>${l}</option>`).join('')}</select>
          </div></section>
        </aside>
      </div>`;
    paint();
    const f = document.getElementById('f-sup');
    const send = async (close) => {
      const btn = document.getElementById(close ? 'sup-reply-close' : 'sup-reply');
      busy(btn, true, 'Enviando…');
      try {
        await api(`/console/support/${encodeURIComponent(t.id)}/reply`, { method: 'POST', body: { message: f.message.value, close } });
        toast(close ? 'Resposta enviada e chamado resolvido.' : 'Resposta enviada.');
        pageSupportTicket(id);
      } catch (e) { busy(btn, false); fieldError(f, 'message', e.message); }
    };
    f.addEventListener('submit', (e) => { e.preventDefault(); send(false); });
    document.getElementById('sup-reply-close').addEventListener('click', () => send(true));
    document.getElementById('sup-status').addEventListener('change', async (e) => {
      try { await api(`/console/support/${encodeURIComponent(t.id)}/status`, { method: 'POST', body: { status: e.target.value } }); toast('Situação atualizada.'); pageSupportTicket(id); }
      catch (err) { fail(err); }
    });
    document.getElementById('sup-del').addEventListener('click', () => {
      const m = modal(`Excluir o chamado #${t.number}?`, `<p style="font-size:13.5px;color:var(--text-dim)">A conversa e os anexos são apagados de vez, aqui e para ${esc(t.userName)} no reWork. Não dá para desfazer. A exclusão fica registrada na auditoria.</p>`,
        `<button class="c-btn" data-close>Cancelar</button><button class="c-btn c-btn--danger-solid" id="sup-del-go">${icon('trash-2')}Excluir chamado</button>`);
      m.el.querySelector('#sup-del-go').addEventListener('click', async (ev) => {
        busy(ev.currentTarget, true, 'Excluindo…');
        try { await api('/console/support/' + encodeURIComponent(t.id), { method: 'DELETE' }); m.close(); toast(`Chamado #${t.number} excluído.`); go('/console/suporte'); }
        catch (e) { busy(ev.currentTarget, false); fail(e); }
      });
    });
    setTimeout(() => f.message.focus(), 50);
  }

  /* ═════════════ Pagamentos (Asaas) ═════════════ */
  const money = (v) => new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' }).format(Number(v) || 0);
  const BIL_STATUS = { active: ['Ativa', 'c-pill--good'], pending: ['Aguardando pagamento', 'c-pill--warn'], past_due: ['Atrasada', 'c-pill--bad'], canceled: ['Cancelada', ''], none: ['Sem assinatura', ''] };
  const BIL_METHOD = { CREDIT_CARD: 'Cartão', PIX_AUTOMATIC: 'Pix Automático', PIX: 'Pix', BOLETO: 'Boleto' };
  const bilStatusPill = (s) => { const [l, c] = BIL_STATUS[s] || [s, '']; return `<span class="c-pill ${c}">${l}</span>`; };
  const shortDate = (iso) => iso ? new Date(String(iso).length === 10 ? iso + 'T12:00:00' : iso).toLocaleDateString('pt-BR') : '—';

  async function pageBilling() {
    const main = shell('billing', pageHead('Pagamentos', 'Cobrança dos planos pelo Asaas: chave de API, webhook, preço de fundador e quem está pagando.') + `<div class="c-card"><div class="c-card-body">${skel(160)}</div></div>`);
    let d;
    try { d = await api('/console/billing'); }
    catch (e) { if (e.silent) return; return errorBlock(main, e, pageBilling); }
    const st = d.stats;
    const orgRow = (o, extra) => `<tr><td><a href="/console/organizacoes/${esc(o.id)}" data-link class="c-cell-main">${esc(o.name)}</a><div class="c-cell-sub">${esc(o.planName)}${o.founder ? ' · fundador' : ''}</div></td>
      <td>${bilStatusPill(o.status)}</td><td>${o.cycle ? (o.cycle === 'YEARLY' ? 'Anual' : 'Mensal') : '—'}${o.method ? ' · ' + BIL_METHOD[o.method] : ''}</td>
      <td style="text-align:right">${o.value ? money(o.value) : '—'}</td><td>${extra(o)}</td></tr>`;
    const table = (title, rows, extraHead, extra, empty) => `<section class="c-card" style="margin-top:16px">
      <div class="c-card-head"><div class="c-card-title">${title}</div></div>
      ${rows.length ? `<div class="c-table-wrap"><table class="c-table"><thead><tr><th>Organização</th><th>Situação</th><th>Ciclo</th><th style="text-align:right">Valor</th><th>${extraHead}</th></tr></thead>
        <tbody>${rows.map(o => orgRow(o, extra)).join('')}</tbody></table></div>` : `<div class="c-card-body"><div class="c-hint">${empty}</div></div>`}
    </section>`;
    main.innerHTML = pageHead('Pagamentos', 'Cobrança dos planos pelo Asaas: chave de API, webhook, preço de fundador e quem está pagando.') + `
      <div class="c-kpis">
        ${kpi('Receita mensal (MRR)', 'trending-up', money(st.mrr), 'anuais contam 1/12')}
        ${kpi('Assinaturas ativas', 'badge-check', num(st.subscribers), Object.entries(st.byPlan).map(([k, v]) => `${esc((d.plans.find(p => p.id === k) || {}).name || k)}: ${v}`).join(' · ') || '—')}
        ${kpi('Atrasadas', 'alarm-clock', num(st.pastDue.length), 'passam a só consulta após a carência')}
        ${kpi('Aguardando 1º pagamento', 'hourglass', num(st.pending.length), '')}
        ${kpi('Fundadores', 'sparkles', `${num(d.founder.used)} de ${num(d.founder.slots)}`, d.founder.until ? `até ${shortDate(d.founder.until)}` : 'sem data limite')}
      </div>
      <div class="c-grid-2" style="margin-top:16px">
        <section class="c-card">
          <div class="c-card-head"><div><div class="c-card-title">Conexão com o Asaas</div>
            <div class="c-card-sub">${d.configured ? `<span class="c-pill c-pill--good">${icon('plug')}Conectado</span> <span class="c-pill ${d.env === 'production' ? 'c-pill--accent' : 'c-pill--warn'}">${d.env === 'production' ? 'Produção' : 'Sandbox (teste)'}</span> <span style="margin-left:6px">chave ···${esc(d.apiKeyLast4 || '')}</span>` : '<span class="c-pill c-pill--warn">Não configurado</span>'}</div></div>
            ${d.configured ? `<button class="c-btn c-btn--sm" id="bl-test">${icon('activity')}Testar conexão</button>` : ''}</div>
          <div class="c-card-body">
            <form id="f-bl" novalidate>
              <div class="c-field"><label class="c-label" for="bl-env">Ambiente</label>
                <select class="c-select" id="bl-env" name="env"><option value="sandbox"${d.env !== 'production' ? ' selected' : ''}>Sandbox — teste, sem dinheiro de verdade</option><option value="production"${d.env === 'production' ? ' selected' : ''}>Produção — cobranças reais</option></select></div>
              <div class="c-field"><label class="c-label" for="bl-key">Chave de API${d.configured ? ' (deixe em branco para manter a atual)' : ''}</label>
                <input class="c-input mono" id="bl-key" name="apiKey" type="password" autocomplete="off" spellcheck="false" placeholder="${d.env === 'production' ? '$aact_prod_…' : '$aact_hmlg_…'}">
                <span class="c-hint">No Asaas: Integrações › Chaves de API › Gerar chave. Fica guardada criptografada e não aparece de novo.</span></div>
              <p class="c-hint">Ao salvar, o reWork confere a chave e cadastra sozinho o webhook em <span class="mono">${esc(d.webhook ? d.webhook.url : d.suggestedWebhookUrl)}</span>.</p>
              <div class="c-error" role="alert"></div>
              <div class="c-actions" style="margin-top:12px"><button class="c-btn c-btn--primary c-btn--sm" id="bl-save" type="submit">${d.configured ? 'Salvar' : 'Conectar'}</button></div>
            </form>
            ${d.updatedAt ? `<p class="c-hint" style="margin-top:10px">Última alteração ${rel(d.updatedAt)}${d.updatedBy ? ` por ${esc(d.updatedBy)}` : ''}.</p>` : ''}
            <div id="bl-test-out"></div>
          </div>
        </section>
        <section class="c-card">
          <div class="c-card-head"><div><div class="c-card-title">Preço de fundador</div><div class="c-card-sub">Quem assina primeiro fica com o preço de lançamento para sempre.</div></div></div>
          <div class="c-card-body">
            <form id="f-fd" novalidate>
              <div class="c-field"><label class="c-label" for="fd-slots">Vagas</label><input class="c-input" id="fd-slots" name="founderSlots" type="number" min="0" step="1" value="${d.founder.slots}"></div>
              <div class="c-field"><label class="c-label" for="fd-until">Vale para quem assinar até</label><input class="c-input" id="fd-until" name="founderUntil" type="date" value="${esc(d.founder.until || '')}"><span class="c-hint">Em branco = sem data; termina quando as vagas acabarem.</span></div>
              <div class="c-error" role="alert"></div>
              <div class="c-actions" style="margin-top:12px"><button class="c-btn c-btn--sm" type="submit">Salvar</button></div>
            </form>
            ${d.configured ? `<form id="f-pa" novalidate style="margin-top:18px;padding-top:14px;border-top:1px solid var(--c-line, rgba(127,127,127,.2))">
              <label class="c-check"><input type="checkbox" name="pixAutomatic"${d.pixAutomatic ? ' checked' : ''}> Oferecer <b>Pix Automático</b></label>
              <span class="c-hint">Só ligue se o Pix Automático estiver liberado na conta do Asaas (conta PJ aprovada, CNPJ com 6 meses ou mais). Ao salvar, o webhook passa a receber os avisos de autorização.</span>
              <div class="c-error" role="alert"></div>
              <div class="c-actions" style="margin-top:10px"><button class="c-btn c-btn--sm" type="submit">Salvar</button></div>
            </form>` : ''}
          </div>
        </section>
      </div>
      <section class="c-card" style="margin-top:16px">
        <div class="c-card-head"><div><div class="c-card-title">Planos e preços</div>
          <div class="c-card-sub">Limites, preços, descontos do anual, preço de fundador e duração do teste ficam em <a href="/console/planos" data-link>Planos</a>.</div></div>
          <a class="c-btn c-btn--sm" href="/console/planos" data-link>${icon('layers')}Abrir Planos</a></div>
      </section>
      ${table('Atrasadas', st.pastDue, 'Carência até', o => shortDate(o.graceEndsAt), 'Nenhuma assinatura atrasada.')}
      ${table('Aguardando o primeiro pagamento', st.pending, 'Desde', () => '', 'Ninguém aguardando.')}
      ${table('Testes acabando em 7 dias (sem assinatura)', st.trialsEnding, 'Teste até', o => shortDate(o.trialEndsAt), 'Nenhum teste acabando.')}
      ${table('Assinaturas ativas', st.subscribers_list, 'Pago até', o => shortDate(o.paidUntil), 'Nenhuma assinatura ainda.')}`;
    paint();
    const f = document.getElementById('f-bl');
    f.addEventListener('submit', async (e) => {
      e.preventDefault();
      const btn = document.getElementById('bl-save');
      busy(btn, true, 'Conferindo…');
      try {
        await api('/console/billing', { method: 'PUT', body: { env: f.env.value, apiKey: f.apiKey.value.trim() || undefined } });
        toast('Asaas conectado. Webhook cadastrado.');
        pageBilling();
      } catch (err) { busy(btn, false); fieldError(f, err.data && err.data.field, err.message); }
    });
    const fd = document.getElementById('f-fd');
    fd.addEventListener('submit', async (e) => {
      e.preventDefault();
      try {
        await api('/console/billing', { method: 'PUT', body: { env: d.env, founderSlots: Number(fd.founderSlots.value), founderUntil: fd.founderUntil.value || '' } });
        toast('Preço de fundador salvo.');
        pageBilling();
      } catch (err) { fieldError(fd, err.data && err.data.field, err.message); }
    });
    const fp = document.getElementById('f-pa');
    fp?.addEventListener('submit', async (e) => {
      e.preventDefault();
      try {
        await api('/console/billing', { method: 'PUT', body: { env: d.env, pixAutomatic: fp.pixAutomatic.checked } });
        toast(fp.pixAutomatic.checked ? 'Pix Automático ligado.' : 'Pix Automático desligado.');
        pageBilling();
      } catch (err) { fieldError(fp, err.data && err.data.field, err.message); }
    });
    document.getElementById('bl-test')?.addEventListener('click', async (e) => {
      const btn = e.currentTarget, out = document.getElementById('bl-test-out');
      busy(btn, true, 'Testando…');
      try {
        const r = await api('/console/billing/test', { method: 'POST' });
        const w = r.webhook || {};
        const site = r.site || {};
        // Checkout do cartão: o Asaas só aceita voltar pro site cadastrado na conta.
        const siteMsg = !r.key || site.error ? '' : site.ok ? ` Site da conta: ${esc(site.registered)}.`
          : ` <b>Site da conta no Asaas ${site.registered ? `é ${esc(site.registered)}` : 'não está preenchido'}</b>: o pagamento com cartão falha até ele ser ${esc(site.expected)} (Minha Conta › Informações).`;
        out.innerHTML = `<div class="c-banner ${r.key && w.enabled && !w.interrupted && (site.ok || site.error) ? '' : 'c-banner--warn'}" style="margin-top:12px">${icon(r.key ? 'check' : 'triangle-alert')}<div>
          ${r.key ? 'Chave aceita pelo Asaas.' : `Chave recusada: ${esc(r.error || '')}`}
          ${r.key ? (w.error ? ` Webhook não encontrado (${esc(w.error)}) — salve a chave de novo para recadastrar.` : w.interrupted ? ' <b>Fila do webhook pausada</b> no Asaas (muitas falhas seguidas): reative em Integrações › Webhooks.' : w.enabled ? ' Webhook ativo.' : ' Webhook desativado no Asaas.') : ''}${siteMsg}</div></div>`;
        paint();
      } catch (err) { fail(err); }
      busy(btn, false);
    });
  }

  /* ═════════════ Planos ═════════════
     Catálogo que a página de planos do reWork mostra: o Teste (duração e
     limites), os planos à venda (limites, mensal/anual com desconto, preço
     de fundador opcional, destaque) e o Personalizado (limites por
     organização). Plano em uso não é apagado: sai da venda. Área Pagamentos. */
  const pctOff = (m, y) => m > 0 ? Math.round((1 - y / (m * 12)) * 1000) / 10 : 0;
  async function pagePlans() {
    const edit = canEdit('billing');
    const addBtn = edit ? `<button class="c-btn c-btn--primary c-btn--sm" id="add-plan">${icon('plus')}Novo plano</button>` : '';
    const head = () => pageHead('Planos', 'O que cada plano dá e quanto custa. É o que aparece na página de planos do reWork.', addBtn);
    const main = shell('plans', head() + `<div class="c-card"><div class="c-card-body">${skel(160)}</div></div>`);
    let d;
    try { d = await api('/console/plans'); }
    catch (e) { if (e.silent) return; return errorBlock(main, e, pagePlans); }
    const trial = d.items.find(p => p.kind === 'trial');
    const paid = d.items.filter(p => p.kind === 'paid');
    const custom = d.items.find(p => p.kind === 'custom');
    const lim = (p) => `${num(p.users)} ${p.users === 1 ? 'pessoa' : 'pessoas'} · ${String(p.storageGb).replace('.', ',')} GB · arquivos até ${num(p.fileMb)} MB`;
    const inUse = (u) => u.orgs || u.subscriptions ? `${num(u.orgs)} ${u.orgs === 1 ? 'organização' : 'organizações'}${u.subscriptions ? ` · ${num(u.subscriptions)} ${u.subscriptions === 1 ? 'assinatura' : 'assinaturas'}` : ''}` : '<span class="c-cell-sub">Ninguém</span>';
    const priceCell = (t) => t ? `${money(t.MONTHLY)}<div class="c-cell-sub">${money(t.YEARLY)}/ano${pctOff(t.MONTHLY, t.YEARLY) > 0 ? ` · −${Math.round(pctOff(t.MONTHLY, t.YEARLY))}%` : ''}</div>` : '—';
    main.innerHTML = head() + `
      ${trial ? `<section class="c-card">
        <div class="c-card-head"><div><div class="c-card-title">${esc(trial.name)} <span class="c-pill c-pill--warn">Teste grátis</span></div>
          <div class="c-card-sub">Toda organização nova começa aqui. Os dias contam a partir de quando o dono aceita o convite; acabou o teste sem assinar, fica só para consulta.</div></div>
          ${edit ? `<button class="c-btn c-btn--sm" data-edit-plan="${esc(trial.id)}">Editar</button>` : ''}</div>
        <div class="c-card-body"><div class="c-facts">
          <div><div class="c-fact-k">Duração</div><div class="c-fact-v">${num(trial.trialDays)} dias</div></div>
          <div><div class="c-fact-k">Limites</div><div class="c-fact-v">${lim(trial)}</div></div>
          <div><div class="c-fact-k">Em teste agora</div><div class="c-fact-v">${inUse(trial.usage)}</div></div>
        </div></div>
      </section>` : ''}
      <section class="c-card" style="margin-top:16px">
        <div class="c-card-head"><div><div class="c-card-title">Planos à venda</div>
          <div class="c-card-sub">Mudar limites vale na hora para quem está no plano. Mudar preço vale para assinaturas novas e trocas de plano; quem já assina continua pagando o valor atual no Asaas.</div></div></div>
        <div class="c-table-wrap"><table class="c-table">
          <thead><tr><th>Plano</th><th>Limites</th><th>Preço</th><th>Fundador</th><th>Em uso</th><th></th></tr></thead>
          <tbody>${paid.map(p => `<tr${p.archived ? ' class="is-muted"' : ''}>
            <td><div class="c-cell-main">${esc(p.name)}</div><div class="c-cell-sub">${p.featured ? '<span class="c-pill c-pill--accent">Mais escolhido</span> ' : ''}${p.archived ? '<span class="c-pill">Fora da venda</span>' : ''}</div></td>
            <td class="c-cell-sub">${lim(p)}</td>
            <td>${priceCell(p.prices)}</td>
            <td>${p.founderPrices ? priceCell(p.founderPrices) : '<span class="c-cell-sub">Igual ao normal</span>'}</td>
            <td>${inUse(p.usage)}</td>
            <td style="text-align:right">${edit ? `<div class="c-actions" style="justify-content:flex-end">
              <button class="c-btn c-btn--sm" data-edit-plan="${esc(p.id)}">Editar</button>
              <button class="c-btn c-btn--sm" data-archive="${esc(p.id)}" data-archived="${p.archived}">${p.archived ? 'Voltar à venda' : 'Tirar da venda'}</button>
              <button class="c-btn c-btn--sm c-btn--danger" data-del-plan="${esc(p.id)}"${p.usage.inUse ? ' disabled title="Em uso: tire da venda em vez de apagar"' : ''}>Apagar</button></div>` : ''}</td>
          </tr>`).join('') || `<tr><td colspan="6"><div class="c-empty">Nenhum plano à venda.</div></td></tr>`}</tbody>
        </table></div>
      </section>
      ${custom ? `<section class="c-card" style="margin-top:16px">
        <div class="c-card-head"><div><div class="c-card-title">${esc(custom.name)} <span class="c-pill c-pill--info">Enterprise</span></div>
          <div class="c-card-sub">Não aparece para venda: os limites são definidos por organização, em Organizações › Plano. Pedidos de Enterprise feitos pela página de planos chegam no CRM como upsell.</div></div></div>
        <div class="c-card-body"><div class="c-facts"><div><div class="c-fact-k">Em uso</div><div class="c-fact-v">${inUse(custom.usage)}</div></div></div></div>
      </section>` : ''}`;
    paint();
    document.getElementById('add-plan')?.addEventListener('click', () => catalogPlanModal(d, null));
    main.querySelectorAll('[data-edit-plan]').forEach(b => b.addEventListener('click', () => catalogPlanModal(d, d.items.find(p => p.id === b.dataset.editPlan))));
    main.querySelectorAll('[data-archive]').forEach(b => b.addEventListener('click', async () => {
      const archived = b.dataset.archived !== 'true';
      busy(b, true, '…');
      try { await api(`/console/plans/${encodeURIComponent(b.dataset.archive)}`, { method: 'PUT', body: { archived } }); toast(archived ? 'Plano fora da venda. Quem já usa continua.' : 'Plano de volta à venda.'); pagePlans(); }
      catch (e) { busy(b, false); fail(e); }
    }));
    main.querySelectorAll('[data-del-plan]').forEach(b => b.addEventListener('click', async () => {
      const p = d.items.find(x => x.id === b.dataset.delPlan);
      if (!p || !confirm(`Apagar o plano "${p.name}"? Não dá para desfazer.`)) return;
      busy(b, true, '…');
      try { await api(`/console/plans/${encodeURIComponent(p.id)}`, { method: 'DELETE' }); toast('Plano apagado.'); pagePlans(); }
      catch (e) { busy(b, false); fail(e); }
    }));
  }
  // Mensal, desconto (%) e anual andam juntos (mudar um recalcula o outro).
  const priceFields = (key, t, label) => `<div class="c-plan-prices" data-prices="${key}">
      <div class="c-field"><label class="c-label">${label} · mensal (R$)</label><input class="c-input" name="${key}.MONTHLY" data-k="m" type="number" min="0" step="0.01" inputmode="decimal" value="${t ? t.MONTHLY : ''}"></div>
      <div class="c-field"><label class="c-label">Desconto no anual (%)</label><input class="c-input" data-k="p" type="number" min="0" max="99" step="0.1" inputmode="decimal" value="${t ? pctOff(t.MONTHLY, t.YEARLY) : 16.7}"></div>
      <div class="c-field"><label class="c-label">Anual (R$)</label><input class="c-input" name="${key}.YEARLY" data-k="y" type="number" min="0" step="0.01" inputmode="decimal" value="${t ? t.YEARLY : ''}"></div>
      <div class="c-hint c-plan-eq" data-eq></div>
    </div>`;
  function bindPrices(box) {
    const r2 = (v) => Math.round(Number(v) * 100) / 100;
    const m = box.querySelector('[data-k="m"]'), p = box.querySelector('[data-k="p"]'), y = box.querySelector('[data-k="y"]');
    const eq = () => { const mv = Number(m.value), yv = Number(y.value); box.querySelector('[data-eq]').textContent = mv > 0 && yv > 0 ? `No anual: ${money(yv / 12)}/mês · selo "−${Math.round(pctOff(mv, yv))}%" na página de planos` : ''; };
    m.addEventListener('input', () => { y.value = r2(Number(m.value) * 12 * (1 - Number(p.value) / 100)); eq(); });
    p.addEventListener('input', () => { y.value = r2(Number(m.value) * 12 * (1 - Number(p.value) / 100)); eq(); });
    y.addEventListener('input', () => { p.value = pctOff(Number(m.value), Number(y.value)); eq(); });
    eq();
  }
  function catalogPlanModal(d, p) {
    const isTrialP = p && p.kind === 'trial';
    const isCustom = p && p.kind === 'custom';
    const uploadMax = d.uploadMaxMb || 150;
    const limits = isCustom ? '' : `<div class="c-plan-grid">
        <div class="c-field"><label class="c-label" for="pm-users">Pessoas</label><input class="c-input" id="pm-users" name="users" type="number" min="1" step="1" value="${p ? p.users : ''}"></div>
        <div class="c-field"><label class="c-label" for="pm-storage">Armazenamento (GB)</label><input class="c-input" id="pm-storage" name="storageGb" type="number" min="0.1" step="0.1" value="${p ? p.storageGb : ''}"></div>
        <div class="c-field"><label class="c-label" for="pm-file">Tamanho por arquivo (MB)</label><input class="c-input" id="pm-file" name="fileMb" type="number" min="1" max="${uploadMax}" step="1" value="${p ? p.fileMb : 25}"><span class="c-hint">Máximo do servidor: ${uploadMax} MB</span></div>
      </div>`;
    const body = `<form id="f-plan" novalidate>
        <div class="c-field"><label class="c-label" for="pm-name">Nome</label><input class="c-input" id="pm-name" name="name" maxlength="40" value="${esc(p ? p.name : '')}" placeholder="Ex.: Startup" autocomplete="off"></div>
        ${isTrialP ? `<div class="c-field"><label class="c-label" for="pm-days">Duração do teste (dias)</label><input class="c-input" id="pm-days" name="trialDays" type="number" min="1" max="365" step="1" value="${p.trialDays}"><span class="c-hint">Vale para organizações novas. Quem já está em teste mantém o prazo (dá para mudar em Organizações).</span></div>` : ''}
        ${limits}
        ${!p || p.kind === 'paid' ? `
          ${priceFields('prices', p && p.prices, 'Preço')}
          <label class="c-check" style="margin-top:4px"><input type="checkbox" name="hasFounder"${p && p.founderPrices ? ' checked' : ''}> Preço diferente para fundadores</label>
          <div id="pm-founder"${p && p.founderPrices ? '' : ' hidden'}>${priceFields('founderPrices', p && p.founderPrices, 'Fundador')}</div>
          <label class="c-check" style="margin-top:8px"><input type="checkbox" name="featured"${p && p.featured ? ' checked' : ''}> Destacar como <b>Mais escolhido</b></label>` : ''}
        ${isCustom ? '<p class="c-hint">Os limites do Personalizado são definidos em cada organização (Organizações › Plano).</p>' : ''}
        <div class="c-error" role="alert" style="margin-top:12px"></div></form>`;
    const m = modal(p ? `Editar plano: ${p.name}` : 'Novo plano', body, `<button class="c-btn" data-close>Cancelar</button><button class="c-btn c-btn--primary" id="pm-save">${p ? 'Salvar' : 'Criar plano'}</button>`);
    m.el.querySelector('.c-modal')?.classList.add('c-modal--wide');
    const f = m.el.querySelector('#f-plan');
    f.querySelectorAll('[data-prices]').forEach(bindPrices);
    f.hasFounder?.addEventListener('change', () => { f.querySelector('#pm-founder').hidden = !f.hasFounder.checked; });
    setTimeout(() => f.name.focus(), 30);
    const r2 = (v) => Math.round(Number(v) * 100) / 100;
    const readPrices = (key) => { const box = f.querySelector(`[data-prices="${key}"]`); return { MONTHLY: r2(box.querySelector('[data-k="m"]').value), YEARLY: r2(box.querySelector('[data-k="y"]').value) }; };
    const save = async () => {
      const btn = m.el.querySelector('#pm-save');
      const out = { name: f.name.value };
      if (!isCustom) Object.assign(out, { users: Number(f.users.value), storageGb: Number(f.storageGb.value), fileMb: Number(f.fileMb.value) });
      if (isTrialP) out.trialDays = Number(f.trialDays.value);
      if (!p || p.kind === 'paid') {
        out.prices = readPrices('prices');
        out.founderPrices = f.hasFounder.checked ? readPrices('founderPrices') : null;
        out.featured = f.featured.checked;
      }
      busy(btn, true, 'Salvando…');
      try {
        await api(p ? `/console/plans/${encodeURIComponent(p.id)}` : '/console/plans', { method: p ? 'PUT' : 'POST', body: out });
        m.close();
        toast(p ? 'Plano salvo.' : 'Plano criado.');
        pagePlans();
      } catch (e) {
        busy(btn, false);
        // Erro visível: no campo (se houver) e na mensagem embaixo.
        fieldError(f, e.data && e.data.field, e.message);
        if (e.data && /founderPrices/.test(e.data.field || '')) { f.hasFounder.checked = true; f.querySelector('#pm-founder').hidden = false; }
      }
    };
    m.el.querySelector('#pm-save').addEventListener('click', save);
    f.addEventListener('submit', (e) => { e.preventDefault(); save(); });
  }

  function billingCard(b) {
    if (!b) return `<section class="c-card" style="margin-bottom:16px"><div class="c-card-head"><div><div class="c-card-title">Assinatura</div><div class="c-card-sub">Sem assinatura pelo Asaas. O plano, se houver, foi definido aqui no console.</div></div></div></section>`;
    const EV = { subscribed: 'Assinou', checkout: 'Abriu o pagamento', paid: 'Pagamento confirmado', overdue: 'Pagamento atrasou', canceled: 'Cancelou', plan_changed: 'Mudou de plano', upgrade_charge: 'Cobrança da diferença', upgrade_paid: 'Diferença paga', upgrade_late: 'Pagou diferença vencida: conferir', refunded: 'Estorno', chargeback: 'Contestação', card_refused: 'Cartão recusado', pix_auto_refused: 'Pix Automático recusado', pix_auto_cancelled: 'Pix Automático cancelado', pix_auto_expired: 'Pix Automático expirou' };
    return `<section class="c-card" style="margin-bottom:16px">
      <div class="c-card-head"><div><div class="c-card-title">Assinatura</div>
        <div class="c-card-sub">${bilStatusPill(b.status)}${b.founder ? ' <span class="c-pill c-pill--accent">Fundador</span>' : ''}
          <span style="margin-left:8px">${b.cycle ? (b.cycle === 'YEARLY' ? 'Anual' : 'Mensal') : ''}${b.method ? ' · ' + BIL_METHOD[b.method] : ''}${b.value ? ' · ' + money(b.value) : ''}${b.paidUntil ? ' · pago até ' + shortDate(b.paidUntil) : ''}</span></div></div></div>
      <div class="c-card-body">
        ${b.customer ? `<p class="c-hint">Nota fiscal para ${esc(b.customer.name || '')} · ${esc(b.customer.doc || '')} · ${esc(b.customer.email || '')}${b.subscriptionId ? ` · assinatura <span class="mono">${esc(b.subscriptionId)}</span>` : ''}</p>` : ''}
        ${(b.log || []).length ? `<div class="c-table-wrap" style="margin-top:10px"><table class="c-table"><thead><tr><th>Quando</th><th>O quê</th><th>Detalhe</th><th style="text-align:right">Valor</th></tr></thead><tbody>
          ${b.log.map(l => `<tr><td>${dateTime(l.at)}</td><td>${esc(EV[l.event] || l.event)}</td><td class="c-cell-sub">${esc(l.detail || '')}</td><td style="text-align:right">${l.value ? money(l.value) : ''}</td></tr>`).join('')}
        </tbody></table></div>` : ''}
      </div>
    </section>`;
  }

  /* Equipe e cargos. Toda conta chega aqui (é onde fica "Sua conta": senha e
     códigos de recuperação); a lista da equipe e os cargos aparecem com a
     área "Equipe do console", e só o Superadmin muda alguma coisa. */
  const LEVEL_LABEL = { view: 'Ver', edit: 'Editar' };
  function permsSummary(r, areas) {
    if (r.builtIn) return 'Tudo, inclusive a equipe e os cargos';
    const parts = areas.filter(a => r.perms[a.key]).map(a => `${a.label}${r.perms[a.key] === 'edit' ? '' : ' (ver)'}`);
    return parts.join(' · ') || 'Nenhuma área';
  }
  async function pageAdmins() {
    const seeTeam = canArea('admins');
    const isSuper = !!state.me.isSuper;
    const title = seeTeam ? 'Equipe e cargos' : 'Minha conta';
    const sub = seeTeam ? 'Quem tem acesso a este console e o que cada cargo pode fazer. Contas separadas das contas do reWork.' : 'Sua conta no console.';
    const addBtn = isSuper ? `<button class="c-btn c-btn--primary c-btn--sm" id="add-admin">${icon('user-plus')}Adicionar pessoa</button>` : '';
    const main = shell('admins', pageHead(title, sub, addBtn) + `<div class="c-card"><div class="c-card-body">${skel(120)}</div></div>`);
    let d = null;
    if (seeTeam) {
      try { d = await api('/console/admins'); }
      catch (e) { if (e.silent) return; return errorBlock(main, e, pageAdmins); }
    }
    const meRow = (d && d.items.find(a => a.id === d.me)) || state.me;
    const left = meRow.recoveryLeft || 0;
    const onlySuper = d ? d.items.filter(a => a.active !== false && a.twoFactor && a.roleId === 'superadmin').length <= 1 : false;
    const accountCard = meRow.twoFactorExempt ? `
      <section class="c-card c-account">
        <div class="c-account-main">
          <div class="c-card-title">Sua conta: acesso padrão</div>
          <div class="c-account-facts">
            <span class="c-pill c-pill--warn">${icon('shield-alert')}Sem verificação em duas etapas</span>
          </div>
          <p class="c-hint" style="margin-top:8px">1. Adicione o seu superadmin pessoal · 2. Entre com ele e cadastre o app · 3. Desative este acesso na lista abaixo.</p>
        </div>
        <div class="c-actions">
          <button class="c-btn c-btn--sm c-btn--primary" id="acc-add">${icon('user-plus')}Adicionar superadmin</button>
          <button class="c-btn c-btn--sm" id="acc-pass">${icon('lock')}Trocar senha</button>
        </div>
      </section>` : `
      <section class="c-card c-account">
        <div class="c-account-main">
          <div class="c-card-title">Sua conta</div>
          <div class="c-account-facts">
            <span class="c-pill c-pill--accent">${icon('shield-check')}${esc(meRow.roleName || state.me.roleName || '')}</span>
            <span class="c-pill c-pill--good">${icon('smartphone')}App autenticador</span>
            ${left > 3 ? `<span class="c-pill c-pill--good">${icon('key-round')}${left} códigos de recuperação</span>`
              : left > 0 ? `<span class="c-pill c-pill--warn">${icon('key-round')}Só ${left} ${left === 1 ? 'código' : 'códigos'} de recuperação</span>`
              : `<span class="c-pill c-pill--bad">${icon('triangle-alert')}Sem códigos de recuperação</span>`}
          </div>
          ${left <= 3 ? `<p class="c-hint" style="margin-top:8px">${onlySuper && isSuper ? 'Você é o único superadmin: sem códigos, perder o celular só se resolve pelo servidor.' : 'Gere códigos novos para não depender de outra pessoa se perder o celular.'}</p>` : ''}
        </div>
        <div class="c-actions">
          <button class="c-btn c-btn--sm${left <= 3 ? ' c-btn--primary' : ''}" id="acc-codes">${icon('key-round')}Gerar códigos novos</button>
          <button class="c-btn c-btn--sm" id="acc-pass">${icon('lock')}Trocar senha</button>
        </div>
      </section>`;
    const roleOptions = (sel) => d.roles.map(r => `<option value="${esc(r.id)}"${r.id === sel ? ' selected' : ''}>${esc(r.name)}</option>`).join('');
    const teamCard = !d ? '' : `
      <section class="c-card"><div class="c-table-wrap"><table class="c-table">
        <thead><tr><th>Nome</th><th>Cargo</th><th>Verificação em duas etapas</th><th>Situação</th><th>Último acesso</th><th></th></tr></thead>
        <tbody>${d.items.map(a => {
          const status = a.active === false ? '<span class="c-pill">Desativado</span>'
            : a.twoFactorExempt ? '<span class="c-pill c-pill--warn">Ativo · acesso padrão</span>'
            : a.pendingActivation || !a.twoFactor ? '<span class="c-pill c-pill--warn">Aguardando ativação</span>' : '<span class="c-pill c-pill--good">Ativo</span>';
          const mine = a.id === d.me;
          const roleCell = isSuper && !mine && !a.isDefaultAccount && a.active !== false
            ? `<select class="c-select c-select--sm" data-role="${a.id}" aria-label="Cargo de ${esc(a.name)}">${roleOptions(a.roleId)}</select>`
            : esc(a.roleName || '');
          const actions = mine ? '<span class="c-cell-sub">Você</span>' : !isSuper ? '' : `<div class="c-actions" style="justify-content:flex-end">
            ${a.active !== false && !a.twoFactorExempt ? `<button class="c-btn c-btn--sm" data-reset="${a.id}" title="Gera um link para criar senha e cadastrar o app de novo">${icon('key-round')}Novo link</button>` : ''}
            <button class="c-btn c-btn--sm ${a.active !== false ? 'c-btn--danger' : ''}" data-toggle="${a.id}" data-active="${a.active !== false}">${a.active !== false ? 'Desativar' : 'Reativar'}</button></div>`;
          return `<tr><td><div class="c-cell-main">${esc(a.name)}</div><div class="c-cell-sub">${esc(a.email)}</div></td>
            <td>${roleCell}</td>
            <td>${a.twoFactor ? `<span class="c-pill c-pill--good">${icon('smartphone')}App cadastrado</span>` : a.twoFactorExempt ? '<span class="c-pill">Não usa</span>' : '<span class="c-pill">Pendente</span>'}</td>
            <td>${status}</td><td>${rel(a.lastLoginAt)}</td><td style="text-align:right">${actions}</td></tr>`;
        }).join('')}</tbody></table></div></section>`;
    const rolesCard = !d ? '' : `
      <section class="c-card" style="margin-top:16px">
        <div class="c-card-head"><div><div class="c-card-title">Cargos</div><div class="c-card-sub">O que cada cargo vê e muda no console. Editar inclui ver.</div></div>
          ${isSuper ? `<button class="c-btn c-btn--sm" id="add-role">${icon('plus')}Novo cargo</button>` : ''}</div>
        <div class="c-table-wrap"><table class="c-table">
          <thead><tr><th>Cargo</th><th>Acesso</th><th style="text-align:right">Pessoas</th><th></th></tr></thead>
          <tbody>${d.roles.map(r => `<tr><td class="c-cell-main">${esc(r.name)}${r.builtIn ? ' <span class="c-pill">Fixo</span>' : ''}</td>
            <td class="c-cell-sub">${esc(permsSummary(r, d.areas))}</td>
            <td style="text-align:right">${num(r.members)}</td>
            <td style="text-align:right">${isSuper && !r.builtIn ? `<div class="c-actions" style="justify-content:flex-end"><button class="c-btn c-btn--sm" data-edit-role="${esc(r.id)}">Editar</button><button class="c-btn c-btn--sm c-btn--danger" data-del-role="${esc(r.id)}">Apagar</button></div>` : ''}</td></tr>`).join('')}</tbody>
        </table></div>
      </section>`;
    main.innerHTML = pageHead(title, sub, addBtn) + accountCard + teamCard + rolesCard;
    paint();

    document.getElementById('add-admin')?.addEventListener('click', () => {
      const m = modal('Adicionar pessoa ao console', `<form id="f-admin" novalidate>
          <div class="c-field"><label class="c-label" for="ad-name">Nome</label><input class="c-input" id="ad-name" name="name" autocomplete="off"></div>
          <div class="c-field"><label class="c-label" for="ad-email">E-mail</label><input class="c-input" id="ad-email" name="email" type="email" autocomplete="off"></div>
          <div class="c-field"><label class="c-label" for="ad-role">Cargo</label><select class="c-select" id="ad-role" name="roleId">${roleOptions('superadmin')}</select>
            <span class="c-hint" id="ad-role-hint"></span></div>
          <p class="c-hint">A pessoa recebe um link para criar a senha e cadastrar o app autenticador.</p>
          <div class="c-error" role="alert" style="margin-top:10px"></div></form>`,
        `<button class="c-btn" data-close>Cancelar</button><button class="c-btn c-btn--primary" id="ad-save">Enviar convite</button>`);
      const f = m.el.querySelector('#f-admin');
      const hint = () => { const r = d.roles.find(x => x.id === f.roleId.value); m.el.querySelector('#ad-role-hint').textContent = r ? permsSummary(r, d.areas) : ''; };
      f.roleId.addEventListener('change', hint); hint();
      setTimeout(() => f.name.focus(), 30);
      const save = async () => {
        const btn = m.el.querySelector('#ad-save');
        busy(btn, true, 'Enviando…');
        try {
          const r = await api('/console/admins', { method: 'POST', body: { name: f.name.value, email: f.email.value, roleId: f.roleId.value } });
          m.close();
          if (r.emailSent) toast(`Convite enviado para ${r.admin.email}.`);
          else linkModal('Convite criado', 'O envio de e-mail não está configurado. Mande este link para a pessoa por um canal seguro:', r.link);
          pageAdmins();
        } catch (e) { busy(btn, false); fieldError(f, e.data && e.data.field, e.message); }
      };
      m.el.querySelector('#ad-save').addEventListener('click', save);
      f.addEventListener('submit', (e) => { e.preventDefault(); save(); });
    });
    document.getElementById('acc-add')?.addEventListener('click', () => document.getElementById('add-admin')?.click());
    document.getElementById('acc-codes')?.addEventListener('click', () => {
      const m = modal('Gerar códigos novos', `<form id="f-codes" novalidate>
          <p style="font-size:13.5px;color:var(--text-dim);margin-bottom:14px">Os códigos antigos deixam de valer. Confirme com o código atual do app autenticador.</p>
          <div class="c-field"><label class="c-label" for="gc-code">Código do app</label><input class="c-input c-code-input" id="gc-code" name="code" inputmode="numeric" maxlength="6" autocomplete="one-time-code" placeholder="000000"></div>
          <div class="c-error" role="alert"></div></form>`,
        `<button class="c-btn" data-close>Cancelar</button><button class="c-btn c-btn--primary" id="gc-go">Gerar</button>`);
      const f = m.el.querySelector('#f-codes');
      setTimeout(() => f.code.focus(), 30);
      const go = async () => {
        const btn = m.el.querySelector('#gc-go');
        busy(btn, true, 'Gerando…');
        try {
          const r = await api('/console/me/recovery-codes', { method: 'POST', body: { code: f.code.value.replace(/\D/g, '') } });
          m.close();
          const shown = modal('Seus códigos de recuperação', `<p style="font-size:13.5px;color:var(--text-dim);margin-bottom:14px">Guarde agora: eles não aparecem de novo. Cada um substitui o código do app uma vez.</p>${recoveryCodesHTML(r.recoveryCodes)}`,
            `<button class="c-btn c-btn--primary" data-close>Já guardei</button>`);
          bindRecoveryCodes(shown.el, r.recoveryCodes);
          state.me = { ...state.me, ...r.admin };
          pageAdmins();
        } catch (e) { busy(btn, false); fieldError(f, 'code', e.message); }
      };
      m.el.querySelector('#gc-go').addEventListener('click', go);
      f.addEventListener('submit', (e) => { e.preventDefault(); go(); });
    });
    document.getElementById('acc-pass').addEventListener('click', () => {
      const min = (state.status && state.status.passwordMin) || 12;
      const m = modal('Trocar senha', `<form id="f-pw" novalidate>
          <div class="c-field"><label class="c-label" for="pw-cur">Senha atual</label><input class="c-input" id="pw-cur" name="current" type="password" autocomplete="current-password"></div>
          <div class="c-field"><label class="c-label" for="pw-new">Nova senha</label><input class="c-input" id="pw-new" name="password" type="password" autocomplete="new-password" placeholder="Mínimo de ${min} caracteres"></div>
          ${meRow.twoFactorExempt ? '' : `<div class="c-field"><label class="c-label" for="pw-code">Código do app</label><input class="c-input c-code-input" id="pw-code" name="code" inputmode="numeric" maxlength="6" autocomplete="one-time-code" placeholder="000000"></div>`}
          <p class="c-hint">As suas outras sessões do console são encerradas.</p>
          <div class="c-error" role="alert" style="margin-top:10px"></div></form>`,
        `<button class="c-btn" data-close>Cancelar</button><button class="c-btn c-btn--primary" id="pw-go">Salvar</button>`);
      const f = m.el.querySelector('#f-pw');
      setTimeout(() => f.current.focus(), 30);
      const go = async () => {
        const btn = m.el.querySelector('#pw-go');
        if (f.password.value.length < min) return fieldError(f, 'password', `A senha precisa ter pelo menos ${min} caracteres.`);
        busy(btn, true, 'Salvando…');
        try {
          await api('/console/me/password', { method: 'POST', body: { current: f.current.value, password: f.password.value, code: f.code ? f.code.value.replace(/\D/g, '') : '' } });
          m.close();
          toast('Senha trocada.');
        } catch (e) { busy(btn, false); fieldError(f, e.data && e.data.field, e.message); }
      };
      m.el.querySelector('#pw-go').addEventListener('click', go);
      f.addEventListener('submit', (e) => { e.preventDefault(); go(); });
    });
    main.querySelectorAll('[data-reset]').forEach(b => b.addEventListener('click', async () => {
      busy(b, true, '…');
      try {
        const r = await api(`/console/admins/${b.dataset.reset}/reset`, { method: 'POST' });
        if (r.emailSent) toast(`Novo link enviado para ${r.admin.email}.`);
        else linkModal('Novo link de ativação', 'A senha e o app anteriores deixaram de valer. Mande este link para a pessoa por um canal seguro:', r.link);
        pageAdmins();
      } catch (e) { busy(b, false); fail(e); }
    }));
    main.querySelectorAll('[data-toggle]').forEach(b => b.addEventListener('click', async () => {
      const activate = b.dataset.active !== 'true';
      busy(b, true, '…');
      try { await api(`/console/admins/${b.dataset.toggle}`, { method: 'PATCH', body: { active: activate } }); toast(activate ? 'Conta reativada.' : 'Conta desativada.'); pageAdmins(); }
      catch (e) { busy(b, false); fail(e); }
    }));
    main.querySelectorAll('[data-role]').forEach(sel => sel.addEventListener('change', async () => {
      const a = d.items.find(x => x.id === sel.dataset.role);
      sel.disabled = true;
      try { await api(`/console/admins/${sel.dataset.role}`, { method: 'PATCH', body: { roleId: sel.value } }); toast(`${a ? a.name : 'Conta'} agora é ${sel.options[sel.selectedIndex].text}.`); pageAdmins(); }
      catch (e) { sel.value = a ? a.roleId : sel.value; sel.disabled = false; fail(e); }
    }));
    const roleModal = (r) => {
      const m = modal(r ? `Editar cargo: ${r.name}` : 'Novo cargo', `<form id="f-role" novalidate>
          <div class="c-field"><label class="c-label" for="rl-name">Nome do cargo</label><input class="c-input" id="rl-name" name="name" maxlength="40" value="${esc(r ? r.name : '')}" placeholder="Ex.: Financeiro" autocomplete="off"></div>
          <div class="c-label" style="margin-bottom:6px">O que pode fazer</div>
          <div class="c-table-wrap"><table class="c-table c-perm-table"><tbody>
            ${d.areas.map(a => {
              const cur = (r && r.perms[a.key]) || '';
              const opts = [['', 'Sem acesso'], ...a.levels.map(l => [l, LEVEL_LABEL[l]])];
              return `<tr><td class="c-cell-main">${esc(a.label)}</td><td><div class="c-seg" role="radiogroup" aria-label="${esc(a.label)}">${opts.map(([v, l]) => `<label class="c-seg-opt"><input type="radio" name="p_${a.key}" value="${v}"${cur === v ? ' checked' : ''}><span>${l}</span></label>`).join('')}</div></td></tr>`;
            }).join('')}
          </tbody></table></div>
          <p class="c-hint" style="margin-top:8px">Equipe do console: quem tem "Ver" enxerga a equipe e os cargos, mas só um Superadmin muda.</p>
          <div class="c-error" role="alert" style="margin-top:10px"></div></form>`,
        `<button class="c-btn" data-close>Cancelar</button><button class="c-btn c-btn--primary" id="rl-save">${r ? 'Salvar' : 'Criar cargo'}</button>`);
      const f = m.el.querySelector('#f-role');
      setTimeout(() => f.name.focus(), 30);
      const save = async () => {
        const btn = m.el.querySelector('#rl-save');
        const perms = {};
        d.areas.forEach(a => { const v = (f.querySelector(`input[name="p_${a.key}"]:checked`) || {}).value; if (v) perms[a.key] = v; });
        busy(btn, true, 'Salvando…');
        try {
          await api(r ? `/console/roles/${r.id}` : '/console/roles', { method: r ? 'PUT' : 'POST', body: { name: f.name.value, perms } });
          m.close();
          toast(r ? 'Cargo salvo.' : 'Cargo criado.');
          pageAdmins();
        } catch (e) { busy(btn, false); fieldError(f, e.data && e.data.field, e.message); }
      };
      m.el.querySelector('#rl-save').addEventListener('click', save);
      f.addEventListener('submit', (e) => { e.preventDefault(); save(); });
    };
    document.getElementById('add-role')?.addEventListener('click', () => roleModal(null));
    main.querySelectorAll('[data-edit-role]').forEach(b => b.addEventListener('click', () => roleModal(d.roles.find(r => r.id === b.dataset.editRole))));
    main.querySelectorAll('[data-del-role]').forEach(b => b.addEventListener('click', async () => {
      const r = d.roles.find(x => x.id === b.dataset.delRole);
      if (!r || !confirm(`Apagar o cargo "${r.name}"?`)) return;
      busy(b, true, '…');
      try { await api(`/console/roles/${r.id}`, { method: 'DELETE' }); toast('Cargo apagado.'); pageAdmins(); }
      catch (e) { busy(b, false); fail(e); }
    }));
  }

  /* ═════════════ Auditoria ═════════════ */
  const ACTIONS = {
    console_setup: 'Configurou o console', login: 'Entrou', logout: 'Saiu',
    login_failed: 'Senha errada ao entrar', two_factor_failed: 'Código de verificação errado',
    two_factor_enabled: 'Cadastrou o app autenticador', org_viewed: 'Abriu uma organização',
    request_status: 'Mudou a situação de um pedido', request_note: 'Anotou num pedido',
    admin_invited: 'Convidou um superadmin', admin_reset: 'Gerou novo link de ativação',
    admin_activated: 'Ativou o próprio acesso', admin_deactivated: 'Desativou um superadmin', admin_reactivated: 'Reativou um superadmin',
    recovery_code_used: 'Entrou com código de recuperação', recovery_code_failed: 'Código de recuperação errado',
    recovery_codes_issued: 'Gerou códigos de recuperação novos', password_changed: 'Trocou a senha',
    password_reset_requested: 'Pediu para redefinir a senha', password_reset: 'Redefiniu a senha por e-mail',
    server_recovery: 'Acesso recuperado pelo servidor', server_recovery_failed: 'Recuperação pelo servidor com código errado',
    org_created: 'Criou uma organização', org_owner_changed: 'Trocou o dono de uma organização',
    org_locale_changed: 'Mudou o país ou o idioma de uma organização',
    org_files_on: 'Ligou o reWork Arquivos', org_files_off: 'Desligou o reWork Arquivos',
    admin_role_changed: 'Mudou o cargo de uma conta', role_created: 'Criou um cargo', role_updated: 'Editou um cargo', role_deleted: 'Apagou um cargo',
    billing_config: 'Mudou a configuração de pagamentos'
  };
  const WARN_ACTIONS = new Set(['login_failed', 'two_factor_failed', 'recovery_code_failed', 'server_recovery_failed', 'server_recovery', 'recovery_code_used']);
  function auditDetails(e) {
    const d = e.details || {};
    if (e.action === 'recovery_code_used') return `Restam ${num(d.left)}`;
    if (e.action === 'login' && d.via === 'recovery_code') return 'Com código de recuperação';
    if (e.action === 'request_status') return `${esc(d.email)}: ${esc((STATUS[d.from] || { label: d.from }).label)} → ${esc((STATUS[d.to] || { label: d.to }).label)}`;
    if (e.action === 'org_owner_changed') return `${esc(d.name)} → ${esc(d.owner)}`;
    if (e.action === 'org_locale_changed') return `${esc(d.name)}: ${esc(d.from)} → ${esc(d.to)}`;
    if (e.action === 'org_created') return `${esc(d.name)} · dono: ${esc(d.email)}`;
    if (e.action === 'org_viewed' || e.action === 'org_files_on' || e.action === 'org_files_off') return esc(d.name || '');
    if (e.action === 'admin_role_changed') return `${esc(d.email)}: ${esc(d.from)} → ${esc(d.to)}`;
    if (e.action === 'role_created' || e.action === 'role_updated' || e.action === 'role_deleted') return esc(d.name || '');
    if (d.email) return esc(d.email);
    return '';
  }
  async function pageAudit() {
    const main = shell('audit', pageHead('Auditoria', 'Tudo o que foi feito neste console, do mais recente ao mais antigo.') + `<div class="c-card"><div class="c-card-body">${skel(200)}</div></div>`);
    let d;
    try { d = await api('/console/audit?limit=300'); }
    catch (e) { if (e.silent) return; return errorBlock(main, e, pageAudit); }
    main.innerHTML = pageHead('Auditoria', 'Tudo o que foi feito neste console, do mais recente ao mais antigo.') + `
      <section class="c-card">${d.items.length ? `<div class="c-table-wrap"><table class="c-table">
        <thead><tr><th>Quando</th><th>Quem</th><th>Ação</th><th>Detalhes</th><th>IP</th></tr></thead>
        <tbody>${d.items.map(e => `<tr><td style="white-space:nowrap">${dateTime(e.at)}</td><td>${esc(e.adminName || '—')}</td>
          <td>${WARN_ACTIONS.has(e.action) ? `<span class="c-pill c-pill--warn">${icon('triangle-alert')}${esc(ACTIONS[e.action] || e.action)}</span>` : esc(ACTIONS[e.action] || e.action)}</td>
          <td class="c-cell-sub">${auditDetails(e) || '—'}</td><td class="mono c-cell-sub">${esc(e.ip || '')}</td></tr>`).join('')}</tbody></table></div>`
        : `<div class="c-empty">Nada registrado ainda.</div>`}</section>`;
    paint();
  }

  route();
})();
