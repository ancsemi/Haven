// ═══════════════════════════════════════════════════════════
// Forum channels: topic cards, list or gallery, sort, tags, New Post.
//
// A forum channel used to render as an ordinary chat log with a reply
// button on every message. This mixin renders it the way people use
// forums: newest activity on top, a card per topic with its title, tags,
// author, reply count and first image, a toolbar to sort by recent
// activity or date posted, filter by tags (match some or all), switch
// between a list, a tile gallery, or a Twitter-style feed, and a New Post composer
// with title, body and tags. Replies still live in the topic's thread.
// ═══════════════════════════════════════════════════════════

export default {

_isForumChannel(code) {
  const ch = this.channels && this.channels.find(c => c.code === (code || this.currentChannel));
  return !!(ch && ch.is_forum && !ch.is_dm);
},

_forumTagsOf(code) {
  const ch = this.channels && this.channels.find(c => c.code === (code || this.currentChannel));
  const raw = ch && ch.forum_tags;
  if (!raw) return [];
  try { const a = typeof raw === 'string' ? JSON.parse(raw) : raw; return Array.isArray(a) ? a.filter(t => t && t.name) : []; } catch { return []; }
},

// The layout an admin set for everyone in this forum, if any (#5656).
_forumLayoutOf(code) {
  const ch = this.channels && this.channels.find(c => c.code === (code || this.currentChannel));
  const raw = ch && ch.forum_layout;
  if (!raw) return null;
  try { const l = typeof raw === 'string' ? JSON.parse(raw) : raw; return l && typeof l === 'object' ? l : null; } catch { return null; }
},

_forumPrefs(code) {
  const key = `haven_forum_prefs:${code || this.currentChannel}`;
  let saved = {};
  try { saved = JSON.parse(localStorage.getItem(key) || '{}') || {}; } catch { /* corrupt or blocked storage: the channel defaults apply */ }
  // The channel's default layout applies unless this reader picked their
  // own after it was set; an admin setting a new default starts everyone
  // from it again (#5656).
  const def = this._forumLayoutOf(code) || {};
  const own = (Number(saved.at) || 0) >= (Number(def.at) || 0);
  // A locked layout keeps everyone but the channel's managers on the
  // default view and shape; the size slider is still theirs (#5656).
  const locked = !!def.locked && !this._forumCanManage();
  return {
    // Most liked only while the forum has votes on (#5742).
    sort: saved.sort === 'created' ? 'created' : saved.sort === 'top' && this._forumVotesMode?.(code) ? 'top' : 'active',
    view: this._forumParseView(!locked && own && saved.view ? saved.view : def.view),
    tile: this._forumParseTile(own && saved.tile != null ? saved.tile : def.tile),
    shape: this._forumParseShape(!locked && own && saved.shape ? saved.shape : def.shape),
    tags: Array.isArray(saved.tags) ? saved.tags : [],
    tagMode: saved.tagMode === 'all' ? 'all' : 'some',
  };
},

_forumParseView(v) { return v === 'gallery' || v === 'feed' ? v : 'list'; },
_forumCanSelect() { return !!(this.user?.isAdmin || this._canModerate?.() || this._hasPerm?.('move_messages')); },
// Whoever can change the channel's settings can set and lock its layout.
_forumCanManage() {
  return !!(this.user?.isAdmin || (this._hasPerm && this._hasPerm('manage_channel_settings')));
},
// Tile shapes for the galleries: square, or a landscape/portrait pair at
// 4:3, 3:2 and 16:9 (#5645). Shared with Files & Media. Square (fit) is a
// square tile that shows the whole picture instead of cropping it (#5764).
_tileShapes() {
  return { square: '1 / 1', 'square-fit': '1 / 1', '4:3': '4 / 3', '3:4': '3 / 4', '3:2': '3 / 2', '2:3': '2 / 3', '16:9': '16 / 9', '9:16': '9 / 16' };
},
_forumParseShape(v) { return Object.prototype.hasOwnProperty.call(this._tileShapes(), v) ? v : 'square'; },
_tileShapeOptionsHtml(current) {
  const labels = { square: t('forum.shape_square'), 'square-fit': t('forum.shape_square_fit'), '4:3': t('forum.shape_wide', { ratio: '4:3' }), '3:4': t('forum.shape_tall', { ratio: '3:4' }), '3:2': t('forum.shape_wide', { ratio: '3:2' }), '2:3': t('forum.shape_tall', { ratio: '2:3' }), '16:9': t('forum.shape_wide', { ratio: '16:9' }), '9:16': t('forum.shape_tall', { ratio: '9:16' }) };
  return Object.keys(this._tileShapes()).map(k => `<option value="${k}"${k === current ? ' selected' : ''}>${labels[k]}</option>`).join('');
},
_forumParseTile(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return 11;
  return Math.min(28, Math.max(7, Math.round(n * 2) / 2));
},
_applyForumChrome(container, prefs) {
  const p = prefs || this._forumPrefs();
  const el = container || document.getElementById('messages');
  if (!el) return p;
  el.classList.toggle('forum-gallery', p.view === 'gallery');
  el.classList.toggle('forum-feed', p.view === 'feed');
  el.style.setProperty('--forum-tile', `${p.tile}rem`);
  el.style.setProperty('--forum-shape', this._tileShapes()[p.shape] || '1 / 1');
  el.classList.toggle('forum-shape-fit', p.shape === 'square-fit');
  el.dataset.forumTile = p.tile <= 9 ? 'small' : p.tile >= 20 ? 'large' : 'medium';
  document.querySelectorAll('#forum-toolbar .forum-tile-size').forEach(w => { w.hidden = p.view !== 'gallery'; });
  return p;
},
_forumAvatarHtml(msg) {
  const name = String(msg && msg.username || '?');
  const initial = this._escapeHtml(name.charAt(0).toUpperCase() || '?');
  const color = this._getUserColor ? this._getUserColor(name) : 'var(--accent)';
  const shape = msg && msg.avatar_shape ? ` avatar-${this._escapeHtml(String(msg.avatar_shape))}` : '';
  if (msg && msg.avatar) {
    return `<div class="forum-topic-avatar${shape}"><img ${this._imgSrcAttr(msg.avatar)} alt=""></div>`;
  }
  return `<div class="forum-topic-avatar${shape}" style="background:${color}">${initial}</div>`;
},
_setForumPrefs(code, patch) {
  const next = { ...this._forumPrefs(code), ...patch, at: Date.now() };
  try { localStorage.setItem(`haven_forum_prefs:${code || this.currentChannel}`, JSON.stringify(next)); } catch { /* storage blocked (private mode): nothing is remembered, nothing else breaks */ }
  return next;
},

// Every get-messages for a forum carries the sort and tag filter, so the
// server pages in the order the user is looking at.
_getMessagesParams(code, extra = {}) {
  const c = code || this.currentChannel;
  if (!this._isForumChannel(c)) return { code: c, ...extra };
  const p = this._forumPrefs(c);
  return { code: c, sort: p.sort, tags: p.tags, tagMode: p.tagMode, ...extra };
},

_forumReload() {
  this.socket.emit('get-messages', this._getMessagesParams(this.currentChannel));
},

// ── Topic helpers ──────────────────────────────────────────

_forumActivityOf(msg) {
  const reply = msg.thread && msg.thread.lastReplyAt ? new Date(msg.thread.lastReplyAt).getTime() : 0;
  return Math.max(reply || 0, new Date(msg.created_at).getTime() || 0);
},

_forumTitleOf(msg) {
  if (msg.title) return msg.title;
  // A post that opens with a bare link is titled after what it links to,
  // once the preview is in (#5745).
  const lead = this._forumLeadLinkOf(msg);
  const lp = lead ? this._forumLinkPreviewOf(lead) : null;
  if (lp && typeof lp.title === 'string' && lp.title.trim()) return lp.title.trim().slice(0, 120);
  const lines = String(msg.content || '').split('\n').map(l => l.trim()).filter(l => l && !this._isImageUrl(l) && !/^(?:spoiler-img:)?\[file:/.test(l));
  const first = lines[0] || (this._isImageUrl(String(msg.content || '').trim()) ? t('forum.image_topic') : String(msg.content || ''));
  return this._maskSpoilers(first).replace(/^#+\s*/, '').replace(/^\*\*(.+)\*\*$/, '$1').slice(0, 120);
},

_forumSnippetOf(msg) {
  const lines = String(msg.content || '').split('\n').map(l => l.trim()).filter(l => l && !this._isImageUrl(l) && !/^(?:spoiler-img:)?\[file:/.test(l));
  const body = msg.title ? lines.join(' ') : lines.slice(1).join(' ');
  return this._maskSpoilers(body).replace(/[*_`>#]/g, '').slice(0, 220);
},

_forumThumbOf(msg) {
  // Hide media: the card shows its plain placeholder instead.
  if (this._hideMediaOn?.()) return null;
  const content = String(msg.content || '');
  for (const line of content.split(/\s+/)) {
    const l = line.trim();
    if (!l || l.startsWith('e2e-img:') || l.startsWith('spoiler-img:')) continue;
    if (this._isImageUrl(l)) return l;
  }
  // No picture in the post: a post that opens with a link shows the link's
  // own picture, such as a video's thumbnail (#5745).
  const lead = this._hideEmbedsOn?.() ? null : this._forumLeadLinkOf(msg);
  const lp = lead ? this._forumLinkPreviewOf(lead) : null;
  return lp && typeof lp.image === 'string' && /^https?:\/\//i.test(lp.image) ? lp.image : null;
},

// The link a post opens with, when its first line is nothing but a link.
_forumLeadLinkOf(msg) {
  const first = String(msg.content || '').split('\n').map(l => l.trim())
    .find(l => l && !this._isImageUrl(l) && !/^(?:spoiler-img:)?\[file:/.test(l));
  return first && /^https?:\/\/\S+$/i.test(first) ? first : null;
},

_forumLinkPreviewOf(url) {
  return (this._forumLinkMeta && this._forumLinkMeta.get(url)) || null;
},

// Asks for the preview of a topic's opening link once, then redraws every
// card that opens with that link, and the open topic's header, so they show
// its title and picture (#5745).
_forumLoadLinkPreview(msg) {
  const lead = this._forumLeadLinkOf(msg);
  if (!lead || !this._linkPreviewData || this._hideEmbedsOn?.()) return;
  if (!this._forumLinkMeta) this._forumLinkMeta = new Map();
  if (!this._forumLinkAsked) this._forumLinkAsked = new Set();
  if (this._forumLinkMeta.has(lead) || this._forumLinkAsked.has(lead)) return;
  this._forumLinkAsked.add(lead);
  // A forum topic is a channel post, so its link may be kept (#6018).
  const ch = (this.channels || []).find(c => c.code === this.currentChannel);
  this._linkPreviewData(lead, { shared: !!ch && !ch.is_dm && !ch.is_group }).then(data => {
    if (!data || (!data.title && !data.image)) return;
    this._forumLinkMeta.set(lead, { title: data.title || null, image: data.image || null });
    if (this._forumLinkMeta.size > 500) this._forumLinkMeta.delete(this._forumLinkMeta.keys().next().value);
    if (!this._forumTopics) return;
    for (const topic of this._forumTopics.values()) {
      if (this._forumLeadLinkOf(topic) !== lead) continue;
      const el = document.querySelector(`.forum-topic[data-msg-id="${topic.id}"]`);
      if (el) el.replaceWith(this._createForumTopicEl(topic));
      if (this._activeThreadParent === topic.id) this._forumApplyThreadChrome?.(topic.id);
    }
    this._lazyMedia && this._lazyPump && this._lazyPump();
  }).catch((err) => { console.warn('[Forum] could not show the link preview on a topic', err); });
},

_forumSortTopics(list) {
  const p = this._forumPrefs();
  const key = p.sort === 'created' ? (m) => new Date(m.created_at).getTime() || 0
    : p.sort === 'top' ? (m) => this._forumScoreOf(m) : (m) => this._forumActivityOf(m);
  // Pinned first, then open topics, then closed ones (#5624), each by the chosen order.
  return [...list].sort((a, b) => (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0) || (a.closed ? 1 : 0) - (b.closed ? 1 : 0) || key(b) - key(a) || b.id - a.id);
},

// ── Rendering ──────────────────────────────────────────────

_renderForum(messages) {
  const container = document.getElementById('messages');
  if (!container) return;
  const code = this.currentChannel;
  const p = this._forumPrefs(code);
  this._forumActive = true;
  this._forumTopics = new Map();
  container.classList.add('forum-view');
  this._applyForumChrome(container, p);
  container.innerHTML = '';
  container.appendChild(this._forumToolbarEl(code));
  this._applyForumChrome(container, p);
  const grid = document.createElement('div');
  grid.className = 'forum-topics';
  grid.id = 'forum-topics';
  const topics = this._forumSortTopics((messages || []).filter(m => m && !m.thread_id && (m.type || 'user') === 'user' && !this._forumTopicHidden(m)));
  for (const m of topics) { this._forumTopics.set(m.id, m); grid.appendChild(this._createForumTopicEl(m)); }
  container.appendChild(grid);
  if (this._moveSelectionActive && !this._moveSourceThread) { for (const id of [...this._moveSelectedIds]) this._forumTopics.has(id) || this._moveSelectedIds.delete(id); this._updateMoveCount(); }
  if (!topics.length) {
    const hint = document.createElement('div');
    hint.className = 'forum-empty-hint';
    hint.textContent = p.tags.length ? t('forum.no_topics_for_tags') : t('app.messages.forum_empty_hint');
    container.appendChild(hint);
  }
  const more = document.createElement('button');
  more.className = 'btn-sm forum-load-more';
  more.id = 'forum-load-more';
  more.textContent = t('forum.load_more');
  more.style.display = topics.length >= 80 ? '' : 'none';
  more.addEventListener('click', () => this._forumLoadMore());
  container.appendChild(more);
  // Newest sits on top, so the list starts at the top and never auto-follows
  // the bottom the way a chat does.
  this._coupledToBottom = false;
  container.scrollTop = 0;
  // No jump button in a forum. Only the class is taken off: hiding the
  // button outright stuck, and it never came back in chat channels after
  // a forum had been opened.
  const jumpBtn = document.getElementById('jump-to-bottom');
  if (jumpBtn) jumpBtn.classList.remove('visible');
  this._lazyMedia && this._lazyPump && this._lazyPump();
},

_forumToolbarEl(code) {
  const p = this._forumPrefs(code);
  const bar = document.createElement('div');
  bar.className = 'forum-toolbar';
  bar.id = 'forum-toolbar';
  const tags = this._forumTagsOf(code);
  // Whoever can change the channel's settings can make the current view and
  // tile size the layout everyone opens the forum in, and lock it so nobody
  // else switches the view or shape (#5656).
  const canSetDefault = this._forumCanManage();
  const layoutLocked = !!(this._forumLayoutOf(code) || {}).locked;
  const showViewControls = canSetDefault || !layoutLocked;
  const chip = (tag) => `<button type="button" class="forum-tag-chip${p.tags.includes(tag.name) ? ' active' : ''}" data-tag="${this._escapeHtml(tag.name)}">${tag.emoji ? this._escapeHtml(tag.emoji) + ' ' : ''}${this._escapeHtml(tag.name)}</button>`;
  bar.innerHTML = `
    <div class="forum-toolbar-row">
      <button type="button" class="btn-sm btn-accent forum-new-post" id="forum-new-post">✏️ ${t('forum.new_post')}</button>
      <div class="forum-sort-view">
        <select id="forum-sort" class="forum-select" title="${t('forum.sort')}">
          <option value="active"${p.sort === 'active' ? ' selected' : ''}>${t('forum.sort_active')}</option>
          <option value="created"${p.sort === 'created' ? ' selected' : ''}>${t('forum.sort_created')}</option>
          ${this._forumVotesMode?.(code) ? `<option value="top"${p.sort === 'top' ? ' selected' : ''}>${t('forum.sort_top')}</option>` : ''}
        </select>
        ${showViewControls ? `<div class="forum-view-toggle" role="group">
          <button type="button" class="forum-view-btn${p.view === 'list' ? ' active' : ''}" data-view="list" title="${t('forum.view_list')}">☰</button>
          <button type="button" class="forum-view-btn${p.view === 'gallery' ? ' active' : ''}" data-view="gallery" title="${t('forum.view_gallery')}">▦</button>
          <button type="button" class="forum-view-btn${p.view === 'feed' ? ' active' : ''}" data-view="feed" title="${t('forum.view_feed')}">▤</button>
        </div>` : ''}
        <label class="forum-tile-size"${p.view === 'gallery' ? '' : ' hidden'}>
          <span>${t('forum.tile_size')}</span>
          <input type="range" id="forum-tile-size" min="7" max="28" step="0.5" value="${p.tile}" aria-label="${t('forum.tile_size')}">
        </label>
        ${showViewControls ? `<label class="forum-tile-size forum-tile-shape"${p.view === 'gallery' ? '' : ' hidden'}>
          <span>${t('forum.shape')}</span>
          <select id="forum-shape" class="forum-select forum-select-small" aria-label="${t('forum.shape')}">${this._tileShapeOptionsHtml(p.shape)}</select>
        </label>` : ''}
        <button type="button" class="btn-sm forum-mark-read" id="forum-mark-read" title="${t('forum.mark_all_read_title')}">${t('forum.mark_all_read')}</button>
        ${this._forumCanSelect() ? `<button type="button" class="btn-sm forum-select-btn" id="forum-select-btn" title="${t('forum.select_title')}">☑️ ${t('forum.select')}</button>` : ''}
        ${canSetDefault ? `<button type="button" class="btn-sm forum-set-default" id="forum-set-default" title="${t('forum.set_default_title')}">${t('forum.set_default')}</button>
        <button type="button" class="btn-sm forum-lock-layout" id="forum-lock-layout" title="${t(layoutLocked ? 'forum.unlock_layout_title' : 'forum.lock_layout_title')}">${layoutLocked ? '🔒' : '🔓'}</button>` : ''}
      </div>
    </div>
    ${tags.length ? `<div class="forum-toolbar-row forum-tags-row">
      ${tags.map(chip).join('')}
      <select id="forum-tag-mode" class="forum-select forum-select-small" title="${t('forum.tag_matching')}">
        <option value="some"${p.tagMode === 'some' ? ' selected' : ''}>${t('forum.match_some')}</option>
        <option value="all"${p.tagMode === 'all' ? ' selected' : ''}>${t('forum.match_all')}</option>
      </select>
      ${p.tags.length ? `<button type="button" class="forum-tag-clear" id="forum-tag-clear">${t('forum.clear_tags')}</button>` : ''}
    </div>` : ''}`;
  bar.querySelector('#forum-new-post').addEventListener('click', () => this._openForumComposer());
  bar.querySelector('#forum-sort').addEventListener('change', (e) => { this._setForumPrefs(code, { sort: e.target.value }); this._forumReload(); });
  bar.querySelectorAll('.forum-view-btn').forEach(b => b.addEventListener('click', () => {
    const next = this._setForumPrefs(code, { view: this._forumParseView(b.dataset.view) });
    bar.querySelectorAll('.forum-view-btn').forEach(x => x.classList.toggle('active', x === b));
    this._applyForumChrome(document.getElementById('messages'), next);
    this._lazyMedia && this._lazyPump && this._lazyPump();
  }));
  bar.querySelector('#forum-mark-read')?.addEventListener('click', () => {
    this.socket.emit('mark-forum-read', { code });
    this._forumMarkAllRead(code);
  });
  bar.querySelector('#forum-select-btn')?.addEventListener('click', () => this._moveSelectionActive ? this._exitMoveSelectionMode() : this._enterMoveSelectionMode());
  bar.querySelector('#forum-set-default')?.addEventListener('click', () => {
    const cur = this._forumPrefs(code);
    this.socket.emit('set-forum-layout', { code, view: cur.view, tile: cur.tile, shape: cur.shape, locked: layoutLocked }, (r) => {
      if (r?.error) return this._showToast(r.error, 'error');
      this._showToast(t('forum.default_saved'), 'success');
    });
  });
  bar.querySelector('#forum-lock-layout')?.addEventListener('click', () => {
    const cur = this._forumPrefs(code);
    const def = this._forumLayoutOf(code) || {};
    // Locking takes the default as it stands, or the manager's current view
    // when no default was ever set.
    this.socket.emit('set-forum-layout', {
      code, view: def.view || cur.view, tile: def.tile != null ? def.tile : cur.tile, shape: def.shape || cur.shape, locked: !layoutLocked
    }, (r) => {
      if (r?.error) return this._showToast(r.error, 'error');
      this._showToast(t(layoutLocked ? 'forum.layout_unlocked' : 'forum.layout_locked'), 'success');
    });
  });
  bar.querySelector('#forum-shape')?.addEventListener('change', (e) => {
    this._applyForumChrome(document.getElementById('messages'), this._setForumPrefs(code, { shape: this._forumParseShape(e.target.value) }));
  });
  bar.querySelector('#forum-tile-size')?.addEventListener('input', (e) => {
    this._applyForumChrome(document.getElementById('messages'), this._setForumPrefs(code, { tile: this._forumParseTile(e.target.value) }));
  });
  bar.querySelectorAll('.forum-tag-chip').forEach(c => c.addEventListener('click', () => {
    const cur = this._forumPrefs(code).tags;
    const name = c.dataset.tag;
    this._setForumPrefs(code, { tags: cur.includes(name) ? cur.filter(x => x !== name) : [...cur, name] });
    this._forumReload();
  }));
  bar.querySelector('#forum-tag-mode')?.addEventListener('change', (e) => { this._setForumPrefs(code, { tagMode: e.target.value }); this._forumReload(); });
  bar.querySelector('#forum-tag-clear')?.addEventListener('click', () => { this._setForumPrefs(code, { tags: [] }); this._forumReload(); });
  return bar;
},

_createForumTopicEl(msg) {
  const el = document.createElement('div');
  const unread = !!(msg.thread && msg.thread.unread);
  // Someone who has switched the blur off in Settings gets the card plain,
  // with the 🔞 tag still on it (#5633).
  const blurred = !!msg.nsfw && this._blurNsfw();
  el.className = 'forum-topic' + (this._moveSelectionActive && this._moveSelectedIds.has(msg.id) ? ' move-selected' : '') + (msg.pinned ? ' forum-topic-pinned' : '') + (msg.closed ? ' forum-topic-closed' : '') + (unread ? ' forum-topic-unread' : '') + (msg.nsfw ? ' forum-topic-nsfw' : '') + (msg.nsfw && !blurred ? ' revealed' : '');
  el.dataset.msgId = msg.id;
  el.dataset.userId = msg.user_id;
  el.dataset.time = msg.created_at;
  el.dataset.username = msg.username || '';
  // Protected topics carry the same flag and shield as a message in chat, so
  // the card shows it and the context menu offers Unprotect (#5622).
  if (msg.is_archived) { el.classList.add('archived'); el.dataset.archived = '1'; }
  const tagsOf = this._forumTagsOf();
  const tags = Array.isArray(msg.tags) ? msg.tags : [];
  const thumb = this._forumThumbOf(msg);
  const count = msg.thread && msg.thread.count ? msg.thread.count : 0;
  const when = this._forumPrefs().sort === 'created' ? new Date(msg.created_at) : new Date(this._forumActivityOf(msg));
  const canEdit = this._forumCanEditTopic(msg);
  // An NSFW topic blurs its picture and preview behind a label until clicked,
  // like a spoiler; the title stays readable (#5633).
  const cover = blurred ? ` data-nsfw-label="${this._escapeHtml(t('forum.nsfw_reveal'))}"` : '';
  el.innerHTML = `
    ${this._forumAvatarHtml(msg)}
    ${thumb ? `<div class="forum-topic-thumb"${cover}><img ${this._lazySrcAttr ? this._lazySrcAttr(this._imgSrcAttr(thumb)) : this._imgSrcAttr(thumb)} class="chat-image forum-thumb-img" alt=""></div>` : `<div class="forum-topic-thumb forum-topic-thumb-empty"${cover}><span>⬡</span></div>`}
    <div class="forum-topic-body">
      <div class="forum-topic-tags">${msg.nsfw ? `<span class="forum-tag forum-tag-nsfw" title="${this._escapeHtml(t('forum.nsfw'))}">🔞</span>` : ''}${msg.is_archived ? `<span class="forum-tag forum-tag-protected archived-tag" title="${this._escapeHtml(t('app.messages.protected'))}">🛡️</span>` : ''}${msg.closed ? `<span class="forum-tag forum-tag-closed">✔ ${t('forum.closed')}</span>` : ''}${msg.pinned ? `<span class="forum-tag forum-tag-pinned">📌 ${t('forum.pinned')}</span>` : ''}${tags.map(name => { const tg = tagsOf.find(x => x.name === name); return `<span class="forum-tag">${tg && tg.emoji ? this._escapeHtml(tg.emoji) + ' ' : ''}${this._escapeHtml(name)}</span>`; }).join('')}</div>
      <div class="forum-topic-title">${unread ? `<span class="forum-unread-dot" title="${t('forum.unread')}"></span>` : ''}${msg.thread && msg.thread.muted ? `<span class="forum-topic-muted" title="${this._escapeHtml(t('forum.topic_muted_title'))}">🔕</span>` : ''}${this._escapeHtml(this._forumTitleOf(msg))}</div>
      <div class="forum-topic-snippet message-content">${this._escapeHtml(this._forumSnippetOf(msg))}</div>
      <div class="forum-topic-meta">
        <span class="message-author forum-topic-author">${this._escapeHtml(msg.username || '')}</span>${this._forumCohostsHtml(msg)}
        <span class="forum-topic-replies" data-thread-parent="${msg.id}">${this._forumBlogRepliesLabel?.(msg) || (count ? `💬 ${t('forum.replies', { count })}` : t('thread_runtime.reply_to_topic'))}</span>
        ${this._forumVotesHtml ? this._forumVotesHtml(msg) : ''}
        <span class="forum-topic-when" title="${this._fmtDateTime(when)}">${this._forumAgo(when)}</span>
        ${canEdit || this._forumIsCohost(msg) ? `<span class="forum-topic-actions">${this._forumCanSetClosed(msg) ? this._forumCloseButtonHtml(msg) : ''}<button type="button" class="forum-topic-edit" title="${t('forum.edit_post')}">✎</button></span>` : ''}
      </div>
    </div>`;
  this._forumBindVotes?.(el, msg);
  this._forumLoadLinkPreview(msg);
  el.addEventListener('click', (e) => {
    if (e.target.closest('.forum-topic-edit')) { e.stopPropagation(); this._forumEditTopicMeta(msg.id); return; }
    if (e.target.closest('.forum-close-btn')) { e.stopPropagation(); this._forumSetClosed(msg, !msg.closed); return; }
    // The first click on a blurred picture or preview shows it; the title and
    // the rest of the card open the topic as usual.
    if (msg.nsfw && !el.classList.contains('revealed') && e.target.closest('.forum-topic-thumb, .forum-topic-snippet')) { e.stopPropagation(); el.classList.add('revealed'); return; }
    if (e.target.closest('a')) return;
    this._openThread(msg.id);
  });
  // The thumbnail is part of the card: a click opens the topic, and a
  // right-click on it gets the image menu with a View entry, so the picture
  // is a step away without the lightbox and the topic opening at once
  // (#5646). Anywhere else on the card gets the forum's own menu (#5650).
  el.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    const img = e.target.closest('img.forum-thumb-img');
    if (img && this._showImageContextMenu) {
      this._lightboxContainer = document.getElementById('messages');
      this._showImageContextMenu(e, this._lazyRealSrc ? this._lazyRealSrc(img) : img.src, { viewImage: img });
      return;
    }
    this._showForumTopicContextMenu(e, msg);
  });
  return el;
},

// Closing is used as often as deleting, so it gets its own labeled button on
// the card and in the open topic's header, not only a box in the edit window.
// The label says what a click does; the Closed tag beside the title says
// what the topic is now.
_forumCanEditTopic(msg) {
  return !!(this.user && msg && (msg.user_id === this.user.id || this.user.isAdmin || (this._hasPerm && this._hasPerm('delete_message'))));
},

// Everyone who may edit a topic may close it, but only a moderator reopens
// one a moderator closed.
_forumCanSetClosed(msg) {
  if (!this._forumCanEditTopic(msg)) return false;
  return !(msg.closed && msg.closedByMod) || !!(this.user.isAdmin || (this._hasPerm && this._hasPerm('delete_message')));
},

_forumCloseButtonHtml(msg) {
  const label = this._escapeHtml(t(msg.closed ? 'forum.reopen_topic' : 'forum.close_topic'));
  return `<button type="button" class="forum-close-btn" title="${label}">${msg.closed ? '🔓' : '🔒'} <span>${label}</span></button>`;
},

_forumSetClosed(msg, closed) {
  this.socket.emit('set-topic-meta', { messageId: msg.id, title: msg.title || '', tags: Array.isArray(msg.tags) ? msg.tags : [], closed: !!closed });
},

// Right-click on a topic card. The chat menu's Edit, React and Thread do
// not fit a card: Edit stacked a second copy of the text on it, React opened
// the picker under the composer, and Thread is what a click already does. A
// forum gets its own list (#5650).
_showForumTopicContextMenu(e, msg) {
  this._hideMessageContextMenu?.();
  const msgId = msg.id;
  const isOwn = !!(this.user && msg.user_id === this.user.id);
  const canEdit = !!(this.user && (isOwn || this.user.isAdmin || (this._hasPerm && this._hasPerm('delete_message'))));
  const canPin = !!(this.user?.isAdmin || this._hasPerm('pin_message'));
  const canArchive = !!(this.user?.isAdmin || this._hasPerm('archive_messages'));
  const canShareLink = !!this._canShareChannelLink?.(this.currentChannel);
  const canDelete = !!(isOwn || this.user?.isAdmin || this._canModerate?.() || this._hasPerm('delete_message'));
  const item = (action, icon, label, cls = '') => `<button class="channel-ctx-item${cls}" data-action="${action}">${icon} <span>${label}</span></button>`;
  const items = [item('open', '🗂️', t('forum.open_topic'))];
  items.push(msg.thread && msg.thread.muted ? item('unmute-topic', '🔔', t('forum.unmute_topic')) : item('mute-topic', '🔕', t('forum.mute_topic')));
  if (canEdit || this._forumIsCohost(msg)) items.push(item('edit', '✏️', t('forum.edit_post')));
  if (this._forumIsCohost(msg)) items.push(item('leave-cohost', '👋', t('forum.cohost_leave')));
  if (canPin) items.push(msg.pinned ? item('unpin', '📌', t('msg_toolbar.unpin')) : item('pin', '📌', t('msg_toolbar.pin')));
  if (this._forumCanSetClosed(msg)) items.push(msg.closed ? item('reopen', '🔓', t('forum.reopen_topic')) : item('close', '🔒', t('forum.close_topic')));
  if (canEdit) items.push(msg.nsfw ? item('unnsfw', '🔞', t('forum.unmark_nsfw')) : item('nsfw', '🔞', t('forum.mark_nsfw_menu')));
  if (this._forumMoveTargets().length && (this.user?.isAdmin || this._hasPerm('move_messages'))) items.push(item('move', '📦', t('forum.move_topic')));
  if (this._forumCanSelect()) items.push(item('select', '☑️', t('forum.select')));
  const more = [];
  if (canShareLink) more.push(item('copy-link', '🔗', t('msg_toolbar.copy_link')));
  if (canArchive) more.push(msg.is_archived ? item('unarchive', '🛡️', t('app.messages.unprotect_btn')) : item('archive', '🛡️', t('app.messages.protect_btn')));
  if (more.length) items.push('<hr class="channel-ctx-sep">', ...more);
  if (canDelete && !msg.is_archived) items.push('<hr class="channel-ctx-sep">', item('delete', '🗑️', t('msg_toolbar.delete'), ' danger'));

  const menu = document.createElement('div');
  menu.id = 'message-context-menu';
  menu.className = 'channel-ctx-menu';
  menu.innerHTML = items.join('');
  menu.style.left = e.clientX + 'px';
  menu.style.top = e.clientY + 'px';
  document.body.appendChild(menu);
  const rect = menu.getBoundingClientRect();
  if (rect.right > window.innerWidth) menu.style.left = (window.innerWidth - rect.width - 8) + 'px';
  if (rect.bottom > window.innerHeight) menu.style.top = (window.innerHeight - rect.height - 8) + 'px';

  menu.addEventListener('click', async (ev) => {
    const btn = ev.target.closest('[data-action]');
    if (!btn) return;
    const action = btn.dataset.action;
    this._hideMessageContextMenu();
    if (action === 'open') {
      this._openThread(msgId);
    } else if (action === 'mute-topic' || action === 'unmute-topic') {
      this.socket.emit('set-topic-mute', { topicId: msgId, muted: action === 'mute-topic' });
    } else if (action === 'edit') {
      this._forumEditTopicMeta(msgId);
    } else if (action === 'leave-cohost') {
      this._forumLeaveCohosts(msgId);
    } else if (action === 'pin') {
      if (await this._showConfirmModal(t('confirm.pin_message'), '')) this.socket.emit('pin-message', { messageId: msgId });
    } else if (action === 'unpin') {
      this.socket.emit('unpin-message', { messageId: msgId });
    } else if (action === 'close' || action === 'reopen') {
      this._forumSetClosed(msg, action === 'close');
    } else if (action === 'nsfw' || action === 'unnsfw') {
      this.socket.emit('set-topic-meta', { messageId: msgId, title: msg.title || '', tags: Array.isArray(msg.tags) ? msg.tags : [], nsfw: action === 'nsfw' });
    } else if (action === 'move') {
      this._forumShowMovePicker([msg.id]);
    } else if (action === 'select') {
      const card = document.querySelector(`#forum-topics [data-msg-id="${msgId}"]`);
      this._enterMoveSelectionMode();
      card && this._toggleMoveSelect(card);
      this._lastMoveSelectedEl = card;
    } else if (action === 'copy-link') {
      this._copyChannelLink(this.currentChannel, msgId);
    } else if (action === 'archive') {
      this.socket.emit('archive-message', { messageId: msgId });
    } else if (action === 'unarchive') {
      this.socket.emit('unarchive-message', { messageId: msgId });
    } else if (action === 'delete') {
      if (await this._showConfirmModal(t('confirm.delete_message'), await this._retentionNotice('delete', false), { danger: true, confirmLabel: t('msg_toolbar.delete') })) {
        this.socket.emit('delete-message', { messageId: msgId, attachments: this._getMessageAttachments?.(msgId) });
      }
    }
  });

  // Same self-closing lifecycle as the chat menu, through the same hook.
  const closer = (ev) => {
    if (ev && ev.type !== 'scroll' && menu.contains(ev.target)) return;
    this._hideMessageContextMenu();
  };
  this._msgCtxCloser = closer;
  setTimeout(() => {
    document.addEventListener('click', closer, true);
    document.addEventListener('contextmenu', closer, true);
    document.getElementById('messages')?.addEventListener('scroll', closer, true);
  }, 0);
},

// The other forums a topic can move to (#5809). Topics move between forums
// only: in a chat channel a topic would lose its title and tags. A whole
// topic moves in or out of a blog forum too (src/moveMessages.js).
_forumMoveTargets() {
  const here = this.channels?.find(c => c.code === this.currentChannel);
  if (!here) return [];
  return (this.channels || []).filter(c => c.is_forum && !c.is_dm && c.code !== this.currentChannel);
},

_forumShowMovePicker(ids, done) {
  const modal = document.getElementById('move-msg-modal');
  const list = document.getElementById('move-msg-channel-list');
  if (!modal || !list) return;
  const heading = modal.querySelector('h3');
  if (heading) heading.textContent = t('forum.move_topic_title');
  const desc = document.getElementById('move-msg-desc');
  if (desc) desc.textContent = ids.length === 1 ? t('forum.move_topic_desc', { title: this._forumTitleOf(this._forumTopics.get(ids[0]) || {}) }) : t('forum.move_topics_desc', { n: ids.length });
  list.innerHTML = '';
  this._setMoveFilterVisible?.(false);
  const fromCode = this.currentChannel;
  for (const ch of this._forumMoveTargets()) {
    const btn = document.createElement('button');
    btn.className = 'move-msg-channel-item';
    btn.textContent = `🗂️ ${ch.name}`;
    btn.addEventListener('click', () => {
      modal.style.display = 'none';
      this.socket.emit('move-messages', { messageIds: ids, fromChannel: fromCode, toChannel: ch.code }, (resp) => {
        if (resp && resp.error) this._showToast(resp.error, 'error');
        else if (resp && resp.success) this._showToast(ids.length === 1 ? t('forum.move_topic_done', { name: ch.name }) : t('forum.move_topics_done', { n: resp.moved, name: ch.name }), 'success');
        done?.();
      });
    });
    list.appendChild(btn);
  }
  modal.style.display = 'flex';
},

_forumSelectAll() {
  const all = this._forumAllSelected();
  for (const el of document.querySelectorAll('#forum-topics .forum-topic')) {
    if (!all && this._moveSelectedIds.size >= 200) return this._showToast(t('modals.move_messages.max_messages', { max: 200 }), 'error');
    if (this._moveSelectedIds.has(parseInt(el.dataset.msgId)) === all) this._toggleMoveSelect(el);
  }
},

_forumAllSelected() {
  const cards = [...document.querySelectorAll('#forum-topics .forum-topic')];
  return cards.length > 0 && cards.every(el => this._moveSelectedIds.has(parseInt(el.dataset.msgId)));
},

_forumSyncSelectAll() {
  const btn = document.getElementById('move-msg-all-btn');
  if (!btn) return;
  btn.style.display = this._forumActive && !this._moveSourceThread && this._isForumChannel(this._moveSourceChannel || this.currentChannel) ? '' : 'none';
  btn.textContent = t(this._forumAllSelected() ? 'forum.select_none' : 'forum.select_all');
},

// The body of a topic changed, from the composer or the ordinary edit path:
// rebuild its card so the title, snippet and thumbnail follow. Returns true
// when the topic is on screen.
_forumApplyContentEdit(messageId, content, editedBy) {
  const topic = this._forumTopics && this._forumTopics.get(messageId);
  if (!topic) return false;
  topic.content = content;
  topic.edited_at = new Date().toISOString();
  topic.edited_by_name = editedBy || null;
  if (this._activeThreadParent === messageId) { this._forumThreadRenderTopic?.(); this._forumApplyThreadChrome(messageId); }
  const el = document.querySelector(`#forum-topics [data-msg-id="${messageId}"]`);
  if (el) el.replaceWith(this._createForumTopicEl(topic));
  this._lazyMedia && this._lazyPump && this._lazyPump();
  return true;
},

_forumAgo(date) {
  const s = Math.max(0, (Date.now() - date.getTime()) / 1000);
  if (s < 60) return t('forum.just_now');
  if (s < 3600) return t('forum.minutes_ago', { n: Math.floor(s / 60) });
  if (s < 86400) return t('forum.hours_ago', { n: Math.floor(s / 3600) });
  if (s < 86400 * 30) return t('forum.days_ago', { n: Math.floor(s / 86400) });
  return this._fmtDate(date);
},

// A new top-level message in a forum is a new topic: it goes on top.
_forumInsertTopic(msg) {
  const grid = document.getElementById('forum-topics');
  if (!grid || !msg || msg.thread_id) return;
  if (this._forumTopicHidden(msg)) return;
  const p = this._forumPrefs();
  if (p.tags.length) {
    const has = Array.isArray(msg.tags) ? msg.tags : [];
    const ok = p.tagMode === 'all' ? p.tags.every(x => has.includes(x)) : p.tags.some(x => has.includes(x));
    if (!ok) return;
  }
  this._forumTopics && this._forumTopics.set(msg.id, msg);
  grid.querySelector(`[data-msg-id="${msg.id}"]`)?.remove();
  const el = this._createForumTopicEl(msg);
  const firstUnpinned = [...grid.children].find(c => !c.classList.contains('forum-topic-pinned'));
  grid.insertBefore(el, firstUnpinned || null);
  document.querySelector('#messages .forum-empty-hint')?.remove();
  this._lazyMedia && this._lazyPump && this._lazyPump();
},

// A reply landed: refresh the count and, in activity order, move the topic up.
_forumBump(parentId, thread) {
  const grid = document.getElementById('forum-topics');
  if (!grid) return;
  const el = grid.querySelector(`[data-msg-id="${parentId}"]`);
  const topic = this._forumTopics && this._forumTopics.get(parentId);
  if (!el || !topic) { this._forumReload(); return; }
  // A reply from someone else lights the card up unless that thread is the
  // one open on screen; your own reply never does (#5641).
  const mine = thread && this.user && thread.senderId === this.user.id;
  const watching = this._activeThreadParent === parentId && document.getElementById('thread-panel')?.style.display !== 'none';
  const unread = thread ? (!mine && !watching) : !!(topic.thread && topic.thread.unread);
  // Seen live in the open panel: tell the server so it stays read after a reload.
  if (thread && watching && !mine) this.socket.emit('mark-thread-read', { parentId });
  const muted = !!(topic.thread && topic.thread.muted);
  if (thread) topic.thread = { ...thread, unread, ...(muted ? { muted } : {}) };
  else topic.thread = { ...(topic.thread || {}), count: ((topic.thread && topic.thread.count) || 0) + 1, lastReplyAt: new Date().toISOString(), unread };
  const fresh = this._createForumTopicEl(topic);
  el.replaceWith(fresh);
  if (this._forumPrefs().sort === 'active' && !topic.pinned && !topic.closed) {
    const firstUnpinned = [...grid.children].find(c => !c.classList.contains('forum-topic-pinned'));
    if (firstUnpinned && firstUnpinned !== fresh) grid.insertBefore(fresh, firstUnpinned);
  }
  this._lazyMedia && this._lazyPump && this._lazyPump();
},

// Unread dots follow the account: opening a topic here, or on another
// device, and Mark all read both clear them (#5641).
_forumMarkTopicRead(parentId) {
  const topic = this._forumTopics && this._forumTopics.get(parentId);
  if (!topic || !topic.thread || !topic.thread.unread) return;
  topic.thread.unread = false;
  const el = document.querySelector(`#forum-topics [data-msg-id="${parentId}"]`);
  if (el) el.replaceWith(this._createForumTopicEl(topic));
  this._lazyMedia && this._lazyPump && this._lazyPump();
},

_forumMarkAllRead(code) {
  if (code && code !== this.currentChannel) return;
  if (!this._forumActive || !this._forumTopics) return;
  for (const [id, topic] of this._forumTopics) {
    if (topic.thread && topic.thread.unread) this._forumMarkTopicRead(id);
  }
},

_forumApplyTopicUpdate(data) {
  const topic = this._forumTopics && this._forumTopics.get(data.messageId);
  if (!topic) return;
  topic.title = data.title || null;
  topic.tags = Array.isArray(data.tags) ? data.tags : [];
  const wasClosed = !!topic.closed;
  if (typeof data.closed === 'boolean') { topic.closed = data.closed; topic.closedByMod = !!data.closedByMod; }
  // The topic's thread, if it is open, locks or unlocks with it.
  if (typeof data.closed === 'boolean' && this._activeThreadParent === data.messageId) this._applyThreadClosed?.(data.closed);
  if (typeof data.nsfw === 'boolean') topic.nsfw = data.nsfw;
  // Marked NSFW while this reader hides NSFW: the card goes away (#5633).
  if (this._forumTopicHidden(topic)) { this._forumReload(); return; }
  // Closing or reopening moves the card between the open and closed groups,
  // so the list is rebuilt rather than the card swapped in place (#5624).
  if (!!topic.closed !== wasClosed) { this._forumReload(); return; }
  const el = document.querySelector(`#forum-topics [data-msg-id="${data.messageId}"]`);
  if (el) el.replaceWith(this._createForumTopicEl(topic));
},

_forumLoadMore() {
  const grid = document.getElementById('forum-topics');
  const last = grid && grid.lastElementChild;
  if (!last || this._forumLoadingMore) return;
  this._forumLoadingMore = true;
  const btn = document.getElementById('forum-load-more');
  if (btn) btn.disabled = true;
  this.socket.emit('get-messages', this._getMessagesParams(this.currentChannel, { before: parseInt(last.dataset.msgId, 10) }));
},

_forumAppendOlder(messages) {
  const grid = document.getElementById('forum-topics');
  const btn = document.getElementById('forum-load-more');
  if (btn) btn.disabled = false;
  if (!grid) return;
  const list = (messages || []).filter(m => m && !m.thread_id);
  // The server hands older pages newest-first for chronological chat and the
  // client reverses them; a forum page arrives already in display order.
  for (const m of list) {
    if (grid.querySelector(`[data-msg-id="${m.id}"]`)) continue;
    if (this._forumTopicHidden(m)) continue;
    this._forumTopics && this._forumTopics.set(m.id, m);
    grid.appendChild(this._createForumTopicEl(m));
  }
  if (btn && list.length < 80) btn.style.display = 'none';
  this._lazyMedia && this._lazyPump && this._lazyPump();
},

// ── New Post composer ──────────────────────────────────────

_openForumComposer(existing = null, draft = null) {
  const code = this.currentChannel;
  const tags = this._forumTagsOf(code);
  draft = existing ? null : (draft || this._forumDraftGet(code));
  const picked = new Set(existing && Array.isArray(existing.tags) ? existing.tags : ((draft && draft.tags) || []).filter(n => tags.some(tg => tg.name === n)));
  // The author can rewrite the body from here too; it goes through the
  // ordinary edit path, so it gets the same checks as any message (#5650).
  // So can the co-hosts the author picked (#6042).
  const mine = !!(existing && this.user && existing.user_id === this.user.id);
  const canEditBody = mine || !!(existing && this._forumIsCohost(existing));
  const canClose = !!(existing && this._forumCanEditTopic(existing));
  const maxChars = parseInt(this.serverSettings?.max_message_chars) || 2000;
  // Pictures and files go into the body where the cursor is, each on a line
  // of its own, so a post can be text with pictures between it (#5689, #5690).
  // The pictures in the body show under it, the thumbnail marked, so a bare
  // /uploads/ line does not leave the poster guessing what the card will show.
  const attachRow = `<div class="forum-attach-row"><button type="button" class="btn-sm forum-attach-btn" id="forum-post-attach">📎 ${t('forum.attach_file')}</button><input type="file" id="forum-post-file" multiple hidden><small class="settings-hint">${t('forum.attach_hint_inline')}</small></div><div class="forum-thumb-preview" id="forum-post-thumbs"></div>`;
  const bodyField = !existing
    ? `<label class="forum-field"><span>${t('forum.body')}</span><textarea id="forum-post-body" rows="6" placeholder="${t('forum.body_placeholder')}">${draft ? this._escapeHtml(draft.body || '') : ''}</textarea></label>${attachRow}`
    : (canEditBody ? `<label class="forum-field"><span>${t('forum.body')}</span><textarea id="forum-post-body" rows="6" maxlength="${maxChars}">${this._escapeHtml(existing.content || '')}</textarea></label>${attachRow}` : '');
  // Deleting a topic from here too: a gallery card is nearly all picture, and
  // right-clicking the picture gets the image menu, not the topic's (#5690).
  const canDelete = !!(existing && this.user && (existing.user_id === this.user.id || this.user.isAdmin || this._canModerate?.() || this._hasPerm?.('delete_message')));
  const overlay = document.createElement('div');
  overlay.className = 'modal-overlay';
  overlay.id = 'forum-post-modal';
  overlay.innerHTML = `
    <div class="modal forum-post-modal">
      <div class="modal-header forum-modal-header"><h3>${existing ? t('forum.edit_post') : t('forum.new_post')}</h3><button class="modal-close" type="button">&times;</button></div>
      <div class="modal-body">
        <label class="forum-field"><span>${t('forum.title')}</span><input type="text" id="forum-post-title" maxlength="120" placeholder="${t('forum.title_placeholder')}" value="${this._escapeHtml((existing ? existing.title : draft && draft.title) || '')}"></label>
        ${bodyField}
        ${tags.length ? `<div class="forum-field"><span>${t('forum.tags')} <small>${t('forum.tags_hint')}</small></span><div class="forum-tag-picker">${tags.map(tg => `<button type="button" class="forum-tag-chip${picked.has(tg.name) ? ' active' : ''}" data-tag="${this._escapeHtml(tg.name)}">${tg.emoji ? this._escapeHtml(tg.emoji) + ' ' : ''}${this._escapeHtml(tg.name)}</button>`).join('')}</div></div>` : ''}
        ${mine ? this._forumCohostFieldHtml() : ''}
        ${existing && !canClose ? '' : `<label class="forum-field forum-field-closed forum-field-nsfw"><span><input type="checkbox" id="forum-post-nsfw"${(existing || draft) && (existing || draft).nsfw ? ' checked' : ''}> 🔞 ${t('forum.mark_nsfw')}</span></label>`}
        ${canClose && this._forumCanSetClosed(existing) ? `<div class="forum-field forum-state-field"><span>${t('forum.state')}</span><div class="forum-state-switch" role="radiogroup" aria-label="${this._escapeHtml(t('forum.state'))}"><label><input type="radio" name="forum-post-state" value="open"${existing.closed ? '' : ' checked'}><span>🔓 ${t('forum.state_open')}</span></label><label><input type="radio" name="forum-post-state" id="forum-post-closed" value="closed"${existing.closed ? ' checked' : ''}><span>🔒 ${t('forum.closed')}</span></label></div><small>${t('forum.state_hint')}</small></div>` : ''}
      </div>
      <div class="modal-actions modal-footer">${canDelete ? `<button type="button" class="btn-sm btn-danger forum-post-delete" id="forum-post-delete">🗑️ ${t('forum.delete_topic')}</button>` : ''}<button type="button" class="btn-sm" id="forum-post-cancel">${t('modals.common.cancel')}</button><button type="button" class="btn-sm btn-accent" id="forum-post-go">${existing ? t('modals.common.save') : t('forum.post')}</button></div>
    </div>`;
  document.body.appendChild(overlay);
  let titleEl;
  const keep = () => !existing && this._forumDraftKeep(code, { title: titleEl.value, body: overlay.querySelector('#forum-post-body')?.value, tags: [...picked], nsfw: !!overlay.querySelector('#forum-post-nsfw')?.checked });
  const close = () => overlay.remove();
  overlay.querySelector('.modal-close').addEventListener('click', close);
  overlay.querySelector('#forum-post-cancel').addEventListener('click', () => { !existing && this._forumDraftKeep(code, null); close(); });
  overlay.addEventListener('click', (e) => { if (e.target === overlay) close(); });
  overlay.querySelectorAll('.forum-tag-chip').forEach(c => c.addEventListener('click', () => {
    const name = c.dataset.tag;
    if (picked.has(name)) picked.delete(name); else if (picked.size < 5) picked.add(name);
    c.classList.toggle('active', picked.has(name));
    keep();
  }));
  const saveCohosts = mine ? this._forumCohostField(overlay, existing) : null;
  const bodyInput = overlay.querySelector('#forum-post-body');
  if (bodyInput) {
    const fileInput = overlay.querySelector('#forum-post-file');
    const thumbs = overlay.querySelector('#forum-post-thumbs');
    const paintThumbs = () => this._forumComposerThumbs(bodyInput.value, thumbs);
    bodyInput.addEventListener('input', paintThumbs);
    paintThumbs();
    overlay.querySelector('#forum-post-attach')?.addEventListener('click', () => fileInput.click());
    fileInput.addEventListener('change', () => { this._forumUploadIntoBody(fileInput.files, bodyInput, code); fileInput.value = ''; });
    bodyInput.addEventListener('paste', (e) => {
      if (this._pasteIsLinkWithPreview(e)) return;
      const files = Array.from(e.clipboardData?.items || []).filter(i => i.kind === 'file').map(i => i.getAsFile()).filter(Boolean);
      if (!files.length) return;
      e.preventDefault();
      this._forumUploadIntoBody(files, bodyInput, code);
    });
    const modalEl = overlay.querySelector('.forum-post-modal');
    modalEl.addEventListener('dragover', (e) => { if (e.dataTransfer?.types?.includes('Files')) { e.preventDefault(); modalEl.classList.add('drag-over'); } });
    modalEl.addEventListener('dragleave', (e) => { if (!modalEl.contains(e.relatedTarget)) modalEl.classList.remove('drag-over'); });
    modalEl.addEventListener('drop', (e) => {
      if (!e.dataTransfer?.files?.length) return;
      e.preventDefault();
      modalEl.classList.remove('drag-over');
      this._forumUploadIntoBody(e.dataTransfer.files, bodyInput, code);
    });
  }
  overlay.querySelector('#forum-post-delete')?.addEventListener('click', async () => {
    if (!await this._showConfirmModal(t('confirm.delete_message'), await this._retentionNotice('delete', false), { danger: true, confirmLabel: t('msg_toolbar.delete') })) return;
    this.socket.emit('delete-message', { messageId: existing.id, attachments: this._getMessageAttachments?.(existing.id) });
    close();
  });
  titleEl = overlay.querySelector('#forum-post-title');
  titleEl.focus();
  overlay.addEventListener('input', keep);
  overlay.querySelector('#forum-post-go').addEventListener('click', () => {
    if (bodyInput && Number(bodyInput.dataset.uploading) > 0) { this._showToast(t('forum.wait_upload'), 'info'); return; }
    const title = titleEl.value.trim();
    if (existing) {
      const closedBox = overlay.querySelector('#forum-post-closed');
      const nsfwBox = overlay.querySelector('#forum-post-nsfw');
      this.socket.emit('set-topic-meta', { messageId: existing.id, title, tags: [...picked], closed: closedBox ? closedBox.checked : undefined, nsfw: nsfwBox ? nsfwBox.checked : undefined });
      saveCohosts?.();
      const bodyEl = overlay.querySelector('#forum-post-body');
      if (bodyEl) {
        const body = bodyEl.value.trim();
        if (body && body !== String(existing.content || '').trim()) {
          this._lastEditDraft = { at: Date.now(), reopen: () => {
            if (code !== this.currentChannel || document.getElementById('forum-post-modal')) return null;
            // From the text as it is now, in case a co-host changed it.
            const latest = this._forumTopics?.get(existing.id) || existing;
            this._openForumComposer({ ...latest, title });
            const box = document.getElementById('forum-post-body');
            if (box) box.value = body;
            return box;
          } };
          this.socket.emit('edit-message', { messageId: existing.id, content: body, channelCode: code, was: String(existing.content || '') });
        }
      }
      close();
      return;
    }
    const body = overlay.querySelector('#forum-post-body').value.trim();
    if (!title && !body) { titleEl.focus(); return; }
    const nsfw = !!overlay.querySelector('#forum-post-nsfw')?.checked;
    // Kept for a moment so a refusal can reopen the post as it was (#5742).
    this._forumPostDraft = { code, title, body, tags: [...picked], nsfw, at: Date.now() };
    this._forumDraftKeep(code, null);
    // Blog mode: several pictures or files in one new post become one piece
    // each, so every one can be tagged and commented on (#5763). The post
    // keeps its text and the first file; the rest follow as the author's own
    // additions once the post exists.
    const { first, rest } = this._forumBlogOn?.(code) ? this._forumSplitAttachments(body) : { first: body, rest: [] };
    if (rest.length) this._forumQueueBlogParts(code, rest);
    this.socket.emit('send-message', { code, content: first || title, title: title || undefined, tags: [...picked], nsfw });
    this.notifications && this.notifications.play && this.notifications.play('sent');
    close();
  });
},

// The pictures a post's body holds, as the New Post window shows them. The
// first is the topic card's thumbnail (_forumThumbOf); with none, a post
// that opens with a link uses the link's own picture, and otherwise the
// card shows the title alone.
_forumComposerThumbs(body, holder) {
  if (!holder) return;
  const pics = [];
  for (const word of String(body || '').split(/\s+/)) {
    const w = word.trim();
    if (!w || w.startsWith('e2e-img:') || w.startsWith('spoiler-img:')) continue;
    if (this._isImageUrl(w) && !pics.includes(w)) pics.push(w);
  }
  if (!pics.length) {
    holder.innerHTML = `<small class="settings-hint">${t('forum.thumb_none')}</small>`;
    return;
  }
  const shown = pics.slice(0, 6);
  holder.innerHTML = shown.map((url, i) => `<span class="forum-thumb-item${i === 0 ? ' forum-thumb-first' : ''}"><img ${this._imgSrcAttr(url)} alt="">${i === 0 ? `<span class="forum-thumb-badge">${t('forum.thumb_badge')}</span>` : ''}</span>`).join('')
    + (pics.length > shown.length ? `<span class="forum-thumb-more">+${pics.length - shown.length}</span>` : '');
},

// A line that is only an uploaded file: a picture's link, or a file line.
_forumSplitAttachments(body) {
  const isFile = (line) => /^(\/uploads\/\S+|\[file:[^\]]*\]\(\/uploads\/[^)]+\))$/.test(line.trim());
  const lines = String(body || '').split(/\r?\n/);
  const keep = [];
  const rest = [];
  let seenFile = false;
  for (const line of lines) {
    if (isFile(line)) {
      if (!seenFile) { seenFile = true; keep.push(line); } else rest.push(line.trim());
    } else {
      keep.push(line);
    }
  }
  return { first: keep.join('\n').trim(), rest };
},

// Sends the extra pieces once this person's new post shows up in the forum.
_forumQueueBlogParts(code, parts) {
  const mine = this.user && this.user.id;
  const onNew = (data) => {
    const m = data && data.message;
    if (!m || data.channelCode !== code || m.user_id !== mine || m.thread_id) return;
    clearTimeout(timer);
    this.socket.off('new-message', onNew);
    // Replies are capped at 10 every 10 seconds, so past 8 they are spaced out.
    parts.forEach((content, i) => setTimeout(() => this.socket.emit('send-thread-message', { parentId: m.id, content }), i < 8 ? 0 : (i - 7) * 1100));
  };
  const timer = setTimeout(() => this.socket.off('new-message', onNew), 15000);
  this.socket.on('new-message', onNew);
},

// Upload files from the New Post or Edit post window and put each one in the
// body at the cursor, on a line of its own: the picture's link, or a file line
// in the same form the message box sends (#5689, #5690).
async _forumUploadIntoBody(fileList, textarea, code) {
  const files = Array.from(fileList || []);
  if (!files.length || !textarea) return;
  const ch = this.channels?.find(c => c.code === code);
  if (ch && ch.media_enabled === 0) { this._showToast(t('media.uploads_disabled'), 'error'); return; }
  const maxMb = this._uploadCapMb();
  const busy = (d) => { textarea.dataset.uploading = String(Math.max(0, (Number(textarea.dataset.uploading) || 0) + d)); };
  for (const file of files) {
    if (file.size > maxMb * 1024 * 1024) { this._showToast(t('media.file_too_large', { maxMb }), 'error'); continue; }
    busy(1);
    try {
      const raster = /^image\/(jpeg|png|gif|webp)$/.test(file.type || '');
      const fd = new FormData();
      fd.append('scope', 'channel');
      fd.append(raster ? 'image' : 'file', file);
      const data = await this._uploadWithProgress(raster ? '/api/upload' : '/api/upload-file', fd);
      if (!data || data.error || !data.url) { this._showToast((data && data.error) || t('toasts.upload_failed'), 'error'); continue; }
      let line = data.url;
      if (!raster && !data.isImage) {
        const name = String(data.originalName || file.name || 'file').replace(/[\[\]()|\r\n]/g, '_');
        line = `[file:${name}](${data.url}|${this._formatFileSize(data.fileSize || file.size)})`;
      }
      if (!textarea.isConnected) continue;
      const v = textarea.value;
      const at = typeof textarea.selectionStart === 'number' ? textarea.selectionStart : v.length;
      const before = v.slice(0, at), after = v.slice(at);
      const insert = (before && !before.endsWith('\n') ? '\n' : '') + line + (after.startsWith('\n') ? '' : '\n');
      textarea.value = before + insert + after;
      const caret = before.length + insert.length;
      textarea.setSelectionRange(caret, caret);
      textarea.focus();
      textarea.dispatchEvent(new Event('input'));
    } catch (err) {
      if (!err?.aborted) this._showToast(err?.message || t('toasts.upload_failed'), 'error');
    } finally {
      busy(-1);
    }
  }
},

// The server refused a New Post just sent: open it again with what was
// written, unless the forum was left or the window is already open (#5742).
_forumRestoreDraft() {
  const d = this._forumPostDraft;
  this._forumPostDraft = null;
  if (!d || Date.now() - d.at > 15000) return;
  d.code !== this.currentChannel ? this._forumDraftKeep(d.code, d) : (!document.getElementById('forum-post-modal') && (this._openForumComposer(null, d), this._refusedBox = document.getElementById('forum-post-body')));
},

_forumEditTopicMeta(messageId) {
  const topic = this._forumTopics && this._forumTopics.get(messageId);
  if (topic) this._openForumComposer(topic);
},

// Admins keep the tag list in Channel Functions: one tag per line, an
// emoji first if you want one ("🎨 Art").
async _forumEditTags(code) {
  const current = this._forumTagsOf(code).map(tg => (tg.emoji ? `${tg.emoji} ${tg.name}` : tg.name)).join('\n');
  const raw = await this._showPromptModal(t('forum.tags_editor_title'), t('forum.tags_editor_hint'), current);
  if (raw == null) return;
  const tags = String(raw).split(/\r?\n|,/).map(s => s.trim()).filter(Boolean).map(s => {
    const m = /^(\p{Extended_Pictographic}(?:️|‍\p{Extended_Pictographic})*)\s+(.+)$/u.exec(s);
    return m ? { emoji: m[1], name: m[2].trim() } : { name: s };
  });
  this.socket.emit('set-forum-tags', { code, tags });
},

// ── Settings search (Ctrl+F inside Settings) ───────────────

_setupSettingsSearch() {
  const nav = document.getElementById('settings-nav');
  const modal = document.getElementById('settings-modal');
  if (!nav || !modal || document.getElementById('settings-search')) return;
  const wrap = document.createElement('div');
  wrap.className = 'settings-search-wrap';
  wrap.innerHTML = `<input type="search" id="settings-search" class="settings-search" placeholder="${t('settings.search_placeholder')}" autocomplete="off">`;
  nav.insertBefore(wrap, nav.firstChild);
  const input = wrap.querySelector('input');
  const apply = () => {
    const q = input.value.trim().toLowerCase();
    modal.querySelectorAll('.settings-section:not(#admin-mod-panel), #admin-mod-panel > .admin-settings').forEach(sec => {
      const navItem = sec.id ? nav.querySelector(`.settings-nav-item[data-target="${sec.id}"]`) : null;
      // A section this person cannot use (desktop-only in a browser, for
      // one) is not a result: search used to show it with dead buttons.
      const usable = !q || !navItem || navItem.style.display !== 'none';
      const hit = usable && (!q || sec.textContent.toLowerCase().includes(q));
      sec.classList.toggle('settings-search-hidden', !hit);
      if (navItem) navItem.classList.toggle('settings-search-hidden', !hit);
    });
    nav.querySelectorAll('.settings-nav-group-label').forEach(label => {
      let sib = label.nextElementSibling, any = false;
      while (sib && !sib.classList.contains('settings-nav-group-label')) { if (sib.classList.contains('settings-nav-item') && !sib.classList.contains('settings-search-hidden')) any = true; sib = sib.nextElementSibling; }
      label.classList.toggle('settings-search-hidden', !any && !!q);
    });
    modal.querySelectorAll('.settings-body').forEach(body => { body.scrollTop = 0; });
  };
  input.addEventListener('input', apply);
  modal.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && this._shortcutKey(e) === 'f') { e.preventDefault(); input.focus(); input.select(); }
    if (e.key === 'Escape' && document.activeElement === input && input.value) { e.stopPropagation(); input.value = ''; apply(); }
  });
},

