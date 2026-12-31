'use strict';

// Message counts (src/messageStats.js), for staff and the bots they run,
// on both backends.
//
//   get-member-message-stats { userId }
//     -> { ok, userId, channel, thread, forumTopic, forumReply, dm, groupDm,
//          total, firstAt, lastAt } or { error }
//     dm and groupDm only for your own counts; for someone else the
//     total and the two times cover server channels alone.
//   get-message-activity { days?, utcOffsetMinutes?, channelCode? }
//     -> { ok, days, utcOffsetMinutes, total, byDay: [{ date, count }],
//          byHour: [24 counts] } or { error }
//     the server channels the asker can read, or the one named; 30 days and
//     UTC unless asked otherwise.
//
// Anyone may count their own messages. Anyone else's, and the activity, take
// what seeing a member's moderation history takes: kick, mute or ban
// members, or View Audit Log.

const stats = require('../messageStats');
const createPermissions = require('./asyncPermissions');
const { runSync, runAsync } = require('../db/transactionSteps');
const { isInt } = require('./helpers');

const STAFF_PERMS = ['kick_user', 'mute_user', 'ban_user', 'view_audit_log'];
const DENIED = { error: 'You don\'t have permission to see this' };

module.exports = function register(socket, ctx, on = socket.on.bind(socket)) {
  const { db } = ctx;
  const pg = db.kind === 'postgres';
  const perms = pg ? createPermissions(db) : ctx;
  const flooding = pg ? ctx.postingChecks(socket).flood : () => ctx.floodCheck?.('message');

  // Any error denies.
  function* isStaff() {
    try {
      if (socket.user.isAdmin) return true;
      for (const permission of STAFF_PERMS) {
        if (yield perms.userHasPermission(socket.user.id, permission)) return true;
      }
    } catch (err) {
      console.warn('[message-stats] permission check failed:', err.message);
    }
    return false;
  }

  // The server channels this person can read: a member who passes the gate.
  function* readableChannels() {
    if (socket.user.isAdmin) return yield db.prepare('SELECT id, code FROM channels WHERE is_dm = 0').all();
    const rows = yield db.prepare(`SELECT c.id, c.code, c.role_gate FROM channels c
      JOIN channel_members cm ON cm.channel_id = c.id AND cm.user_id = ? WHERE c.is_dm = 0`).all(socket.user.id);
    const readable = [];
    for (const channel of rows) if (yield perms.roleGateAllows(socket.user.id, channel)) readable.push(channel);
    return readable;
  }

  // work(options) returns the answer, or { error }.
  function count(event, work) {
    on(event, (data, callback) => {
      // emit(event, cb) with no options puts the callback first.
      if (typeof data === 'function') { callback = data; data = undefined; }
      if (!socket.user) return;
      function* answer() {
        let result;
        try {
          result = yield* work(data && typeof data === 'object' ? data : {});
        } catch (err) {
          console.warn(`[message-stats] ${event} failed:`, err.message);
          result = { error: 'Could not count the messages' };
        }
        if (typeof callback === 'function') callback(result);
      }
      return (pg ? runAsync : runSync)(answer());
    });
  }

  count('get-member-message-stats', function* ({ userId }) {
    if (!isInt(userId) || !userId) return { error: 'Invalid request' };
    if (userId !== socket.user.id && !(yield* isStaff())) return DENIED;
    if (!(yield db.prepare('SELECT 1 FROM users WHERE id = ?').get(userId))) return { error: 'Member not found' };
    // How much someone talks in private is theirs alone: anyone else gets
    // the server counts only, with no DM numbers or DM times.
    return { ok: true, userId, ...(yield stats.memberStats(db, userId, { serverOnly: userId !== socket.user.id })) };
  });

  count('get-message-activity', function* ({ days = 30, utcOffsetMinutes = 0, channelCode }) {
    if (!(yield* isStaff())) return DENIED;
    // Counting up to a year of messages is heavy, so a bot cannot poll it hard.
    if (flooding()) return { error: 'Slow down a moment' };
    let channels = yield* readableChannels();
    if (channelCode !== undefined) {
      channels = channels.filter(c => c.code === channelCode);
      if (!channels.length) return { error: 'Channel not found' };
    }
    const result = yield stats.activity(db, channels.map(c => c.id), { days, utcOffsetMinutes });
    return result ? { ok: true, ...result }
      : { error: `days must be 1 to ${stats.MAX_DAYS}, and utcOffsetMinutes -720 to 840` };
  });
};
