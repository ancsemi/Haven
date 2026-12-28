// A channel's permission settings: Everyone, roles and people on the left,
// what the picked one may do in this channel on the right. A sub-channel says
// whether it goes by the channel above it. Edits wait for Save, and the server
// checks each by itself (socketHandlers/channelPermissions.js). Looks like the
// role menu and shares its styles and pickers.
import { CHANNEL_GROUPS, CHANNEL_KINDS, CHANNEL_ONLY, CHANNEL_PERMS, lockOf, permName, permHint } from './perm-catalog.js?v=4.34.8010';

const EVERYONE = 'everyone';
const READ_ONLY = ['send_messages', 'post_in_threads', 'create_threads'];
const keyOf = (target, perm) => `${target}|${perm}`;
const targetOf = (line) => (line.roleId ? `role:${line.roleId}` : line.userId ? `user:${line.userId}` : EVERYONE);
const idOf = (target) => Number(target.split(':')[1]);

// Starting points. What one doesn't name is left neutral.
const group = (key) => CHANNEL_GROUPS.find(g => g.key === key).perms;
const yes = (perms) => Object.fromEntries(perms.map(p => [p, true]));
const READS = { see_channel: true, send_messages: false, post_in_threads: false, create_threads: false };
const MODERATES = { ...yes(CHANNEL_ONLY), ...yes(group('channel_moderate')) };
const PRESETS = {
  neutral: {},
  hidden: { see_channel: false },
  read: READS,
  threads: { ...READS, post_in_threads: true },
  talk: yes(CHANNEL_ONLY),
  moderate: MODERATES,
  manage: { ...MODERATES, ...yes(group('channel_manage')) },
};

