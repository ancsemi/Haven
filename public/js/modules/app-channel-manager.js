// Channel Manager: one window for moving, tagging and ordering many channels
// at once. Changes stay a draft in this window until Save, then go to the
// server together (apply-channel-layout, src/socketHandlers/channelLayout.js),
// which checks each one with the usual permission rules and writes all or
// nothing. Sorting modes and tag order stay in the Organize window, which the
// Sorting button opens.

export default {

_initChannelManager() {
  const modal = document.getElementById('channel-manager-modal');
  if (!modal) return;
  document.querySelector('[data-action="manage-channels"]')?.addEventListener('click', () => {
    const code = this._ctxMenuChannel;
    this._closeChannelCtxMenu();
    this._openChannelManager(code);
  });
  document.querySelector('[data-action="channel-settings"]')?.addEventListener('click', (e) => {
    e.stopPropagation();
    const menu = this._ctxMenuEl;
    const group = document.getElementById('channel-settings-group');
    if (!menu || !group) return;
    const open = group.style.display === 'none';
    group.style.display = open ? '' : 'none';
    const arrow = e.currentTarget.querySelector('.cfn-arrow');
    if (arrow) arrow.textContent = open ? '▼' : '▶';
    if (!open) {
      const panel = document.getElementById('channel-functions-panel');
      if (panel) panel.style.display = 'none';
    }
    if (menu._anchorEl) this._fitCtxMenu(menu, menu._anchorEl.getBoundingClientRect());
  });

  document.getElementById('cm-filter').addEventListener('input', () => this._cmRender());
  document.getElementById('cm-select-shown').addEventListener('click', () => {
    for (const code of this._cmShownCodes()) if (this._cm.rows.get(code).canEdit) this._cm.selected.add(code);
    this._cmRender();
  });
  document.getElementById('cm-clear').addEventListener('click', () => { this._cm.selected.clear(); this._cmRender(); });
  document.getElementById('cm-move').addEventListener('change', (e) => {
    const value = e.target.value;
    e.target.value = '';
    if (value) this._cmMove(value === '__top__' ? null : value);
  });
  const tagInput = document.getElementById('cm-tag');
  document.getElementById('cm-tag-apply').addEventListener('click', () => this._cmTag(tagInput.value));
  tagInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); this._cmTag(tagInput.value); } });
  document.getElementById('cm-tag-remove').addEventListener('click', () => this._cmTag(''));
  document.getElementById('cm-up').addEventListener('click', () => this._cmShift(-1));
  document.getElementById('cm-down').addEventListener('click', () => this._cmShift(1));
  document.getElementById('cm-save').addEventListener('click', () => this._cmSave());
  document.getElementById('cm-cancel').addEventListener('click', () => this._cmClose());
  // The corner close button and Escape hide the window first, then say so:
  // with changes waiting, it comes back and asks.
  document.getElementById('channel-manager-modal').addEventListener('modal-dismiss', (e) => {
    if (!this._cm) return;
    if ([...this._cm.rows.values()].some(r => this._cmChanged(r))) e.currentTarget.style.display = 'flex';
    this._cmClose();
  });
  modal.addEventListener('click', (e) => { if (e.target === modal) this._cmClose(); });
  document.getElementById('cm-sorting').addEventListener('click', () => this._cmOpenSorting());

  const list = document.getElementById('cm-list');
  list.addEventListener('click', (e) => {
    const row = e.target.closest('.cm-row');
    if (!row || row.classList.contains('cm-locked')) return;
    this._cmToggle(row.dataset.code, e.shiftKey);
  });
  list.addEventListener('keydown', (e) => {
    const row = e.target.closest('.cm-row');
    if (!row || (e.key !== ' ' && e.key !== 'Enter')) return;
    e.preventDefault();
    if (!row.classList.contains('cm-locked')) this._cmToggle(row.dataset.code, e.shiftKey);
  });
},

// Who gets the window: anyone who may change the layout of at least part of
// the server. The server still checks every change on Save.
_canUseChannelManager() {
  if (this.user?.isAdmin || this._hasPerm('create_channel')) return true;
  return (this.channels || []).some(c => !c.is_dm && c.canManageSubs);
},

