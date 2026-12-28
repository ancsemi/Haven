// ═══════════════════════════════════════════════════════════
// Co-hosted forum posts (#6042): the author picks members in the Edit post
// window, and they can change the post's text, title and tags. A co-host's
// name shows on the post for everyone once they have edited it. The rules
// are the server's (src/topicCohosts.js); this only draws them.
// ═══════════════════════════════════════════════════════════

const MAX_COHOSTS = 10;

export default {

_listenForumCohosts() {
  this.socket.on('topic-cohosts', (data) => {
    if (!data || data.channelCode !== this.currentChannel) return;
    const topic = this._forumTopics && this._forumTopics.get(data.messageId);
    if (!topic) return;
    topic.cohosts = Array.isArray(data.cohosts) ? data.cohosts : [];
    if (this._activeThreadParent === data.messageId) this._forumApplyThreadChrome?.(data.messageId);
    const el = document.querySelector(`#forum-topics [data-msg-id="${data.messageId}"]`);
    if (el) el.replaceWith(this._createForumTopicEl(topic));
    this._lazyMedia && this._lazyPump && this._lazyPump();
  });
},

_forumIsCohost(msg) {
  return !!(this.user && msg && Array.isArray(msg.cohosts) && msg.cohosts.some(h => h.id === this.user.id));
},

// A co-host edits as the author does, so it takes the same permission.
_forumMayCohost(msg) { return this._forumIsCohost(msg) && this._canEditMessage(true); },

// " with Ann, Bob" after the author's name.
_forumCohostsHtml(msg) {
  const names = (msg.cohosts || []).filter(h => h.credited).map(h => h.name);
  if (!names.length) return '';
  return ` <span class="forum-cohosts" title="${this._escapeHtml(t('forum.cohosts'))}">${this._escapeHtml(t('forum.with_cohosts', { names: names.join(', ') }))}</span>`;
},

// " · edited by Bob 5m ago" in the open topic's header.
_forumEditedHtml(msg) {
  if (!msg.edited_at) return '';
  const at = new Date(msg.edited_at);
  if (Number.isNaN(at.getTime())) return '';
  const ago = this._forumAgo(at);
  const text = msg.edited_by_name ? t('forum.edited_by', { name: msg.edited_by_name, ago }) : t('forum.edited_ago', { ago });
  return ` · <span class="forum-edited" title="${this._escapeHtml(this._fmtDateTime(at))}">${this._escapeHtml(text)}</span>`;
},

_forumCohostFieldHtml() {
  return `<div class="forum-field forum-cohost-field"><span>${t('forum.cohosts')}</span>
    <div class="forum-cohost-chips" id="forum-cohost-chips"></div>
    <input type="text" id="forum-cohost-find" autocomplete="off" maxlength="60" placeholder="${this._escapeHtml(t('forum.cohost_find'))}">
    <div class="forum-cohost-found" id="forum-cohost-found"></div>
    <small>${t('forum.cohosts_hint')}</small></div>`;
},

// Runs the field in the Edit post window. Returns save(), which sends the
// list only when it changed.
_forumCohostField(overlay, topic) {
  const chips = overlay.querySelector('#forum-cohost-chips');
  const find = overlay.querySelector('#forum-cohost-find');
  const found = overlay.querySelector('#forum-cohost-found');
  const picked = new Map((topic.cohosts || []).map(h => [h.id, h.name]));
  const before = [...picked.keys()].sort().join();
  const paint = () => {
    chips.innerHTML = [...picked].map(([id, name]) => `<button type="button" class="forum-tag-chip active" data-id="${Number(id)}" title="${this._escapeHtml(t('forum.cohost_remove', { name }))}">${this._escapeHtml(name)} ✕</button>`).join('');
    chips.hidden = !picked.size;
    const q = find.value.trim().toLowerCase();
    const people = !q || picked.size >= MAX_COHOSTS ? [] : (this.channelMembers || [])
      .filter(m => m.id > 0 && m.id !== topic.user_id && !picked.has(m.id))
      .filter(m => [m.username, m.loginName].some(n => String(n || '').toLowerCase().includes(q))).slice(0, 6);
    found.innerHTML = people.map(m => `<button type="button" class="forum-tag-chip" data-id="${Number(m.id)}">+ ${this._escapeHtml(m.username)}</button>`).join('')
      || (q ? `<small>${t(picked.size >= MAX_COHOSTS ? 'forum.cohost_full' : 'forum.cohost_none')}</small>` : '');
  };
  find.addEventListener('input', paint);
  find.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter') return;
    e.preventDefault();
    found.querySelector('button')?.click();
  });
  chips.addEventListener('click', (e) => {
    const b = e.target.closest('button[data-id]');
    if (b) { picked.delete(Number(b.dataset.id)); paint(); }
  });
  found.addEventListener('click', (e) => {
    const b = e.target.closest('button[data-id]');
    const m = b && this.channelMembers.find(x => x.id === Number(b.dataset.id));
    if (!m) return;
    picked.set(m.id, m.username);
    find.value = '';
    paint();
    find.focus();
  });
  paint();
  return () => {
    const ids = [...picked.keys()].sort();
    if (ids.join() === before) return;
    this.socket.emit('set-topic-cohosts', { messageId: topic.id, userIds: ids }, (r) => {
      if (r?.error) this._showToast(r.error, 'error');
    });
  };
},

async _forumLeaveCohosts(messageId) {
  if (!await this._showConfirmModal(t('forum.cohost_leave_confirm'), '')) return;
  this.socket.emit('leave-topic-cohosts', { messageId }, (r) => {
    this._showToast(r?.error || t('forum.cohost_left'), r?.error ? 'error' : 'success');
  });
},

};
