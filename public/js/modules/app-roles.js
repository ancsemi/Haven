// Roles: the Roles page in the admin settings. The role menu itself is
// app-role-menu.js.

export default {

// ── Role Management ───────────────────────────────────
// ═══════════════════════════════════════════════════════

// Every role-editor emit that expects an ack goes through this wrapper. A
// server that predates an event never sends the ack, so the plain callback
// form waits forever and the UI does nothing: no toast, no error, nothing.
// That is exactly what happens on partially-updated self-hosts (new public/
// files served by an old server.js asked for an event it doesn't know yet).
// Surface it as an actionable error instead.
_roleEmit(event, payload, cb) {
  this.socket.timeout(10000).emit(event, payload, (err, res) => {
    if (err) { this._showToast(t('toasts.role_server_no_response'), 'error'); return; }
    if (typeof cb === 'function') cb(res);
  });
},

// The same as a promise, for a caller that waits for the answer either way.
_roleAsk(event, payload = {}) {
  return new Promise((done) => {
    this.socket.timeout(10000).emit(event, payload, (err, res) => done(err ? { error: t('toasts.role_server_no_response') } : res || {}));
  });
},

_initRoleManagement() {
  this._allRoles = [];
  document.getElementById('post-role-menu-btn')?.addEventListener('click', () => this._openRoleMenuBuilder());

  // Listen for role updates
  this.socket.on('roles-updated', () => this._loadRoles());

  // Reset roles to default
  document.getElementById('reset-roles-btn')?.addEventListener('click', async () => {
    if (!await this._confirm(t('settings.admin.roles_reset_confirm'))) return;
    this._roleEmit('reset-roles-to-default', {}, (res) => {
      if (res.error) { this._showToast(res.error, 'error'); return; }
      this._showToast(t('settings.admin.roles_reset_success'), 'success');
      this._loadRoles();
    });
  });

  // Donors "thank you" modal
  this._initDonorsModal();
},

_loadRoles(cb) {
  this._roleEmit('get-roles', {}, (res) => {
    if (res.error) return;
    this._allRoles = res.roles || [];
    this._renderRolesPreview();
    if (typeof cb === 'function') cb();
  });
},

_renderRolesPreview() {
  const reset = document.getElementById('reset-roles-btn');
  if (reset) reset.style.display = this.user?.isOwner ? '' : 'none';
  const container = document.getElementById('roles-list-preview');
  if (!container) return;
  if (this._allRoles.length === 0) {
    container.innerHTML = `<p class="muted-text">${t('settings.admin.roles_no_custom')}</p>`;
    return;
  }
  container.innerHTML = this._allRoles.map(r =>
    `<div class="role-preview-item">
      <span class="role-color-dot" style="background:${this._roleFill(r, '#aaa')}"></span>
      <span>${this._escapeHtml(r.name)}${r.auto_assign ? ` <span title="${t('settings.admin.role_form.auto_assign')}" style="font-size:0.625rem;opacity:0.6">⚡</span>` : ''}</span>
    </div>`
  ).join('');
},

};