// Called when the channel menu opens: the settings group starts closed, and
// its entry only shows when something inside it does.
_closeChannelSettingsGroup(menu) {
  const group = document.getElementById('channel-settings-group');
  const toggle = menu.querySelector('[data-action="channel-settings"]');
  if (!group || !toggle) return;
  group.style.display = 'none';
  const arrow = toggle.querySelector('.cfn-arrow');
  if (arrow) arrow.textContent = '▶';
  const any = [...group.querySelectorAll(':scope > .channel-ctx-item')].some(el => el.style.display !== 'none');
  toggle.style.display = any ? '' : 'none';
},

_openChannelManager(focusCode) {
  const isAdmin = !!this.user?.isAdmin;
  const canTop = isAdmin || this._hasPerm('create_channel');
  const list = (this.channels || []).filter(c => !c.is_dm);
  const codeOf = new Map(list.map(c => [c.id, c.code]));
  const rows = new Map();
  for (const c of list) {
    const parentCode = c.parent_channel_id ? (codeOf.get(c.parent_channel_id) || null) : null;
    const parent = parentCode ? list.find(p => p.code === parentCode) : null;
    const canEdit = parentCode ? (isAdmin || canTop || !!parent?.canManageSubs) : canTop;
    const pos = Number.isFinite(c.position) ? c.position : 0;
    rows.set(c.code, {
      code: c.code, name: c.name, parentCode, category: c.category || null, pos, canEdit,
      canTakeSubs: isAdmin || !!c.canManageSubs,
      orig: { parentCode, category: c.category || null, pos },
    });
  }
  this._cm = { rows, selected: new Set(), anchor: null, error: '' };
  if (focusCode && rows.get(focusCode)?.canEdit) this._cm.selected.add(focusCode);
  document.getElementById('cm-filter').value = '';
  document.getElementById('cm-tag').value = '';
  const hint = document.getElementById('cm-sort-hint');
  const mode = this.serverSettings?.channel_sort_mode || 'manual';
  hint.style.display = mode === 'manual' ? 'none' : '';
  hint.textContent = mode === 'manual' ? '' : t('channel_manager.sort_hint');
  document.getElementById('channel-manager-modal').style.display = 'flex';
  this._cmRender();
  if (focusCode) document.querySelector(`#cm-list .cm-row[data-code="${focusCode}"]`)?.scrollIntoView({ block: 'center' });
},

// Display order: top-level channels by position, each followed by its subs.
_cmOrdered() {
  const rows = [...this._cm.rows.values()];
  const byPos = (a, b) => (a.pos - b.pos) || a.name.localeCompare(b.name);
  const out = [];
  for (const top of rows.filter(r => !r.parentCode).sort(byPos)) {
    out.push(top);
    for (const sub of rows.filter(r => r.parentCode === top.code).sort(byPos)) out.push(sub);
  }
  return out;
},

_cmShownCodes() {
  const q = document.getElementById('cm-filter').value.trim().toLowerCase();
  return this._cmOrdered()
    .filter(r => !q || r.name.toLowerCase().includes(q) || (r.category || '').toLowerCase().includes(q))
    .map(r => r.code);
},

_cmChanged(r) {
  return r.parentCode !== r.orig.parentCode || r.category !== r.orig.category || r.pos !== r.orig.pos;
},

