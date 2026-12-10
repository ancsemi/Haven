'use strict';

const { utcStamp, isInt } = require('./helpers');
const { utcNow } = require('../modCases');
const { getActiveMute } = require('../db/messagePosting');
const createModerationEvents = require('./moderationEvents');
const { notifyStaffOfTimeout } = require('../staffTimeoutNotice');

function memberName(tx, userId, changingTimeout = false) {
  const lock = changingTimeout && tx.kind === 'postgres' ? ' FOR NO KEY UPDATE' : '';
  return tx.prepare('SELECT COALESCE(display_name, username) AS username FROM users WHERE id = ?' + lock).get(userId);
}

function* banList(tx, includeDeleted = true) {
  const rows = yield tx.prepare(`
    SELECT b.id, b.user_id, b.reason, b.created_at,
           COALESCE(u.display_name, u.username${includeDeleted ? ", '[deleted user]'" : ''}) AS username,
           ba.appeal, ba.created_at AS appeal_at
    FROM bans b ${includeDeleted ? 'LEFT JOIN' : 'JOIN'} users u ON b.user_id = u.id
    LEFT JOIN ban_appeals ba ON ba.user_id = b.user_id ORDER BY b.created_at DESC
  `).all();
  for (const row of rows) {
    row.created_at = utcStamp(row.created_at);
    if (row.appeal_at) row.appeal_at = utcStamp(row.appeal_at);
  }
  return rows;
}

module.exports = function registerModerationReview(socket, ctx, on = socket.on.bind(socket)) {
  const { event, audit, notify } = createModerationEvents(socket, ctx, on);
  const emit = (name, body) => () => socket.emit(name, body);
  const message = text => emit('error-msg', text);

  // Mutes apply to the whole server. Only server-wide grants and ranks count.
  event('mute-user', function* (tx, access, data) {
    if (!data || typeof data !== 'object') return;
    if (!(yield* access.can('mute_user'))) return message("You don't have permission to mute users");
    const userId = data.userId;
    if (!isInt(userId)) return;
    if (userId === socket.user.id) return message("You can't mute yourself");
    if (!access.isAdmin && (yield access.level(userId)) >= (yield access.level(socket.user.id))) {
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
    if (!access.isAdmin && userId === socket.user.id) return message("You can't unmute yourself");
    const target = yield memberName(tx, userId, true);
    if (!access.isAdmin) {
      const myLevel = yield access.level(socket.user.id);
      const placers = yield tx.prepare(`SELECT DISTINCT muted_by FROM mutes WHERE user_id = ? AND expires_at > ${utcNow(tx)}`).all(userId);
      for (const { muted_by: by } of placers) {
        if (!by || by === socket.user.id) continue;
        const placer = yield tx.prepare('SELECT is_admin FROM users WHERE id = ?').get(by);
        if (placer?.is_admin) return message("You can't undo a mute placed by an admin");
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
    if (!access.isAdmin) {
      const existing = yield tx.prepare('SELECT banned_by FROM bans WHERE user_id = ?').get(userId);
      if (existing && existing.banned_by !== socket.user.id) {
        const banner = yield tx.prepare('SELECT is_admin FROM users WHERE id = ?').get(existing.banned_by);
        if (banner?.is_admin) return message("You can't undo a ban placed by an admin");
        if ((yield access.level(existing.banned_by)) >= (yield access.level(socket.user.id))) {
          return message("You can't undo a ban placed by someone of equal or higher rank");
        }
      }
    }
    yield tx.prepare('DELETE FROM bans WHERE user_id = ?').run(userId);
    yield tx.prepare('DELETE FROM ban_appeals WHERE user_id = ?').run(userId);
    const target = yield memberName(tx, userId);
    yield audit(tx, { action: 'user_unban', target_id: userId, target_name: target?.username || null });
    const bans = yield* banList(tx, false);
    return () => {
      socket.emit('error-msg', `Unbanned ${target ? target.username : 'user'}`);
      socket.emit('ban-list', bans);
    };
  }, { onError: () => socket.emit('error-msg', 'Failed to unban user') });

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
};