// ── Full-width topic view (#5659) ──────────────────────────
// Opening a topic from a forum used to slide out the same narrow thread
// panel a chat message gets, which read as a room inside a room. A forum
// topic now takes the whole chat column, with a title bar naming the
// channel, the topic, its tags and flags, and shows the whole first post
// above the replies. A button on the bar switches back to the side panel,
// and the choice sticks.

_forumTopicFullPref() {
  return localStorage.getItem('haven_forum_topic_full') !== '0';
},

_forumApplyThreadChrome(parentId) {
  const panel = document.getElementById('thread-panel');
  const bar = document.getElementById('thread-forum-bar');
  const icon = panel && panel.querySelector('.thread-panel-icon');
  if (!panel || !bar) return;
  const topic = parentId && this._forumActive && this._forumTopics ? this._forumTopics.get(parentId) : null;
  if (!topic) {
    panel.classList.remove('thread-panel-forum');
    panel.style.removeProperty('--thread-forum-left');
    panel.style.removeProperty('--thread-forum-right');
    bar.style.display = 'none';
    bar.innerHTML = '';
    if (icon) icon.textContent = '🧵';
    return;
  }
  const full = this._forumTopicFullPref();
  panel.classList.toggle('thread-panel-forum', full);
  this._forumWatchChatColumn();
  this._forumSyncThreadEdges();

  const ch = this.channels.find(c => c.code === this.currentChannel);
  const title = document.getElementById('thread-panel-title');
  if (title) title.textContent = ch ? ch.name : t('thread_runtime.title');
  if (icon) icon.textContent = '🗂️';

  const tagsOf = this._forumTagsOf();
  const tags = Array.isArray(topic.tags) ? topic.tags : [];
  const thumb = this._forumThumbOf(topic);
  const flags = [
    topic.nsfw ? `<span class="forum-tag forum-tag-nsfw" title="${this._escapeHtml(t('forum.nsfw'))}">🔞</span>` : '',
    topic.is_archived ? `<span class="forum-tag forum-tag-protected" title="${this._escapeHtml(t('app.messages.protected'))}">🛡️</span>` : '',
    topic.closed ? `<span class="forum-tag forum-tag-closed">✔ ${t('forum.closed')}</span>` : '',
    topic.pinned ? `<span class="forum-tag forum-tag-pinned">📌 ${t('forum.pinned')}</span>` : '',
    ...tags.map(name => { const tg = tagsOf.find(x => x.name === name); return `<span class="forum-tag">${tg && tg.emoji ? this._escapeHtml(tg.emoji) + ' ' : ''}${this._escapeHtml(name)}</span>`; }),
  ].join('');
  const when = new Date(topic.created_at);
  bar.innerHTML = `
    ${thumb ? `<div class="thread-forum-thumb"><img ${this._imgSrcAttr(thumb)} alt=""></div>` : ''}
    <div class="thread-forum-text">
      <div class="thread-forum-title">${this._escapeHtml(this._forumTitleOf(topic))}</div>
      ${flags ? `<div class="forum-topic-tags thread-forum-tags">${flags}</div>` : ''}
      <div class="thread-forum-meta">${this._escapeHtml(topic.username || '')}${this._forumCohostsHtml(topic)} · <span title="${this._escapeHtml(this._fmtDateTime(when))}">${this._forumAgo(when)}</span>${this._forumEditedHtml(topic)}${this._forumVotesHtml ? this._forumVotesHtml(topic) : ''}</div>
    </div>
    ${this._forumCanSetClosed(topic) ? this._forumCloseButtonHtml(topic) : ''}
    <button type="button" class="btn-sm thread-forum-layout" title="${this._escapeHtml(t(full ? 'thread_runtime.forum_side_title' : 'thread_runtime.forum_full_title'))}">${t(full ? 'thread_runtime.forum_side' : 'thread_runtime.forum_full')}</button>`;
  bar.style.display = 'flex';
  this._forumBindVotes?.(bar, topic);
  bar.querySelector('.forum-close-btn')?.addEventListener('click', () => this._forumSetClosed(topic, !topic.closed));
  bar.querySelector('.thread-forum-layout').addEventListener('click', () => {
    localStorage.setItem('haven_forum_topic_full', full ? '0' : '1');
    this._forumApplyThreadChrome(parentId);
  });
},

