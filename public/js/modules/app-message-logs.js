// Message Logs in Server Admin, Audit Log: deleted and edited messages Haven
// keeps for moderators (src/messageLogStore.js). Everything, only deletions
// or only edits, narrowed to one member with the same lookup as the audit
// log. Each entry shows who wrote it, where, who deleted it and how, every
// earlier version of an edit, and its files: pictures and videos played in
// place, all of them named with where they sit on disk.

export default {

// Whether a channel (the open one by default) is a DM or group DM, where
// nothing is logged.
_inDmChannel(code = this.currentChannel) {
  const ch = this.channels?.find(c => c.code === code);
  return !!(ch && (ch.is_dm || ch.is_group));
},

// The note shown on deleting a message ('delete'), an account ('account')
// or setting a self-destruct timer ('timer') while Haven logs messages:
// how long moderators keep it, and for the first two how many of yours a
// moderator preserved. Empty when nothing is logged or in a DM.
async _retentionNotice(kind, inDm = false) {
  const days = this._loggingDays?.() || 0;
  if (!days || inDm) return '';
  if (kind === 'timer') return t('message_logs.notice_timer', { days });
  const parts = [t(kind === 'account' ? 'message_logs.notice_account' : 'message_logs.notice_delete', { days })];
  const count = await new Promise((resolve) => {
    const done = setTimeout(() => resolve(0), 3000);
    this.socket.emit('get-my-preserved-count', (r) => { clearTimeout(done); resolve(r?.count || 0); });
  });
  if (count > 0) parts.push(t('message_logs.notice_preserved', { count }));
  return parts.join(' ');
},

// Opens the message logs on everything kept from one member.
_openMessageLogsFor(userId) {
  this.socket.emit('search-members', { query: String(userId), idOnly: true }, (resp) => {
    const member = resp?.results?.find(m => m.id === userId) || { id: userId, displayName: `ID ${userId}` };
    this._messageLogsOpenFor?.({ member, kind: 'all' });
  });
},

_setupMessageLogs() {
  if (this._messageLogsSetup) return;
  this._messageLogsSetup = true;

  const modal = document.getElementById('message-logs-modal');
  const listEl = document.getElementById('message-logs-list');
  const kindEl = document.getElementById('message-logs-kind');
  const moreBtn = document.getElementById('message-logs-load-more');
  const wipeBtn = document.getElementById('message-logs-wipe-btn');
  if (!modal || !listEl) return;

  let entries = [];
  let cursor = null;
  // Message ids from a jump link: only those, until Show everything.
  let linked = null;
  const linkedBar = document.getElementById('message-logs-linked');
  const esc = (v) => this._escapeHtml(String(v ?? ''));
  const time = (iso) => {
    if (!iso) return '';
    const date = new Date(iso.endsWith('Z') ? iso : iso + 'Z');
    // A stamp that does not parse is shown as it was stored.
    return Number.isNaN(date.getTime()) ? iso : this._fmtDateTime(date);
  };
  // Stored text as it was, with file links and bare upload paths shortened
  // to the file's name; the files themselves are shown below.
  const text = (s, entry) => {
    let out = String(s ?? '').replace(/\[file:([^\]]+)\]\(\/uploads\/[^)]*\)/g, '📎 $1');
    for (const f of entry?.files || []) out = out.split(`/uploads/${f.path}`).join(`📎 ${f.name}`);
    return esc(out);
  };
  const fileUrl = (entry, f) => `/api/message-logs/file?entry=${entry.id}&path=${encodeURIComponent(f.path)}&mt=${encodeURIComponent(this._mediaToken || '')}`;

  const lookup = this._attachMemberLookup(document.getElementById('message-logs-member'), document.getElementById('message-logs-id-only'), (m) => {
    if (wipeBtn) wipeBtn.style.display = m && this.user?.isAdmin ? '' : 'none';
    if (m) setLinked(null);
    load(false);
  });
  const setLinked = (ids) => {
    linked = ids;
    if (linkedBar) linkedBar.style.display = ids ? '' : 'none';
  };

  const person = (p) => this._auditPersonHtml(p.display, p.username, p.id, p.deleted, 'audit-actor');
  const howText = (d) => {
    const name = d.by ? (d.by.display || d.by.username) : '';
    return t(`message_logs.how_${d.how}`, { name }) || d.how;
  };

  const filesHtml = (entry) => {
    if (!entry.files.length) return '';
    const items = entry.files.map((f) => {
      const onDisk = f.state === 'deleted' ? `uploads/deleted-attachments/${f.path}` : `uploads/${f.path}`;
      const type = f.type || '';
      let media = '';
      if (f.state === 'gone') media = `<div class="muted-text">${esc(t('message_logs.file_gone'))}</div>`;
      else if (type.startsWith('image/')) media = `<a href="${esc(fileUrl(entry, f))}" target="_blank" rel="noopener"><img class="message-log-media" src="${esc(fileUrl(entry, f))}" alt="${esc(f.name)}" loading="lazy"></a>`;
      else if (type.startsWith('video/')) media = `<video class="message-log-media" src="${esc(fileUrl(entry, f))}" controls preload="metadata"></video>`;
      else if (type.startsWith('audio/')) media = `<audio src="${esc(fileUrl(entry, f))}" controls preload="none"></audio>`;
      const name = f.state === 'gone' ? esc(f.name) : `<a href="${esc(fileUrl(entry, f))}" target="_blank" rel="noopener" download="${esc(f.name)}">📎 ${esc(f.name)}</a>`;
      return `<div class="message-log-file">${media}<div>${name}</div>${f.state === 'gone' ? '' : `<div class="message-log-path">${esc(t('message_logs.file_on_disk', { path: onDisk }))}</div>`}</div>`;
    }).join('');
    return `<div class="message-log-section"><div class="message-log-label">${esc(t('message_logs.files_heading'))}</div><div class="message-log-files">${items}</div></div>`;
  };

  const editsHtml = (entry) => {
    if (!entry.versions.length) return '';
    const rows = entry.versions.map((v, i) => `<tr>
        <td>${esc(i === 0 ? t('message_logs.version_original') : t('message_logs.version_n', { n: i }))}</td>
        <td class="message-log-text">${text(v.content, entry)}</td>
        <td>${esc(time(v.writtenAt))}</td>
        <td>${esc(time(v.replacedAt))}</td>
      </tr>`);
    const last = entry.deleted ? entry.deleted.content : entry.current;
    if (last != null) {
      rows.push(`<tr class="message-log-latest">
        <td>${esc(t(entry.deleted ? 'message_logs.version_deleted' : 'message_logs.version_now'))}</td>
        <td class="message-log-text">${text(last, entry)}</td>
        <td>${esc(time(entry.versions[entry.versions.length - 1].replacedAt))}</td>
        <td>${entry.deleted ? esc(time(entry.deleted.at)) : ''}</td>
      </tr>`);
    }
    return `<div class="message-log-section">
        <div class="message-log-label">${esc(t('message_logs.edits_heading'))}</div>
        <table class="message-log-edits">
          <thead><tr><th>${esc(t('message_logs.col_version'))}</th><th>${esc(t('message_logs.col_text'))}</th><th>${esc(t('message_logs.col_written'))}</th><th>${esc(t('message_logs.col_replaced'))}</th></tr></thead>
          <tbody>${rows.join('')}</tbody>
        </table>
        ${!entry.deleted && entry.current == null ? `<div class="muted-text">${esc(t('message_logs.message_gone'))}</div>` : ''}
      </div>`;
  };

  const deleteHtml = (entry) => (this.user?.isAdmin
    ? `<button class="btn-xs message-log-delete" data-delete-entry="${entry.id}">${esc(t('message_logs.delete_btn'))}</button>` : '');

  const preserveHtml = (entry) => {
    if (entry.preserved) {
      return `<span class="message-log-preserved" title="${esc(t('message_logs.preserve_hint'))}">📌 ${esc(t('message_logs.preserved_by', { name: entry.preserved.by || '', time: time(entry.preserved.at) }))}</span>
        ${this.user?.isAdmin ? `<button class="btn-xs" data-unpreserve="${entry.id}">${esc(t('message_logs.unpreserve_btn'))}</button>` : ''}`;
    }
    return `<button class="btn-xs" data-preserve="${entry.id}" title="${esc(t('message_logs.preserve_hint'))}">📌 ${esc(t('message_logs.preserve_btn'))}</button>`;
  };

  const entryHtml = (entry) => {
    const a = entry.author;
    const avatar = this._lookupAvatarHtml({ username: a.username, displayName: a.display, avatar: a.avatar, avatarShape: a.avatarShape });
    const where = entry.channel.name ? t('message_logs.in_channel', { channel: entry.channel.name }) : t('message_logs.deleted_channel');
    const status = entry.deleted
      ? `<div class="message-log-status deleted">🗑️ ${esc(howText(entry.deleted))} · ${esc(time(entry.deleted.at))}</div>`
      : '';
    const edited = entry.versions.length ? `<div class="message-log-status edited">✏️ ${esc(t('message_logs.edited_times', { count: entry.versions.length }))}</div>` : '';
    const body = entry.deleted && !entry.versions.length
      ? `<div class="message-log-text message-log-body">${text(entry.deleted.content, entry)}</div>` : '';
    return `<div class="message-log-entry" data-id="${entry.id}">
        <div class="message-log-head">
          ${avatar}
          <div class="message-log-who">
            <div>${a.id != null || a.username ? person(a) : `<span class="audit-actor">${esc(a.display || a.webhook || '')}</span>`} <span class="audit-action">${esc(where)}</span></div>
            <div class="audit-meta">${esc(t('message_logs.sent', { time: time(entry.sentAt) }))} · #${entry.messageId}</div>
          </div>
          <div class="message-log-actions">${preserveHtml(entry)}${deleteHtml(entry)}</div>
        </div>
        ${status}${edited}${body}${editsHtml(entry)}${filesHtml(entry)}
      </div>`;
  };

  const render = () => {
    if (!entries.length) {
      listEl.innerHTML = `<div class="audit-log-empty">${esc(t('message_logs.empty'))}</div>`;
    } else {
      listEl.innerHTML = entries.map(entryHtml).join('');
    }
    moreBtn.style.display = cursor ? '' : 'none';
  };

  const load = (append) => {
    if (!append) {
      entries = [];
      cursor = null;
      listEl.innerHTML = `<div class="audit-log-empty">${esc(t('message_logs.loading'))}</div>`;
    }
    this.socket.emit('get-message-logs', { kind: kindEl.value, userId: lookup.memberId(), messageIds: linked, before: append ? cursor : null }, (resp) => {
      if (!resp || resp.error) {
        listEl.innerHTML = `<div class="audit-log-empty">${esc(resp?.error || t('message_logs.load_failed'))}</div>`;
        moreBtn.style.display = 'none';
        return;
      }
      entries = entries.concat(resp.entries || []);
      cursor = resp.hasMore && entries.length ? entries[entries.length - 1].cursor : null;
      render();
    });
  };

  const setPreserved = (id, preserved) => {
    this.socket.emit('set-message-log-preserved', { id, preserved }, (resp) => {
      if (!resp || resp.error) return this._showToast?.(resp?.error || t('message_logs.failed'), 'error');
      load(false);
    });
  };

  listEl.addEventListener('click', async (e) => {
    const keep = e.target.closest('[data-preserve]');
    if (keep) return setPreserved(Number(keep.dataset.preserve), true);
    const del = e.target.closest('[data-delete-entry]');
    if (del) {
      if (!await this._confirm(t('message_logs.delete_confirm'), { danger: true })) return;
      this.socket.emit('delete-message-log-entry', { id: Number(del.dataset.deleteEntry) }, (resp) => {
        if (!resp || resp.error) return this._showToast?.(resp?.error || t('message_logs.failed'), 'error');
        this._showToast?.(t('message_logs.deleted_entry'), 'success');
        load(false);
      });
      return;
    }
    const drop = e.target.closest('[data-unpreserve]');
    if (drop && await this._confirm(t('message_logs.unpreserve_confirm'), { danger: true })) setPreserved(Number(drop.dataset.unpreserve), false);
  });
  wipeBtn?.addEventListener('click', async () => {
    const id = lookup.memberId();
    if (!id) return;
    const name = document.getElementById('message-logs-member').value || `ID ${id}`;
    if (!await this._confirm(t('message_logs.wipe_confirm', { name }), { danger: true })) return;
    this.socket.emit('wipe-member-message-logs', { userId: id }, (resp) => {
      if (!resp || resp.error) return this._showToast?.(resp?.error || t('message_logs.failed'), 'error');
      this._showToast?.(t('message_logs.wiped', { count: resp.removed }), 'success');
      load(false);
    });
  });
  kindEl.addEventListener('change', () => load(false));
  document.getElementById('message-logs-refresh-btn')?.addEventListener('click', () => load(false));
  moreBtn.addEventListener('click', () => load(true));
  document.getElementById('open-message-logs-btn')?.addEventListener('click', () => {
    setLinked(null);
    modal.style.display = 'flex';
    load(false);
  });
  document.getElementById('message-logs-show-all')?.addEventListener('click', () => { setLinked(null); load(false); });

  // Opened from a jump link: some messages, or everything a member had deleted.
  this._messageLogsOpenFor = ({ messageIds = null, member = null, kind = member ? 'deleted' : 'all' }) => {
    kindEl.value = kind;
    lookup.set(member);
    if (wipeBtn) wipeBtn.style.display = member && this.user?.isAdmin ? '' : 'none';
    setLinked(messageIds);
    modal.style.display = 'flex';
    load(false);
  };

  // Jump links in messages and embeds, and in the address when the app was
  // opened from one.
  const jump = (href) => {
    const m = /#(audit-log|message-log)\/(?:(member)\/)?([\d,]+)$/.exec(href || '');
    if (!m) return false;
    const ids = m[3].split(',').map(Number).filter(n => Number.isInteger(n) && n > 0);
    if (!ids.length) return false;
    if (m[1] === 'audit-log') this._openAuditLogAt?.(ids[0]);
    else if (m[2]) {
      this.socket.emit('search-members', { query: String(ids[0]), idOnly: true }, (resp) => {
        this._messageLogsOpenFor({ member: resp?.results?.find(r => r.id === ids[0]) || { id: ids[0], displayName: `ID ${ids[0]}` } });
      });
    } else this._messageLogsOpenFor({ messageIds: ids });
    return true;
  };
  document.addEventListener('click', (e) => {
    if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    const a = e.target.closest?.('a.haven-jump-link');
    if (!a || !jump(a.getAttribute('href'))) return;
    e.preventDefault();
    e.stopPropagation();
  }, true);
  if (jump(window.location.hash)) history.replaceState(null, '', window.location.pathname + window.location.search);
  document.getElementById('close-message-logs-btn')?.addEventListener('click', () => { modal.style.display = 'none'; });
  modal.addEventListener('click', (e) => { if (e.target === modal) modal.style.display = 'none'; });
},

};
