// The browser's side of "Sign in with your browser": says who is asking,
// takes the answer, and shows the code to type into the app. See
// src/routes/browserSignIn.js.
(async () => {
  const PENDING = 'haven_browser_sign_in';
  const API = '/api/auth/browser-sign-in';
  const el = (id) => document.getElementById(id);
  await window.i18n.init();
  document.title = t('browser_sign_in.title');

  const forget = () => sessionStorage.removeItem(PENDING);
  function show(id) { for (const s of document.querySelectorAll('[data-step]')) s.hidden = s.id !== id; }
  function end(message) { forget(); el('step-end-text').textContent = message; show('step-end'); }
  function fail(message) { el('approve-error').textContent = message; el('approve-error').style.display = message ? 'block' : 'none'; }

  // The link is kept for this tab only, so signing in first comes back here,
  // and is taken out of the address bar and the history.
  const seal = window.HavenSignInSeal;
  let link = seal.parseLink(window.location.hash);
  if (link) {
    sessionStorage.setItem(PENDING, JSON.stringify({ hash: window.location.hash, at: Date.now() }));
    history.replaceState(null, '', window.location.pathname);
  } else {
    try { link = seal.parseLink(JSON.parse(sessionStorage.getItem(PENDING) || '{}').hash); } catch { /* unreadable: treated as no link below */ }
  }
  // Another link opened in this tab changes only what follows the #.
  window.addEventListener('hashchange', () => window.location.reload());
  if (!link) return end(t('browser_sign_in.no_link'));

  const token = localStorage.getItem('haven_token');
  const signInFirst = () => { window.location.replace('/'); };
  if (!token) return signInFirst();

  const post = async (path, body) => {
    const res = await fetch(API + path, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: JSON.stringify({ id: link.id, ...body }),
    });
    return { ok: res.ok, status: res.status, data: await res.json().catch(() => ({})) };
  };

  let info;
  try {
    const r = await post('/details', {});
    if (r.status === 401) {
      localStorage.removeItem('haven_token');
      localStorage.removeItem('haven_user');
      return signInFirst();
    }
    if (!r.ok) return end(r.data.error || t('browser_sign_in.failed'));
    info = r.data;
  } catch (err) {
    console.warn('[browser-sign-in] could not load the request:', err.message);
    return end(t('auth.errors.connection_error'));
  }
  if (info.cannotConfirm) return end(t('browser_sign_in.cannot_confirm'));

  // ── The DM key ──
  // Sent only once it has opened this account's key backup, so the app never
  // gets a wrong one. A key made from the password typed on the way here,
  // by this same member, is right by itself, which covers an account with no backup yet.
  const canSeal = seal.available() && !!link.appKey;
  async function opensBackup(key) {
    if (!key || !info.backup) return false;
    try { await new HavenE2E()._unwrap(key, info.backup.encryptedKey, info.backup.salt); return true; } catch { return false; } // the wrong key: the answer is no
  }
  let dmKey = null;
  if (canSeal) {
    let stored = null;
    try { stored = localStorage.getItem('haven_sync_key'); } catch { /* storage blocked: the member can type the password instead */ }
    const fresh = sessionStorage.getItem('haven_e2e_wrap');
    if (fresh && !info.backup) dmKey = sessionStorage.getItem('haven_e2e_wrap_for') === String(info.userId) ? fresh : null;
    else for (const key of [fresh, stored]) if (!dmKey && await opensBackup(key)) dmKey = key;
  }
  const locked = canSeal && !dmKey && !!info.backup;

  // ── The question ──
  const system = info.os ? t('browser_sign_in.on_system', { system: info.os }) : '';
  el('approve-app').textContent = `${t(info.app === 'desktop' ? 'browser_sign_in.app_desktop' : 'browser_sign_in.app_browser')}${system ? ' ' + system : ''}`;
  el('approve-name').textContent = info.name === info.username ? info.username : `${info.name} (${info.username})`;
  el('approve-when').textContent = info.ageSec < 60 ? t('browser_sign_in.just_now') : t('browser_sign_in.minutes_ago', { count: Math.floor(info.ageSec / 60) });
  el('approve-network').hidden = !info.otherNetwork;
  // One field when the password both confirms the admin and unlocks DMs.
  const oneField = info.needPassword && !info.keyFromPassphrase;
  el('approve-password-group').hidden = !(info.needPassword || (locked && !info.keyFromPassphrase));
  el('approve-password-hint').textContent = info.needPassword ? t('browser_sign_in.password_admin') : t('browser_sign_in.password_unlock');
  el('approve-passphrase-group').hidden = !(locked && info.keyFromPassphrase);
  el('approve-code-group').hidden = !info.needCode;
  el('approve-username').value = info.username;
  show('step-approve');

  el('approve-cancel').addEventListener('click', async () => {
    await post('/cancel', {}).catch((err) => console.warn('[browser-sign-in] could not tell the server:', err.message));
    end(t('browser_sign_in.cancelled'));
  });

  el('step-approve').addEventListener('submit', async (e) => {
    e.preventDefault();
    fail('');
    const btn = el('approve-submit');
    btn.disabled = true;
    try {
      const password = el('approve-password').value;
      if (info.needPassword && !password) return fail(t('browser_sign_in.enter_password'));
      let key = dmKey;
      if (locked) {
        const typed = info.keyFromPassphrase ? el('approve-passphrase').value : password;
        if (typed) {
          const made = await HavenE2E.deriveWrappingKey(typed);
          if (await opensBackup(made)) key = made;
          // The admin's password is checked by the server too, which says so
          // when it is wrong. A right one that no longer fits leaves DMs locked.
          else if (!oneField) return fail(t(info.keyFromPassphrase ? 'browser_sign_in.wrong_passphrase' : 'browser_sign_in.wrong_password'));
        }
      }
      const sealedKey = key ? await seal.seal(key, link.id, link.appKey) : null;
      const r = await post('/approve', {
        sealedKey,
        ...(info.needPassword ? { password } : {}),
        ...(info.needCode ? { code: el('approve-code').value } : {}),
      });
      if (!r.ok) return r.status === 410 ? end(r.data.error) : fail(r.data.error || t('browser_sign_in.failed'));
      forget();
      el('approve-password').value = '';
      el('approve-passphrase').value = '';
      el('code-digits').textContent = `${r.data.code.slice(0, 3)} ${r.data.code.slice(3)}`;
      el('code-locked').hidden = !!key;
      show('step-code');
    } catch (err) {
      console.warn('[browser-sign-in] could not approve:', err.message);
      fail(t('auth.errors.connection_error'));
    } finally {
      btn.disabled = false;
    }
  });
})();
