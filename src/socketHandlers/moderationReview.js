'use strict';

const { utcStamp, isInt } = require('./helpers');
const { notifyStaffOfTimeout } = require('../staffTimeoutNotice');
const { forgetSession } = require('../auth');

function registerBanReviews(socket, ctx, _audit) {
  const { db, userHasPermission, getUserEffectiveLevel } = ctx;

  // ── Unban user ──────────────────────────────────────────
  socket.on('unban-user', (data) => {
    if (!data || typeof data !== 'object') return;
    // This was admin-only while ban-user, get-bans and dismiss-ban-appeal all
    // accepted ban_user, so a moderator could ban someone, watch them sit in
    // the list, reject their appeal, and then be refused the one action that
    // undoes their own mistake. IP bans have always shared a single permission
    // for both directions (_canBanIp); user bans now work the same way.
    if (!socket.user.isAdmin && !userHasPermission(socket.user.id, 'ban_user')) {
      return socket.emit('error-msg', 'You don\'t have permission to unban users');
    }
    if (!isInt(data.userId)) return;

    // Mirror the rank guard on ban-user. A moderator can lift a ban they
    // placed themselves, or one placed by someone below them, but not an
    // admin's ban or a peer's. Without this, widening the permission would
    // hand every moderator a quiet way to reverse an admin's decision.
    if (!socket.user.isAdmin) {
      const existing = db.prepare('SELECT banned_by FROM bans WHERE user_id = ?').get(data.userId);
      if (existing && existing.banned_by !== socket.user.id) {
        const banner = db.prepare('SELECT is_admin FROM users WHERE id = ?').get(existing.banned_by);
        if (banner && banner.is_admin) {
          return socket.emit('error-msg', 'You can\'t undo a ban placed by an admin');
        }
        if (getUserEffectiveLevel(existing.banned_by) >= getUserEffectiveLevel(socket.user.id)) {
          return socket.emit('error-msg', 'You can\'t undo a ban placed by someone of equal or higher rank');
        }
      }
    }

    db.prepare('DELETE FROM bans WHERE user_id = ?').run(data.userId);
    forgetSession(data.userId);
    // Any appeal is resolved once the ban is lifted (#5457).
    db.prepare('DELETE FROM ban_appeals WHERE user_id = ?').run(data.userId);
    const targetUser = db.prepare('SELECT COALESCE(display_name, username) as username FROM users WHERE id = ?').get(data.userId);
    socket.emit('error-msg', `Unbanned ${targetUser ? targetUser.username : 'user'}`);
    _audit({ actor: socket.user, action: 'user_unban',
      target_type: 'user', target_id: data.userId,
      target_name: targetUser ? targetUser.username : null });

    const bans = db.prepare(`
      SELECT b.id, b.user_id, b.reason, b.created_at,
             COALESCE(u.display_name, u.username) as username,
             ba.appeal as appeal, ba.created_at as appeal_at
      FROM bans b
      JOIN users u ON b.user_id = u.id
      LEFT JOIN ban_appeals ba ON ba.user_id = b.user_id
      ORDER BY b.created_at DESC
    `).all();
    bans.forEach(b => {
      b.created_at = utcStamp(b.created_at);
      if (b.appeal_at) b.appeal_at = utcStamp(b.appeal_at);
    });
    socket.emit('ban-list', bans);
  });

  // ── Dismiss a ban appeal without unbanning (#5457) ──────────
  // Lets an admin clear an appeal they've reviewed and rejected, so the
  // Banned Users list stops flagging it, while the ban itself stays.
  socket.on('dismiss-ban-appeal', (data) => {
    if (!data || typeof data !== 'object') return;
    if (!socket.user.isAdmin && !userHasPermission(socket.user.id, 'ban_user')) {
      return socket.emit('error-msg', 'You don\'t have permission to review appeals');
    }
    if (!isInt(data.userId)) return;
    db.prepare('DELETE FROM ban_appeals WHERE user_id = ?').run(data.userId);
    _audit({ actor: socket.user, action: 'ban_appeal_dismiss',
      target_type: 'user', target_id: data.userId });

    const bans = db.prepare(`
      SELECT b.id, b.user_id, b.reason, b.created_at,
             COALESCE(u.display_name, u.username, '[deleted user]') as username,
             ba.appeal as appeal, ba.created_at as appeal_at
      FROM bans b
      LEFT JOIN users u ON b.user_id = u.id
      LEFT JOIN ban_appeals ba ON ba.user_id = b.user_id
      ORDER BY b.created_at DESC
    `).all();
    bans.forEach(b => {
      b.created_at = utcStamp(b.created_at);
      if (b.appeal_at) b.appeal_at = utcStamp(b.appeal_at);
    });
    socket.emit('ban-list', bans);
  });
}

