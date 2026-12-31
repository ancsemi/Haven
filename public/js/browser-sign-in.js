// "Sign in with your browser" on the login page inside Haven Desktop, where
// password managers cannot fill the form in. The browser's side is
// browser-sign-in-approve.js, the server's src/routes/browserSignIn.js.
window.HavenBrowserSignIn = (() => {
  const API = '/api/auth/browser-sign-in';
  const el = (id) => document.getElementById(id);
  const desktop = () => window.havenDesktop || null;
  let current = null; // { id, secret, keys, link }

  const post = async (path, body) => {
    const res = await fetch(API + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    return { ok: res.ok, data: await res.json().catch(() => ({})) };
  };

  async function start() {
    const keys = window.HavenSignInSeal.available() ? await window.HavenSignInSeal.makeKeys() : null;
    const { ok, data } = await post('/start', { app: 'desktop' });
    if (!ok) throw Object.assign(new Error(data.error || 'start failed'), { shown: data.error });
    const link = `${window.location.origin}/browser-sign-in#${data.id}${keys ? '.' + keys.publicKey : ''}`;
    current = { id: data.id, secret: data.secret, keys, link };
  }

  // Haven Desktop 1.11 and older open this server's own pages in a window of
  // the app, not in the browser, so there the link is copied by hand.
  const opensBrowser = () => !!desktop()?.opensBrowserSignIn;
  const openBrowser = () => window.open(current.link, '_blank');

  async function copyLink() {
    try {
      if (desktop()?.clipboardWriteText) await desktop().clipboardWriteText(current.link);
      else await navigator.clipboard.writeText(current.link);
      el('browser-sign-in-copied').hidden = false;
    } catch (err) {
      console.warn('[browser-sign-in] could not copy the link:', err.message);
      el('browser-sign-in-link').hidden = false;
      el('browser-sign-in-link').select();
    }
  }

  // page: { showError, hideError, appUrl } from auth.js.
  function init(page) {
    const section = el('browser-sign-in-section');
    const form = el('browser-sign-in-form');
    if (!section || !form || !desktop()?.isDesktopApp) return;
    fetch(API).then((r) => r.json()).then((info) => { section.hidden = !info.available; })
      .catch((err) => console.warn('[browser-sign-in] could not check whether it is offered:', err.message));

    const show = () => {
      document.querySelectorAll('.auth-form').forEach((f) => { f.style.display = 'none'; });
      form.style.display = 'flex';
      el('browser-sign-in-open').hidden = !opensBrowser();
      el('browser-sign-in-steps').textContent = t(opensBrowser() ? 'auth.browser_sign_in.steps_opened' : 'auth.browser_sign_in.steps_copy');
      el('browser-sign-in-copied').hidden = true;
      el('browser-sign-in-link').hidden = true;
      el('browser-sign-in-link').value = current.link;
      el('browser-sign-in-code').value = '';
      el('browser-sign-in-code').focus();
    };
    const back = () => {
      current = null;
      form.style.display = 'none';
      el('login-form').style.display = 'flex';
    };

    el('browser-sign-in-btn').addEventListener('click', async (e) => {
      const btn = e.currentTarget;
      page.hideError();
      btn.disabled = true;
      try {
        await start();
        show();
        if (opensBrowser()) openBrowser();
      } catch (err) {
        console.warn('[browser-sign-in] could not start:', err.message);
        page.showError(err.shown || t('auth.errors.connection_error'));
      } finally {
        btn.disabled = false;
      }
    });
    el('browser-sign-in-open').addEventListener('click', openBrowser);
    el('browser-sign-in-copy').addEventListener('click', copyLink);
    el('browser-sign-in-back').addEventListener('click', (e) => { e.preventDefault(); page.hideError(); back(); });

    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      page.hideError();
      if (!current) return;
      const code = el('browser-sign-in-code').value.replace(/\D/g, '');
      if (code.length !== 6) return page.showError(t('auth.browser_sign_in.errors.code_length'));
      const btn = form.querySelector('button[type="submit"]');
      btn.disabled = true;
      try {
        const mine = current;
        const { ok, data } = await post('/claim', { id: mine.id, secret: mine.secret, code, eulaVersion: '2.0', ageVerified: true });
        if (!ok) {
          if (data.code === 'waiting') return page.showError(t('auth.browser_sign_in.errors.waiting'));
          if (data.code === 'wrong') { el('browser-sign-in-code').select(); return page.showError(t('auth.browser_sign_in.errors.wrong', { count: data.left })); }
          if (data.code === 'gone') { back(); return page.showError(t('auth.browser_sign_in.errors.gone')); }
          return page.showError(data.error || t('auth.errors.connection_error'));
        }
        // Nor may an older key stay: after a password change it would open
        // nothing, and lock new backups with the old password.
        sessionStorage.removeItem('haven_e2e_wrap');
        localStorage.removeItem('haven_sync_key');
        if (data.sealedKey && mine.keys) {
          try {
            sessionStorage.setItem('haven_e2e_wrap', await window.HavenSignInSeal.open(data.sealedKey, mine.id, mine.keys));
          } catch (err) {
            // Signed in all the same; DMs stay locked until unlocked by hand.
            console.warn('[browser-sign-in] could not open the DM key:', err.message);
          }
        }
        localStorage.setItem('haven_token', data.token);
        localStorage.setItem('haven_user', JSON.stringify(data.user));
        localStorage.setItem('haven_eula_accepted', '2.0');
        window.location.href = page.appUrl();
      } catch (err) {
        console.warn('[browser-sign-in] could not finish:', err.message);
        page.showError(t('auth.errors.connection_error'));
      } finally {
        btn.disabled = false;
      }
    });
  }

  return { init };
})();
