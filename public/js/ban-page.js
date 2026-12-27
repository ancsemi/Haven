// The page someone sees when their account is banned: why, until when, an
// appeal and a way to delete the account. It is part of the sign-in page
// (auth.js), which opens it after a refused sign-in. The app sends people here
// with /?banned=1.
window.HavenBanPage = (() => {
  const HANDOFF = 'haven_ban';
  const el = (id) => document.getElementById(id);
  const say = (id, text, good = false) => {
    el(id).textContent = text;
    el(id).classList.toggle('ban-page-good', good);
    el(id).hidden = !text;
  };
  let ban = null;

  async function post(path, body, headers = {}) {
    const res = await fetch(path, {
      method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body)
    });
    return { ok: res.ok, status: res.status, data: await res.json().catch(() => ({})) };
  }

  function forget() {
    localStorage.removeItem('haven_token');
    localStorage.removeItem('haven_user');
  }

  /**
   * For /?banned=1: gives { ban } to show, { error } for the sign-in form, or
   * {} for someone who isn't banned (any more) and can go on.
   */
  async function arrive() {
    // Handed over by an SSO sign-in.
    try {
      const handed = JSON.parse(sessionStorage.getItem(HANDOFF) || 'null');
      sessionStorage.removeItem(HANDOFF);
      if (handed?.ticket) return { ban: handed };
    } catch { /* storage blocked or a broken handoff: ask the server instead */ }
    const token = localStorage.getItem('haven_token');
    if (!token) return {};
    try {
      const { ok, status, data } = await post('/api/auth/ban', {}, { Authorization: `Bearer ${token}` });
      if (data.banned) return { ban: data };
      if (ok) return {};
      if (status === 401) { forget(); return {}; }
      return { error: data.error || t('auth.errors.connection_error') };
    } catch {
      return { error: t('auth.errors.connection_error') };
    }
  }

  function show(info) {
    ban = info;
    say('ban-page-reason', info.reason ? `${t('auth.ban_appeal.reason_prefix')} ${info.reason}` : t('auth.ban_appeal.no_reason'));
    const when = info.endsAt && new Date(info.endsAt).toLocaleString(undefined, { dateStyle: 'long', timeStyle: 'short' });
    say('ban-page-end', when ? t('auth.ban_page.ends', { date: when }) : t('auth.ban_page.no_end'));
    el('ban-page-account').textContent = t('auth.ban_page.account', { name: info.name || '' });

    el('ban-appeal-form').hidden = !info.canAppeal;
    el('ban-appeal-text').value = '';
    say('ban-appeal-status', info.appealed ? t('auth.ban_page.appealed') : '', true);

    el('ban-delete').hidden = !info.canDelete;
    el('ban-delete').open = !!info.confirmed;
    el('ban-delete-desc').textContent = t(info.endsAt ? 'auth.ban_page.delete_desc' : 'auth.ban_page.delete_desc_no_end');
    el('ban-delete-kept').hidden = !info.keptDays;
    if (info.keptDays) el('ban-delete-kept').textContent = t('message_logs.notice_account', { days: info.keptDays });
    showConfirm(info.confirm, info.confirmed);
    say('ban-delete-status', '');
  }

  // What it takes to delete: the password, a two-factor code on top, or a new
  // sign-in through SSO.
  function showConfirm(confirm, confirmed) {
    el('ban-delete-password').hidden = confirm === 'sso';
    el('ban-delete-password').value = '';
    el('ban-delete-code').hidden = confirm !== 'code';
    el('ban-delete-code').value = '';
    const signInFirst = confirm === 'sso' && !confirmed;
    el('ban-delete-sso').hidden = !signInFirst;
    el('ban-delete-btn').hidden = signInFirst;
  }

  // The ticket ran out: only a new sign-in gives another.
  const failed = (id, data) => say(id, data.expired ? t('auth.ban_page.expired') : data.error || t('auth.errors.connection_error'));

  // onLeave: back to the sign-in form.
  function setup({ onLeave }) {
    el('ban-appeal-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const appeal = el('ban-appeal-text').value.trim();
      if (!appeal) return say('ban-appeal-status', t('auth.ban_appeal.errors.empty'));
      try {
        const { ok, data } = await post('/api/auth/ban-appeal', { ticket: ban.ticket, appeal });
        if (!ok) return failed('ban-appeal-status', data);
        el('ban-appeal-text').value = '';
        say('ban-appeal-status', t('auth.ban_appeal.submitted'), true);
      } catch {
        say('ban-appeal-status', t('auth.errors.connection_error'));
      }
    });

    let sure = false;
    const button = el('ban-delete-btn');
    const ask = (again) => {
      sure = again;
      button.textContent = t(again ? 'auth.ban_page.delete_sure' : 'settings.delete_account_section.btn');
    };
    el('ban-delete').addEventListener('toggle', () => ask(false));
    button.addEventListener('click', async () => {
      const password = el('ban-delete-password').value;
      if (ban.confirm !== 'sso' && !password) return say('ban-delete-status', t('settings.delete_account_section.password_required'));
      if (!sure) return ask(true);
      button.disabled = true;
      try {
        const { ok, data } = await post('/api/auth/ban/delete', {
          ticket: ban.ticket, password, code: el('ban-delete-code').value.trim(), scrubMessages: el('ban-delete-scrub').checked
        });
        if (!ok) {
          if (data.needsSso) showConfirm('sso', false);
          ask(false);
          return failed('ban-delete-status', data);
        }
        forget();
        for (const key of ['haven_e2e_privkey', 'haven_sync_key']) localStorage.removeItem(key);
        el('ban-page-details').hidden = true;
        say('ban-page-done', t('auth.ban_page.deleted'), true);
      } catch {
        ask(false);
        say('ban-delete-status', t('auth.errors.connection_error'));
      } finally {
        button.disabled = false;
      }
    });
    el('ban-delete-sso').addEventListener('click', () => { window.location.href = '/api/auth/oidc/start'; });

    el('ban-page-back').addEventListener('click', (e) => {
      e.preventDefault();
      ban = null;
      forget();
      el('ban-page-details').hidden = false;
      say('ban-page-done', '');
      onLeave();
    });
  }

  return { setup, show, arrive };
})();