// The panel is fixed to the window, so both its edges are copied from the
// chat column and kept there while the column moves or changes size. The
// right edge used to stay at the side panel's width (or the window's edge),
// so the forum showed through on one side or the member list was covered.
_forumSyncThreadEdges() {
  const panel = document.getElementById('thread-panel');
  if (!panel || !panel.classList.contains('thread-panel-forum')) return;
  const column = document.querySelector('.main') || document.querySelector('.channel-header');
  if (!column) return;
  const r = column.getBoundingClientRect();
  const vw = document.documentElement.clientWidth || window.innerWidth;
  const left = Math.max(0, Math.round(r.left));
  const right = Math.max(0, Math.round(vw - r.right));
  // Written only when they change: this runs on every transition end.
  if (panel.style.getPropertyValue('--thread-forum-left') !== left + 'px') panel.style.setProperty('--thread-forum-left', left + 'px');
  if (panel.style.getPropertyValue('--thread-forum-right') !== right + 'px') panel.style.setProperty('--thread-forum-right', right + 'px');
},

// What moves the chat column: the window, dragging the sidebar or the member
// list (#5755), collapsing or hiding the member list, and layout mods that
// reorder or restyle the columns. Bound once; each check is cheap and does
// nothing unless a topic is open full width.
_forumWatchChatColumn() {
  if (this._forumThreadResizeBound) return;
  this._forumThreadResizeBound = true;
  const sync = () => this._forumSyncThreadEdges();
  window.addEventListener('resize', sync);
  // Collapsing the member list can animate; measure again once it settles.
  document.addEventListener('transitionend', sync, true);
  const column = document.querySelector('.main');
  if (column && typeof ResizeObserver === 'function') new ResizeObserver(sync).observe(column);
  if (typeof MutationObserver === 'function') {
    const mo = new MutationObserver(sync);
    // The row holding the columns, and the page's styles: a mod that
    // reorders the columns or adds a stylesheet can move the chat column
    // without changing its size, which the ResizeObserver would miss.
    const row = column && column.parentElement;
    if (row) mo.observe(row, { attributes: true, attributeFilter: ['class', 'style'], childList: true });
    [document.documentElement, document.body].forEach(el => mo.observe(el, { attributes: true, attributeFilter: ['class', 'style'] }));
    mo.observe(document.head, { childList: true });
    for (const id of ['right-sidebar', 'sb-sidebar-panel']) {
      const el = document.getElementById(id);
      if (el) mo.observe(el, { attributes: true, attributeFilter: ['class', 'style', 'hidden'] });
    }
    const sidebar = document.querySelector('.sidebar');
    if (sidebar) mo.observe(sidebar, { attributes: true, attributeFilter: ['class', 'style', 'hidden'] });
  }
},

