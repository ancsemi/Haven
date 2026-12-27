'use strict';

const { utcStamp, isInt } = require('./helpers');
const { utcNow } = require('../modCases');
const { getActiveMute } = require('../db/messagePosting');
const createModerationEvents = require('./moderationEvents');
const { notifyStaffOfTimeout } = require('../staffTimeoutNotice');
const bans = require('../bans');
const { runSync } = require('../db/transactionSteps');

function memberName(tx, userId, changingTimeout = false) {
  const lock = changingTimeout && tx.kind === 'postgres' ? ' FOR NO KEY UPDATE' : '';
  return tx.prepare('SELECT COALESCE(display_name, username) AS username FROM users WHERE id = ?' + lock).get(userId);
}

function* banList(tx, includeDeleted = true) {
  const rows = yield tx.prepare(`
    SELECT b.id, b.user_id, b.reason, b.created_at, b.ends_at,
           COALESCE(u.display_name, u.username${includeDeleted ? ", '[deleted user]'" : ''}) AS username,
           ba.appeal, ba.created_at AS appeal_at
    FROM active_bans b ${includeDeleted ? 'LEFT JOIN' : 'JOIN'} users u ON b.user_id = u.id
    LEFT JOIN ban_appeals ba ON ba.user_id = b.user_id ORDER BY b.created_at DESC
  `).all();
  for (const row of rows) {
    row.created_at = utcStamp(row.created_at);
    row.ends_at = utcStamp(row.ends_at);
    if (row.appeal_at) row.appeal_at = utcStamp(row.appeal_at);
  }
  return rows;
}

