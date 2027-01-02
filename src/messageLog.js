'use strict';

// Deleted and edited messages in server channels: kept for moderators while
// the Logging settings say so (src/messageLogStore.js), and sent to bot
// accounts that follow them. A bot with View Audit Log and "Stream audit
// log events" on subscribes and hears of every delete and edit in a channel
// it can read: which message, whose, who did it and when. The text comes too
// only while Haven is logging messages: what was deleted, and the text
// before and after an edit. DMs and groups never.
//
// A handler takes a snapshot of what it is about to delete or edit
// (capture, captureEdit), makes the change, and only then hands the
// snapshot over (deleted, edited), so a change that failed is never kept or
// sent. Thread replies that go with a deleted message are in its snapshot.
// With no bot listening and logging off nothing is read.
//
// Handlers that work on both databases do the same in steps, inside the
// transaction that makes the change (captureSteps, keepDeletedSteps,
// captureEditSteps, keepEditSteps), and tell the bots once it is saved
// (tellDeleted, tellEdited). Bots follow message changes on SQLite only for
// now, so on PostgreSQL nothing is told.
//
// Events: mod-message-deleted, mod-message-edited, and
// message-changes-unsubscribed { reason } for a bot that may no longer follow.

const { utcStamp } = require('./socketHandlers/helpers');
const store = require('./messageLogStore');
const { streamRefusal } = require('./botAccounts');
const { runSync } = require('./db/transactionSteps');

const ROW_SELECT = `SELECT m.id, m.channel_id, m.user_id, m.content, m.created_at, m.edited_at, m.thread_id, m.destruct_at,
    m.original_name, m.is_webhook, m.webhook_username, u.username, COALESCE(u.display_name, u.username) AS display_name
  FROM messages m LEFT JOIN users u ON u.id = m.user_id`;
const CHUNK = 500;