// The whole first post, rendered like a message, above the replies.
_forumThreadRenderTopic() {
  const container = document.getElementById('thread-messages');
  if (!container) return;
  container.querySelector('.thread-topic-body')?.remove();
  const parentId = this._activeThreadParent;
  const topic = parentId && this._forumActive && this._forumTopics ? this._forumTopics.get(parentId) : null;
  if (!topic) return;
  const body = document.createElement('div');
  body.className = 'thread-topic-body message-content';
  // A blog post keeps one piece per picture, never a grid (#5763, #5799).
  this._mediaGridOff = !!this._forumBlogOn?.();
  const html = this._formatContent(topic.content || '');
  this._mediaGridOff = false;
  body.innerHTML = html + (this._renderAttachmentTags ? this._renderAttachmentTags(topic.attachmentTags) : '');
  container.prepend(body);
  // The same video player or link card the post gets in chat (#5745).
  this._fetchLinkPreviews?.(body);
  this._lazyMedia && this._lazyPump && this._lazyPump();
},

// ── NSFW channels ──────────────────────────────────────────

_hideNsfw() {
  return localStorage.getItem('haven_hide_nsfw') === 'true';
},

// The blur on NSFW topics is on unless switched off in Settings (#5633).
_blurNsfw() {
  try { return localStorage.getItem('haven_blur_nsfw') !== 'false'; } catch { return true; }
},

// A topic marked NSFW is left out of the forum for anyone who hides NSFW
// channels; it is the same switch (#5633).
_forumTopicHidden(msg) {
  return !!(msg && msg.nsfw && this._hideNsfw());
},

_setHideNsfw(v) {
  const val = v ? 'true' : 'false';
  try { localStorage.setItem('haven_hide_nsfw', val); } catch { /* storage blocked (private mode): nothing is remembered, nothing else breaks */ }
  if (this._userPrefs) this._userPrefs.hide_nsfw = val;
  this.socket?.emit('set-preference', { key: 'hide_nsfw', value: val });
  const toggle = document.getElementById('hide-nsfw-channels');
  if (toggle) toggle.checked = !!v;
  if (this._renderChannels) this._renderChannels();
  if (this._forumActive && this._forumReload) this._forumReload();
},

};
