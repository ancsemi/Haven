const UPLOAD_PATH_RE = /\/uploads\/((?!(?:bot-audio|deleted-attachments|stickers)\/)(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_.-]+)/g;

const storage = require('../storage');
const { isSafeUploadRelPath } = storage;
const { releasableUploads } = require('./helpers');
const { reachableChannel } = require('./channelAccess');
const { clearChannelRuntimeState } = require('../channelRotation');
const protectedMessages = require('../protectedMessages');

// The files the messages in these channels point at, kept per author, read
// before the rows go. A file only goes with its own uploader's messages
// (releasableUploads), so posting another member's avatar or emoji in a
// channel of your own and deleting it cannot take that file from everyone.
function channelUploadsByAuthor(db, channelIds) {
  const byAuthor = new Map();
  const marks = channelIds.map(() => '?').join(',');
  const msgs = db.prepare(`SELECT user_id, content FROM messages WHERE channel_id IN (${marks})`).all(...channelIds);
  for (const row of msgs) {
    if (!Number.isInteger(row.user_id)) continue;
    const text = row.content || '';
    UPLOAD_PATH_RE.lastIndex = 0;
    let m;
    while ((m = UPLOAD_PATH_RE.exec(text)) !== null) {
      if (!isSafeUploadRelPath(m[1])) continue;
      if (!byAuthor.has(row.user_id)) byAuthor.set(row.user_id, new Set());
      byAuthor.get(row.user_id).add(m[1]);
    }
  }
  return byAuthor;
}

// After the delete: move out the files nothing else points at anymore. The
// same file can be linked from more than one message (a copy pasted image
// URL), so a file still used elsewhere stays. Mirrors auto-cleanup (#5423).
async function releaseChannelUploads(db, byAuthor, label) {
  for (const [authorId, rels] of byAuthor) {
    try {
      for (const rel of releasableUploads(db, [...rels], [authorId])) await storage.softDelete(rel);
    } catch (err) { console.warn(`${label} attachment cleanup failed:`, err.message); /* the files stay in uploads/; nothing is lost */ }
  }
}

function registerChannelDeletion(socket, ctx, _audit) {
  const { io, db, state, userHasPermission, broadcastChannelLists, botAudioManager } = ctx;

  // ── Delete channel ──────────────────────────────────────
  socket.on('delete-channel', async (data) => {
    if (!data || typeof data !== 'object') return;
    const delCode = typeof data.code === 'string' ? data.code.trim() : '';
    const delCh = delCode ? db.prepare('SELECT id, created_by, is_temp_voice FROM channels WHERE code = ?').get(delCode) : null;
    const isOwnTemp = delCh && delCh.is_temp_voice && delCh.created_by === socket.user.id;
    // Pass the channel so channel-scoped grants count. Without it this only saw
    // server-wide roles, so a channel creator holding delete_channel through the
    // channel's own role could not delete the channel they had just made, nor
    // its sub-channels. getChannelRoleChain walks parents, so a grant on the
    // parent covers its children too. (#5461)
    if (!socket.user.isAdmin && !isOwnTemp &&
        !userHasPermission(socket.user.id, 'delete_channel', delCh ? delCh.id : null)) {
      return socket.emit('error-msg', 'Only admins can delete channels');
    }

    const code = delCode;
    if (!code || !/^[a-f0-9]{8}$/i.test(code)) return;
    const channel = db.prepare('SELECT * FROM channels WHERE code = ?').get(code);
    if (!channel) return;
    // A DM is removed by its own people through delete-dm, never here: a
    // server-wide delete_channel is not a key to other people's DMs.
    if (channel.is_dm) return socket.emit('error-msg', 'Channel not found');
    if (!socket.user.isAdmin && !isOwnTemp && !reachableChannel(ctx, socket.user, channel.id)) {
      return socket.emit('error-msg', 'Channel not found');
    }

    // A parent goes with everything under it. The parent link is ON DELETE
    // SET NULL, so sub-channels used to survive their parent's deletion as
    // top-level channels nobody had asked for. The client warns before it
    // gets here and points at moving any sub-channel worth keeping first.
    const subChannels = db.prepare(
      'SELECT id, code, name FROM channels WHERE parent_channel_id = ?'
    ).all(channel.id);
    if (!socket.user.isAdmin) {
      for (const sub of subChannels) {
        if (!reachableChannel(ctx, socket.user, sub.id)) {
          return socket.emit('error-msg', 'This channel contains a sub-channel you cannot access');
        }
      }
    }
    const doomed = [...subChannels, channel]; // sub-channels first, then the parent
    const deletedCodes = doomed.map(c => c.code);
    const ids = doomed.map(c => c.id);
    // Protected messages outlive any delete, so a channel (or a sub-channel)
    // still holding one stays until they are unprotected.
    if (protectedMessages.protectedCount(db, ids)) return socket.emit('error-msg', protectedMessages.CHANNEL_REFUSAL);

    // Deleting a channel is deleting its messages in bulk, so their files go
    // too, as they do for a single message (#5487).
    let doomedUploads = new Map();
    try {
      doomedUploads = channelUploadsByAuthor(db, ids);
    } catch (err) {
      // Never block the delete; the channel's files just stay in uploads/.
      console.warn('delete-channel attachment scan failed:', err.message);
    }

    const deleteAll = db.transaction((chIds) => {
      for (const chId of chIds) {
        db.prepare('DELETE FROM reactions WHERE message_id IN (SELECT id FROM messages WHERE channel_id = ?)').run(chId);
        db.prepare('DELETE FROM pinned_messages WHERE channel_id = ?').run(chId);
        db.prepare('DELETE FROM messages WHERE channel_id = ?').run(chId);
        db.prepare('DELETE FROM channel_members WHERE channel_id = ?').run(chId);
        db.prepare('DELETE FROM channels WHERE id = ?').run(chId);
      }
    });
    deleteAll(ids);
    for (const deletedCode of deletedCodes) botAudioManager?.stopChannel(deletedCode, 'channel-deleted');
    broadcastChannelLists();

    await releaseChannelUploads(db, doomedUploads, 'delete-channel');

    for (const deletedCode of deletedCodes) {
      io.to(`channel:${deletedCode}`).to(`voice:${deletedCode}`).emit('channel-deleted', { code: deletedCode });
      clearChannelRuntimeState(state, deletedCode);
    }

    _audit({ actor: socket.user, action: 'channel_delete',
      target_type: 'channel', target_id: channel.id, target_name: channel.name,
      details: { code, parent_channel_id: channel.parent_channel_id || null,
        sub_channels: subChannels.map(s => ({ code: s.code, name: s.name })) } });
    for (const sub of subChannels) {
      _audit({ actor: socket.user, action: 'channel_delete',
        target_type: 'channel', target_id: sub.id, target_name: sub.name,
        details: { code: sub.code, parent_channel_id: channel.id, deleted_with_parent: code } });
    }
  });
}