function createMessageLog({ db, userHasPermission, roleGateAllows, onLost }) {
  const subscribers = new Set();

  // Why this socket may not follow message changes, or null when it may:
  // the same rule as the audit log stream (src/auditStream.js).
  const refusal = (socket) => {
    if (!socket.user || !socket.user.botAccount) return 'Only bot accounts can follow message changes';
    try {
      return streamRefusal(db, userHasPermission, socket.user.id);
    } catch (err) {
      console.warn('[message-log] permission check failed:', err.message);
      return 'Could not check this bot\'s permissions';
    }
  };
  const drop = (socket, reason) => {
    subscribers.delete(socket);
    socket.emit('message-changes-unsubscribed', { reason });
  };

  // The same test as reading the channel: a member who passes its gate.
  const canRead = (socket, channel) => {
    if (!db.prepare('SELECT 1 FROM channel_members WHERE channel_id = ? AND user_id = ?').get(channel.id, socket.user.id)) return false;
    return socket.user.isAdmin || roleGateAllows(socket.user.id, channel);
  };

  // A server channel, or null for a DM or group, which are never logged.
  function* channelFor(tx, channelId) {
    const ch = yield tx.prepare('SELECT id, code, name, is_dm, is_group, role_gate FROM channels WHERE id = ?').get(channelId);
    return ch && !ch.is_dm && !ch.is_group ? ch : null;
  }
  // Whether anything is to be read: a bot listening, or logging on.
  function* wanted(tx) {
    return !!subscribers.size || (yield* store.logDaysSteps(tx)) > 0;
  }

  const author = (r) => (r.user_id != null && r.username != null
    ? { id: r.user_id, username: r.username, displayName: r.display_name }
    : r.is_webhook ? { webhook: r.webhook_username || null } : null);

  const messageOut = (r) => ({
    id: r.id, threadId: r.thread_id || null, createdAt: utcStamp(r.created_at), author: author(r),
  });

  // To each bot that may hear it; build() gives the payload.
  function send(event, channel, build) {
    let payload = null;
    for (const socket of subscribers) {
      if (!socket.connected) { subscribers.delete(socket); continue; }
      const why = refusal(socket);
      if (why) { drop(socket, why); onLost?.(socket.user.id); continue; }
      if (!canRead(socket, channel)) continue;
      socket.emit(event, payload || (payload = build()));
    }
  }

  const channelOut = (ch) => ({ id: ch.id, code: ch.code, name: ch.name });

  return {
    refusal,

    // A bot whose switch went off, or that lost the permission: dropped now.
    dropUser(userId, reason) {
      for (const socket of [...subscribers]) if (socket.user?.id === userId) drop(socket, reason);
    },

    // Whether the text of deletes and edits goes to bots: only while Haven
    // keeps it.
    textAllowed: () => store.logDays(db) > 0,

    // Before deleting: the messages by id, in any server channel (or only
    // channelId's), and the thread replies under them.
    *captureSteps(tx, channelId, ids) {
      if (!Array.isArray(ids) || !(yield* wanted(tx))) return null;
      const list = ids.filter(Number.isInteger);
      if (!list.length) return null;
      const groups = new Map();
      for (let i = 0; i < list.length; i += CHUNK) {
        const part = list.slice(i, i + CHUNK);
        const ph = part.map(() => '?').join(',');
        const rows = yield tx.prepare(`${ROW_SELECT} WHERE (m.id IN (${ph}) OR m.thread_id IN (${ph}))${channelId ? ' AND m.channel_id = ?' : ''} ORDER BY m.id`)
          .all(...part, ...part, ...(channelId ? [channelId] : []));
        for (const r of rows) {
          if (!groups.has(r.channel_id)) groups.set(r.channel_id, { channel: yield* channelFor(tx, r.channel_id), rows: new Map() });
          groups.get(r.channel_id).rows.set(r.id, r);
        }
      }
      const out = [...groups.values()].filter(g => g.channel).map(g => ({ channel: g.channel, rows: [...g.rows.values()] }));
      return out.length ? { groups: out } : null;
    },
    capture(channelId, ids) { return runSync(this.captureSteps(db, channelId, ids)); },

    // Once the delete is made, in the same transaction. by: { id, username,
    // displayName } for a person, { webhook } for a webhook, null for Haven
    // itself. how says in what way (src/messageLogStore.js keepDeletes).
    *keepDeletedSteps(tx, snapshot, by, how) {
      if (!snapshot) return;
      for (const { channel, rows } of snapshot.groups) yield* store.keepDeletes(tx, channel, rows, by, how);
    },

    // After the delete went through.
    deleted(snapshot, by, how) {
      if (!snapshot) return;
      for (const { channel, rows } of snapshot.groups) {
        try { store.recordDeletes(db, channel, rows, by, how); } catch (err) {
          console.error('[message-log] could not keep deleted messages:', err.message);
        }
      }
      this.tellDeleted(snapshot, by, how);
    },

    // The bots that follow message changes, once the delete is saved.
    tellDeleted(snapshot, by, how) {
      if (!snapshot || !subscribers.size) return;
      const at = new Date().toISOString();
      const text = this.textAllowed();
      // Callers pass the whole signed-in user; a bot gets only who it was.
      let who = null;
      if (by && by.webhook) who = { webhook: by.webhook };
      else if (by) who = { id: by.id, username: by.username, displayName: by.displayName || by.username };
      for (const { channel, rows } of snapshot.groups) {
        send('mod-message-deleted', channel, () => ({
          channel: channelOut(channel), by: who, how: how || null, at, textIncluded: text,
          messages: rows.map(r => (text ? { ...messageOut(r), content: r.content } : messageOut(r))),
        }));
      }
    },

    // Before editing: the message as it stands.
    *captureEditSteps(tx, channelId, messageId) {
      if (!Number.isInteger(messageId) || !(yield* wanted(tx))) return null;
      const channel = yield* channelFor(tx, channelId);
      if (!channel) return null;
      const row = yield tx.prepare(`${ROW_SELECT} WHERE m.channel_id = ? AND m.id = ?`).get(channelId, messageId);
      return row ? { channel, row } : null;
    },
    captureEdit(channelId, messageId) { return runSync(this.captureEditSteps(db, channelId, messageId)); },

    // Once the edit is made, in the same transaction.
    *keepEditSteps(tx, snapshot, after) {
      if (snapshot && snapshot.row.content !== after) yield* store.keepEdit(tx, snapshot.channel, snapshot.row);
    },

    // After the edit went through. The author edits their own message; a
    // co-host of a forum topic is passed in as the editor.
    edited(snapshot, after, editor = null) {
      if (!snapshot) return;
      const { channel, row } = snapshot;
      if (row.content === after) return;
      try { store.recordEdit(db, channel, row); } catch (err) {
        console.error('[message-log] could not keep an edit:', err.message);
      }
      this.tellEdited(snapshot, after, editor);
    },

    // The bots that follow message changes, once the edit is saved.
    tellEdited(snapshot, after, editor = null) {
      if (!snapshot || !subscribers.size || snapshot.row.content === after) return;
      const { channel, row } = snapshot;
      const at = new Date().toISOString();
      const text = this.textAllowed();
      send('mod-message-edited', channel, () => ({
        channel: channelOut(channel), by: editor || author(row), at, textIncluded: text,
        message: text ? { ...messageOut(row), before: row.content, after } : messageOut(row),
      }));
    },

    subscribe(socket) { subscribers.add(socket); },
    unsubscribe(socket) { return subscribers.delete(socket); },
    has(socket) { return subscribers.has(socket); },
  };
}

module.exports = { createMessageLog };
