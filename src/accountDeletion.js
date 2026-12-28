'use strict';

// Deleting an account: signed out everywhere, out of every list and call, and
// then its rows. Someone deleting their own (in Settings, or from the page
// about their ban), staff deleting one, the bulk cleanup and bot accounts all
// go through here. The caller has checked that it is allowed, and writes the
// audit log.
const bans = require('./bans');
const { makerInvites } = require('./inviteCodes');
const { deletableSql } = require('./protectedMessages');
const { clearChannelRuntimeState } = require('./channelRuntime');
const { runSync } = require('./db/transactionSteps');
const { forgetSession } = require('./auth');

// A scrub leaves protected messages, and thread heads holding one, as they
// are (src/protectedMessages.js).
const SCRUBBABLE = deletableSql('m');
const THEIRS = `SELECT m.id FROM messages m WHERE m.user_id = ? AND ${SCRUBBABLE}`;

const OWN = ['reactions', 'mutes', 'channel_members', 'user_roles', 'read_positions', 'push_subscriptions', 'fcm_tokens',
  // Linked accounts carry encrypted sign-in tokens.
  'high_scores', 'eula_acceptances', 'user_preferences', 'user_connections'];

// Every column that points at an account and would refuse to let it go. passes
// is whether someone else has to take it over.
let _holds = null;
function holds(db) {
  return _holds ||= db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().flatMap(({ name }) => {
    const required = new Set(db.prepare(`PRAGMA table_info("${name}")`).all().filter(c => c.notnull).map(c => c.name));
    return db.prepare(`PRAGMA foreign_key_list("${name}")`).all()
      .filter(key => key.table === 'users' && !['CASCADE', 'SET NULL'].includes(key.on_delete))
      .map(key => ({ table: name, column: key.from, passes: required.has(key.from) || name === 'ip_bans' }));
  });
}

// What they made stays, without them. What they placed on others passes to
// heirId, whose rank then decides who may undo it.
function letGo(db, userId, heirId) {
  for (const { table, column, passes } of holds(db)) {
    db.prepare(`UPDATE "${table}" SET "${column}" = ? WHERE "${column}" = ?`).run(passes ? heirId : null, userId);
  }
  db.prepare('UPDATE banned_names SET banned_by = ? WHERE banned_by = ?').run(heirId, userId);
}

/**
 * Deletes an account's rows. The caller wraps it in a transaction. heirId
 * takes over the bans, timeouts and pins they placed. Gives the message log's
 * snapshot of what was scrubbed, to hand over once the transaction is done,
 * and the codes of DMs that went because nothing was left in them.
 */
function deleteRows({ db, messageLog }, userId, { heirId, scrub = false, emptyDms = false }) {
  const user = db.prepare('SELECT username, display_name, is_guest FROM users WHERE id = ?').get(userId);
  // Whoever is banned keeps out under the same name, and what they made to
  // get in or to post doesn't come back to life without them.
  if (runSync(bans.keepName(db, userId))) db.prepare('UPDATE webhooks SET is_active = 0 WHERE created_by = ?').run(userId);
  // A guest's links go with the guest, and nobody is left to answer for a role
  // someone put on one.
  if (user.is_guest || !runSync(makerInvites(db, userId))) db.prepare('UPDATE invite_codes SET enabled = 0 WHERE created_by = ?').run(userId);
  db.prepare('UPDATE invite_codes SET enabled = 0 WHERE role_by = ? AND role_id IS NOT NULL').run(userId);
  // Reasons from before an address ban knew its account name it.
  for (const name of [user.display_name, user.username].filter(Boolean)) {
    db.prepare(`UPDATE ip_bans SET reason = '' WHERE reason = ?`).run(`Linked to ${name}`);
    db.prepare(`UPDATE ip_bans SET reason = substr(reason, length(?) + 1) WHERE substr(reason, 1, length(?)) = ?`)
      .run(...Array(3).fill(`[Linked to ${name}] `));
  }

  const dms = emptyDms ? db.prepare(`SELECT c.id, c.code FROM channels c JOIN channel_members cm ON cm.channel_id = c.id
    WHERE c.is_dm = 1 AND cm.user_id = ?`).all(userId) : [];
  for (const table of OWN) db.prepare(`DELETE FROM ${table} WHERE user_id = ?`).run(userId);
  let logged = null;
  if (scrub) {
    logged = messageLog?.capture(null, db.prepare(THEIRS).all(userId).map(r => r.id));
    db.prepare(`DELETE FROM pinned_messages WHERE message_id IN (${THEIRS})`).run(userId);
    db.prepare(`DELETE FROM messages WHERE id IN (${THEIRS})`).run(userId);
  }
  db.prepare('UPDATE messages SET user_id = NULL WHERE user_id = ?').run(userId);
  letGo(db, userId, heirId);
  const gone = [];
  for (const dm of dms) {
    if (db.prepare('SELECT 1 FROM messages WHERE channel_id = ? LIMIT 1').get(dm.id)) continue;
    db.prepare('DELETE FROM channels WHERE id = ?').run(dm.id);
    gone.push(dm.code);
  }
  db.prepare('DELETE FROM users WHERE id = ?').run(userId);
  return { logged, gone };
}