function registerSubChannelDeletion(socket, ctx, _audit) {
  const { io, db, state, userHasPermission, broadcastChannelLists, botAudioManager } = ctx;

  socket.on('delete-sub-channel', async (data) => {
    if (!data || typeof data !== 'object') return;
    const code = typeof data.code === 'string' ? data.code.trim() : '';
    if (!code || !/^[a-f0-9]{8}$/i.test(code)) return;

    const channel = db.prepare('SELECT * FROM channels WHERE code = ?').get(code);
    if (!channel || !channel.parent_channel_id) {
      return socket.emit('error-msg', 'Sub-channel not found');
    }

    // Deleting a sub-channel destroys its history, so create_channel alone is
    // not enough: it takes delete_channel or managing that parent's
    // sub-channels, and you have to be in the sub-channel you delete (a
    // private one you cannot see is not yours to remove).
    const _canDeleteSub = socket.user.isAdmin || (
      !!reachableChannel(ctx, socket.user, channel.id) &&
      (userHasPermission(socket.user.id, 'delete_channel', channel.id) ||
       userHasPermission(socket.user.id, 'manage_sub_channels', channel.parent_channel_id))
    );
    if (!_canDeleteSub) {
      return socket.emit('error-msg', 'You don\'t have permission to delete sub-channels');
    }
    if (protectedMessages.protectedCount(db, [channel.id])) return socket.emit('error-msg', protectedMessages.CHANNEL_REFUSAL);

    // Its files go with it, as with delete-channel (#5783).
    let doomedUploads = new Map();
    try {
      doomedUploads = channelUploadsByAuthor(db, [channel.id]);
    } catch (err) {
      // Never block the delete; the sub-channel's files just stay in uploads/.
      console.warn('delete-sub-channel attachment scan failed:', err.message);
    }

    try {
      db.prepare('DELETE FROM reactions WHERE message_id IN (SELECT id FROM messages WHERE channel_id = ?)').run(channel.id);
      db.prepare('DELETE FROM pinned_messages WHERE channel_id = ?').run(channel.id);
      db.prepare('DELETE FROM messages WHERE channel_id = ?').run(channel.id);
      db.prepare('DELETE FROM channel_members WHERE channel_id = ?').run(channel.id);
      db.prepare('DELETE FROM channels WHERE id = ?').run(channel.id);
      await releaseChannelUploads(db, doomedUploads, 'delete-sub-channel');
      botAudioManager?.stopChannel(code, 'channel-deleted');
      io.to(`channel:${code}`).to(`voice:${code}`).emit('channel-deleted', { code });
      clearChannelRuntimeState(state, code);
      broadcastChannelLists();
      socket.emit('error-msg', 'Sub-channel deleted');
      _audit({ actor: socket.user, action: 'channel_delete',
        target_type: 'channel', target_id: channel.id, target_name: channel.name,
        details: { code, sub_channel: true } });
    } catch (err) {
      console.error('Delete sub-channel error:', err);
      socket.emit('error-msg', 'Failed to delete sub-channel');
    }
  });
}

