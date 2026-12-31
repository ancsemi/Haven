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
//   delete-message-log-entry { id } -> { ok }, admin only, preserved or not.
//   get-my-preserved-count -> { count }, for the notices on deleting.
//
// The Message Logs work on both databases; following message changes is
// for bot accounts, which are on SQLite only for now.

const store = require('../messageLogStore');
const storage = require('../storage');
const createPermissions = require('./asyncPermissions');
const { run, transactionSteps } = require('../db/transactionSteps');

module.exports = function register(socket, ctx, on = socket.on.bind(socket)) {
  const { db, messageLog } = ctx;
  const pg = db.kind === 'postgres';
  const perms = pg ? createPermissions(db) : ctx;
  const reply = (cb) => (typeof cb === 'function' ? cb : () => {});
  // SQLite must not wait here: everything goes out in this turn.
  const audit = async entry => { const saved = ctx.logAudit({ actor: socket.user, ...entry }); if (pg) await saved; };

  if (!pg) {
    on('subscribe-message-changes', (data, callback) => {
      // emit('subscribe-message-changes', cb) with no data puts the callback first.
      const done = reply(typeof data === 'function' ? data : callback);
      if (!socket.user) return;
      const why = messageLog.refusal(socket);
      if (why) return done({ error: why });
      messageLog.subscribe(socket);
      done({ ok: true, textIncluded: messageLog.textAllowed() });
    });

    on('unsubscribe-message-changes', (data, callback) => {
      messageLog.unsubscribe(socket);
      reply(typeof data === 'function' ? data : callback)({ ok: true });
    });

    socket.on('disconnect', () => messageLog.unsubscribe(socket));
  }

  function* canView() {
    return !!socket.user && (socket.user.isAdmin || !!(yield perms.userHasPermission(socket.user.id, 'view_audit_log')));
  }

  // The channels this reader may see entries from, or null for all.
  function* readableChannels(tx) {
    if (socket.user.isAdmin) return null;
    const rooms = yield tx.prepare(`SELECT c.id, c.role_gate FROM channels c
        JOIN channel_members cm ON cm.channel_id = c.id AND cm.user_id = ?
        WHERE c.is_dm = 0 AND COALESCE(c.is_group, 0) = 0`).all(socket.user.id);
    const out = [];
    for (const c of rooms) if (yield perms.roleGateAllows(socket.user.id, c)) out.push(c.id);
    return out;
  }

  // Steps outside a transaction, answered through done; a failure answers
  // { error: failure }.
  async function answer(done, failure, steps) {
    let result;
    try {
      result = await run(db, steps);
    } catch (err) {
      console.error(failure + ':', err);
      return done({ error: failure });
    }
    return done(result);
  }

  on('get-message-logs', (data, callback) => {
    const done = reply(callback);
    const kind = ['all', 'deleted', 'edited'].includes(data?.kind) ? data.kind : 'all';
    const before = data?.before && typeof data.before.at === 'string' && Number.isInteger(data.before.id) ? data.before : null;
    const messageIds = Array.isArray(data?.messageIds) ? data.messageIds.filter(Number.isInteger).slice(0, 100) : null;
    return answer(done, 'Failed to load the message logs', (function* () {
      if (!(yield* canView())) return { error: 'Permission denied' };
      const channelIds = yield* readableChannels(db);
      return yield* store.listSteps(db, { kind, userId: parseInt(data?.userId, 10) || 0, messageIds, before, limit: 30, channelIds });
    })());
  });

  on('set-message-log-preserved', async (data, callback) => {
    const done = reply(callback);
    const id = parseInt(data?.id, 10);
    const preserve = !!data?.preserved;
    let result;
    try {
      result = await transactionSteps(db, function* (tx) {
        if (!(yield* canView())) return { error: 'Permission denied' };
        if (!preserve && !socket.user.isAdmin) return { error: 'Only the admin can take the preserve mark off' };
        const row = yield tx.prepare(`SELECT id, channel_id, author_id, author_username, message_id FROM message_log WHERE id = ?${tx.sql.lock('update')}`).get(id);
        if (!row) return { error: 'That entry is gone' };
        const channels = yield* readableChannels(tx);
        if (channels && !channels.includes(row.channel_id)) return { error: 'Permission denied' };
        return { row, changed: !!(yield* store.setPreservedSteps(tx, id, socket.user, preserve)) };
      });
    } catch (err) {
      console.error('set-message-log-preserved error:', err);
      return done({ error: 'Failed to change the entry' });
    }
    if (result.error) return done(result);
    const { row, changed } = result;
    if (changed) {
      await audit({ action: preserve ? 'message_log_preserve' : 'message_log_unpreserve',
        target_type: 'user', target_id: row.author_id ?? null, target_name: row.author_username,
        details: { entry: id, messageId: row.message_id } });
    }
    done({ ok: true });
  });

  // Files whose entries went are removed now, unless something else still
  // keeps them: a live message, or another entry.
  const purgeReleased = async (released) => {
    const deleted = db.prepare("SELECT 1 FROM media_objects WHERE rel_path = ? AND state = 'deleted'");
    for (const rel of await store.unlisted(db, released)) {
      if (!(await deleted.get(rel))) continue;
      try { await storage.purge(rel); } catch (err) { console.warn('[message-log] could not remove a file:', err.message); }
    }
  };

  on('delete-message-log-entry', async (data, callback) => {
    const done = reply(callback);
    if (!socket.user?.isAdmin) return done({ error: 'Only the admin can delete saved messages' });
    let gone;
    try {
      gone = await store.removeEntry(db, parseInt(data?.id, 10));
    } catch (err) {
      console.error('delete-message-log-entry error:', err);
      return done({ error: 'Failed to delete' });
    }
    if (!gone) return done({ error: 'That entry is gone' });
    await purgeReleased(gone.released);
    await audit({ action: 'message_log_delete', target_type: 'user',
      target_id: gone.row.author_id ?? null, target_name: gone.row.author_username, details: { messageId: gone.row.message_id } });
    done({ ok: true });
  });

  on('wipe-member-message-logs', async (data, callback) => {
    const done = reply(callback);
    if (!socket.user?.isAdmin) return done({ error: 'Only the admin can wipe saved messages' });
    const userId = parseInt(data?.userId, 10);
    if (!(userId > 0)) return done({ error: 'Pick a member' });
    let result;
    try {
      result = await transactionSteps(db, function* (tx) {
        const username = (yield tx.prepare('SELECT author_username FROM message_log WHERE author_id = ? LIMIT 1').get(userId))?.author_username || null;
        return { username, ...(yield* store.wipeMemberSteps(tx, userId)) };
      });
    } catch (err) {
      console.error('wipe-member-message-logs error:', err);
      return done({ error: 'Failed to wipe' });
    }
    await purgeReleased(result.released);
    await audit({ action: 'message_log_wipe', target_type: 'user', target_id: userId, target_name: result.username,
      details: { userId, username: result.username, removed: result.removed } });
    done({ ok: true, removed: result.removed });
  });

  on('get-my-preserved-count', (data, callback) => {
    const done = reply(typeof data === 'function' ? data : callback);
    if (!socket.user) return done({ count: 0 });
    return answer(done, 'Failed to count', (function* () {
      return { count: yield* store.preservedCountSteps(db, socket.user.id) };
    })());
  });
};