function registerTimeoutsAndLists(socket, ctx, _audit) {
  const { io, db, userHasPermission, getUserEffectiveLevel } = ctx;

  // ── Mute / unmute ───────────────────────────────────────
  socket.on('mute-user', (data) => {
    if (!data || typeof data !== 'object') return;
    const muteCode = socket.currentChannel;
    // A mute silences someone in every channel, so it takes mute_user held
    // server-wide and rank compared server-wide. A channel role (every
    // channel's creator gets Channel Mod there) used to be enough to mute
    // anyone ranked below for up to 30 days, everywhere.
    if (!socket.user.isAdmin && !userHasPermission(socket.user.id, 'mute_user')) {
      return socket.emit('error-msg', 'You don\'t have permission to mute users');
    }
    if (!isInt(data.userId)) return;
    if (data.userId === socket.user.id) {
      return socket.emit('error-msg', 'You can\'t mute yourself');
    }

    if (!socket.user.isAdmin) {
      const myLevel = getUserEffectiveLevel(socket.user.id);
      const targetLevel = getUserEffectiveLevel(data.userId);
      if (targetLevel >= myLevel) {
        return socket.emit('error-msg', 'You can\'t mute a user with equal or higher rank');
      }
    }

    const durationMinutes = isInt(data.duration) && data.duration > 0 && data.duration <= 43200
      ? data.duration : 10;
    const reason = typeof data.reason === 'string' ? data.reason.trim().slice(0, 200) : '';

    const targetUser = db.prepare('SELECT COALESCE(display_name, username) as username FROM users WHERE id = ?').get(data.userId);
    if (!targetUser) return socket.emit('error-msg', 'User not found');

    try {
      db.prepare(
        'INSERT INTO mutes (user_id, muted_by, reason, expires_at) VALUES (?, ?, ?, datetime(\'now\', ?))'
      ).run(data.userId, socket.user.id, reason, `+${durationMinutes} minutes`);
    } catch (err) {
      console.error('Mute error:', err);
      return socket.emit('error-msg', 'Failed to mute user');
    }

    for (const [, s] of io.sockets.sockets) {
      if (s.user && s.user.id === data.userId) {
        s.emit('muted', { duration: durationMinutes, reason });
      }
    }

    socket.emit('error-msg', `Gave ${targetUser.username} a ${durationMinutes} min timeout`);
    notifyStaffOfTimeout(io, userHasPermission, { userId: data.userId, username: targetUser.username, minutes: durationMinutes, reason, by: socket.user });
    _audit({ actor: socket.user, action: 'user_mute',
      target_type: 'user', target_id: data.userId, target_name: targetUser.username,
      details: { durationMinutes, reason, channelCode: muteCode || null } });
  });

  // Anyone who can mute can unmute. Admin-only unmute left a moderator with
  // mute_user unable to undo their own mute, and nothing in the client ever
  // sent this event at all, so every mute ran its full timer (#5640).
  socket.on('unmute-user', (data) => {
    if (!data || typeof data !== 'object') return;
    if (!socket.user.isAdmin && !userHasPermission(socket.user.id, 'mute_user')) {
      return socket.emit('error-msg', 'You don\'t have permission to unmute users');
    }
    if (!isInt(data.userId)) return;
    // The same rule as lifting a ban: not your own mute, not an admin's, and
    // not one placed by someone of equal or higher rank.
    if (!socket.user.isAdmin) {
      if (data.userId === socket.user.id) return socket.emit('error-msg', 'You can\'t unmute yourself');
      const myLevel = getUserEffectiveLevel(socket.user.id);
      const placers = db.prepare("SELECT DISTINCT muted_by FROM mutes WHERE user_id = ? AND expires_at > datetime('now')").all(data.userId);
      for (const { muted_by: by } of placers) {
        if (!by || by === socket.user.id) continue;
        const placer = db.prepare('SELECT is_admin FROM users WHERE id = ?').get(by);
        if (placer && placer.is_admin) return socket.emit('error-msg', 'You can\'t undo a mute placed by an admin');
        if (getUserEffectiveLevel(by) >= myLevel) return socket.emit('error-msg', 'You can\'t undo a mute placed by someone of equal or higher rank');
      }
    }

    const targetUser = db.prepare('SELECT COALESCE(display_name, username) as username FROM users WHERE id = ?').get(data.userId);
    if (!targetUser) return socket.emit('error-msg', 'User not found');
    const wasMuted = db.prepare('SELECT 1 FROM mutes WHERE user_id = ? AND expires_at > datetime(\'now\') LIMIT 1').get(data.userId);
    db.prepare('DELETE FROM mutes WHERE user_id = ?').run(data.userId);
    if (!wasMuted) return socket.emit('toast', { message: `${targetUser.username} is not muted`, type: 'info' });
    for (const [, s] of io.sockets.sockets) {
      if (s.user && s.user.id === data.userId) s.emit('unmuted', {});
    }
    socket.emit('toast', { message: `Unmuted ${targetUser.username}`, type: 'success' });
    _audit({ actor: socket.user, action: 'user_unmute',
      target_type: 'user', target_id: data.userId,
      target_name: targetUser ? targetUser.username : null });
  });

  // ── Ban / deleted-user lists ────────────────────────────
  socket.on('get-bans', () => {
    // Anyone with ban permission can view the ban list (mirrors ban-user perm check)
    if (!socket.user.isAdmin && !userHasPermission(socket.user.id, 'ban_user')) {
      return socket.emit('ban-list', []);
    }
    // LEFT JOIN so bans referencing a since-deleted user still appear, plus
    // any pending appeal text for this ban (#5457).
    const bans = db.prepare(`
      SELECT b.id, b.user_id, b.reason, b.created_at,
             COALESCE(u.display_name, u.username, '[deleted user]') as username,
             ba.appeal as appeal, ba.created_at as appeal_at
      FROM bans b
      LEFT JOIN users u ON b.user_id = u.id
      LEFT JOIN ban_appeals ba ON ba.user_id = b.user_id
      ORDER BY b.created_at DESC
    `).all();
    bans.forEach(b => {
      b.created_at = utcStamp(b.created_at);
      if (b.appeal_at) b.appeal_at = utcStamp(b.appeal_at);
    });
    socket.emit('ban-list', bans);
  });

  socket.on('get-deleted-users', () => {
    if (!socket.user.isAdmin) return;
    const rows = db.prepare(`
      SELECT d.id, d.username, d.display_name, d.reason, d.deleted_at,
             COALESCE(u.display_name, u.username) as deleted_by_name
      FROM deleted_users d
      LEFT JOIN users u ON d.deleted_by = u.id
      ORDER BY d.deleted_at DESC
    `).all();
    rows.forEach(r => { r.deleted_at = utcStamp(r.deleted_at); });
    socket.emit('deleted-users-list', rows);
  });
}

module.exports = { registerBanReviews, registerTimeoutsAndLists };