export default {

_initChannelPermissions() {
  const ov = document.getElementById('channel-permissions-overlay');
  ov.addEventListener('click', (e) => {
    if (e.target === ov) { this._closeChannelPermissions(); return; }
    const el = e.target.closest('[data-do]');
    if (el && !el.disabled) this._cpDo(el.dataset.do, el.dataset.v, el);
  });
  ov.addEventListener('change', (e) => { if (e.target.id === 'cp-preset') this._cpPreset(e.target.value); });
  ov.addEventListener('input', (e) => { if (e.target.id === 'cp-find') { this._cp.find = e.target.value; this._cpRenderMain(); } });
  // Escape hides it first and then says so: with changes waiting it comes
  // back and asks.
  ov.addEventListener('modal-dismiss', () => {
    if (!this._cp || !this._cpChanges().length) return;
    ov.style.display = 'flex';
    this._closeChannelPermissions();
  });
},

async _openChannelPermissions(code) {
  const ch = this.channels.find(c => c.code === code);
  if (!ch) return;
  const res = await this._roleAsk('get-channel-permissions', { channelId: ch.id });
  if (res.error) { this._showToast(res.error, 'error'); return; }
  this._cp = { id: ch.id, code, pick: EVERYONE, find: this._cp?.find || '', people: new Map(), neutral: new Map(), added: [], saving: false };
  this._cpTake(res);
  document.getElementById('channel-permissions-overlay').style.display = 'flex';
  this._cpRender();
},

async _closeChannelPermissions() {
  const cp = this._cp;
  if (cp.asking || cp.saving) return;
  if (this._cpChanges().length) {
    cp.asking = true;
    const leave = await this._confirm(t('channel_permissions.discard_body'), { title: t('roles_window.discard_title'), danger: true, confirmLabel: t('roles_window.discard') });
    cp.asking = false;
    if (!leave) return;
  }
  document.getElementById('channel-permissions-overlay').style.display = 'none';
},

// What the server has now. Nothing unsaved stays.
_cpTake(res) {
  const cp = this._cp;
  Object.assign(cp, { info: res, saved: new Map(res.lines.map(l => [keyOf(targetOf(l), l.permission), l.allowed])), mine: new Set(res.mine), added: [] });
  cp.draft = new Map(cp.saved);
  cp.neutral.clear();
  for (const p of res.people) cp.people.set(p.id, p);
  if (!this._cpTargets().includes(cp.pick)) cp.pick = EVERYONE;
  this._cpLoadPerson();
},

// What a person may do apart from this channel is the server's to say.
async _cpLoadPerson() {
  const cp = this._cp, target = cp.pick;
  if (!target.startsWith('user:') || cp.neutral.has(target)) return;
  const res = await this._roleAsk('get-channel-person', { channelId: cp.id, userId: idOf(target) });
  if (cp !== this._cp) return;
  if (res.error) { this._showToast(res.error, 'error'); return; }
  cp.people.set(res.person.id, res.person);
  cp.neutral.set(target, res);
  // Someone is added to be let in, so that is where they start.
  if (cp.added.includes(target) && !cp.draft.has(keyOf(target, 'see_channel')) && !this._cpHas(target, 'see_channel')) cp.draft.set(keyOf(target, 'see_channel'), true);
  if (cp.pick === target) this._cpRender();
},

// ── What is set, and what that comes to ──
_cpTargets() {
  const cp = this._cp, set = new Set([...cp.draft.keys(), ...cp.saved.keys()].map(k => k.split('|')[0])), known = (x) => set.has(x) || cp.added.includes(x);
  const people = [...cp.people.values()].filter(p => known(`user:${p.id}`)).sort((a, b) => this._cpPersonName(a).localeCompare(this._cpPersonName(b)));
  return [EVERYONE, ...cp.info.roles.filter(r => known(`role:${r.id}`)).map(r => `role:${r.id}`), ...people.map(p => `user:${p.id}`)];
},
_cpRole(target) { return target.startsWith('role:') ? this._cp.info.roles.find(r => r.id === idOf(target)) : null; },
_cpPerson(target) { return target.startsWith('user:') ? this._cp.people.get(idOf(target)) : null; },
_cpPersonName(person) { return this._getNickname(person.id, person.displayName); },
_cpName(target) {
  return this._cpRole(target)?.name || (this._cpPerson(target) ? this._cpPersonName(this._cpPerson(target)) : t('roles_window.everyone'));
},
_cpCanEdit(target) { return target === EVERYONE || !!(this._cpRole(target) || this._cpPerson(target))?.canEdit; },

// What applies while nothing is set here: { allowed, by, roleId }.
_cpNeutral(target, perm) {
  const cp = this._cp, person = target.startsWith('user:') ? cp.neutral.get(target) : null;
  if (target.startsWith('user:') && !person) return null;
  const holds = (p) => cp.info.everyone.includes(p) || !!this._cpRole(target)?.permissions.includes(p);
  const base = person ? person.neutral[perm] : CHANNEL_ONLY.includes(perm) ? { allowed: true, by: 'default' } : { allowed: holds(perm), by: 'server' };
  if (target === EVERYONE || ['administrator', 'exception'].includes(base.by)) return base;
  // The highest of their roles with a line here, then Everyone's, as in
  // src/access.js.
  const said = (role) => cp.draft.get(keyOf(`role:${role.id}`, perm));
  const role = person && cp.info.roles.filter(r => person.roles.includes(r.id) && said(r) !== undefined).sort((a, b) => b.level - a.level || said(b) - said(a))[0];
  if (role) return { allowed: said(role), by: 'role', roleId: role.id };
  const all = cp.draft.get(keyOf(EVERYONE, perm));
  if (all === undefined) return base;
  if (!all && perm === 'see_channel' && (person ? person.seesAll : holds('view_all_channels'))) return { allowed: true, by: 'view_all_channels' };
  return { allowed: all, by: 'everyone' };
},
_cpHas(target, perm) {
  if (perm === 'administrator') return !!(this._cpPerson(target)?.isAdministrator || this._cpRole(target)?.permissions.includes('administrator'));
  return this._cp.draft.get(keyOf(target, perm)) ?? !!this._cpNeutral(target, perm)?.allowed;
},
// Everyone not seeing the channel is how it is private, and the rest of what
// Everyone has here then counts for the people let in, so that stays open.
_cpLock(target, perm) {
  return lockOf(perm, p => (target === EVERYONE && p === 'see_channel' && perm !== p ? true : this._cpHas(target, p)), true);
},

_cpChanges() {
  const cp = this._cp, out = [];
  for (const key of new Set([...cp.saved.keys(), ...cp.draft.keys()])) {
    const allowed = cp.draft.get(key) ?? null;
    if (allowed === (cp.saved.get(key) ?? null)) continue;
    const [target, permission] = key.split('|');
    out.push({ target, permission, allowed, roleId: target.startsWith('role:') ? idOf(target) : null, userId: target.startsWith('user:') ? idOf(target) : null });
  }
  return out;
},

// ── Actions ──
_cpDo(what, v, el) {
  const cp = this._cp;
  if (cp.saving) return;
  if (what === 'close') { this._closeChannelPermissions(); return; }
  if (what === 'save') { this._cpSave(); return; }
  if (what === 'sync') { this._cpSync(); return; }
  if (what === 'add-role') { this._cpChooseRole(el); return; }
  if (what === 'add-person') { this._cpChoosePerson(el); return; }
  if (what === 'pick') { cp.pick = v; this._cpLoadPerson(); }
  if (what === 'discard') { cp.draft = new Map(cp.saved); cp.added = []; if (!this._cpTargets().includes(cp.pick)) cp.pick = EVERYONE; }
  if (what === 'set') { const [perm, value] = v.split(':'); this._cpSet(cp.pick, perm, { allow: true, deny: false }[value] ?? null); }
  if (what === 'remove') {
    for (const perm of CHANNEL_PERMS) if (cp.mine.has(perm)) cp.draft.delete(keyOf(cp.pick, perm));
    cp.added = cp.added.filter(x => x !== cp.pick);
    if (!this._cpTargets().includes(cp.pick)) cp.pick = EVERYONE;
  }
  this._cpRender();
},
_cpSet(target, perm, allowed) {
  if (allowed === null) this._cp.draft.delete(keyOf(target, perm)); else this._cp.draft.set(keyOf(target, perm), allowed);
},
// For Everyone, allowing what a channel allows anyway is the same as not
// setting it, so 'talk' stands for both there.
_cpPresets() {
  const threadless = this._cpIdle().includes('post_in_threads');
  return Object.keys(PRESETS).filter(name => (name !== 'neutral' || this._cp.pick !== EVERYONE) && (name !== 'threads' || !threadless));
},
_cpPresetName(name) {
  const kind = this._cp.info.channel.kind;
  return t(CHANNEL_KINDS[kind]?.presets.includes(name) ? `channel_permissions.${kind}.presets.${name}` : `channel_permissions.presets.${name}`);
},
_cpAsPreset(perm, allowed) { return allowed === undefined || (allowed && this._cp.pick === EVERYONE && CHANNEL_ONLY.includes(perm)) ? null : allowed; },
_cpPreset(name) {
  const cp = this._cp, set = PRESETS[name];
  if (!set) return;
  // Only what they may change. The rest stays as it is.
  for (const perm of CHANNEL_PERMS) if (cp.mine.has(perm)) this._cpSet(cp.pick, perm, this._cpAsPreset(perm, set[perm]));
  this._cpRender();
},
_cpPresetNow() {
  const cp = this._cp;
  return this._cpPresets().find(name => CHANNEL_PERMS.every(p => this._cpAsPreset(p, cp.draft.get(keyOf(cp.pick, p))) === this._cpAsPreset(p, PRESETS[name][p]))) || '';
},

_cpAdd(target) {
  const cp = this._cp;
  cp.added.push(target);
  cp.pick = target;
  if (target.startsWith('user:')) this._cpLoadPerson();
  else if (!this._cpHas(target, 'see_channel')) this._cpSet(target, 'see_channel', true);
  this._cpRender();
},
_cpChooseRole(anchor) {
  const here = this._cpTargets(), roles = this._cp.info.roles.filter(r => r.canEdit && !here.includes(`role:${r.id}`));
  const list = this._openSearchList({
    anchor, title: t('channel_permissions.add_role'), placeholder: t('roles_window.search_roles'), empty: t('roles_window.no_role_matches'),
    rows: (q) => roles.filter(r => r.name.toLowerCase().includes(q)).map(r => `<button type="button" class="rm-pick-role" data-id="${r.id}"><span class="rm-dot" style="background:${this._roleFill(r, '#aaa')}"></span><span class="rm-label">${this._escapeHtml(r.name)}</span></button>`).join(''),
  });
  this._cpOnPick(list, 'role');
},
async _cpChoosePerson(anchor) {
  const cp = this._cp, res = await this._roleAsk('get-channel-add-members', { code: cp.code });
  if (res.error) { this._showToast(res.error, 'error'); return; }
  if (cp !== this._cp) return;
  const here = this._cpTargets(), people = res.users.filter(u => u.id !== this.user.id && !here.includes(`user:${u.id}`));
  const list = this._openSearchList({
    anchor, title: t('channel_permissions.add_person'), placeholder: t('modals.role_management.search_members'), empty: t('settings.admin.roles_no_members_found'),
    rows: (q) => {
      const found = people.filter(u => !q || [u.username, u.displayName, this._cpPersonName(u)].some(n => String(n || '').toLowerCase().includes(q)));
      return found.slice(0, 100).map(u => `<button type="button" class="rm-pick-role" data-id="${u.id}">${this._rmFace(u)}<span class="rm-label">${this._escapeHtml(this._cpPersonName(u))}</span></button>`).join('')
        + this._rmMoreHtml(found.length);
    },
  });
  this._cpOnPick(list, 'user', id => cp.people.set(id, people.find(u => u.id === id)));
},
_cpOnPick(list, kind, first) {
  list.addEventListener('click', (e) => {
    const row = e.target.closest('[data-id]');
    if (!row) return;
    list._close();
    first?.(Number(row.dataset.id));
    this._cpAdd(`${kind}:${row.dataset.id}`);
  });
},

async _cpSend(event, payload, done) {
  const cp = this._cp, ov = document.getElementById('channel-permissions-overlay');
  cp.saving = true;
  ov.classList.add('is-saving');
  this._cpRenderSave();
  const res = await this._roleAsk(event, { channelId: cp.id, ...payload });
  cp.saving = false;
  ov.classList.remove('is-saving');
  if (res.error) { this._showToast(res.error, 'error'); this._cpRenderSave(); return; }
  this._showToast(done, 'success');
  if (res.kept) this._showToast(t('channel_permissions.kept', { count: res.kept }), 'info');
  this._warnStillIn(res.stillIn);
  // They may have just taken their own way in here away.
  if (res.closed) { ov.style.display = 'none'; return; }
  this._cpTake(res);
  this._cpRender();
},
_cpSave() {
  this._cpSend('set-channel-permissions', { changes: this._cpChanges().map(({ roleId, userId, permission, allowed }) => ({ roleId, userId, permission, allowed })) }, t('channel_permissions.saved'));
},
async _cpSync() {
  const parent = this._cp.info.parent.name;
  if (await this._confirm(t('channel_permissions.sync_body', { parent }), { title: t('channel_permissions.sync_title', { parent }), confirmLabel: t('channel_permissions.sync') })) {
    this._cpSend('sync-channel-permissions', {}, t('channel_permissions.synced_now', { parent }));
  }
},

// Someone was shut out of a channel but not of these sub-channels, which have
// permissions of their own.
_warnStillIn(names) {
  if (names?.length) this._showToast(t('channel_permissions.still_in', { channels: names.map(n => `#${n}`).join(', ') }), 'warning');
},

// ── Drawing ──
// What a permission is called here, and those that do nothing here.
_cpPermName(perm) { return permName(perm, this._cp.info.channel.kind); },
_cpIdle() { return CHANNEL_KINDS[this._cp.info.channel.kind]?.idle || []; },

_cpRender() { this._cpRenderTop(); this._cpRenderSide(); this._cpRenderMain(); this._cpRenderSave(); },

_cpRenderTop() {
  const cp = this._cp, { channel, parent } = cp.info, esc = (s) => this._escapeHtml(String(s)), bar = document.getElementById('cp-sync');
  document.getElementById('cp-title').textContent = t('channel_permissions.title', { name: channel.name });
  bar.hidden = !parent;
  if (!parent) return;
  const name = parent.name === null ? t('channel_permissions.hidden_parent') : `#${parent.name}`;
  const text = t(parent.synced ? 'channel_permissions.synced' : 'channel_permissions.disconnected', { parent: name });
  bar.classList.toggle('is-synced', parent.synced);
  bar.innerHTML = `<span><b>${esc(text)}</b> ${esc(t(parent.synced ? 'channel_permissions.synced_hint' : 'channel_permissions.disconnected_hint'))}</span>
    ${parent.synced || !parent.canSync ? '' : `<button type="button" class="btn-sm btn-accent" data-do="sync">${t('channel_permissions.sync')}</button>`}`;
},

_cpRenderSide() {
  const cp = this._cp, esc = (s) => this._escapeHtml(String(s)), side = document.getElementById('cp-side'), top = side.scrollTop, targets = this._cpTargets();
  const row = (target) => {
    const role = this._cpRole(target), person = this._cpPerson(target), sees = this._cpHas(target, 'see_channel') || this._cpHas(target, 'administrator');
    const face = person ? this._rmFace(person) : `<span class="rm-dot" style="background:${role ? this._roleFill(role, '#aaa') : '#aaa'}"></span>`;
    const ready = !person || cp.neutral.has(target) || cp.draft.has(keyOf(target, 'see_channel')) || person.isAdministrator;
    return `<div class="rm-row${cp.pick === target ? ' is-on' : ''}"><button type="button" class="rm-pick cp-pick" data-do="pick" data-v="${target}">${face}
      <span class="rm-label">${esc(this._cpName(target))}</span>${this._cpCanEdit(target) ? '' : '<span>🔒</span>'}${ready && !sees ? `<span title="${esc(t('channel_permissions.cannot_see'))}">🚫</span>` : ''}</button></div>`;
  };
  const part = (kind, what, key) => `<div class="rm-head rm-head-2"><span>${t(`channel_permissions.${key}`)}</span><button type="button" class="rm-icon" data-do="${what}" aria-label="${esc(t(`channel_permissions.${what.replace('-', '_')}`))}" title="${esc(t(`channel_permissions.${what.replace('-', '_')}`))}">+</button></div>
    <p class="rm-hint">${t(`channel_permissions.${key}_hint`)}</p><div>${targets.filter(x => x.startsWith(kind)).map(row).join('')}</div>`;
  side.innerHTML = `<div>${row(EVERYONE)}</div>${part('role:', 'add-role', 'roles')}${part('user:', 'add-person', 'people')}`;
  side.scrollTop = top;
},

// Where an answer that isn't set here comes from.
_cpWhy(target, perm) {
  const now = this._cpNeutral(target, perm);
  if (!now) return '';
  const by = { role: 'role', everyone: 'everyone', default: 'default', exception: 'exception', view_all_channels: 'permission' }[now.by] || (target === EVERYONE ? 'server_everyone' : 'server');
  const why = t(`channel_permissions.by.${by}`, { role: this._cp.info.roles.find(r => r.id === now.roleId)?.name || '', permission: by === 'permission' ? this._cpPermName(now.by) : '' });
  return t(now.allowed ? 'channel_permissions.now_yes' : 'channel_permissions.now_no', { why });
},

_cpRenderMain() {
  const cp = this._cp, main = document.getElementById('cp-main'), top = main.scrollTop, a = document.activeElement;
  const key = main.contains(a) ? (a.id ? `#${a.id}` : a.dataset.do && `[data-do="${a.dataset.do}"][data-v="${a.dataset.v || ''}"]`) : null, caret = a?.id === 'cp-find' ? a.selectionStart : null;
  main.innerHTML = this._cpMainHtml(main.querySelector('details')?.open);
  main.scrollTop = top;
  const back = key && main.querySelector(key);
  if (back) { back.focus({ preventScroll: true }); if (caret !== null) back.setSelectionRange(caret, caret); }
},

_cpMainHtml(idleOpen) {
  const cp = this._cp, target = cp.pick, esc = (s) => this._escapeHtml(String(s)), can = this._cpCanEdit(target), person = this._cpPerson(target), role = this._cpRole(target);
  const q = cp.find.trim().toLowerCase(), now = this._cpPresetNow(), admin = this._cpHas(target, 'administrator'), { kind } = cp.info.channel, idle = this._cpIdle();
  const face = person ? this._rmFace(person, true) : `<span class="rm-dot" style="background:${role ? this._roleFill(role, '#aaa') : '#aaa'}"></span>`;
  const head = `<div class="rm-title">${face}<div class="rm-who"><b>${esc(this._cpName(target))}</b><span>${esc(t(`channel_permissions.${person ? 'person' : role ? 'role' : 'everyone'}_hint`))}</span></div>
      ${can && target !== EVERYONE ? `<button type="button" class="btn-sm" data-do="remove">${t('channel_permissions.remove')}</button>` : ''}</div>
    ${admin ? `<p class="rm-note">👑 ${t('channel_permissions.administrator')}</p>` : can ? `<label class="rm-role-bar"><span>${t('channel_permissions.start_from')}</span><select id="cp-preset" class="rm-select">
      ${now ? '' : `<option value="" selected>${t('channel_permissions.presets.custom')}</option>`}${this._cpPresets().map(name => `<option value="${name}"${name === now ? ' selected' : ''}>${esc(this._cpPresetName(name))}</option>`).join('')}</select></label>`
      : `<p class="rm-note">🔒 ${t(person?.id === this.user.id ? 'channel_permissions.self' : person ? 'channel_permissions.person_locked' : 'roles_window.role_locked')}</p>`}`;
  // Found by the name it has elsewhere too.
  const list = (perms) => perms.filter(p => !q || `${permName(p, kind)} ${permHint(p, kind)} ${permName(p)}`.toLowerCase().includes(q)).map(p => this._cpRowHtml(target, p, can)).join('');
  const rest = list(idle);
  const rows = CHANNEL_GROUPS.map(({ key, perms }) => {
    const found = list(perms.filter(p => !idle.includes(p)));
    return found && `<h4 class="rm-group">${t(`roles_window.sections.${key}`)}</h4>${found}`;
  }).join('') + (rest && `<details${idleOpen || q ? ' open' : ''}><summary class="rm-group">${t(`channel_permissions.${kind}.idle`)}</summary><p class="rm-hint">${t(`channel_permissions.${kind}.idle_hint`)}</p>${rest}</details>`);
  const find = esc(t('roles_window.search_permissions'));
  return `${head}<div class="rm-pinned"><input type="search" id="cp-find" class="settings-text-input rm-find" placeholder="${find}" aria-label="${find}" value="${esc(cp.find)}"></div>
    ${rows || `<p class="rm-hint">${t('roles_window.no_permission')}</p>`}`;
},

_cpRowHtml(target, perm, can) {
  const cp = this._cp, esc = (s) => this._escapeHtml(String(s)), lock = this._cpLock(target, perm), hold = cp.mine.has(perm);
  const mine = cp.draft.has(keyOf(target, perm)) ? (cp.draft.get(keyOf(target, perm)) ? 'allow' : 'deny') : 'neutral', saved = cp.saved.get(keyOf(target, perm)) ?? null;
  // What counts is what shows. What was picked is kept for when the lock goes.
  const shown = lock ? (lock.on ? 'allow' : 'deny') : mine;
  const note = lock ? t(lock.by === 'administrator' ? 'channel_permissions.locked_administrator' : lock.on ? 'channel_permissions.locked_on' : 'channel_permissions.locked_off', { permission: this._cpPermName(lock.by) })
    : mine === 'neutral' ? this._cpWhy(target, perm) : '';
  // Closing the channel to Everyone doesn't undo the rest of what they have.
  const still = target === EVERYONE && perm === 'see_channel' && shown === 'deny' ? t('channel_permissions.still_counts') : '';
  const kept = lock && lock.by !== 'administrator' && mine !== 'neutral' && mine !== shown ? ` ${t(mine === 'allow' ? 'channel_permissions.kept_yes' : 'channel_permissions.kept_no')}` : '';
  const btn = (value, sign, label) => {
    // Letting someone in takes no rank, so that much works for anybody else.
    const letIn = perm === 'see_channel' && target.startsWith('user:') && idOf(target) !== this.user.id && (value === 'allow' || (value === 'neutral' && saved === null));
    const off = !!lock || !hold || !(can || letIn);
    return `<button type="button" class="rm-${value}${shown === value ? ' is-on' : ''}" aria-pressed="${shown === value}" aria-label="${esc(label)}" title="${esc(label)}" data-do="set" data-v="${perm}:${value}" ${off ? 'disabled' : ''}>${sign}</button>`;
  };
  return `<div class="rm-perm${lock ? ' is-off' : ''}" data-perm="${perm}"><div class="rm-perm-text"><b>${esc(this._cpPermName(perm))}</b><span>${esc(permHint(perm, cp.info.channel.kind))}</span>
      <em>${esc(note + kept + still)}${can && !hold ? ` 🔒 ${esc(t('channel_permissions.not_yours'))}` : ''}</em></div>
    <div class="rm-tri" role="group" aria-label="${esc(this._cpPermName(perm))}">${btn('deny', '✕', t('roles_window.deny'))}${btn('neutral', '/', t('roles_window.neutral'))}${btn('allow', '✓', t('roles_window.allow'))}</div></div>`;
},

_cpRenderSave() {
  const box = document.getElementById('cp-save'), cp = this._cp, list = this._cpChanges(), open = box.querySelector('details')?.open, dis = cp.saving ? 'disabled' : '', { parent } = cp.info;
  box.hidden = !list.length;
  const say = (c) => t(`channel_permissions.changes.${c.allowed === null ? 'neutral' : c.allowed ? 'allow' : 'deny'}`, { name: this._cpName(c.target), permission: this._cpPermName(c.permission) });
  box.innerHTML = list.length ? `<details ${open ? 'open' : ''}><summary>${t(list.length === 1 ? 'roles_window.unsaved_one' : 'roles_window.unsaved', { count: list.length })}${parent?.synced ? `. ${this._escapeHtml(t('channel_permissions.will_disconnect', { parent: parent.name }))}` : ''}</summary><ul>${list.map(c => `<li>${this._escapeHtml(say(c))}</li>`).join('')}</ul></details>
    <button type="button" class="btn-sm" data-do="discard" ${dis}>${t('roles_window.discard')}</button><button type="button" class="btn-sm btn-accent" data-do="save" ${dis}>${t(cp.saving ? 'settings.admin.roles_saving' : 'roles_window.save')}</button>` : '';
},

};
