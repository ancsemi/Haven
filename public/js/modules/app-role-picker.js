// A searchable list next to the button that opened it, and the one made with
// it for a person's roles: tick to give, untick to take, each at once.
export default {

// `rows(query)` gives the list's HTML. The returned box has _close() and
// _draw(); clicks and changes in it are the caller's to handle.
_openSearchList({ anchor = null, title, placeholder, rows, empty, footer = '' }) {
  const open = document.getElementById('rm-picker');
  open?._close();
  const box = document.createElement('div'), before = document.activeElement, esc = (s) => this._escapeHtml(s);
  box.id = 'rm-picker';
  box.setAttribute('role', 'dialog');
  box.innerHTML = `<div class="rm-picker-title">${title}</div>
    <input type="search" class="settings-text-input" placeholder="${esc(placeholder)}" aria-label="${esc(placeholder)}">
    <div class="rm-picker-list"></div>${footer}`;
  document.body.appendChild(box);
  const list = box.querySelector('.rm-picker-list'), find = box.querySelector('input');
  box._draw = () => { list.innerHTML = rows(find.value.trim().toLowerCase()) || `<p class="rm-hint">${esc(empty)}</p>`; };
  box._draw();
  const w = box.offsetWidth, h = box.offsetHeight, a = anchor?.isConnected ? anchor.getBoundingClientRect() : null;
  const x = a ? a.left : (innerWidth - w) / 2, y = a ? (a.bottom + 6 + h > innerHeight - 8 ? a.top - h - 6 : a.bottom + 6) : (innerHeight - h) / 2;
  box.style.left = `${Math.max(8, Math.min(x, innerWidth - w - 8))}px`;
  box.style.top = `${Math.max(8, Math.min(y, innerHeight - h - 8))}px`;
  const outside = (e) => { if (!box.contains(e.target)) box._close(); };
  const key = (e) => {
    if (e.key !== 'Escape') return;
    e.preventDefault();
    e.stopImmediatePropagation();
    box._close();
    before?.focus?.();
  };
  box._close = () => {
    box.remove();
    document.removeEventListener('pointerdown', outside, true);
    window.removeEventListener('keydown', key, true);
  };
  document.addEventListener('pointerdown', outside, true);
  window.addEventListener('keydown', key, true);
  // The profile card closes on clicks outside it, and this sits outside it.
  box.addEventListener('click', (e) => e.stopPropagation());
  find.addEventListener('input', box._draw);
  find.focus();
  return box;
},

// The same rule as roleGrantRefusal on the server: a role below their own,
// carrying nothing they lack. Taking a role away only needs the first.
_canChangeRole(role, held) {
  if (this.user.isOwner) return true;
  return role.level < (this.user.effectiveLevel || 0) && (held || role.permissions.every(p => this._hasGlobalPerm(p)));
},

async _openRolePicker(userId, name, anchor = null) {
  const [all, who] = await Promise.all([this._roleAsk('get-roles'), this._roleAsk('get-user-roles', { userId })]);
  if (all.error || who.error) { this._showToast(all.error || who.error, 'error'); return; }
  if (!who.canEdit) { this._showToast(t('roles_window.person_locked'), 'error'); return; }
  const esc = (s) => this._escapeHtml(String(s)), held = new Set(who.roles.map(r => r.id));
  const box = this._openSearchList({
    anchor, title: t('roles_window.roles_for', { name: `<b>${esc(name)}</b>` }), placeholder: t('roles_window.search_roles'), empty: t('roles_window.no_role_matches'),
    footer: this._hasGlobalPerm('manage_roles') ? `<button type="button" class="rm-picker-all">⚙️ ${t('roles_window.edit_roles_themselves')}</button>` : '',
    rows: (q) => all.roles.filter(r => r.name.toLowerCase().includes(q)).map(r => {
      const can = this._canChangeRole(r, held.has(r.id));
      return `<label class="rm-pick-role${can ? '' : ' is-off'}" ${can ? '' : `title="${esc(t('roles_window.not_yours_to_give'))}"`}><span class="rm-dot" style="background:${this._roleFill(r, '#aaa')}"></span>
        <span class="rm-label">${esc(r.name)}</span>${can ? '' : '<span>🔒</span>'}<input type="checkbox" value="${r.id}" ${held.has(r.id) ? 'checked' : ''} ${can ? '' : 'disabled'}></label>`;
    }).join(''),
  });
  box.addEventListener('change', async (e) => {
    const tick = e.target.closest('input[type="checkbox"]');
    if (!tick) return;
    const role = all.roles.find(r => r.id === Number(tick.value)), on = tick.checked;
    tick.disabled = true;
    const res = await this._roleAsk(on ? 'assign-role' : 'revoke-role', { userId, roleId: role.id, channelId: null });
    if (res.error) this._showToast(res.error, 'error');
    else {
      if (on) held.add(role.id); else held.delete(role.id);
      this._changeProfileRole(userId, all.roles, role, on);
    }
    box._draw();
  });
  box.querySelector('.rm-picker-all')?.addEventListener('click', () => { box._close(); this._closeProfilePopup(); this._openRoleMenu(); });
},

// The button under the roles on someone's profile card, for the people the
// server lets change them.
async _addEditRoles(popup, profile) {
  if (!this._hasGlobalPerm('promote_user')) return;
  const who = await this._roleAsk('get-user-roles', { userId: profile.id });
  const box = popup.isConnected && popup.querySelector('.profile-popup-roles');
  if (!who.canEdit || !box || box.querySelector('.rm-edit-roles')) return;
  popup.querySelectorAll('.profile-roles-section').forEach(el => { el.hidden = false; });
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'rm-edit-roles';
  btn.setAttribute('aria-haspopup', 'dialog');
  btn.textContent = `+ ${t('roles_window.edit_roles')}`;
  btn.addEventListener('click', (e) => { e.stopPropagation(); this._openRolePicker(profile.id, this._getNickname(profile.id, profile.displayName), btn); });
  box.appendChild(btn);
  this._positionProfilePopup(popup);
},

_changeProfileRole(userId, roles, role, on) {
  const box = this._openProfileUserId === userId && document.querySelector('#profile-popup .profile-popup-roles');
  if (!box) return;
  const ids = new Set([...box.querySelectorAll('[data-role-id]')].map(el => Number(el.dataset.roleId)));
  if (!on) ids.delete(role.id);
  else if (role.show_on_profile !== 0 || this._hasPerm('manage_roles')) ids.add(role.id);
  box.querySelectorAll('[data-role-id]').forEach(el => el.remove());
  // Only the pills are redrawn, so the button keeps its place and focus.
  box.insertAdjacentHTML('afterbegin', roles.filter(r => ids.has(r.id)).map(r => this._profileRolePill({ ...r, hiddenOnProfile: r.show_on_profile === 0 })).join(''));
},

};
