// The Move Messages window's channel list, drawn as the same tree as the
// sidebar: tag headings, channels, a parent's sub-channel tags one step in
// and its sub-channels one step further, with a filter box on top.

export default {

// The rows in sidebar order. Order comes from the sidebar itself, so its
// sort settings (manual, A to Z, newest, per-tag) need no second copy here;
// a channel the sidebar is not showing (hidden) goes at the end.
_moveTreeRows(sourceCode) {
  const channels = (this.channels || []).filter(c => !c.is_dm);
  const shown = new Map();
  document.querySelectorAll('#channel-list .channel-item[data-code]').forEach((el, i) => {
    if (!shown.has(el.dataset.code)) shown.set(el.dataset.code, i);
  });
  const rank = c => shown.has(c.code) ? shown.get(c.code) : 1e6 + (c.position || 0);
  const byRank = (a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name);
  const ids = new Set(channels.map(c => c.id));
  const tops = channels.filter(c => !c.parent_channel_id || !ids.has(c.parent_channel_id)).sort(byRank);
  const subsOf = new Map();
  for (const c of channels) {
    if (!c.parent_channel_id || !ids.has(c.parent_channel_id)) continue;
    if (!subsOf.has(c.parent_channel_id)) subsOf.set(c.parent_channel_id, []);
    subsOf.get(c.parent_channel_id).push(c);
  }

  // Top-level tags in the order their first channel appears.
  const groups = [];
  const groupOf = new Map();
  for (const c of tops) {
    const key = (c.category || '').toLowerCase();
    if (!groupOf.has(key)) { groupOf.set(key, { label: c.category || '', list: [] }); groups.push(groupOf.get(key)); }
    groupOf.get(key).list.push(c);
  }

  const rows = [];
  const anyTag = groups.some(g => g.label);
  for (const g of groups) {
    if (g.label) rows.push({ kind: 'cat', label: g.label });
    else if (anyTag && rows.length) rows.push({ kind: 'cat', label: '' });
    for (const ch of g.list) {
      const subs = (subsOf.get(ch.id) || []).sort(byRank);
      rows.push({ kind: 'channel', ch, depth: 0, hasSubs: subs.length > 0, isSource: ch.code === sourceCode });
      const tagged = subs.some(s => s.category);
      let lastTag;
      for (const sub of subs) {
        const tag = (sub.category || '').toLowerCase();
        if (tagged && tag !== lastTag) {
          rows.push({ kind: 'subtag', label: sub.category || t('channels.untagged'), parentCode: ch.code });
          lastTag = tag;
        }
        rows.push({ kind: 'channel', ch: sub, depth: tagged ? 2 : 1, parentCode: ch.code, isSource: sub.code === sourceCode });
      }
    }
  }
  return rows;
},

_renderMoveTree(list, sourceCode, { onPick, onThreadPick }) {
  list.innerHTML = '';
  const rows = this._moveTreeRows(sourceCode);
  if (!rows.some(r => r.kind === 'channel' && !r.isSource)) {
    list.innerHTML = `<div class="move-msg-empty">${t('modals.move_messages.no_channels')}</div>`;
    return;
  }
  const indent = (depth) => {
    const el = document.createElement('span');
    el.className = 'channel-tree-indent' + (depth ? ` tree-depth-${depth}` : '');
    return el;
  };
  const collapsed = new Set();
  for (const r of rows) {
    if (r.kind === 'cat') {
      const head = document.createElement('div');
      head.className = 'move-msg-cat';
      head.textContent = r.label;
      list.appendChild(head);
      continue;
    }
    if (r.kind === 'subtag') {
      const head = document.createElement('div');
      head.className = 'move-msg-subtag';
      head.dataset.parentCode = r.parentCode;
      head.append(Object.assign(document.createElement('span'), { className: 'channel-tree-slot' }), indent(1),
        Object.assign(document.createElement('span'), { textContent: r.label }));
      list.appendChild(head);
      continue;
    }
    const { ch } = r;
    const row = document.createElement('div');
    row.className = 'move-msg-channel-row';
    row.dataset.name = ch.name.toLowerCase();
    if (r.parentCode) row.dataset.parentCode = r.parentCode;
    else row.dataset.code = ch.code;

    const slot = document.createElement('span');
    slot.className = 'channel-tree-slot';
    if (r.hasSubs) {
      const arrow = document.createElement('button');
      arrow.type = 'button';
      arrow.className = 'channel-collapse-arrow move-msg-arrow';
      arrow.textContent = '▾';
      arrow.title = t('modals.move_messages.toggle_subs');
      arrow.setAttribute('aria-expanded', 'true');
      arrow.addEventListener('click', () => {
        const shut = !collapsed.has(ch.code);
        if (shut) collapsed.add(ch.code); else collapsed.delete(ch.code);
        arrow.classList.toggle('collapsed', shut);
        arrow.setAttribute('aria-expanded', String(!shut));
        this._filterMoveTree(list, collapsed);
      });
      slot.appendChild(arrow);
    }
    row.append(slot, indent(r.depth));

    const item = document.createElement('button');
    item.className = 'move-msg-channel-item';
    item.textContent = `# ${ch.name}`;
    if (r.isSource) {
      item.disabled = true;
      item.classList.add('is-source');
      item.textContent += ` ${t('modals.move_messages.current_channel')}`;
      row.appendChild(item);
    } else {
      item.addEventListener('click', () => onPick(ch));
      const toThread = document.createElement('button');
      toThread.className = 'move-msg-thread-pick';
      toThread.textContent = `🧵 ${t('modals.move_messages.pick_in_channel')}`;
      toThread.title = t('modals.move_messages.pick_in_channel_title', { name: ch.name });
      toThread.addEventListener('click', () => onThreadPick(ch));
      row.append(item, toThread);
    }
    list.appendChild(row);
  }
  list._moveCollapsed = collapsed;
  this._filterMoveTree(list, collapsed);
},

// Collapsed parents hide their subs. A filter shows matching channels with
// the parent and headings above them, so a match is never out of context.
_filterMoveTree(list, collapsed = list._moveCollapsed || new Set()) {
  const q = (document.getElementById('move-msg-filter')?.value || '').trim().toLowerCase();
  const rows = [...list.children];
  const matches = el => el.classList.contains('move-msg-channel-row') && (!q || el.dataset.name.includes(q));
  const parentHit = new Set();
  if (q) for (const el of rows) if (el.dataset.parentCode && matches(el)) parentHit.add(el.dataset.parentCode);
  for (const el of rows) {
    if (el.classList.contains('move-msg-cat')) continue;
    let show;
    if (el.classList.contains('move-msg-subtag')) continue;
    if (el.dataset.parentCode) {
      show = q ? matches(el) : !collapsed.has(el.dataset.parentCode);
    } else {
      show = matches(el) || parentHit.has(el.dataset.code);
    }
    el.style.display = show ? '' : 'none';
  }
  // A sub-channel tag heading shows while any sub-channel under it does.
  rows.forEach((el, i) => {
    if (!el.classList.contains('move-msg-subtag')) return;
    let any = false;
    for (let j = i + 1; j < rows.length && rows[j].dataset.parentCode === el.dataset.parentCode && !rows[j].classList.contains('move-msg-subtag'); j++) {
      if (rows[j].style.display !== 'none') any = true;
    }
    el.style.display = any ? '' : 'none';
  });
  // A top-level tag heading shows while any channel under it does.
  let head = null, any = false;
  const settle = () => { if (head) head.style.display = any ? '' : 'none'; };
  for (const el of rows) {
    if (el.classList.contains('move-msg-cat')) { settle(); head = el; any = false; continue; }
    if (el.style.display !== 'none' && el.classList.contains('move-msg-channel-row')) any = true;
  }
  settle();
  let none = list.querySelector('.move-msg-nomatch');
  if (!none) {
    none = Object.assign(document.createElement('div'), { className: 'move-msg-empty move-msg-nomatch', textContent: t('modals.move_messages.filter_none') });
    list.appendChild(none);
  }
  none.style.display = rows.some(el => el.classList.contains('move-msg-channel-row') && el.style.display !== 'none') ? 'none' : '';
},

// Pickers that reuse this window without the tree hide the filter box.
_setMoveFilterVisible(on) {
  const box = document.getElementById('move-msg-filter');
  if (!box) return;
  box.value = '';
  box.style.display = on ? '' : 'none';
},

};