function createAccountDeletion({ io, db, state, emitOnlineUsers, handleVoiceLeave, messageLog }) {
  const { channelUsers, voiceUsers } = state;

  function leaveVoice(userId) {
    for (const [code, users] of [...voiceUsers]) {
      const entry = users.get(userId);
      if (!entry) continue;
      const pendingKey = `${userId}:${code}`;
      const pending = state.pendingVoiceLeave?.get(pendingKey);
      if (pending) {
        clearTimeout(pending.timer);
        state.pendingVoiceLeave.delete(pendingKey);
      }
      handleVoiceLeave(io.sockets.sockets.get(entry.socketId) || {
        id: entry.socketId,
        user: { id: userId, displayName: entry.username, isBot: !!entry.isBot, webhookId: entry.webhookId },
        leave() {},
      }, code);
    }
  }

  // Off every list and out of every call. notice is what their apps are told;
  // without one they stay connected, for the caller to answer first.
  function signOut(userIds, notice = null) {
    const ids = new Set(userIds);
    if (notice) {
      for (const s of io.sockets.sockets.values()) {
        if (s.user && ids.has(s.user.id)) { s.emit('banned', { reason: notice }); s.disconnect(true); }
      }
    }
    for (const [code, users] of channelUsers) if ([...ids].filter(id => users.delete(id)).length) emitOnlineUsers(code);
    for (const id of ids) leaveVoice(id);
  }

  /** Someone deletes their own account. Throws when it failed, with nothing changed. */
  function deleteOwn(user, { scrub = false } = {}) {
    signOut([user.id]);
    // The Owner answers for the bans and timeouts they placed.
    const owner = db.prepare('SELECT id FROM users WHERE is_admin = 1 ORDER BY id LIMIT 1').get();
    const { logged, gone } = db.transaction(() => deleteRows({ db, messageLog }, user.id, { heirId: owner?.id ?? null, scrub, emptyDms: scrub }))();
    forgetSession(user.id);
    state.activity?.clearUser(user.id);
    for (const code of gone) {
      io.to(`channel:${code}`).to(`voice:${code}`).emit('channel-deleted', { code });
      clearChannelRuntimeState(state, code);
    }
    // Their scrubbed messages stay with the moderators for the logging
    // window; the account itself is gone at once.
    messageLog?.deleted(logged, { id: user.id, username: user.username }, 'account');
  }

  /** A guest left: the account and what it wrote go, and the name is free again. */
  function deleteGuest(userId) {
    const owner = db.prepare('SELECT id FROM users WHERE is_admin = 1 ORDER BY id LIMIT 1').get();
    db.transaction(() => deleteRows({ db }, userId, { heirId: owner?.id ?? null, scrub: true }))();
    forgetSession(userId);
    state.activity?.clearUser(userId);
  }

  /** Staff delete accounts: [{ id, username, display_name }]. Kept on the list
   *  of deleted ones. ban also keeps them out: their usernames stay blocked. */
  function deleteByStaff(targets, { by, scrub = false, reason = '', notice, ban = false }) {
    signOut(targets.map(t => t.id), notice);
    const logged = db.transaction(() => targets.map((t) => {
      if (ban && !bans.isBanned(db, t.id)) runSync(bans.place(db, { userId: t.id, by: by.id, reason }));
      const done = deleteRows({ db, messageLog }, t.id, { heirId: by.id, scrub });
      db.prepare('INSERT INTO deleted_users (username, display_name, reason, deleted_by) VALUES (?, ?, ?, ?)').run(t.username, t.display_name, reason, by.id);
      return done.logged;
    }))();
    for (const { id } of targets) { forgetSession(id); state.activity?.clearUser(id); }
    for (const snapshot of logged) messageLog?.deleted(snapshot, { id: by.id, username: by.username }, 'account_removed');
  }

  return { deleteOwn, deleteByStaff, deleteGuest };
}

module.exports = { createAccountDeletion, deleteRows };