_cmRender() {
  const cm = this._cm;
  if (!cm) return;
  const shown = new Set(this._cmShownCodes());
  const esc = (s) => this._escapeHtml(s);
  document.getElementById('cm-list').innerHTML = this._cmOrdered().filter(r => shown.has(r.code)).map(r => {
    const cls = ['cm-row', r.parentCode ? 'cm-sub' : 'cm-top'];
    if (cm.selected.has(r.code)) cls.push('cm-selected');
    if (!r.canEdit) cls.push('cm-locked');
    if (this._cmChanged(r)) cls.push('cm-changed');
    const tag = r.category ? `<span class="cm-tag">${esc(r.category)}</span>` : '';
    const box = r.canEdit ? `<input type="checkbox" tabindex="-1" ${cm.selected.has(r.code) ? 'checked' : ''}>` : '<span class="cm-lock" aria-hidden="true">🔒</span>';
    return `<div class="${cls.join(' ')}" data-code="${r.code}" role="option" tabindex="0" aria-selected="${cm.selected.has(r.code)}">${box}<span class="cm-hash">#</span><span class="cm-name">${esc(r.name)}</span>${tag}</div>`;
  }).join('') || `<p class="cm-empty">${esc(t('channel_manager.none_found'))}</p>`;

  // Destinations: top level, and each top-level channel this person may add
  // sub-channels to.
  const move = document.getElementById('cm-move');
  const canTop = this.user?.isAdmin || this._hasPerm('create_channel');
  const targets = [...cm.rows.values()].filter(r => !r.parentCode && r.canTakeSubs)
    .sort((a, b) => (a.pos - b.pos) || a.name.localeCompare(b.name));
  move.innerHTML = `<option value="">${esc(t('channel_manager.move_to'))}</option>`
    + (canTop ? `<option value="__top__">${esc(t('channel_manager.top_level'))}</option>` : '')
    + targets.map(r => `<option value="${r.code}">${esc(t('channel_manager.under', { name: r.name }))}</option>`).join('');

  const tags = new Map();
  for (const r of cm.rows.values()) if (r.category && !tags.has(r.category.toLowerCase())) tags.set(r.category.toLowerCase(), r.category);
  document.getElementById('cm-tag-suggestions').innerHTML = [...tags.values()].sort().map(tg => `<option value="${esc(tg)}">`).join('');

  const n = cm.selected.size;
  document.getElementById('cm-count').textContent = n ? t('channel_manager.ticked', { count: n }) : t('channel_manager.tick_some');
  document.getElementById('cm-actions').classList.toggle('cm-disabled', !n);
  for (const id of ['cm-move', 'cm-tag', 'cm-tag-apply', 'cm-tag-remove', 'cm-up', 'cm-down']) document.getElementById(id).disabled = !n;
  const changed = [...cm.rows.values()].filter(r => this._cmChanged(r)).length;
  const status = document.getElementById('cm-status');
  status.textContent = cm.error || (changed ? t('channel_manager.unsaved', { count: changed }) : '');
  status.classList.toggle('cm-status-error', !!cm.error);
  document.getElementById('cm-save').disabled = !changed;
},

_cmToggle(code, range) {
  const cm = this._cm;
  if (range && cm.anchor && cm.anchor !== code) {
    const shown = this._cmShownCodes();
    const a = shown.indexOf(cm.anchor);
    const b = shown.indexOf(code);
    if (a >= 0 && b >= 0) {
      const on = !cm.selected.has(code);
      for (const c of shown.slice(Math.min(a, b), Math.max(a, b) + 1)) {
        if (!cm.rows.get(c).canEdit) continue;
        if (on) cm.selected.add(c); else cm.selected.delete(c);
      }
      cm.anchor = code;
      this._cmRender();
      return;
    }
  }
  if (cm.selected.has(code)) cm.selected.delete(code); else cm.selected.add(code);
  cm.anchor = code;
  this._cmRender();
},

// Ticked channels in display order.
_cmPicked() {
  return this._cmOrdered().filter(r => this._cm.selected.has(r.code));
},

_cmMove(targetCode) {
  const cm = this._cm;
  cm.error = '';
  let skipped = 0;
  for (const r of this._cmPicked()) {
    if (r.parentCode === targetCode) continue;
    const hasSubs = [...cm.rows.values()].some(o => o.parentCode === r.code);
    if (targetCode && (r.code === targetCode || hasSubs)) { skipped++; continue; }
    const siblings = [...cm.rows.values()].filter(o => o.parentCode === targetCode && o.code !== r.code);
    r.parentCode = targetCode;
    r.pos = siblings.length ? Math.max(...siblings.map(o => o.pos)) + 1 : 0;
  }
  if (skipped) this._showToast(t('channel_manager.skipped_has_subs', { count: skipped }), 'info');
  this._cmRender();
},

