const SETTINGS_PAGES = {
  user: [
    ['look', '🎨', 'settings.pages.look', 'Appearance', ['section-lite-mode', 'section-layout', 'section-toolbar-icons', 'section-role-display', 'section-reaction-size', 'section-banner-display', 'section-toggle-style']],
    ['chat', '💬', 'settings.pages.chat', 'Chat & media', ['section-chat-behavior', 'section-image-display', 'section-embed-size', 'section-soundboard-mode']],
    ['voice', '🎧', 'settings.pages.voice', 'Voice & video', ['section-call-settings']],
    ['alerts', '🔔', 'settings.pages.alerts', 'Notifications', ['section-sounds', 'section-push', 'section-whats-new']],
    ['profile', '🎮', 'settings.pages.profile', 'Profile & activity', ['section-activity', 'section-score-badges']],
    ['security', '🔒', 'settings.pages.security', 'Account & security', ['section-password', 'section-e2e-passphrase', 'section-2fa', 'section-recovery', 'section-sessions', 'section-delete-account']],
    ['language', '🗣️', 'settings.pages.language', 'Language', ['section-language']],
    ['access', '♿', 'settings.pages.access', 'Accessibility', ['section-zoom']],
    // Only in Haven Desktop: both sections are hidden in a browser, and a page with nothing in it is not listed.
    ['desktop', '🖥️', 'settings.pages.desktop', 'Shortcuts & desktop app', ['section-desktop-shortcuts', 'section-desktop-app']],
    ['advanced', '🧩', 'settings.pages.advanced', 'Plugins & advanced', ['section-plugins', 'section-debug']]
  ],
  admin: [
    ['server', '🏠', 'settings.pages.server', 'Server', ['section-branding', 'section-channel-types', 'section-channel-list', 'section-custom-tos', 'section-presence', 'section-update', 'section-extension-updates', 'section-ownership']],
    ['people', '👥', 'settings.pages.people', 'People & roles', ['section-members', 'section-roles', 'section-badges', 'section-guests', 'section-whitelist']],
    ['safety', '🛡️', 'settings.pages.safety', 'Safety', ['section-moderation', 'section-automod', 'section-security', 'section-modmode']],
    ['audit', '📜', 'settings.pages.audit', 'Audit Log', ['section-audit-log', 'section-logging', 'section-message-logs', 'section-audit-events']],
    ['content', '😎', 'settings.pages.content', 'Content', ['section-emojis', 'section-stickers', 'section-gifs', 'section-sounds-admin', 'section-tags-admin', 'section-uploads', 'section-cleanup']],
    ['network', '📡', 'settings.pages.network', 'Network & scale', ['section-connectivity', 'section-large-server', 'section-tunnel']],
    ['tools', '🤖', 'settings.pages.tools', 'Bots & data', ['section-bots', 'section-bot-accounts', 'section-ferry', 'section-import', 'section-backup', 'section-template']]
  ]
};
export default {
_setupSettingsPages() {
  const nav = document.getElementById('settings-nav'), modal = document.getElementById('settings-modal');
  if (!nav || !modal || this._spReady) return;
  this._spReady = true;
  this._spPage = { user: 'look', admin: 'server' };
  const tr = (k, f) => { const s = typeof t === 'function' ? t(k) : ''; return s && s !== k ? s : f; };
  const sides = { user: { nav: nav.querySelector('.settings-nav-user'), body: document.getElementById('settings-body-user'), sel: '.settings-section' }, admin: { nav: nav.querySelector('.settings-nav-admin-group'), body: document.getElementById('settings-body-admin'), sel: '#admin-mod-panel > .admin-settings[id]' } };
  this._spSides = sides;
  Object.entries(sides).forEach(([side, s]) => {
    if (!s.nav || !s.body) return;
    const known = new Set(SETTINGS_PAGES[side].flatMap(p => p[4])), extra = [...s.body.querySelectorAll(s.sel)].map(x => x.id).filter(id => id && id !== 'admin-mod-panel' && !known.has(id));
    s.pages = [...SETTINGS_PAGES[side], ...(extra.length ? [['more', '➕', 'settings.pages.more', 'More', extra]] : [])];
    const list = document.createElement('div');
    list.className = 'sp-list';
    s.pages.forEach(([id, icon, key, label]) => {
      const item = Object.assign(document.createElement('div'), { className: 'sp-cat', tabIndex: 0 });
      item.dataset.sp = id;
      item.setAttribute('role', 'button');
      item.append(Object.assign(document.createElement('span'), { className: 'sp-icon', textContent: icon }), Object.assign(document.createElement('span'), { textContent: tr(key, label) }));
      item.addEventListener('click', () => this._spClickPage(side, id));
      item.addEventListener('keydown', (e) => (e.key === 'Enter' || e.key === ' ') && (e.preventDefault(), this._spClickPage(side, id)));
      list.append(item);
    });
    s.nav.prepend(list);
    s.list = list;
    s.body.classList.add('sp-body');
    this._spTips(s.body, tr);
  });
  nav.classList.add('sp-nav');
  document.addEventListener('click', (e) => {
    const item = !this._spBusy && e.target.closest?.('#settings-nav .settings-nav-item[data-target]');
    if (!item) return;
    const side = item.closest('.settings-nav-admin-group') ? 'admin' : 'user', page = sides[side].pages?.find(p => p[4].includes(item.dataset.target));
    page && page[0] !== this._spPage[side] && this._showSettingsPage(side, page[0], item.dataset.target);
  }, true);
  ['input', 'keyup', 'search'].forEach(ev => modal.addEventListener(ev, (e) => {
    if (e.target?.id !== 'settings-search') return;
    const was = modal.classList.contains('sp-search'), now = modal.classList.toggle('sp-search', !!e.target.value.trim());
    // A page picked during the search could only list the sections that matched.
    if (was && !now) setTimeout(() => Object.entries(sides).forEach(([side, s]) => { if (s.pages) { this._spBuildSub(side); this._spFollowScroll(side); } }), 0);
  }));
  document.querySelectorAll('#settings-tab-bar .settings-tab').forEach(tab => tab.addEventListener('click', () => setTimeout(() => this._showSettingsPage(tab.dataset.tab === 'admin' ? 'admin' : 'user'), 0)));
  document.getElementById('open-settings-btn')?.addEventListener('click', () => setTimeout(() => { this._showSettingsPage('user'); this._showSettingsPage('admin'); }, 0));
  // The page's sections, listed under it in the nav. On a narrow screen the
  // pages are one scrolling row, so the list moves to a second row below it.
  this._spNarrow = window.matchMedia('(max-width: 480px)');
  this._spNarrow.addEventListener('change', () => Object.keys(sides).forEach(side => this._spPlaceSub(side)));
  Object.entries(sides).forEach(([side, s]) => {
    if (!s.pages) return;
    // Scrolling by hand hands the highlight back to the scroll position.
    ['wheel', 'touchmove', 'pointerdown', 'keydown'].forEach(ev => s.body.addEventListener(ev, () => { s.subPicked = null; }, { passive: true }));
    s.body.addEventListener('scroll', () => {
      if (s.subFrame) return;
      s.subFrame = requestAnimationFrame(() => { s.subFrame = 0; this._spFollowScroll(side); });
    }, { passive: true });
  });
  this._showSettingsPage('user');
},
_spSectionLabel(sec) {
  const head = sec.querySelector('.settings-section-title, h5.settings-section-subtitle, h5, h4');
  if (!head) return '';
  const copy = head.cloneNode(true);
  copy.querySelectorAll('.sp-tip-btn').forEach(b => b.remove());
  // The heading's leading emoji is left out: the list is plain text.
  return copy.textContent.replace(/^[^\p{L}\p{N}]+/u, '').trim();
},
// A page with one section gets no list: it would only repeat the page's name.
_spBuildSub(side) {
  const s = this._spSides[side], page = s.pages.find(p => p[0] === this._spPage[side]);
  if (!s.sub) {
    s.sub = Object.assign(document.createElement('div'), { className: 'sp-sub' });
    s.sub.setAttribute('role', 'group');
  }
  s.sub.replaceChildren();
  s.subPicked = null;
  const items = (page ? page[4] : []).filter(sid => this._spAvailable(side, sid)).map(sid => document.getElementById(sid))
    .filter(sec => getComputedStyle(sec).display !== 'none').map(sec => [sec, this._spSectionLabel(sec)]).filter(x => x[1])
    // In the order the page shows them, which is not always the order the page lists them in.
    .sort((a, b) => (a[0].compareDocumentPosition(b[0]) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1));
  if (items.length < 2) { s.sub.remove(); this._spSyncSub(side); return; }
  s.sub.setAttribute('aria-label', page[3]);
  items.forEach(([sec, label]) => {
    const b = Object.assign(document.createElement('button'), { type: 'button', className: 'sp-sub-item', textContent: label });
    b.dataset.spSec = sec.id;
    b.addEventListener('click', () => {
      s.subPicked = sec.id;
      // Only the settings body moves: scrollIntoView would also shift the modal around it.
      const top = s.body.scrollTop + sec.getBoundingClientRect().top - s.body.getBoundingClientRect().top;
      s.body.scrollTo({ top, behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
      this._spMarkSub(side, sec.id);
    });
    s.sub.append(b);
  });
  this._spPlaceSub(side);
  this._spSyncSub(side);
  this._spMarkSub(side, items[0][0].id);
},
// The open page's name folds and unfolds its list; the page itself stays.
// During a search the list is hidden anyway, so a click only picks the page.
_spClickPage(side, id) {
  const s = this._spSides[side], searching = document.getElementById('settings-modal').classList.contains('sp-search');
  if (id !== this._spPage[side] || !s.sub?.isConnected || searching) return this._showSettingsPage(side, id);
  s.subClosed = !s.subClosed;
  this._spSyncSub(side);
},
_spSyncSub(side) {
  const s = this._spSides[side], listed = !!s.sub?.isConnected;
  if (listed) s.sub.hidden = !!s.subClosed;
  s.list.querySelectorAll('.sp-cat').forEach(c => {
    if (listed && c.classList.contains('active')) c.setAttribute('aria-expanded', String(!s.subClosed));
    else c.removeAttribute('aria-expanded');
  });
},
_spPlaceSub(side) {
  const s = this._spSides?.[side], active = s?.list?.querySelector('.sp-cat.active');
  if (!s?.sub?.childElementCount || !active) return;
  this._spNarrow.matches ? s.list.after(s.sub) : active.after(s.sub);
},
_spMarkSub(side, id) {
  this._spSides[side].sub?.querySelectorAll('.sp-sub-item').forEach(b => {
    const on = b.dataset.spSec === id;
    b.classList.toggle('active', on);
    b.setAttribute('aria-current', on ? 'true' : 'false');
  });
},
// Highlights the section at the top of the view. A section picked from the
// list stays highlighted until the reader scrolls, since the last ones on a
// page cannot reach the top.
_spFollowScroll(side) {
  const s = this._spSides[side];
  if (!s.sub?.isConnected || s.subPicked) return;
  const line = s.body.getBoundingClientRect().top + 32;
  let current = null;
  s.sub.querySelectorAll('.sp-sub-item').forEach(b => {
    const sec = document.getElementById(b.dataset.spSec);
    if (sec && sec.getBoundingClientRect().top <= line) current = b.dataset.spSec;
  });
  // At the very bottom the last section is the one in view, even though it never reached the top.
  if (s.body.scrollTop > 0 && s.body.scrollTop + s.body.clientHeight >= s.body.scrollHeight - 2) current = s.sub.lastElementChild?.dataset.spSec;
  this._spMarkSub(side, current || s.sub.firstElementChild?.dataset.spSec);
},
_spTips(root, tr) {
  const rows = '.toggle-row, .select-row, .checkbox-row, .volume-row', heads = 'h5, h6, .settings-group-label, .settings-section-title, .settings-section-subtitle';
  const mk = () => {
    const b = Object.assign(document.createElement('button'), { type: 'button', className: 'sp-tip-btn', textContent: 'ⓘ' });
    b._tips = [];
    b.setAttribute('aria-expanded', 'false');
    b.setAttribute('aria-label', tr('settings.pages.more_info', 'More info'));
    b.addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); const on = b.getAttribute('aria-expanded') !== 'true'; b.setAttribute('aria-expanded', String(on)); b._tips.forEach(t => t.classList.toggle('sp-tip-open', on)); });
    b.addEventListener('pointerenter', () => { b.title = b._tips.map(t => t.textContent.trim()).join('\n\n'); });
    return b;
  };
  root.querySelectorAll('.settings-hint, .settings-desc, p.muted-text').forEach(h => {
    if (h.dataset.spTip || h.id || h.matches('.error, .success, .env-setting-hint') || /color/.test(h.getAttribute('style') || '') || h.querySelector('strong, b, button, input, select, textarea, label, [id]') || h.textContent.trim().length < 30) return;
    let p = h.previousElementSibling, btn = null;
    for (let i = 0; p && i < 4 && !btn; i++, p = p.previousElementSibling) {
      const span = p.matches(rows) && p.querySelector(':scope > span');
      btn = p._spBtn || (span ? span.after(mk()) || span.nextElementSibling : p.matches(heads) && !p.hasAttribute('data-i18n') ? p.appendChild(mk()) : null);
      if (p.matches(rows) || p.matches(heads)) break;
    }
    if (!btn) return;
    h.dataset.spTip = '1';
    h._spBtn = btn;
    h.classList.add('sp-tip');
    btn._tips.push(h);
  });
},
_spAvailable(side, id) {
  const s = this._spSides[side], navItem = s.nav.querySelector(`.settings-nav-item[data-target="${id}"]`), sec = document.getElementById(id);
  return !!sec && (!navItem || navItem.style.display !== 'none');
},
_showSettingsPage(side, id, skip) {
  const s = this._spSides?.[side];
  if (!s?.pages) return;
  const usable = s.pages.filter(p => p[4].some(sid => this._spAvailable(side, sid)));
  const page = usable.find(p => p[0] === (id || this._spPage[side])) || usable[0];
  if (!page) return;
  // A page opens with its list showing.
  if (page[0] !== this._spPage[side]) s.subClosed = false;
  this._spPage[side] = page[0];
  s.list.querySelectorAll('.sp-cat').forEach(c => { const on = c.dataset.sp === page[0]; c.classList.toggle('active', on); c.setAttribute('aria-current', on ? 'page' : 'false'); c.style.display = usable.some(p => p[0] === c.dataset.sp) ? '' : 'none'; on && s.list.scrollWidth > s.list.clientWidth && c.scrollIntoView({ block: 'nearest', inline: 'nearest' }); });
  s.body.querySelectorAll(s.sel).forEach(sec => sec.id !== 'admin-mod-panel' && sec.classList.toggle('sp-off', !page[4].includes(sec.id)));
  this._spBusy = true;
  page[4].filter(sid => sid !== skip && this._spAvailable(side, sid)).forEach(sid => {
    const sec = document.getElementById(sid), navItem = s.nav.querySelector(`.settings-nav-item[data-target="${sid}"]`);
    if (!navItem) return;
    sec.scrollIntoView = () => {};
    try { navItem.click(); } finally { delete sec.scrollIntoView; }
  });
  this._spBusy = false;
  skip || (s.body.scrollTop = 0);
  this._spBuildSub(side);
},
};
