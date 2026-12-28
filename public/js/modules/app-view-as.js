// View server as role: the server as someone with only the roles you picked
// would have it. The server keeps to that (src/viewAs.js); here are the bar at
// the top, the list to pick from, and saying so with web requests. It is this
// window's alone, and a reload ends it.
export default {

_initViewAs() {
  // Left from a window that was closed in the middle of it.
  this.user.viewAs = null;
  const pick = (e) => this._openViewAsPicker(e.currentTarget);
  document.getElementById('view-as-btn')?.addEventListener('click', pick);
  document.getElementById('view-as-pick').addEventListener('click', pick);
  document.getElementById('view-as-stop').addEventListener('click', () => this._viewAs(null));
  // The list that comes with a changed view, once the app has taken it in.
  // Whoever gets or loses View Message History has other messages to see too.
  this.socket.on('channels-list', () => { if (this._viewAsMoved || (this._historyAs?.code === this.currentChannel && this._historyAs.all !== this._hasPermHere('view_history'))) this._viewAsReopen(); });
  this.socket.on('message-history', ({ channelCode: code }) => { if (code === this.currentChannel) this._historyAs = { code, all: this._hasPermHere('view_history') }; });
  const send = window.fetch.bind(window);
  window.fetch = (input, init) => {
    if (!this._viewAsId() || typeof input !== 'string' || !input.startsWith('/api/')) return send(input, init);
    const headers = new Headers(init?.headers);
    headers.set('X-View-As', this._viewAsId());
    return send(input, { ...init, headers });
  };
},

// What a web request says to be answered for the picked roles.
_viewAsId() { return (this.user.viewAs && this.socket?.id) || null; },
_viewAsHeader(xhr) { if (this._viewAsId()) xhr.setRequestHeader('X-View-As', this._viewAsId()); },

// roleIds: none for what everyone may do, null to stop. since: when it began,
// to go on with it.
async _viewAs(roleIds, since) {
  const res = await this._roleAsk('view-as', { roleIds, since });
  if (res.error) this._showToast(res.error, 'error');
  return !res.error;
},

// A new connection starts without it.
_viewAsAgain() {
  if (!this.user.viewAs) return;
  this._viewAsRenewed = true;
  this._viewAs(this.user.viewAs.roleIds, this.user.viewAs.since).then((on) => {
    if (on || !this.user.viewAs) return;
    this.user.viewAs = null;
    this._viewAsMoved = true;
    this._viewAsBar();
    this.socket.emit('get-channels');
  });
},

// From roles-updated. True when that was the view, not their own roles.
_viewAsUpdate(data) {
  const key = (view) => (view ? view.roleIds.join() : null), before = this.user.viewAs;
  this.user.viewAs = data.viewAs ? { ...data.viewAs, roleIds: data.roles.map(r => r.id).sort((a, b) => a - b) } : null;
  const moved = key(before) !== key(this.user.viewAs), renewed = this._viewAsRenewed;
  this._viewAsRenewed = false;
  if (moved) {
    this._viewAsMoved = true;
    // What they show was loaded for the roles from before.
    if (document.getElementById('settings-modal').style.display !== 'none') this._cancelAdminSettings();
    document.getElementById('role-menu-overlay').style.display = 'none';
  }
  this._viewAsBar();
  return moved || renewed;
},

_viewAsBar() {
  const view = this.user.viewAs;
  document.getElementById('view-as-bar').hidden = !view;
  document.body.classList.toggle('is-viewing-as', !!view);
  if (!view) return;
  const names = this.user.roles.map(r => r.name).join(', ') || t('roles_window.everyone');
  const label = document.getElementById('view-as-roles'), hidden = document.getElementById('view-as-hidden');
  label.textContent = label.title = t('view_as.viewing', { roles: names });
  hidden.hidden = !view.hidden;
  hidden.textContent = t('view_as.hidden', { count: view.hidden });
},

// Opens the channel again as it is for them now, or leaves it when it isn't.
_viewAsReopen() {
  const code = this.currentChannel;
  this._viewAsMoved = false;
  this.socket.emit('get-server-settings');
  if (!code) return;
  this._draftStash(code);
  this.currentChannel = null;
  if (this.channels.some(c => c.code === code)) { this.switchChannel(code); return; }
  this._closeThread();
  this._showWelcome();
},

// Only roles below their own highest, as on the server. Each tick counts at
// once, and the first one starts it.
async _openViewAsPicker(anchor) {
  const all = await this._roleAsk('get-roles');
  if (all.error || !all.roles) { this._showToast(all.error || t('toasts.role_server_no_response'), 'error'); return; }
  const rank = this.user.viewAs ? this.user.viewAs.rank : this.user.effectiveLevel || 0;
  const roles = all.roles.filter(r => r.scope === 'server' && r.level < rank), esc = (s) => this._escapeHtml(String(s));
  const picked = new Set(this.user.viewAs?.roleIds);
  const box = this._openSearchList({
    anchor, title: esc(t('view_as.title')), placeholder: t('roles_window.search_roles'), empty: t('roles_window.no_role_matches'),
    footer: `<button type="button" class="rm-picker-all">${esc(t('view_as.no_roles'))}</button>`,
    rows: (q) => roles.filter(r => r.name.toLowerCase().includes(q)).map(r => `<label class="rm-pick-role"><span class="rm-dot" style="background:${this._roleFill(r, '#aaa')}"></span>
      <span class="rm-label">${esc(r.name)}</span><input type="checkbox" value="${r.id}" ${picked.has(r.id) ? 'checked' : ''}></label>`).join(''),
  });
  // One at a time, so a quick second tick can't undo the first.
  let last = Promise.resolve();
  const show = () => {
    const now = [...picked];
    last = last.then(() => this._viewAs(now)).then((done) => {
      if (done) return;
      picked.clear();
      this.user.viewAs?.roleIds.forEach(id => picked.add(id));
      box._draw();
    });
  };
  box.addEventListener('change', (e) => {
    const id = Number(e.target.closest('input[type="checkbox"]')?.value);
    if (!id) return;
    if (e.target.checked) picked.add(id); else picked.delete(id);
    show();
  });
  box.querySelector('.rm-picker-all').addEventListener('click', () => { picked.clear(); box._draw(); show(); });
},

};