module.exports = function registerModerationReview(socket, ctx, on = socket.on.bind(socket)) {
  const { event, audit, notify } = createModerationEvents(socket, ctx, on);
  const emit = (name, body) => () => socket.emit(name, body);
  const message = text => emit('error-msg', text);

  // Someone else's ban is only undone, or changed, by who ranks above them.
  function* heldAbove(tx, access, placedBy) {
    if (access.isOwner || !placedBy || placedBy === socket.user.id) return false;
    return (yield access.level(placedBy)) >= (yield access.level(socket.user.id));
  }

  // Mutes apply to the whole server. Only server-wide grants and ranks count.
  event('mute-user', function* (tx, access, data) {
    if (!data || typeof data !== 'object') return;
    if (!(yield* access.can('mute_user'))) return message("You don't have permission to mute users");
    const userId = data.userId;
    if (!isInt(userId)) return;
    if (userId === socket.user.id) return message("You can't mute yourself");
    if (!access.isOwner && (yield access.level(userId)) >= (yield access.level(socket.user.id))) {
      return message("You can't mute a user with equal or higher rank");
    }
    const target = yield memberName(tx, userId, true);
    if (!target) return message('User not found');
    const duration = isInt(data.duration) && data.duration > 0 && data.duration <= 43200 ? data.duration : 10;
    const reason = typeof data.reason === 'string' ? data.reason.trim().slice(0, 200) : '';
    const pg = tx.kind === 'postgres';
    const expires = pg ? `${utcNow(tx)} + CAST(? AS integer) * INTERVAL '1 minute'` : "datetime('now', ?)";
    yield tx.prepare(`INSERT INTO mutes (user_id, muted_by, reason, expires_at) VALUES (?, ?, ?, ${expires})`)
      .run(userId, socket.user.id, reason, pg ? duration : `+${duration} minutes`);
    yield audit(tx, { action: 'user_mute', target_id: userId, target_name: target.username,
      details: { durationMinutes: duration, reason, channelCode: socket.currentChannel || null } });
    return () => {
      notify(userId, 'muted', { duration, reason });
      socket.emit('error-msg', `Gave ${target.username} a ${duration} min timeout`);
      const notice = { userId, username: target.username, minutes: duration, reason, by: socket.user };
      if (pg) return ctx.notifyStaffOfTimeout(notice);
      notifyStaffOfTimeout(ctx.io, ctx.userHasPermission, notice);
    };
  }, { queue: ctx.timeoutChanges, onError: () => socket.emit('error-msg', 'Failed to mute user') });

  event('unmute-user', function* (tx, access, data) {
    if (!data || typeof data !== 'object') return;
    if (!(yield* access.can('mute_user'))) return message("You don't have permission to unmute users");
    const userId = data.userId;
    if (!isInt(userId)) return;
    if (!access.isOwner && userId === socket.user.id) return message("You can't unmute yourself");
    const target = yield memberName(tx, userId, true);
    if (!access.isOwner) {
      const myLevel = yield access.level(socket.user.id);
      const placers = yield tx.prepare(`SELECT DISTINCT muted_by FROM mutes WHERE user_id = ? AND expires_at > ${utcNow(tx)}`).all(userId);
      for (const { muted_by: by } of placers) {
        if (!by || by === socket.user.id) continue;
        const placer = yield tx.prepare('SELECT is_admin FROM users WHERE id = ?').get(by);
        if (placer?.is_admin) return message("You can't undo a mute placed by the Owner");
        if ((yield access.level(by)) >= myLevel) return message("You can't undo a mute placed by someone of equal or higher rank");
      }
    }
    if (!target) return message('User not found');
    const active = yield getActiveMute(tx, userId);
    yield tx.prepare('DELETE FROM mutes WHERE user_id = ?').run(userId);
    if (!active) return emit('toast', { message: `${target.username} is not muted`, type: 'info' });
    yield audit(tx, { action: 'user_unmute', target_id: userId, target_name: target.username });
    return () => {
      notify(userId, 'unmuted', {});
      socket.emit('toast', { message: `Unmuted ${target.username}`, type: 'success' });
    };
  }, { queue: ctx.timeoutChanges, onError: () => socket.emit('error-msg', 'Failed to unmute user') });

  event('unban-user', function* (tx, access, data) {
    if (!data || typeof data !== 'object') return;
    if (!(yield* access.can('ban_user'))) return message("You don't have permission to unban users");
    const userId = data.userId;
    if (!isInt(userId)) return;
    const ban = yield bans.banOf(tx, userId);
    if (ban && (yield* heldAbove(tx, access, ban.banned_by))) return message("You can't undo a ban placed by someone of equal or higher rank");
    const addresses = yield* bans.lift(tx, userId);
    const target = yield memberName(tx, userId);
    yield audit(tx, { action: 'user_unban', target_id: userId, target_name: target?.username || null });
    const rest = yield* banList(tx, false);
    return () => {
      if (addresses) ctx.invalidateIpBanCache?.();
      socket.emit('error-msg', `Unbanned ${target ? target.username : 'user'}`);
      socket.emit('ban-list', rest);
    };
  }, { onError: () => socket.emit('error-msg', 'Failed to unban user') });

  // When a ban ends: { userId, duration } or { userId, endsAt }, null for no
  // end. It takes what banning them would.
  event('set-ban-end', function* (tx, access, data) {
    if (!data || typeof data !== 'object') return;
    if (!(yield* access.can('ban_user'))) return message("You don't have permission to ban users");
    const userId = data.userId;
    if (!isInt(userId)) return;
    const end = 'duration' in data || 'endsAt' in data ? bans.readEnd(data) : { error: 'Pick when the ban ends' };
    if (end.error) return message(end.error);
    const ban = yield bans.banOf(tx, userId);
    if (!ban) return message('That person is not banned');
    if ((yield* heldAbove(tx, access, ban.banned_by)) || (yield* heldAbove(tx, access, userId))) {
      return message("You can't change a ban placed by, or on, someone of equal or higher rank");
    }
    yield* bans.setEnd(tx, userId, end.endsAt);
    const target = yield memberName(tx, userId);
    yield audit(tx, { action: 'user_ban_change', target_id: userId, target_name: target.username,
      details: { endsAt: utcStamp(end.endsAt), durationMinutes: end.minutes } });
    const list = yield* banList(tx, false);
    return () => {
      ctx.invalidateIpBanCache?.();
      socket.emit('toast', { message: `Changed when the ban of ${target.username} ends`, type: 'success' });
      socket.emit('ban-list', list);
    };
  }, { onError: () => socket.emit('error-msg', 'Failed to change the ban') });

  // The username of a banned account that was deleted stays blocked until the
  // ban ends. Nobody can see which names those are, so freeing one takes
  // knowing it.
  event('free-username', function* (tx, access, data, reply) {
    if (!data || typeof data !== 'object') return;
    if (!(yield* access.can('ban_user'))) return reply({ error: "You don't have permission to unban users" });
    const username = typeof data.username === 'string' ? data.username.trim() : '';
    const held = username && (yield bans.blockedName(tx, username));
    if (!held) return reply({ error: 'That username is not blocked' });
    if (yield* heldAbove(tx, access, held.banned_by)) return reply({ error: "You can't undo a ban placed by someone of equal or higher rank" });
    yield bans.freeName(tx, username);
    yield audit(tx, { action: 'username_free', target_type: 'username', target_name: username });
    return reply({ success: true });
  }, { onError: done => done({ error: 'Failed to free the username' }) });

  event('dismiss-ban-appeal', function* (tx, access, data) {
    if (!data || typeof data !== 'object') return;
    if (!(yield* access.can('ban_user'))) return message("You don't have permission to review appeals");
    if (!isInt(data.userId)) return;
    yield tx.prepare('DELETE FROM ban_appeals WHERE user_id = ?').run(data.userId);
    yield audit(tx, { action: 'ban_appeal_dismiss', target_id: data.userId });
    return emit('ban-list', yield* banList(tx));
  }, { onError: () => socket.emit('error-msg', 'Failed to dismiss appeal') });

  event('get-bans', function* (tx, access) {
    return emit('ban-list', (yield* access.can('ban_user')) ? yield* banList(tx) : []);
  }, { readOnly: true, onError: () => socket.emit('ban-list', []) });

  event('get-deleted-users', function* (tx, access) {
    if (!access.isAdmin) return;
    const rows = yield tx.prepare(`SELECT d.id, d.username, d.display_name, d.reason, d.deleted_at,
        COALESCE(u.display_name, u.username) AS deleted_by_name
      FROM deleted_users d LEFT JOIN users u ON d.deleted_by = u.id ORDER BY d.deleted_at DESC`).all();
    for (const row of rows) row.deleted_at = utcStamp(row.deleted_at);
    return emit('deleted-users-list', rows);
  }, { readOnly: true });

  // SQLite only, for the handlers there.
  return { sendBanList: () => socket.emit('ban-list', runSync(banList(ctx.db, false))) };
};