function registerForumSettings(socket, ctx, _canManageSettingsOf, auditChannel) {
  const { io, db, broadcastChannelLists } = ctx;

  // ── Channel feature toggles ─────────────────────────────
  // Forum tags: the list a forum's topics pick from. JSON array of
  // { name, emoji } kept on the channel row; topics store the names they use.
  socket.on('set-forum-tags', (data) => {
    if (!data || typeof data !== 'object') return;
    const code = typeof data.code === 'string' ? data.code.trim() : '';
    if (!code || !/^[a-f0-9]{8}$/i.test(code)) return;
    const channel = db.prepare('SELECT id, is_dm FROM channels WHERE code = ?').get(code);
    if (!channel || channel.is_dm) return socket.emit('error-msg', 'Channel not found');
    if (!_canManageSettingsOf(channel.id)) return socket.emit('error-msg', 'You don\'t have permission to edit forum tags');
    const raw = Array.isArray(data.tags) ? data.tags : [];
    const seen = new Set();
    const tags = [];
    for (const t of raw) {
      const name = String(typeof t === 'string' ? t : (t && t.name) || '').trim().slice(0, 30);
      const emoji = typeof t === 'object' && t && typeof t.emoji === 'string' ? t.emoji.trim().slice(0, 8) : '';
      if (!name || seen.has(name.toLowerCase())) continue;
      seen.add(name.toLowerCase());
      tags.push(emoji ? { name, emoji } : { name });
      if (tags.length >= 20) break;
    }
    try {
      db.prepare('UPDATE channels SET forum_tags = ? WHERE id = ?').run(tags.length ? JSON.stringify(tags) : null, channel.id);
      broadcastChannelLists();
      io.to(`channel:${code}`).emit('forum-tags-updated', { code, tags });
      auditChannel(channel.id, 'forum_tags', tags.map(t => t.name));
    } catch (err) {
      console.error('set-forum-tags error:', err);
      socket.emit('error-msg', 'Failed to save forum tags');
    }
  });

  // The layout a forum opens in for everyone: list, gallery or feed, plus
  // the tile size. A reader's own pick, made after this was set, still wins
  // on their browser (#5656).
  socket.on('set-forum-layout', (data, callback) => {
    const cb = typeof callback === 'function' ? callback : () => {};
    if (!data || typeof data !== 'object') return;
    const code = typeof data.code === 'string' ? data.code.trim() : '';
    if (!code || !/^[a-f0-9]{8}$/i.test(code)) return cb({ error: 'Invalid channel' });
    const channel = db.prepare('SELECT id, is_dm FROM channels WHERE code = ?').get(code);
    if (!channel || channel.is_dm) return cb({ error: 'Channel not found' });
    if (!_canManageSettingsOf(channel.id)) return cb({ error: 'You don\'t have permission to set the forum layout' });
    const view = ['list', 'gallery', 'feed'].includes(data.view) ? data.view : 'list';
    const tileN = Number(data.tile);
    const tile = Number.isFinite(tileN) ? Math.min(28, Math.max(7, Math.round(tileN * 2) / 2)) : 11;
    const shapes = ['square', 'square-fit', '4:3', '3:4', '3:2', '2:3', '16:9', '9:16'];
    const shape = shapes.includes(data.shape) ? data.shape : 'square';
    // Locked: only people who can change the channel's settings may switch
    // the view or shape; the size slider stays for everyone (#5656).
    const layout = { view, tile, shape, locked: !!data.locked, at: Date.now() };
    try {
      db.prepare('UPDATE channels SET forum_layout = ? WHERE id = ?').run(JSON.stringify(layout), channel.id);
      broadcastChannelLists();
      io.to(`channel:${code}`).emit('forum-layout-updated', { code, layout });
      auditChannel(channel.id, 'forum_layout', layout.locked ? `${view} (locked)` : view);
      cb({ success: true, layout });
    } catch (err) {
      console.error('set-forum-layout error:', err);
      cb({ error: 'Failed to save the forum layout' });
    }
  });
}