_cmTag(raw) {
  const cm = this._cm;
  cm.error = '';
  let tag = String(raw || '').trim().slice(0, 30) || null;
  // Tags that differ only in case are one tag, as on the server.
  if (tag) {
    const same = [...cm.rows.values()].find(r => r.category && r.category.toLowerCase() === tag.toLowerCase());
    if (same) tag = same.category;
  }
  for (const r of this._cmPicked()) r.category = tag;
  document.getElementById('cm-tag').value = '';
  this._cmRender();
},

// Moves every ticked channel one step up or down among its siblings, keeping
// ticked neighbours together, then numbers that group 0, 1, 2...
_cmShift(dir) {
  const cm = this._cm;
  cm.error = '';
  const parents = new Set(this._cmPicked().map(r => r.parentCode));
  for (const parent of parents) {
    const group = [...cm.rows.values()].filter(r => r.parentCode === parent)
      .sort((a, b) => (a.pos - b.pos) || a.name.localeCompare(b.name));
    const idxs = group.map((r, i) => (cm.selected.has(r.code) ? i : -1)).filter(i => i >= 0);
    if (dir > 0) idxs.reverse();
    for (const i of idxs) {
      const j = i + dir;
      if (j < 0 || j >= group.length || cm.selected.has(group[j].code)) continue;
      [group[i], group[j]] = [group[j], group[i]];
    }
    group.forEach((r, i) => { r.pos = i; });
  }
  this._cmRender();
},

_cmPendingChanges() {
  const changes = [];
  for (const r of this._cm.rows.values()) {
    if (!this._cmChanged(r)) continue;
    const moved = r.parentCode !== r.orig.parentCode;
    const change = { code: r.code };
    if (moved) change.parentCode = r.parentCode;
    if (moved || r.category !== r.orig.category) change.category = r.category;
    if (moved || r.pos !== r.orig.pos) change.position = r.pos;
    changes.push(change);
  }
  return changes;
},

_cmSave() {
  const changes = this._cmPendingChanges();
  if (!changes.length) return;
  const btn = document.getElementById('cm-save');
  btn.disabled = true;
  let answered = false;
  const timer = setTimeout(() => {
    if (answered) return;
    answered = true;
    this._cm.error = t('channel_manager.no_answer');
    this._cmRender();
  }, 15000);
  this.socket.emit('apply-channel-layout', { changes }, (res) => {
    if (answered) return;
    answered = true;
    clearTimeout(timer);
    if (!res || res.error) {
      this._cm.error = res?.error || t('channel_manager.failed');
      this._cmRender();
      return;
    }
    this._showToast(t('channel_manager.saved', { count: res.changed }), 'success');
    this._cm = null;
    document.getElementById('channel-manager-modal').style.display = 'none';
  });
},

async _cmClose() {
  if (!this._cm || this._cmAsking) return;
  if ([...this._cm.rows.values()].some(r => this._cmChanged(r))) {
    this._cmAsking = true;
    let ok;
    try { ok = await this._confirm(t('channel_manager.discard_confirm')); } finally { this._cmAsking = false; }
    if (!ok) return;
  }
  this._cm = null;
  document.getElementById('channel-manager-modal').style.display = 'none';
},

// Sorting modes and tag order live in the Organize window. Its changes apply
// right away, so this window's draft has to be saved or dropped first.
_cmOpenSorting() {
  const cm = this._cm;
  if ([...cm.rows.values()].some(r => this._cmChanged(r))) {
    cm.error = t('channel_manager.save_first');
    this._cmRender();
    return;
  }
  const picked = this._cmPicked();
  const parents = new Set(picked.map(r => r.parentCode));
  const parent = parents.size === 1 ? [...parents][0] : null;
  this._cm = null;
  document.getElementById('channel-manager-modal').style.display = 'none';
  if (parent) this._openOrganizeModal(parent);
  else this._openOrganizeModal(null, true);
},

};
