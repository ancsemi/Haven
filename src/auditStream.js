'use strict';

// The live audit log for bot accounts. A bot that can read the log
// (view_audit_log, or the admin) and has "Stream audit log events" on
// subscribes and gets each new row as it is written, the same row
// get-audit-log would give it: channels by name, invite codes hidden from all
// but the admin, and no note about the bot itself. People read the log in Settings and
// never subscribe.
//
// Rows go out after the write that made them has finished, so a row from a
// transaction that rolled back is never sent, and in id order with no repeats.
// Both are checked again at every row: a bot that loses either is dropped
// then and told why, and onLost hears of it so the switch goes off. A bot catches up on what it missed while
// offline with get-audit-log { afterId }.

const { utcStamp } = require('./socketHandlers/helpers');
const { streamRefusal } = require('./botAccounts');
const { nameChannels } = require('./auditChannels');
const { runSync } = require('./db/transactionSteps');

// A row as stored, plus the name to show for the actor and a user target:
// their display name while the account is here, else the stored username,
// with a flag for an account that has been deleted.
const ROW_SELECT = `SELECT a.id, a.created_at, a.actor_id, a.actor_username, a.action, a.target_type, a.target_id, a.target_name, a.details,
    CASE WHEN ua.id IS NULL THEN a.actor_username ELSE COALESCE(ua.display_name, ua.username) END AS actor_display,
    CASE WHEN a.actor_id IS NOT NULL AND ua.id IS NULL THEN 1 ELSE 0 END AS actor_deleted,
    CASE WHEN ut.id IS NULL THEN a.target_name ELSE COALESCE(ut.display_name, ut.username) END AS target_display,
    CASE WHEN a.target_type = 'user' AND a.target_id IS NOT NULL AND ut.id IS NULL THEN 1 ELSE 0 END AS target_deleted
  FROM audit_log a
  LEFT JOIN users ua ON ua.id = a.actor_id
  LEFT JOIN users ut ON a.target_type = 'user' AND ut.id = a.target_id`;

// An invite link's code is enough to join, and some links have the code of a
// channel, so only the admin sees codes in the log. Channels have their names
// by now (src/auditChannels.js). Gives a copy; the row itself is left as it is.
const hideCodes = (v) => (typeof v === 'string' ? v.replace(/\b[a-f0-9]{8}\b/gi, '(code hidden)') : v);

// The details are JSON, and a code can only be in its text. A number eight
// digits long (a message id on a busy server) is left as it is, so the JSON
// stays valid for whoever parses it next.
function hideCodesInDetails(details) {
  if (typeof details !== 'string') return details;
  let parsed;
  try { parsed = JSON.parse(details); } catch { return hideCodes(details); } // not JSON: plain text
  if (parsed === null || typeof parsed !== 'object') return hideCodes(details);
  const walk = (v) => {
    if (typeof v === 'string') return hideCodes(v);
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)]));
    return v;
  };
  return JSON.stringify(walk(parsed));
}

function hideChannelCodes(row) {
  return { ...row, target_name: hideCodes(row.target_name), target_display: hideCodes(row.target_display), details: hideCodesInDetails(row.details) };
}

// A note, or taking one back, about this member: never shown to them, even
// when they can read the log. get-audit-log filters the same rows in SQL.
function isNoteAbout(row, userId) {
  if (row.target_id !== userId) return false;
  if (row.action === 'user_note') return true;
  if (row.action !== 'mod_case_revoke') return false;
  try { return JSON.parse(row.details).type === 'note'; } catch { return false; }
}

function createAuditStream({ db, userHasPermission, onLost }) {
  const subscribers = new Map(); // socket → { actions: Set | null }
  let lastSent = 0;

  // Why this socket may not follow the log, or null when it may.
  const refusal = (socket) => {
    if (!socket.user || !socket.user.botAccount) return 'Only bot accounts can follow the audit log';
    try {
      return streamRefusal(db, userHasPermission, socket.user.id);
    } catch (err) {
      console.warn('[audit-stream] permission check failed:', err.message);
      return 'Could not check this bot\'s permissions';
    }
  };

  function drop(socket, reason) {
    subscribers.delete(socket);
    socket.emit('audit-log-unsubscribed', { reason });
  }

  // Only a row that is there moves lastSent on: SQLite can give the id of a
  // rolled-back row to the next insert, and that row must still go out.
  function send(id) {
    if (id <= lastSent || !subscribers.size) return;
    const row = db.prepare(`${ROW_SELECT} WHERE a.id = ?`).get(id);
    if (!row) return;
    lastSent = id;
    row.created_at = utcStamp(row.created_at);
    for (const [socket, sub] of subscribers) {
      if (!socket.connected) { subscribers.delete(socket); continue; }
      const why = refusal(socket);
      if (why) { drop(socket, why); onLost?.(socket.user.id); continue; }
      if (sub.actions && !sub.actions.has(row.action)) continue;
      if (isNoteAbout(row, socket.user.id)) continue;
      const { id: botId, isAdmin } = socket.user;
      const [named] = runSync(nameChannels(db, [row], ch => isAdmin || userHasPermission(botId, 'see_channel', ch.id)));
      socket.emit('audit-entry', isAdmin ? named : hideChannelCodes(named));
    }
  }

  return {
    refusal,

    // A bot whose switch went off, or that lost the permission: dropped now.
    dropUser(userId, reason) {
      for (const socket of [...subscribers.keys()]) if (socket.user?.id === userId) drop(socket, reason);
    },

    // The row was just inserted. Sent on the next turn, once the transaction
    // around the write (if any) has committed or rolled back.
    publish(id) {
      if (!subscribers.size || !Number.isInteger(id)) return;
      setImmediate(() => {
        try { send(id); } catch (err) { console.warn('[audit-stream] send failed:', err.message); }
      });
    },

    // actions: a Set of action names, or null for all of them. Subscribing
    // again replaces the list. Gives the newest row id at this moment.
    subscribe(socket, actions) {
      subscribers.set(socket, { actions });
      const top = db.prepare('SELECT MAX(id) AS id FROM audit_log').get();
      return top && top.id ? top.id : 0;
    },

    unsubscribe(socket) {
      return subscribers.delete(socket);
    },

    has(socket) {
      return subscribers.has(socket);
    },
  };
}

module.exports = { createAuditStream, hideChannelCodes, isNoteAbout, ROW_SELECT };
