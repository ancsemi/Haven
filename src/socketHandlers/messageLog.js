'use strict';

// Deleted and edited messages (src/messageLog.js, src/messageLogStore.js).
//
// For bot accounts:
//   subscribe-message-changes -> { ok, textIncluded } or { error }
//     textIncluded says whether Haven is logging messages right now, which
//     is when bots get the text; it is checked again at every event, and
//     each event says too.
//   unsubscribe-message-changes -> { ok }
// Then mod-message-deleted and mod-message-edited arrive, and
// message-changes-unsubscribed { reason } says the bot was dropped.
//
// For people, the Message Logs in Settings, Audit Log:
//   get-message-logs { kind, userId, messageIds, before } -> { entries, hasMore }
//     View Audit Log, and only channels the reader can read; the admin
//     sees all, deleted channels too.
//   set-message-log-preserved { id, preserved } -> { ok }
//     Anyone who can see the entry preserves it; only the admin takes it off.
//   wipe-member-message-logs { userId } -> { ok, removed }, admin only.
//   get-my-preserved-count -> { count }, for the notices on deleting.

const store = require('../messageLogStore');

module.exports = function register(socket, ctx) {
  const { db, messageLog, userHasPermission, openChannels, logAudit } = ctx;
  const reply = (cb) => (typeof cb === 'function' ? cb : () => {});

  socket.on('subscribe-message-changes', (data, callback) => {
    // emit('subscribe-message-changes', cb) with no data puts the callback first.
    const done = reply(typeof data === 'function' ? data : callback);
    if (!socket.user) return;
    const why = messageLog.refusal(socket);
    if (why) return done({ error: why });
    messageLog.subscribe(socket);
    done({ ok: true, textIncluded: messageLog.textAllowed() });
  });

  socket.on('unsubscribe-message-changes', (data, callback) => {
    messageLog.unsubscribe(socket);
    reply(typeof data === 'function' ? data : callback)({ ok: true });
  });

  socket.on('disconnect', () => messageLog.unsubscribe(socket));

  const canView = () => !!socket.user && userHasPermission(socket.user.id, 'view_audit_log');

  // Entries are kept as proof, so what lets them go is only for the Owner and
  // for administrators ranked above the author, never the author themselves.
  const mayRelease = (authorId) => socket.user.isAdmin && ctx.outranks(socket.user.id, authorId);

  // The channels this reader may see entries from, or null for all.
  const readableChannels = () => (socket.user.isAdmin ? null : [...openChannels(socket.user.id)]);

  socket.on('get-message-logs', (data, callback) => {
    const done = reply(callback);
    if (!canView()) return done({ error: 'Permission denied' });
    const kind = ['all', 'deleted', 'edited'].includes(data?.kind) ? data.kind : 'all';
    const before = data?.before && typeof data.before.at === 'string' && Number.isInteger(data.before.id) ? data.before : null;
    const messageIds = Array.isArray(data?.messageIds) ? data.messageIds.filter(Number.isInteger).slice(0, 100) : null;
    try {
      done(store.list(db, { kind, userId: parseInt(data?.userId, 10) || 0, messageIds, before, limit: 30, channelIds: readableChannels() }));
    } catch (err) {
      console.error('get-message-logs error:', err);
      done({ error: 'Failed to load the message logs' });
    }
  });

  socket.on('set-message-log-preserved', (data, callback) => {
    const done = reply(callback);
    if (!canView()) return done({ error: 'Permission denied' });
    const id = parseInt(data?.id, 10);
    const on = !!data?.preserved;
    if (!on && !socket.user.isAdmin) return done({ error: 'Only the admin can take the preserve mark off' });
    const row = db.prepare('SELECT id, channel_id, author_id, author_username, message_id FROM message_log WHERE id = ?').get(id);
    if (!row) return done({ error: 'That entry is gone' });
    if (!on && !mayRelease(row.author_id)) return done({ error: 'Only someone ranked above the author can take the preserve mark off' });
    const channels = readableChannels();
    if (channels && !channels.includes(row.channel_id)) return done({ error: 'Permission denied' });
    if (!store.setPreserved(db, id, socket.user, on)) return done({ ok: true });
    logAudit({ actor: socket.user, action: on ? 'message_log_preserve' : 'message_log_unpreserve',
      target_type: 'user', target_id: row.author_id ?? null, target_name: row.author_username,
      details: { entry: id, messageId: row.message_id } });
    done({ ok: true });
  });

  socket.on('wipe-member-message-logs', async (data, callback) => {
    const done = reply(callback);
    if (!socket.user?.isAdmin) return done({ error: 'Only the admin can wipe saved messages' });
    const userId = parseInt(data?.userId, 10);
    if (!(userId > 0)) return done({ error: 'Pick a member' });
    if (!mayRelease(userId)) return done({ error: 'You can only wipe the messages of people ranked below you' });
    const username = db.prepare('SELECT author_username FROM message_log WHERE author_id = ? LIMIT 1').get(userId)?.author_username || null;
    let result;
    try {
      result = store.wipeMember(db, userId);
    } catch (err) {
      console.error('wipe-member-message-logs error:', err);
      return done({ error: 'Failed to wipe' });
    }
    // Their files go now, unless something else still keeps them: a live
    // message, or another member's entry.
    const storage = require('../storage');
    const deleted = db.prepare("SELECT 1 FROM media_objects WHERE rel_path = ? AND state = 'deleted'");
    for (const rel of store.unlisted(db, result.released)) {
      if (!deleted.get(rel)) continue;
      try { await storage.purge(rel); } catch (err) { console.warn('[message-log] wipe could not remove a file:', err.message); }
    }
    logAudit({ actor: socket.user, action: 'message_log_wipe', target_type: 'user', target_id: userId, target_name: username,
      details: { userId, username, removed: result.removed } });
    done({ ok: true, removed: result.removed });
  });

  socket.on('get-my-preserved-count', (data, callback) => {
    const done = reply(typeof data === 'function' ? data : callback);
    if (!socket.user) return done({ count: 0 });
    done({ count: store.preservedCount(db, socket.user.id) });
  });
};