function registerCleanupExemption(socket, ctx, auditChannel) {
  const { db, broadcastChannelLists } = ctx;

  socket.on('toggle-cleanup-exempt', (data) => {
    if (!data || typeof data !== 'object') return;
    if (!socket.user.isAdmin) return socket.emit('error-msg', 'Only admins can change cleanup exemptions');
    const code = typeof data.code === 'string' ? data.code.trim() : '';
    if (!code || !/^[a-f0-9]{8}$/i.test(code)) return;
    const channel = db.prepare('SELECT * FROM channels WHERE code = ? AND is_dm = 0').get(code);
    if (!channel) return socket.emit('error-msg', 'Channel not found');
    const newVal = channel.cleanup_exempt ? 0 : 1;
    try {
      db.prepare('UPDATE channels SET cleanup_exempt = ? WHERE id = ?').run(newVal, channel.id);
      auditChannel(channel.id, 'cleanup_exempt', !!newVal);
      broadcastChannelLists();
      socket.emit('toast', { message: newVal ? '🛡️ Channel exempt from auto-cleanup' : 'Cleanup protection removed', type: 'success' });
    } catch (err) {
      console.error('Toggle cleanup exempt error:', err);
      socket.emit('error-msg', 'Failed to toggle cleanup exemption');
    }
  });
}

function registerChannelExpiry(socket, ctx, _canManageSettingsOf, auditChannel) {
  const { db, userHasPermission, broadcastChannelLists } = ctx;

  socket.on('set-channel-expiry', (data) => {
    if (!data || typeof data !== 'object') return;
    const code = typeof data.code === 'string' ? data.code.trim() : '';
    if (!code || !/^[a-f0-9]{8}$/i.test(code)) return;
    const channel = db.prepare('SELECT id FROM channels WHERE code = ? AND is_dm = 0').get(code);
    if (!channel) return socket.emit('error-msg', 'Channel not found');
    if (!_canManageSettingsOf(channel.id)) {
      return socket.emit('error-msg', 'You don\'t have permission to set self-destruct timers');
    }
    // (#5390) second mode: 'clear' wipes messages periodically instead of
    // deleting the whole channel. Anything other than 'clear' is treated
    // as the legacy 'delete' behaviour so unknown values fail closed
    // toward the original semantics.
    const mode = data.mode === 'clear' ? 'clear' : 'delete';
    // A timer that deletes the channel is deleting it: it takes the delete
    // permission, and a channel exempt from cleanup is the admin's to time.
    if (data.hours && data.hours > 0 && mode === 'delete' && !socket.user.isAdmin) {
      if (!userHasPermission(socket.user.id, 'delete_channel', channel.id)) return socket.emit('error-msg', 'You don\'t have permission to delete this channel');
      if (db.prepare('SELECT cleanup_exempt FROM channels WHERE id = ?').get(channel.id)?.cleanup_exempt) {
        return socket.emit('error-msg', 'This channel is exempt from cleanup. Only the admin can set a deletion timer on it.');
      }
    }
    let expiresAt = null;
    let intervalHours = null;
    if (data.hours && data.hours > 0) {
      const hours = Math.max(1, Math.min(720, parseInt(data.hours, 10)));
      if (isNaN(hours)) return socket.emit('error-msg', 'Invalid duration');
      expiresAt = new Date(Date.now() + hours * 3600000).toISOString();
      intervalHours = hours;
    }
    try {
      db.prepare(
        'UPDATE channels SET expires_at = ?, auto_delete_mode = ?, auto_delete_interval_hours = ? WHERE id = ?'
      ).run(expiresAt, mode, intervalHours, channel.id);
      auditChannel(channel.id, 'self_destruct', expiresAt ? `${mode} at ${expiresAt}` : 'off');
      broadcastChannelLists();
      if (expiresAt) {
        const hours = Math.round((new Date(expiresAt) - Date.now()) / 3600000);
        const verb = mode === 'clear' ? `clear messages every ${hours}h` : `self-destruct in ${hours}h`;
        socket.emit('toast', { message: `⏱️ Channel will ${verb}`, type: 'success' });
      } else {
        socket.emit('toast', { message: '⏱️ Self-destruct timer removed', type: 'success' });
      }
    } catch (err) {
      console.error('Set channel expiry error:', err);
      socket.emit('error-msg', 'Failed to set self-destruct timer');
    }
  });
}

module.exports = { UPLOAD_PATH_RE, registerChannelDeletion, registerSubChannelDeletion, registerForumSettings, registerCleanupExemption, registerChannelExpiry };
