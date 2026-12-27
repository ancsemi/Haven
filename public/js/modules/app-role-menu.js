// The role menu: roles in rank order and the exceptions for single members on
// the left, what the picked one can do on the right. Edits wait in a draft
// (role-draft.js) for Save. Everything hidden or locked here is only a
// courtesy: the server checks each request by itself (socketHandlers/roles.js,
// permExceptions.js). Dragging is in app-role-drag.js.
import { PERM_GROUPS, ROLE_TEMPLATES, lockOf, permName, permHint } from './perm-catalog.js?v=4.34.8006';
import { copy, fromPanel, newRole, merge, changes } from './role-draft.js?v=4.34.8001';

const SHOWN_MEMBERS = 100;
const freshView = () => ({ tab: 'perms', places: {}, find: {} });

export default {

_initRoleMenu() {
  const ov = document.getElementById('role-menu-overlay');
  document.getElementById('open-role-editor-btn')?.addEventListener('click', () => this._openRoleMenu());
  ov.addEventListener('click', (e) => {
    if (e.target === ov) { this._closeRoleMenu(); return; }
    const el = e.target.closest('[data-do]');
    if (el && !el.disabled) this._rmDo(el.dataset.do, el.dataset.v, el);
  });
  ov.addEventListener('input', (e) => this._rmInput(e.target));
  // Escape hides the menu first and then says so: with changes waiting it
  // comes back and asks.
  ov.addEventListener('modal-dismiss', () => {
    if (!this._rm || !changes(this._rm.saved, this._rm.state).length) return;
    ov.style.display = 'flex';
    this._closeRoleMenu();
  });
  const main = document.getElementById('rm-main');
  main.addEventListener('scroll', () => this._rmSpy(), { passive: true });
  for (const type of ['wheel', 'touchmove', 'pointerdown', 'keydown']) {
    main.addEventListener(type, (e) => { if (this._rm && !e.target.closest('.rm-jump')) this._rm.jump = null; }, { passive: true });
  }
  const side = document.getElementById('rm-side');
  this._rmDrag(side);
  side.addEventListener('contextmenu', (e) => {
    const row = e.target.closest('.rm-row[data-role]');
    if (!row) return;
    e.preventDefault();
    this._rmMenu(row, e);
  });
  // One change can arrive as several events, so wait for the last of them.
  this.socket.on('roles-updated', () => {
    clearTimeout(this._rmStale);
    this._rmStale = setTimeout(() => { if (ov.style.display !== 'none' && this._rm && !this._rm.saving && !document.body.classList.contains('rm-dragging')) this._rmRefresh(); }, 250);
  });
},

async _openRoleMenu() {
  this._rm = { people: new Map(), state: null, saved: null, pick: null, view: this._rm?.view || freshView(), jump: null, saving: false, nextId: -1 };
  if (!await this._rmRefresh()) return;
  document.getElementById('role-menu-overlay').style.display = 'flex';
  // Only now does anything have a place to measure.
  this._rmToPlace();
  this._rmSpy();
},

async _closeRoleMenu() {
  const rm = this._rm, ov = document.getElementById('role-menu-overlay');
  if (rm.asking || rm.saving) return;
  if (changes(rm.saved, rm.state).length) {
    rm.asking = true;
    const leave = await this._confirm(t('roles_window.discard_body'), { title: t('roles_window.discard_title'), danger: true, confirmLabel: t('roles_window.discard') });
    rm.asking = false;
    if (!leave) return;
  }
  ov.style.display = 'none';
},

// Loads what the server has now and carries unsaved edits over to it.
async _rmRefresh() {
  const rm = this._rm, res = await this._roleAsk('get-perm-panel');
  if (rm !== this._rm) return false;
  if (res.error) { this._showToast(res.error, 'error'); return false; }
  const now = fromPanel(res);
  rm.state = rm.saved ? merge(rm.saved, rm.state, now) : copy(now);
  rm.saved = now;
  rm.people = new Map(res.users.map(u => [u.id, u]));
  if (!this._rmRole() && !this._rmPerson()) rm.pick = `role:${(rm.state.roles[0] || rm.state.everyone).id}`;
  this._rmRender();
  return true;
},

// ── What this person may do ──
_rmRankOf(userId) {
  if (userId === this.user.id && this.user.viewAs) return this.user.effectiveLevel || 0;
  const person = this._rm.people.get(userId);
  if (person?.isAdmin) return Infinity;
  return Math.max(0, ...this._rm.saved.roles.filter(r => person?.roleIds.includes(r.id)).map(r => r.level));
},
_rmCanEditRole(role) { return this.user.isOwner || role.level < this._rmRankOf(this.user.id); },
_rmCanAdd() { return this.user.isOwner || this._rmRankOf(this.user.id) > 0; },
_rmOutranks(userId) { return this.user.isOwner || this._rmRankOf(userId) < this._rmRankOf(this.user.id); },
_rmCanOverride(userId) { return userId !== this.user.id && !this._rm.people.get(userId)?.isAdmin && this._rmOutranks(userId); },
_rmCanGive(role) {
  return !!(this.user.isOwner || (this._hasGlobalPerm('promote_user') && this._rmCanEditRole(role) && role.perms.every(p => this._hasGlobalPerm(p))));
},

_rmRole() { return [...this._rm.state.roles, this._rm.state.everyone].find(r => `role:${r.id}` === this._rm.pick); },
_rmPerson() { const id = /^user:(\d+)$/.exec(this._rm.pick || '')?.[1]; return id && this._rm.state.overrides[id] ? this._rm.people.get(Number(id)) : null; },
_rmRolesOf(userId) { return this._rm.state.roles.filter(r => r.members.includes(userId)); },
_rmName(userId) { const p = this._rm.people.get(userId); return p ? this._getNickname(p.id, p.displayName) : t('roles_window.unknown_person'); },
_rmRoleName(role) { return role.everyone ? t('roles_window.everyone') : role.name.trim() || t('roles_window.unnamed'); },
_rmLook(role) { return { color: role.color, color2: role.color2, color_shimmer: role.shimmer ? 1 : 0 }; },
_rmFace(person, big = false) {
  const cls = `rm-face${big ? ' rm-face-big' : ''}`;
  if (person.avatar) return `<img class="${cls}" src="${this._escapeHtml(person.avatar)}" alt="">`;
  return `<span class="${cls}" style="background:${this._getUserColor(person.username)}">${this._escapeHtml(this._getNickname(person.id, person.displayName).slice(0, 1).toUpperCase())}</span>`;
},

// ── Tab, scroll and search stay put from one role to the next, until the page
// reloads, so the same permission can be changed on many roles without finding
// it again ──
_rmShownTab() { return document.querySelector('#rm-main .rm-tabs .is-on')?.dataset.v || 'perms'; },
_rmKeepPlace() {
  const main = document.getElementById('rm-main'), top = main.scrollTop;
  if (!main.clientHeight) return;
  // Notes make rows taller on some roles, so remember the permission being
  // read and not only the distance.
  const edge = main.getBoundingClientRect().top, pinned = main.querySelector('.rm-pinned')?.getBoundingClientRect().bottom;
  const row = top ? [...main.querySelectorAll('[data-perm]')].find(el => el.getBoundingClientRect().top >= pinned) : null;
  this._rm.view.places[this._rmShownTab()] = { top, perm: row?.dataset.perm, y: row ? row.getBoundingClientRect().top - edge : 0 };
},
_rmToPlace() {
  const main = document.getElementById('rm-main'), place = this._rm.view.places[this._rmShownTab()];
  const row = place?.perm && main.querySelector(`[data-perm="${place.perm}"]`);
  main.scrollTop = row ? main.scrollTop + row.getBoundingClientRect().top - main.getBoundingClientRect().top - place.y : place?.top || 0;
},

// ── Section buttons: jump to a group, and follow the group being read ──
_rmJump(key) {
  const main = document.getElementById('rm-main'), to = main.querySelector(`[data-group="${key}"]`);
  // The clicked button stays lit until the person scrolls, even when the last
  // group is too short to reach the top.
  this._rm.jump = key;
  this._rmSpy();
  const top = main.scrollTop + to.getBoundingClientRect().top - main.getBoundingClientRect().top - main.querySelector('.rm-pinned').offsetHeight - 8;
  main.scrollTo({ top, behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
},
_rmSpy() {
  this._rmKeepPlace();
  const main = document.getElementById('rm-main'), nav = main.querySelector('.rm-jump');
  if (!nav) return;
  const groups = [...main.querySelectorAll('[data-group]')], line = main.getBoundingClientRect().top + main.querySelector('.rm-pinned').offsetHeight + 32;
  const atEnd = main.scrollTop > 0 && main.scrollTop + main.clientHeight >= main.scrollHeight - 2;
  const read = atEnd ? groups[groups.length - 1] : groups.filter(g => g.getBoundingClientRect().top <= line).pop() || groups[0];
  const on = groups.some(g => g.dataset.group === this._rm.jump) ? this._rm.jump : read.dataset.group;
  for (const b of nav.children) {
    const is = b.dataset.v === on;
    b.classList.toggle('is-on', is);
    if (is) { b.setAttribute('aria-current', 'true'); nav.scrollLeft = b.offsetLeft - (nav.clientWidth - b.offsetWidth) / 2; }
    else b.removeAttribute('aria-current');
  }
},

// ── Actions ──
_rmDo(what, v, el) {
  const rm = this._rm, st = rm.state, role = this._rmRole(), person = this._rmPerson();
  if (rm.saving) return;
  if (what === 'close') { this._closeRoleMenu(); return; }
  if (what === 'jump') { this._rmJump(v); return; }
  if (what === 'view-as') { this._rmViewAs(Number(v)); return; }
  if (what === 'save') { this._rmSave(); return; }
  if (what === 'icon') { this._rmPickIcon(role); return; }
  if (what === 'add-override') { this._rmChoosePerson(el, id => this._rmCanOverride(id) && !st.overrides[id], id => { st.overrides[id] = {}; this._rmPick(`user:${id}`); }); return; }
  if (what === 'add-member') { this._rmChoosePerson(el, id => this._rmOutranks(id) && !role.members.includes(id), id => { role.members.push(id); }); return; }
  if (what === 'pick') this._rmPick(v);
  if (what === 'tab') { rm.view.tab = v; rm.moved = true; }
  if (what === 'perm') role.perms = role.perms.includes(v) ? role.perms.filter(p => p !== v) : [...role.perms, v];
  if (what === 'flag') { role[v] = !role[v]; }
  if (what === 'gradient') { role.color2 = role.color2 ? null : '#ffd166'; if (!role.color2) role.shimmer = false; }
  if (what === 'drop-icon') role.icon = null;
  if (what === 'auto') st.auto = st.auto === role.id ? null : role.id;
  if (what === 'set') {
    const [perm, value] = v.split(':'), set = st.overrides[person.id];
    if (value === 'neutral') delete set[perm]; else set[perm] = value === 'allow';
  }
  if (what === 'add-role') this._rmAdd({ name: t('roles_window.new_role'), color: '#8b6ff0' });
  if (what === 'add-group') this._rmAdd({ name: t('roles_window.new_group'), color: '#95a5a6', group: true });
  if (what === 'copy-role') {
    const from = st.roles.find(r => String(r.id) === v), { id, ...rest } = from;
    // Only what they could give themselves, and never the people who hold it.
    this._rmAdd({ ...rest, level: 0, members: [], perms: from.perms.filter(p => this._hasGlobalPerm(p)),
      maxUploadMb: this.user.isAdmin ? from.maxUploadMb : null, name: t('settings.admin.roles_copy_name', { name: from.name }).slice(0, 30) }, from);
  }
  if (what === 'delete-role') {
    const gone = st.roles.find(r => String(r.id) === v);
    st.roles = st.roles.filter(r => r !== gone);
    if (st.auto === gone.id) st.auto = null;
    if (!this._rmRole() && !this._rmPerson()) this._rmPick(`role:${(st.roles[0] || st.everyone).id}`);
  }
  if (what === 'delete-override') {
    // Only what they could set themselves goes, as on the server.
    for (const perm of Object.keys(st.overrides[person.id])) if (this._hasGlobalPerm(perm)) delete st.overrides[person.id][perm];
    if (!Object.keys(st.overrides[person.id]).length) { delete st.overrides[person.id]; this._rmPick(`role:${(st.roles[0] || st.everyone).id}`); }
  }
  if (what === 'drop-member') role.members = role.members.filter(id => String(id) !== v);
  if (what === 'discard') {
    rm.state = copy(rm.saved);
    if (!this._rmRole() && !this._rmPerson()) this._rmPick(`role:${(rm.state.roles[0] || rm.state.everyone).id}`);
  }
  this._rmRender();
},

// 0 is Everyone. Changes that wait to be saved are asked about first.
async _rmViewAs(id) {
  await this._closeRoleMenu();
  if (document.getElementById('role-menu-overlay').style.display === 'none') this._viewAs(id ? [id] : []);
},

_rmPick(pick) {
  Object.assign(this._rm, { pick, jump: null, moved: true });
},

// A new role goes to the bottom, above only the role everyone gets, or right
// below the one it copies.
_rmAdd(fields, after = null) {
  const st = this._rm.state, role = newRole(this._rm.nextId--, fields);
  const ranks = st.roles.filter(r => !r.group).length, auto = st.roles.findIndex(r => r.id === st.auto && !r.group);
  const at = role.group ? st.roles.length : after && !after.group ? st.roles.indexOf(after) + 1 : auto >= 0 ? auto : ranks;
  st.roles.splice(at, 0, role);
  this._rmPick(`role:${role.id}`);
  // A new one starts at the top, where its name is.
  this._rm.view = freshView();
},

_rmInput(el) {
  const role = this._rmRole();
  if (el.id === 'rm-find') { this._rm.view.find[this._rmShownTab()] = el.value; this._rmRenderMain(); return; }
  if (!role) return;
  if (el.id === 'rm-name') role.name = el.value.slice(0, 30);
  else if (el.id === 'rm-color') role.color = el.value;
  else if (el.id === 'rm-color2') role.color2 = el.value;
  else if (el.id === 'rm-upload') { const mb = parseInt(el.value, 10); role.maxUploadMb = mb >= 1 && mb <= 102400 ? mb : null; }
  else if (el.id === 'rm-template') {
    const from = ROLE_TEMPLATES.find(x => x.key === el.value);
    if (!from) return;
    Object.assign(role, { name: t(`settings.admin.role_templates.${from.key}`), color: from.color, perms: from.perms.filter(p => this._hasGlobalPerm(p)),
      maxUploadMb: this.user.isAdmin && from.maxUploadMb || null });
    this._rmRender();
    return;
  } else return;
  const sample = document.getElementById('rm-sample');
  if (sample) this._applyRoleName(sample, this._rmLook(role), this._rmRoleName(role));
  this._rmRenderSide();
  this._rmRenderSave();
},

_rmChoosePerson(anchor, allowed, onPick) {
  const people = [...this._rm.people.values()].filter(p => allowed(p.id));
  const list = this._openSearchList({
    anchor, title: this._escapeHtml(t('roles_window.choose_member')), placeholder: t('modals.role_management.search_members'),
    rows: (q) => {
      const found = people.filter(p => this._rmMatches(p, q));
      return found.slice(0, SHOWN_MEMBERS).map(p => `<button type="button" class="rm-pick-role" data-id="${p.id}">${this._rmFace(p)}<span class="rm-label">${this._escapeHtml(this._rmName(p.id))}</span></button>`).join('')
        + this._rmMoreHtml(found.length);
    },
    empty: t('settings.admin.roles_no_members_found'),
  });
  list.addEventListener('click', (e) => {
    const row = e.target.closest('[data-id]');
    if (!row) return;
    list._close();
    onPick(Number(row.dataset.id));
    this._rmRender();
  });
},
_rmMatches(person, q) {
  return !q || [person.username, person.displayName, this._rmName(person.id)].some(n => String(n || '').toLowerCase().includes(q));
},
_rmMoreHtml(count) {
  return count > SHOWN_MEMBERS ? `<p class="rm-hint">${this._escapeHtml(t('roles_window.more_members', { count: count - SHOWN_MEMBERS }))}</p>` : '';
},

// Any picture, drawn down to the 16 by 16 the icon is shown at.
_rmPickIcon(role) {
  const input = document.createElement('input');
  input.type = 'file';
  input.accept = 'image/png,image/jpeg,image/gif,image/webp';
  input.addEventListener('change', async () => {
    let file = input.files[0];
    if (!file) return;
    if (file.size > 512 * 1024) { this._showToast(t('settings.admin.role_form.icon_too_large'), 'error'); return; }
    try {
      const picture = await createImageBitmap(file), canvas = document.createElement('canvas');
      if (picture.width !== 16 || picture.height !== 16) {
        canvas.width = canvas.height = 16;
        canvas.getContext('2d').drawImage(picture, 0, 0, 16, 16);
        file = await new Promise(done => canvas.toBlob(done, 'image/png'));
      }
      picture.close();
    } catch { /* The server says whether it takes the file as it is. */ }
    const form = new FormData();
    form.append('icon', file, 'role-icon.png');
    try {
      const data = await (await fetch('/api/upload-role-icon', { method: 'POST', headers: { Authorization: `Bearer ${this.token}` }, body: form })).json();
      if (data.error) { this._showToast(data.error, 'error'); return; }
      role.icon = data.path;
      this._rmRender();
    } catch { this._showToast(t('settings.admin.upload_failed'), 'error'); }
  });
  input.click();
},

// ── Right-click menu: only what they may do with this role. Also opens with
// the keyboard's menu key ──
_rmMenu(row, e) {
  document.getElementById('rm-ctx')?._close();
  const role = [...this._rm.state.roles, this._rm.state.everyone].find(r => String(r.id) === row.dataset.role), before = document.activeElement;
  // A role that was only just added isn't on the server yet.
  const view = role && role.id >= 0 && this._hasGlobalPerm('view_as_role') && (role.everyone || this._rmCanEditRole(role));
  const edit = role && !role.everyone && this._rmCanEditRole(role);
  if (!view && !edit) return;
  const menu = document.createElement('div');
  menu.id = 'rm-ctx';
  menu.className = 'channel-ctx-menu';
  menu.setAttribute('role', 'menu');
  menu.innerHTML = `${view ? `<button type="button" role="menuitem" class="channel-ctx-item" data-do="view-as" data-v="${role.id}">👁️ ${t('view_as.title')}</button>` : ''}
    ${edit ? `<button type="button" role="menuitem" class="channel-ctx-item" data-do="copy-role" data-v="${role.id}">📋 ${t('settings.admin.role_form.duplicate')}</button>
    <hr class="channel-ctx-sep"><button type="button" role="menuitem" class="channel-ctx-item danger" data-do="delete-role" data-v="${role.id}">🗑️ ${t(role.group ? 'roles_window.delete_group' : 'roles_window.delete_role')}</button>` : ''}`;
  document.getElementById('role-menu-overlay').appendChild(menu);
  row.classList.add('is-menu');
  const b = row.getBoundingClientRect(), x = e.clientX || b.left + 24, y = e.clientY || b.bottom;
  menu.style.left = `${Math.max(8, Math.min(x, innerWidth - menu.offsetWidth - 8))}px`;
  menu.style.top = `${Math.max(8, Math.min(y, innerHeight - menu.offsetHeight - 8))}px`;
  const items = [...menu.querySelectorAll('button')];
  const outside = (ev) => { if (!menu.contains(ev.target)) menu._close(); };
  const key = (ev) => {
    const step = { ArrowDown: 1, ArrowUp: -1 }[ev.key];
    if (ev.key !== 'Escape' && !step) return;
    ev.preventDefault();
    ev.stopImmediatePropagation();
    if (step) items[(items.indexOf(document.activeElement) + step + items.length) % items.length].focus();
    else { menu._close(); before?.focus?.(); }
  };
  menu._close = () => {
    menu.remove();
    row.classList.remove('is-menu');
    document.removeEventListener('pointerdown', outside, true);
    window.removeEventListener('keydown', key, true);
    window.removeEventListener('resize', menu._close);
  };
  document.addEventListener('pointerdown', outside, true);
  window.addEventListener('keydown', key, true);
  window.addEventListener('resize', menu._close);
  menu.addEventListener('click', () => menu._close());
  items[0].focus();
},

// ── Drawing ──
_rmRender() { this._rmRenderSide(); this._rmRenderMain(); this._rmRenderSave(); },

_rmRenderSide() {
  const rm = this._rm, esc = (s) => this._escapeHtml(String(s)), side = document.getElementById('rm-side'), top = side.scrollTop;
  const row = (r) => {
    const can = this._rmCanEditRole(r), drag = can && !r.group && !r.everyone;
    const mark = drag ? `<button type="button" class="rm-grip" aria-label="${esc(t('roles_window.move_role', { name: this._rmRoleName(r) }))}">⠿</button>`
      : `<span class="rm-grip is-off"${can ? '' : ` title="${esc(t('roles_window.above_you'))}"`}>${can ? '' : '🔒'}</span>`;
    return `<div class="rm-row${rm.pick === `role:${r.id}` ? ' is-on' : ''}" data-role="${r.id}"${drag ? ' data-drag' : ''}>${mark}
      <button type="button" class="rm-pick" data-do="pick" data-v="role:${r.id}"><span class="rm-dot" style="background:${this._roleFill(this._rmLook(r), '#aaa')}"></span>
      <span class="rm-label">${esc(this._rmRoleName(r))}</span>${rm.state.auto === r.id ? `<span title="${esc(t('settings.admin.role_form.auto_assign'))}">⚡</span>` : ''}<span class="rm-count">${r.everyone ? '' : r.members.length}</span></button></div>`;
  };
  const people = Object.keys(rm.state.overrides).map(id => rm.people.get(Number(id))).filter(Boolean).sort((a, b) => this._rmName(a.id).localeCompare(this._rmName(b.id)));
  const overs = people.map(p => `<div class="rm-row${rm.pick === `user:${p.id}` ? ' is-on' : ''}">
      <span class="rm-grip is-off">${this._rmCanOverride(p.id) ? '' : '🔒'}</span>
      <button type="button" class="rm-pick" data-do="pick" data-v="user:${p.id}">${this._rmFace(p)}
      <span class="rm-label">${esc(this._rmName(p.id))}</span><span class="rm-count">${Object.keys(rm.state.overrides[p.id]).length}</span></button></div>`).join('');
  const groups = rm.state.roles.filter(r => r.group), add = this._rmCanAdd();
  const plus = (what, key) => add ? `<button type="button" class="rm-icon" data-do="${what}" aria-label="${esc(t(key))}" title="${esc(t(key))}">+</button>` : '';
  side.innerHTML = `
    <div class="rm-head"><span>${t('roles_window.title')}</span>${plus('add-role', 'roles_window.add_role')}</div>
    <p class="rm-hint">${t('roles_window.order_hint')}</p>
    <div>${rm.state.roles.filter(r => !r.group).map(row).join('')}</div>
    <div>${row(rm.state.everyone)}</div>
    ${groups.length || add ? `<div class="rm-head rm-head-2"><span>${t('roles_window.groups')}</span>${plus('add-group', 'roles_window.add_group')}</div>
    <p class="rm-hint">${t('roles_window.groups_hint')}</p><div>${groups.map(row).join('')}</div>` : ''}
    <div class="rm-head rm-head-2"><span>${t('roles_window.overrides')}</span></div>
    <p class="rm-hint">${t('roles_window.overrides_hint')}</p>
    <div>${overs}</div>
    ${add ? `<button type="button" class="rm-add" data-do="add-override">+ ${t('roles_window.add_member')}</button>` : ''}`;
  side.scrollTop = top;
},

_rmRenderMain() {
  const main = document.getElementById('rm-main'), top = main.scrollTop;
  const a = document.activeElement, key = main.contains(a) ? (a.id ? `#${a.id}` : a.dataset.do && `[data-do="${a.dataset.do}"][data-v="${a.dataset.v || ''}"]`) : null;
  const caret = ['rm-find', 'rm-name'].includes(a?.id) ? a.selectionStart : null;
  main.innerHTML = this._rmRole() ? this._rmRoleHtml() : this._rmPerson() ? this._rmOverrideHtml() : '';
  main.scrollTop = top;
  if (this._rm.moved) { this._rm.moved = false; this._rmToPlace(); }
  const sample = document.getElementById('rm-sample');
  if (sample) this._applyRoleName(sample, this._rmLook(this._rmRole()), this._rmRoleName(this._rmRole()));
  this._rmSpy();
  const back = key && main.querySelector(key);
  if (back) { back.focus({ preventScroll: true }); if (caret !== null) back.setSelectionRange(caret, caret); }
},

_rmFindHtml(tab, label) {
  return `<input type="search" id="rm-find" class="settings-text-input rm-find" placeholder="${this._escapeHtml(label)}" aria-label="${this._escapeHtml(label)}" value="${this._escapeHtml(this._rm.view.find[tab] || '')}">`;
},

_rmPermList(row) {
  const esc = (s) => this._escapeHtml(String(s)), q = (this._rm.view.find.perms || '').trim().toLowerCase(), shown = [];
  const html = PERM_GROUPS.map(({ key, perms }) => {
    const rows = perms.filter(p => !q || `${permName(p)} ${permHint(p)}`.toLowerCase().includes(q)).map(p => {
      const { control, note, off } = row(p);
      return `<div class="rm-perm${off ? ' is-off' : ''}" data-perm="${p}"><div class="rm-perm-text"><b>${esc(permName(p))}</b><span>${esc(permHint(p))}</span>${note ? `<em>${esc(note)}</em>` : ''}</div>${control}</div>`;
    }).join('');
    if (rows) shown.push(key);
    return rows && `<h4 class="rm-group" data-group="${key}">${t(`roles_window.sections.${key}`)}</h4>${rows}`;
  }).join('');
  const jump = shown.map(key => `<button type="button" data-do="jump" data-v="${key}">${t(`roles_window.sections.${key}`)}</button>`).join('');
  return `<div class="rm-pinned">${this._rmFindHtml('perms', t('roles_window.search_permissions'))}${jump && `<nav class="rm-jump" aria-label="${esc(t('roles_window.sections_label'))}">${jump}</nav>`}</div>${html || `<p class="rm-hint">${t('roles_window.no_permission')}</p>`}`;
},

// Why a permission is on or off whatever is picked for it.
_rmLockText(lock) { return t(`roles_window.locked_${lock.on ? 'on' : 'off'}`, { permission: permName(lock.by) }); },

_rmSwitch(what, value, on, label, disabled) {
  return `<button type="button" role="switch" class="rm-switch" aria-checked="${!!on}" aria-label="${this._escapeHtml(label)}" data-do="${what}" data-v="${value}"${disabled ? ' disabled' : ''}></button>`;
},

_rmRoleHtml() {
  const rm = this._rm, r = this._rmRole(), esc = (s) => this._escapeHtml(String(s)), can = this._rmCanEditRole(r), dis = can ? '' : 'disabled';
  const admin = r.perms.includes('administrator'), auto = rm.state.auto === r.id;
  let html = r.everyone ? `<div class="rm-title"><div class="rm-who"><b>${esc(this._rmRoleName(r))}</b><span>${t('roles_window.everyone_hint')}</span></div></div>` : `<div class="rm-title">
      <input type="color" id="rm-color" value="${this._safeColor(r.color, '#aaaaaa')}" aria-label="${esc(t('settings.admin.role_form.color'))}" ${dis}>
      <input type="text" id="rm-name" class="settings-text-input" value="${esc(r.name)}" maxlength="30" aria-label="${esc(t('settings.admin.role_form.name'))}" ${dis}>
      ${r.id < 0 && !r.group ? `<select id="rm-template" class="rm-select" aria-label="${esc(t('roles_window.start_from'))}"><option value="">${t('roles_window.start_from')}</option>${ROLE_TEMPLATES.map(x => `<option value="${x.key}">${esc(t(`settings.admin.role_templates.${x.key}`))}</option>`).join('')}</select>` : ''}
    </div>`;
  if (can && !r.everyone) {
    const why = admin ? t('roles_window.auto_not_administrator') : '';
    html += `<div class="rm-role-bar"><label title="${esc(why)}"><input type="checkbox" data-do="auto" data-v="" ${auto ? 'checked' : ''} ${admin && !auto ? 'disabled' : ''}> ${t('roles_window.auto')}</label>
      <button type="button" class="btn-sm btn-danger-fill" data-do="delete-role" data-v="${r.id}">${t(r.group ? 'roles_window.delete_group' : 'roles_window.delete_role')}</button></div>`;
  } else if (!can) html += `<p class="rm-note">🔒 ${t('roles_window.role_locked')}</p>`;
  const tabs = [...(r.group ? [] : [['perms', t('settings.admin.role_form.permissions')]]), ['members', `${t('settings.admin.role_form.members')} (${r.members.length})`], ['options', t('roles_window.options')]];
  const tab = tabs.some(([key]) => key === rm.view.tab) ? rm.view.tab : tabs[0][0];
  if (!r.everyone) html += `<div class="rm-tabs">${tabs.map(([key, label]) => `<button type="button" class="${tab === key ? 'is-on' : ''}" aria-pressed="${tab === key}" data-do="tab" data-v="${key}">${esc(label)}</button>`).join('')}</div>`;
  if (tab === 'members' && !r.everyone) return html + this._rmMembersHtml(r, can);
  if (tab === 'options' && !r.everyone) return html + this._rmOptionsHtml(r, can);
  return html + this._rmPermList((perm) => {
    const top = perm === 'administrator', under = admin && !top, hold = this._hasGlobalPerm(perm);
    // What Everyone has comes to this role's people too.
    const lock = under ? null : lockOf(perm, p => r.perms.includes(p) || (p !== 'administrator' && rm.state.everyone.perms.includes(p)));
    const never = top && !admin && (auto || r.everyone), off = under || !can || !hold || never || !!lock;
    const note = under ? t('roles_window.in_administrator') : lock ? this._rmLockText(lock) : can && !hold ? `🔒 ${t('roles_window.not_yours')}`
      : can && never ? t(`roles_window.administrator_not_${r.everyone ? 'everyone' : 'auto'}`) : '';
    return { off, note, control: this._rmSwitch('perm', perm, under || (lock ? lock.on : r.perms.includes(perm)), permName(perm), off) };
  });
},

_rmMembersHtml(r, can) {
  const esc = (s) => this._escapeHtml(String(s)), q = (this._rm.view.find.members || '').trim().toLowerCase();
  const remove = can && (this.user.isOwner || this._hasGlobalPerm('promote_user'));
  const people = r.members.map(id => this._rm.people.get(id)).filter(Boolean), found = people.filter(p => this._rmMatches(p, q));
  const rows = found.slice(0, SHOWN_MEMBERS).map(p => `<div class="rm-perm">${this._rmFace(p)}<div class="rm-perm-text"><b>${esc(this._rmName(p.id))}</b></div>
      ${remove && this._rmOutranks(p.id) ? `<button type="button" class="btn-sm" data-do="drop-member" data-v="${p.id}">${t('settings.admin.roles_remove')}</button>` : `<span title="${esc(t('roles_window.above_you'))}">🔒</span>`}</div>`).join('');
  return `<div class="rm-pinned">${this._rmFindHtml('members', t('modals.role_management.search_members'))}
      ${this._rmCanGive(r) ? `<button type="button" class="rm-add" data-do="add-member" data-v="">+ ${t('roles_window.add_member')}</button>` : ''}</div>
    ${rows || `<p class="rm-hint">${t(people.length ? 'settings.admin.roles_no_members_found' : 'roles_window.no_members')}</p>`}${this._rmMoreHtml(found.length)}`;
},

_rmOptionsHtml(r, can) {
  const esc = (s) => this._escapeHtml(String(s)), dis = can ? '' : 'disabled', f = (key) => t(`settings.admin.role_form.${key}`);
  const row = (label, hint, control) => `<div class="rm-perm"><div class="rm-perm-text"><b>${esc(label)}</b><span>${esc(hint)}</span></div>${control}</div>`;
  const flag = (key, label) => row(f(label), f(`${label}_hint`), this._rmSwitch('flag', key, r[key], f(label), !can));
  const mb = parseInt(this.serverSettings?.max_upload_mb, 10) || 25;
  return `<div class="rm-perm"><div class="rm-perm-text"><b>${f('style_preview')}</b></div><b id="rm-sample"></b></div>
    ${row(f('gradient'), t('roles_window.gradient_hint'), `${r.color2 ? `<input type="color" id="rm-color2" value="${this._safeColor(r.color2, '#ffd166')}" aria-label="${esc(f('gradient_end'))}" ${dis}>` : ''}${this._rmSwitch('gradient', '', r.color2, f('gradient'), !can)}`)}
    ${r.color2 ? row(f('shimmer'), t('roles_window.shimmer_hint'), this._rmSwitch('flag', 'shimmer', r.shimmer, f('shimmer'), !can)) : ''}
    ${flag('transparent', 'transparent')}
    ${row(f('icon'), f('icon_hint'), `${r.icon ? `<img class="role-icon-preview" src="${esc(r.icon)}" alt="">` : ''}
      <button type="button" class="btn-sm" data-do="icon" data-v="" ${dis}>${t('settings.admin.upload_btn')}</button>${r.icon ? `<button type="button" class="btn-sm" data-do="drop-icon" data-v="" ${dis}>${t('settings.admin.remove_btn')}</button>` : ''}`)}
    ${flag('mentionable', 'mentionable')}
    ${flag('showOnProfile', 'show_on_profile')}
    ${row(f('upload_cap'), f('upload_cap_hint'), `<input type="number" id="rm-upload" class="settings-number-input" min="1" max="102400" value="${r.maxUploadMb || ''}" placeholder="${mb}" aria-label="${esc(f('upload_cap'))}" ${can && this.user.isAdmin ? '' : 'disabled'}>`)}`;
},

_rmOverrideHtml() {
  const p = this._rmPerson(), set = this._rm.state.overrides[p.id], esc = (s) => this._escapeHtml(String(s)), can = this._rmCanOverride(p.id);
  const roles = this._rmRolesOf(p.id), head = roles.find(r => r.perms.includes('administrator')), own = set.administrator === true;
  const noAdmin = p.isBot || p.isGuest;
  return `<div class="rm-title">${this._rmFace(p, true)}
      <div class="rm-who"><b>${esc(this._rmName(p.id))}</b><span>${roles.map(r => `<i style="border-color:${this._safeColor(r.color, 'var(--border-light)')}">${esc(this._rmRoleName(r))}</i>`).join('') || t('roles_window.no_roles')}</span></div>
      ${can ? `<button type="button" class="btn-sm" data-do="delete-override">${t('roles_window.remove_override')}</button>` : ''}</div>
    <p class="${can ? 'rm-hint' : 'rm-note'}">${can ? t('roles_window.override_hint') : `🔒 ${t(p.id === this.user.id ? 'roles_window.override_self' : 'roles_window.person_locked')}`}</p>
    ${this._rmPermList((perm) => {
      const top = perm === 'administrator', hold = this._hasGlobalPerm(perm);
      const forced = !top && !noAdmin && (own || (head && set.administrator !== false));
      const sources = [...roles, ...(p.isGuest ? [] : [this._rm.state.everyone])], from = sources.find(r => r.perms.includes(perm));
      const lock = forced || top ? null : lockOf(perm, x => x !== 'administrator' && (set[x] ?? sources.some(r => r.perms.includes(x))));
      const off = !can || !hold || forced || (top && noAdmin) || !!lock;
      const mine = lock ? (lock.on ? 'allow' : 'deny') : set[perm] === undefined ? 'neutral' : set[perm] ? 'allow' : 'deny';
      const btn = (value, sign, label) => `<button type="button" class="rm-${value}${mine === value ? ' is-on' : ''}" aria-pressed="${mine === value}" aria-label="${esc(label)}" title="${esc(label)}" data-do="set" data-v="${perm}:${value}" ${off ? 'disabled' : ''}>${sign}</button>`;
      let note = top && noAdmin ? t('roles_window.administrator_not_bot')
        : forced ? (own ? t('roles_window.yes_own_administrator') : t('roles_window.yes_administrator', { role: this._rmRoleName(head) }))
          : lock ? this._rmLockText(lock) : mine === 'allow' ? t('roles_window.allowed_person') : mine === 'deny' ? t('roles_window.denied_person')
            : from ? t('roles_window.yes_from', { role: this._rmRoleName(from) }) : t('roles_window.no_role_has_it');
      if (can && !hold) note += ` 🔒 ${t('roles_window.not_yours')}`;
      return { note, off, control: `<div class="rm-tri" role="group" aria-label="${esc(permName(perm))}">${btn('deny', '✕', t('roles_window.deny'))}${btn('neutral', '/', t('roles_window.neutral'))}${btn('allow', '✓', t('roles_window.allow'))}</div>` };
    })}`;
},

// ── Saving ──
_rmChangeText(c) {
  const w = (key, values) => t(`roles_window.changes.${key}`, values), role = c.role && this._rmRoleName(c.role);
  if (c.type === 'add') return w('added', { role });
  if (c.type === 'delete') return w('deleted', { role });
  if (c.type === 'order') return w('order', { roles: this._rm.state.roles.filter(r => !r.group).map(r => this._rmRoleName(r)).join(', ') });
  if (c.type === 'auto') return role ? w('auto', { role }) : w('auto_none');
  if (c.type === 'member') return w(c.on ? 'member_gets' : 'member_loses', { role, name: this._rmName(c.user) });
  if (c.type === 'perm') return w(c.on ? 'perm_on' : 'perm_off', { role, permission: permName(c.perm) });
  if (c.type === 'override') return w(c.allowed === null ? 'follows' : c.allowed ? 'allowed' : 'denied', { name: this._rmName(c.user), permission: permName(c.perm) });
  return c.field === 'name' ? w('renamed', { from: c.from, role }) : w(['color', 'color2', 'shimmer'].includes(c.field) ? 'color' : 'options', { role });
},

_rmRenderSave() {
  const box = document.getElementById('rm-save'), rm = this._rm, open = box.querySelector('details')?.open;
  const list = [...new Set(changes(rm.saved, rm.state).map(c => this._rmChangeText(c)))];
  box.hidden = !list.length;
  box.innerHTML = list.length ? `<details ${open ? 'open' : ''}><summary>${t(list.length === 1 ? 'roles_window.unsaved_one' : 'roles_window.unsaved', { count: list.length })}</summary><ul>${list.map(c => `<li>${this._escapeHtml(c)}</li>`).join('')}</ul></details>
    <button type="button" class="btn-sm" data-do="discard" ${rm.saving ? 'disabled' : ''}>${t('roles_window.discard')}</button><button type="button" class="btn-sm btn-accent" data-do="save" ${rm.saving ? 'disabled' : ''}>${t(rm.saving ? 'settings.admin.roles_saving' : 'roles_window.save')}</button>` : '';
},

// One request per change, so the server judges each by itself. The first
// refusal stops the rest, and what was not saved stays in the draft.
async _rmSave() {
  const rm = this._rm;
  if (rm.state.roles.some(r => !r.name.trim())) { this._showToast(t('roles_window.name_needed'), 'error'); return; }
  rm.saving = true;
  document.getElementById('role-menu-overlay').classList.add('is-saving');
  this._rmRenderSave();
  const ask = async (event, payload) => {
    const res = await this._roleAsk(event, payload);
    if (res.error) throw new Error(res.error);
    return res;
  };
  let failed = null;
  try {
    if (!await this._rmRefresh()) throw new Error(t('toasts.role_server_no_response'));
    await this._rmSend(ask);
  } catch (err) { failed = err.message; }
  await this._rmRefresh();
  rm.saving = false;
  document.getElementById('role-menu-overlay').classList.remove('is-saving');
  this._rmRender();
  this._loadRoles();
  this._showToast(failed || t('roles_window.saved'), failed ? 'error' : 'success');
},

async _rmSend(ask) {
  const rm = this._rm, st = rm.state;
  const look = (r) => ({ name: r.name.trim(), color: r.color, color2: r.color2, shimmer: r.shimmer, transparent: r.transparent, mentionable: r.mentionable,
    showOnProfile: r.showOnProfile, icon: r.icon, ...(this.user.isAdmin ? { maxUploadMb: r.maxUploadMb } : {}) });
  const fresh = st.roles.filter(r => r.id < 0);
  for (const role of fresh) {
    const auto = st.auto === role.id, was = role.id;
    const { roleId } = await ask('create-role', { ...look(role), permissions: role.perms, autoAssign: auto, ...(role.group ? { level: 0 } : {}) });
    // From here on it is a role like the others, still without its members.
    const made = copy({ ...role, id: roleId, members: [], mentionable: true, showOnProfile: true });
    role.id = roleId;
    if (rm.pick === `role:${was}`) rm.pick = `role:${roleId}`;
    const ranks = rm.saved.roles.filter(r => !r.group).length;
    rm.saved.roles.splice(role.group ? rm.saved.roles.length : ranks, 0, made);
    if (auto) st.auto = rm.saved.auto = roleId;
  }
  const todo = changes(rm.saved, st), edits = new Map();
  const edit = (id) => edits.get(id) || edits.set(id, { roleId: id }).get(id);
  // The role that stops being automatic goes first, so another may take over
  // or it may take Administrator in the same save.
  if (todo.some(c => c.type === 'auto')) {
    if (rm.saved.auto !== null && st.roles.some(r => r.id === rm.saved.auto)) edit(rm.saved.auto).autoAssign = false;
    if (st.auto !== null) edit(st.auto).autoAssign = true;
  }
  for (const c of todo) {
    if (c.type === 'field') edit(c.role.id)[c.field] = look(c.role)[c.field];
    if (c.type === 'perm' && !c.role.everyone) edit(c.role.id).permissions = c.role.perms;
  }
  for (const payload of edits.values()) await ask('update-role', payload);
  if (todo.some(c => c.type === 'perm' && c.role.everyone)) await ask('set-everyone-permissions', { permissions: st.everyone.perms });
  for (const c of todo) if (c.type === 'delete') await ask('delete-role', { roleId: c.role.id });
  if (todo.some(c => c.type === 'order') || fresh.some(r => !r.group)) await ask('set-role-order', { roleIds: st.roles.filter(r => !r.group).map(r => r.id) });
  for (const c of todo) {
    if (c.type === 'member') await ask(c.on ? 'assign-role' : 'revoke-role', { userId: c.user, roleId: c.role.id, channelId: null });
    if (c.type === 'override') await ask('set-user-server-perm', { userId: c.user, permission: c.perm, allowed: c.allowed });
  }
},

};
