'use strict';

const bcrypt = require('bcryptjs');
const { utcStamp, isInt } = require('./helpers');
const { ipBanRefusal, isStaff } = require('../ipBanGuard');
const { deletableSql } = require('../protectedMessages');
const { scrubUserMessages } = require('../scrubMessages');
const { revokeSessions } = require('../auth');
const bans = require('../bans');
const { removeChannelMember } = require('../channelMemberRemoval');
const { memberRules } = require('./channelAccess');
const registerModerationReview = require('./moderationReview');

// A scrub or purge leaves protected messages, and thread heads holding one,
// as they are (src/protectedMessages.js).
const SCRUBBABLE = deletableSql('m');

// A bulk cleanup's audit rows: the summary, then every removed account by id
// and username. A row keeps 4000 characters of details and a cleanup can
// remove 10,000 accounts, so the list runs over as many rows as it needs,
// each marked part 1 of N; the first also carries the summary. Room is left
// for the part keys. A piece is counted with its comma, which overcounts by
// one per row.
const BULK_ROW_ROOM = 3900;
function bulkRemoveDetails(summary, accounts) {
  const rows = [];
  let row = { ...summary, accounts: [] };
  let size = JSON.stringify(row).length;
  for (const a of accounts) {
    const piece = JSON.stringify(a).length + 1;
    if (row.accounts.length && size + piece > BULK_ROW_ROOM) {
      rows.push(row);
      row = { accounts: [] };
      size = JSON.stringify(row).length;
    }
    row.accounts.push(a);
    size += piece;
  }
  rows.push(row);
  if (rows.length > 1) rows.forEach((r, i) => { r.part = i + 1; r.parts = rows.length; });
  return rows;
}

module.exports = function register(socket, ctx) {
  const { sendBanList } = registerModerationReview(socket, ctx);
  const { io, db, state, userHasPermission, getUserEffectiveLevel,
          emitOnlineUsers, logAudit, invalidateIpBanCache, messageLog } = ctx;
  const { channelUsers } = state;
  const _audit = (typeof logAudit === 'function') ? logAudit : () => {};
  const _invalidateIpCache = (typeof invalidateIpBanCache === 'function') ? invalidateIpBanCache : () => {};

  // Whose bans this person may undo: their own, and those of people below them.
  function mayUndo(placedBy) {
    if (socket.user.isOwner || !placedBy || placedBy === socket.user.id) return true;
    if (db.prepare('SELECT is_admin FROM users WHERE id = ?').get(placedBy)?.is_admin) return false;
    return getUserEffectiveLevel(placedBy) < getUserEffectiveLevel(socket.user.id);
  }

  // ── Remove from channel, with a reason ──────────────────
  // Out of the channel this connection has open. The event keeps the name bots
  // and older apps know. Channel settings remove people quietly instead
  // (remove-from-channel).
  socket.on('kick-user', async (data) => {
    if (!data || typeof data !== 'object') return;
    const kickCh = socket.currentChannel ? db.prepare('SELECT id, code, name, is_dm, is_group FROM channels WHERE code = ?').get(socket.currentChannel) : null;
    if (!kickCh) return;
    // A one to one DM belongs to its two people. A group goes by whoever
    // started it (remove-group-member), and administrators who are in it.
    if (kickCh.is_dm && !kickCh.is_group) return socket.emit('error-msg', 'You can\'t remove someone from a DM');
    if (kickCh.is_dm ? !socket.user.isAdmin : !memberRules(ctx, socket.user, kickCh).canRemove) {
      return socket.emit('error-msg', 'You don\'t have permission to remove people from this channel');
    }
    if (!isInt(data.userId)) return;
    if (data.userId === socket.user.id) {
      return socket.emit('error-msg', 'You can\'t remove yourself');
    }
    // Their messages go by the permission to delete them.
    if (data.scrubMessages && !['delete_message', 'delete_lower_messages'].some(p => userHasPermission(socket.user.id, p, kickCh.id))) {
      return socket.emit('error-msg', 'You don\'t have permission to delete their messages');
    }

    if (!socket.user.isOwner) {
      const myLevel = getUserEffectiveLevel(socket.user.id);
      const targetLevel = getUserEffectiveLevel(data.userId);
      if (targetLevel >= myLevel) {
        return socket.emit('error-msg', 'You can\'t remove someone of equal or higher rank');
      }
    }

    const code = kickCh.code;
    // A member who is away can be removed the same as one who is here. Only
    // the live parts (the notice, the socket rooms, the online list) need a
    // connection to exist.
    const targetUser = db.prepare('SELECT id, username, display_name FROM users WHERE id = ?').get(data.userId);
    if (!targetUser) return socket.emit('error-msg', 'User not found');
    const channelRoom = channelUsers.get(code);
    const targetInfo = channelRoom ? channelRoom.get(data.userId) : null;
    const isMember = !!db.prepare('SELECT 1 FROM channel_members WHERE channel_id = ? AND user_id = ?').get(kickCh.id, data.userId);
    if (!targetInfo && !isMember) {
      return socket.emit('error-msg', 'User is not in this channel');
    }
    const targetName = targetInfo ? targetInfo.username : (targetUser.display_name || targetUser.username);
    const kickReason = typeof data.reason === 'string' ? data.reason.trim().slice(0, 200) : '';
    const targetSockets = [...io.sockets.sockets.values()].filter(s => s.user && s.user.id === data.userId);

    // A group DM is encrypted with a key every member holds, so being removed
    // is the same as leaving it: they lose the group on every device at once,
    // and the members still in it are told, which makes them replace the key
    // that person has. (#5740)
    // Told first, on every device, while their app still knows its name.
    for (const ts of targetSockets) ts.emit('kicked', { channelCode: code, group: !!kickCh.is_dm, reason: kickReason });
    if (kickCh.is_dm) await ctx.leaveGroupDm(code, data.userId, []);
    else removeChannelMember(ctx, kickCh, data.userId, { quiet: true, toast: false });

    if (channelRoom) {
      channelRoom.delete(data.userId);
      // The usual member list update: each viewer gets the list they may
      // see (#5931), where this used to send everyone a bare list of names.
      emitOnlineUsers(code);
    }

    io.to(`channel:${code}`).emit('new-message', {
      channelCode: code,
      message: {
        id: 0, content: `${targetName} was removed`, created_at: new Date().toISOString(),
        username: 'System', user_id: 0, reply_to: null, replyContext: null, reactions: [], edited_at: null, system: true
      }
    });

    // Only an admin can scrub server-wide; anyone else's request covers this
    // channel. The audit log records the scope that was used, not the one asked for.
    const scrubScope = data.scrubMessages ? ((socket.user.isAdmin && data.scrubScope === 'server') ? 'server' : 'channel') : null;
    let scrubbed = 0;
    if (scrubScope) {
      try {
        scrubbed = (await scrubUserMessages({ db, io, messageLog }, data.userId, { channelId: scrubScope === 'channel' ? kickCh.id : null, by: socket.user })).deleted;
      } catch (err) {
        console.error('Scrub after removing someone failed:', err);
        socket.emit('error-msg', 'Removed, but their messages could not all be removed');
      }
    }

    socket.emit('toast', { message: `Removed ${targetName}${scrubbed ? ` and ${scrubbed} message${scrubbed === 1 ? '' : 's'}` : ''}`, type: 'success' });
    _audit({ actor: socket.user, action: 'user_kick',
      target_type: 'user', target_id: data.userId, target_name: targetName,
      details: { channel: kickCh.is_dm ? null : kickCh.name, channelId: kickCh.id, reason: kickReason || null,
        scrubMessages: !!data.scrubMessages, scrubScope, scrubbed } });
  });

  // ── Scrub a banned person's messages ────────────────────
  // From the banned list, for a ban made without "Scrub messages". It takes
  // what the ban's own scrub would have: everything they wrote in the
  // server's channels, protected messages and DMs aside. Only for someone
  // who is banned, by someone who may ban, and never past their own rank.
  socket.on('scrub-user-messages', async (data, callback) => {
    const cb = typeof callback === 'function' ? callback : () => {};
    if (!data || typeof data !== 'object' || !isInt(data.userId)) return cb({ error: 'Invalid request' });
    if (!socket.user.isAdmin && !userHasPermission(socket.user.id, 'ban_user')) {
      return cb({ error: 'You don\'t have permission to remove their messages' });
    }
    const target = db.prepare('SELECT id, username, is_admin FROM users WHERE id = ?').get(data.userId);
    if (!target) return cb({ error: 'User not found' });
    if (!db.prepare('SELECT 1 FROM active_bans WHERE user_id = ?').get(target.id)) {
      return cb({ error: 'Only a banned member\'s messages can be removed from here' });
    }
    if (!socket.user.isOwner && (target.is_admin || getUserEffectiveLevel(target.id) >= getUserEffectiveLevel(socket.user.id))) {
      return cb({ error: 'You can\'t do that to someone of equal or higher rank' });
    }
    try {
      const r = await scrubUserMessages({ db, io, messageLog }, target.id, { by: socket.user });
      _audit({ actor: socket.user, action: 'user_scrub', target_type: 'user', target_id: target.id,
        target_name: target.username, details: { deleted: r.deleted, channels: r.channels } });
      cb({ ok: true, deleted: r.deleted });
    } catch (err) {
      console.error('Scrub messages failed:', err);
      cb({ error: 'Failed to remove their messages' });
    }
  });

  const sessionsTarget = (data) => {
    if (!data || typeof data !== 'object' || !isInt(data.userId)) return { error: 'Invalid request' };
    if (!socket.user.isAdmin && !userHasPermission(socket.user.id, 'ban_user')) return { error: 'You don\'t have permission to manage sessions' };
    if (data.userId === socket.user.id) return { error: 'Use Settings > Sessions for your own sessions' };
    const target = db.prepare('SELECT id, COALESCE(display_name, username) AS name, is_admin, is_bot FROM users WHERE id = ?').get(data.userId);
    return !target ? { error: 'User not found' }
      : target.is_bot ? { error: 'Bots have no sessions' }
      : !socket.user.isOwner && (target.is_admin || getUserEffectiveLevel(target.id) >= getUserEffectiveLevel(socket.user.id)) ? { error: 'You can\'t do that to someone of equal or higher rank' }
      : { target };
  };
  socket.on('get-member-sessions', (data, cb) => {
    if (typeof cb !== 'function') return;
    const r = sessionsTarget(data);
    cb(r.error ? { error: r.error } : { sessions: ctx.listUserSessions(r.target.id, null).map(({ ip, ...rest }) => rest) });
  });
  socket.on('revoke-member-sessions', (data, cb) => {
    if (typeof cb !== 'function') return;
    const r = sessionsTarget(data);
    if (r.error) return cb({ error: r.error });
    const open = ctx.listUserSessions(r.target.id, null).length;
    revokeSessions(r.target.id);
    for (const [, s] of io.sockets.sockets) if (s.user && s.user.id === r.target.id) { s.emit('force-logout', { reason: 'sessions_revoked' }); s.disconnect(true); }
    _audit({ actor: socket.user, action: 'user_sessions_revoke', target_type: 'user', target_id: r.target.id, target_name: r.target.name, details: { sessions: open } });
    cb({ ok: true, closed: open });
  });
  // ── Ban user ────────────────────────────────────────────
  // The callback is optional: the app reads the error-msg toasts, and a bot
  // gets { success, ipBanned, warning? } or { error } back.
  socket.on('ban-user', (data, callback) => {
    const cb = typeof callback === 'function' ? callback : () => {};
    const refuse = (msg) => { socket.emit('error-msg', msg); cb({ error: msg }); };
    if (!data || typeof data !== 'object') return cb({ error: 'Invalid request' });
    if (!socket.user.isAdmin && !userHasPermission(socket.user.id, 'ban_user')) {
      return refuse('You don\'t have permission to ban users');
    }
    if (!isInt(data.userId)) return cb({ error: 'Invalid request' });
    if (data.userId === socket.user.id) {
      return refuse('You can\'t ban yourself');
    }

    const targetRow = db.prepare('SELECT is_admin FROM users WHERE id = ?').get(data.userId);
    if (targetRow && targetRow.is_admin) {
      return refuse('You cannot ban the Owner');
    }

    if (!socket.user.isOwner) {
      const myLevel = getUserEffectiveLevel(socket.user.id);
      const targetLevel = getUserEffectiveLevel(data.userId);
      if (targetLevel >= myLevel) {
        return refuse('You can\'t ban a user with equal or higher rank');
      }
    }

    const reason = typeof data.reason === 'string' ? data.reason.trim().slice(0, 200) : '';

    const targetUser = db.prepare('SELECT id, COALESCE(display_name, username) as username FROM users WHERE id = ?').get(data.userId);
    if (!targetUser) return refuse('User not found');
    // Banning again takes over the ban, and with it who may lift it.
    const priorBan = bans.banOf(db, data.userId);
    if (priorBan && !mayUndo(priorBan.banned_by)) return refuse('That ban was placed by someone of equal or higher rank');
    const end = bans.readEnd(data);
    if (end.error) return refuse(end.error);

    try {
      ctx.banMember({ userId: data.userId, by: socket.user.id, reason, endsAt: end.endsAt });
    } catch (err) {
      console.error('Ban error:', err);
      return refuse('Failed to ban user');
    }

    // A ban clears what they said in the server's channels. Their DMs and
    // group DMs belong to the people they talked with, and stay.
    if (data.scrubMessages) {
      // The rows go before this returns; the files and the notices follow.
      scrubUserMessages({ db, io, messageLog }, data.userId, { by: socket.user }).catch((err) => {
        console.error('Ban scrub failed:', err);
        socket.emit('error-msg', 'Banned, but their messages could not all be removed');
      });
    } else if (data.purgeMessages) {
      // Replace the user's messages with a placeholder rather than deleting
      // them. Useful when admins want a visible "this user was banned"
      // marker in conversation history. Default placeholder is intentionally
      // simple; admins can override with a custom message per ban.
      let placeholder = (typeof data.purgeMessage === 'string') ? data.purgeMessage.trim().slice(0, 200) : '';
      if (!placeholder) placeholder = 'User banned.';
      // Affected channels (so we can broadcast updates only where needed)
      const affectedChannels = db.prepare(
        `SELECT DISTINCT c.code FROM messages m
         JOIN channels c ON c.id = m.channel_id
         WHERE m.user_id = ? AND ${SCRUBBABLE} AND c.is_dm = 0`
      ).all(data.userId).map(r => r.code);
      // Drop reactions tied to the purged messages (they no longer make sense
      // with the placeholder body).
      db.prepare(
        `DELETE FROM reactions WHERE message_id IN (SELECT m.id FROM messages m WHERE m.user_id = ? AND ${SCRUBBABLE} AND m.channel_id IN (SELECT id FROM channels WHERE is_dm = 0))`
      ).run(data.userId);
      // Replace content + clear file metadata so attachments aren't shown.
      // edited_at gets set so the "edited" tag conveys the change. What
      // they said is kept for moderators as if it had been deleted.
      // capture() also takes the replies under each message. Those belong to
      // other members and stay as they are, so they are not logged as deleted.
      const snapshot = messageLog?.capture(null, db.prepare(`SELECT m.id FROM messages m WHERE m.user_id = ? AND ${SCRUBBABLE}`).all(data.userId).map(r => r.id));
      const ownGroups = (snapshot?.groups || [])
        .map(g => ({ ...g, rows: g.rows.filter(r => r.user_id === data.userId) }))
        .filter(g => g.rows.length);
      const logged = ownGroups.length ? { groups: ownGroups } : null;
      db.prepare(
        `UPDATE messages
         SET content = ?, original_name = NULL, edited_at = datetime('now')
         WHERE id IN (SELECT m.id FROM messages m WHERE m.user_id = ? AND ${SCRUBBABLE} AND m.channel_id IN (SELECT id FROM channels WHERE is_dm = 0))`
      ).run(placeholder, data.userId);
      messageLog?.deleted(logged, socket.user, 'scrub');
      for (const ccode of affectedChannels) {
        io.to(`channel:${ccode}`).emit('user-messages-purged', {
          channelCode: ccode,
          userId: data.userId,
          placeholder
        });
      }
    }

    socket.emit('error-msg', `Banned ${targetUser.username}`);
    _audit({ actor: socket.user, action: 'user_ban',
      target_type: 'user', target_id: data.userId, target_name: targetUser.username,
      details: { reason, endsAt: utcStamp(end.endsAt), durationMinutes: end.minutes, scrubMessages: !!data.scrubMessages, purgeMessages: !!data.purgeMessages, banIp: !!data.banIp } });

    let ipBanned = 0;
    let warning = null;
    // Optional: also ban the user's recently-observed IP addresses. Requires
    // the separate `ban_ip` permission (so a moderator can ban accounts but
    // not addresses unless explicitly granted). Admins always have it.
    if (data.banIp) {
      const canBanIp = socket.user.isAdmin || userHasPermission(socket.user.id, 'ban_ip');
      if (!canBanIp) {
        warning = 'IP ban skipped: you don\'t have ban_ip permission';
        socket.emit('error-msg', warning);
      } else {
        try {
          // An address the target shares with staff, or with this machine,
          // stays open: banning it would lock out more than the target.
          const count = ctx.banAddresses({ userId: data.userId, by: socket.user.id, reason, endsAt: end.endsAt,
            refuses: ip => _ipBanRefusal(ip) || _ipBanHeldAbove(ip) });
          ipBanned = count;
          if (count > 0) {
            socket.emit('error-msg', `Also banned ${count} IP${count === 1 ? '' : 's'} linked to ${targetUser.username}`);
            _audit({ actor: socket.user, action: 'ip_ban_bulk',
              target_type: 'user', target_id: data.userId, target_name: targetUser.username,
              details: { count, reason, endsAt: utcStamp(end.endsAt) } });
          } else {
            warning = `No recorded IPs to ban for ${targetUser.username}`;
            socket.emit('error-msg', warning);
          }
        } catch (err) {
          console.error('Bulk IP ban error:', err);
          warning = 'Failed to ban linked IPs';
          socket.emit('error-msg', warning);
        }
      }
    }
    cb({ success: true, ipBanned, ...(warning && { warning }) });
  });

  // ── Delete user (admin purge) ───────────────────────────
  socket.on('delete-user', (data) => {
    if (!data || typeof data !== 'object') return;
    if (!socket.user.isAdmin) {
      return socket.emit('error-msg', 'Only admins can delete users');
    }
    if (!isInt(data.userId)) return;
    if (data.userId === socket.user.id) {
      return socket.emit('error-msg', 'You can\'t delete yourself');
    }

    const targetUser = db.prepare('SELECT id, username, display_name, COALESCE(display_name, username) as displayName FROM users WHERE id = ?').get(data.userId);
    if (!targetUser) return socket.emit('error-msg', 'User not found');
    if (getUserEffectiveLevel(targetUser.id) >= getUserEffectiveLevel(socket.user.id)) {
      return socket.emit('error-msg', 'You can\'t delete someone of equal or higher rank');
    }

    const reason = typeof data.reason === 'string' ? data.reason.trim().slice(0, 500) : '';
    const banned = bans.isBanned(db, targetUser.id);

    try {
      ctx.accountDeletion.deleteByStaff([targetUser], { by: socket.user, scrub: !!data.scrubMessages, reason, notice: 'Your account has been deleted by an admin.' });
    } catch (err) {
      console.error('Delete user error:', err);
      return socket.emit('error-msg', 'Failed to delete user');
    }

    _audit({ actor: socket.user, action: 'user_delete',
      target_type: 'user', target_id: targetUser.id, target_name: targetUser.displayName,
      details: { userId: targetUser.id, username: targetUser.username, reason: reason || null, scrubMessages: !!data.scrubMessages } });
    socket.emit('error-msg', `Deleted user "${targetUser.displayName}". ${banned ? 'The username stays blocked until the ban ends' : 'Username is now available'}`);

    for (const [, s] of io.sockets.sockets) {
      if (s.user && s.user.isAdmin) {
        s.emit('user-deleted', { userId: data.userId, username: targetUser.displayName });
      }
    }

    sendBanList();

    console.log(`🗑️  Admin deleted user "${targetUser.displayName}" (id: ${data.userId})`);
  });

  // ── Bulk remove users (bot-wave cleanup) ────────────────
  // Admin-only, two-phase. A PREVIEW (no userIds) filters accounts by join
  // recency / zero activity / New flag and returns the candidate list with
  // per-account message counts, so the admin can uncheck any real users the
  // filter caught. A COMMIT (userIds present) bans + deletes exactly the
  // accounts the admin kept checked. Both phases ALWAYS exclude admins, the
  // acting admin, and anyone holding an assigned role; preview requires at
  // least one filter so it can never sweep the whole table.
  socket.on('bulk-remove-users', (data, callback) => {
    const cb = typeof callback === 'function' ? callback : () => {};
    if (!socket.user.isAdmin) return cb({ error: 'Only admins can bulk-remove users' });
    if (!data || typeof data !== 'object') return cb({ error: 'Bad request' });

    // ── COMMIT: an explicit, admin-vetted list of user IDs ──
    if (Array.isArray(data.userIds)) {
      const requested = [...new Set(data.userIds.filter(x => Number.isInteger(x)))].slice(0, 10000);
      if (requested.length === 0) return cb({ ok: true, removed: 0, total: 0 });
      const reason = (typeof data.reason === 'string' && data.reason.trim()) ? data.reason.trim().slice(0, 200) : 'Bulk cleanup';

      // Re-apply the hard exclusions server-side; never trust the client to
      // have kept staff or the acting admin out of the list. "Staff" means a
      // deliberately-granted (non-auto-assign) role; the default role every
      // account gets on registration is auto_assign and must NOT protect a bot.
      const ph = requested.map(() => '?').join(',');
      let targets;
      try {
        targets = db.prepare(
          `SELECT u.id, u.username, u.display_name FROM users u
           WHERE u.id IN (${ph}) AND u.is_admin = 0 AND u.id != ?
             AND NOT EXISTS (SELECT 1 FROM user_roles ur JOIN roles r ON r.id = ur.role_id
                             WHERE ur.user_id = u.id AND r.auto_assign = 0 AND r.level > 0)`
        ).all(...requested, socket.user.id);
      } catch (err) {
        console.error('bulk-remove-users select error:', err);
        return cb({ error: 'Failed to look up selected accounts' });
      }
      const myRank = getUserEffectiveLevel(socket.user.id);
      targets = targets.filter(t => getUserEffectiveLevel(t.id) < myRank && !ctx.isAdministrator(t.id));
      if (targets.length === 0) return cb({ ok: true, removed: 0, total: requested.length });
      const ids = targets.map(t => t.id);

      // Optional IP ban (off by default): a botnet spreads across many
      // addresses and some may be shared (CGNAT), so this needs ban_ip.
      let ipBanned = 0;
      if (data.banIp && (socket.user.isAdmin || userHasPermission(socket.user.id, 'ban_ip'))) {
        try {
          const ipStmt = db.prepare('INSERT OR REPLACE INTO ip_bans (ip, banned_by, reason) VALUES (?, ?, ?)');
          const { normalizeIp, socketClientIp } = require('../clientIp');
          // A cleaned-up account may share an address (CGNAT, a household)
          // with staff. Those addresses, this machine and the person running
          // the cleanup stay open, and so do those of anyone at or above
          // their own rank.
          const guard = {
            actorId: socket.user.id,
            actorIp: socketClientIp(socket),
            isProtected: id => isStaff(userHasPermission, id) || getUserEffectiveLevel(id) >= getUserEffectiveLevel(socket.user.id),
          };
          const banIps = db.transaction((idList) => {
            const seen = new Set();
            for (const uid of idList) {
              for (const r of db.prepare('SELECT ip FROM user_ips WHERE user_id = ? ORDER BY last_seen DESC LIMIT 3').all(uid)) {
                const norm = normalizeIp(r.ip);
                if (!norm || seen.has(norm)) continue;
                seen.add(norm);
                if (ipBanRefusal(db, norm, guard)) continue;
                ipStmt.run(norm, socket.user.id, `[Bulk cleanup] ${reason}`.slice(0, 200));
                ipBanned++;
              }
            }
          });
          banIps(ids);
          if (ipBanned > 0) _invalidateIpCache();
        } catch (err) { console.error('bulk-remove-users IP ban error:', err); }
      }

      try {
        ctx.accountDeletion.deleteByStaff(targets, { by: socket.user, scrub: !!data.scrubMessages, reason, notice: 'Your account was removed by an admin.' });
      } catch (err) {
        console.error('bulk-remove-users purge error:', err);
        return cb({ error: 'Failed to remove the selected accounts' });
      }
      const removed = targets.length;

      const summary = { removed, requested: requested.length, ipBanned, scrubMessages: !!data.scrubMessages, reason };
      const accounts = targets.map(t => ({ id: t.id, username: t.username }));
      for (const details of bulkRemoveDetails(summary, accounts)) {
        _audit({ actor: socket.user, action: 'user_bulk_remove', target_type: 'user', target_id: null, target_name: null, details });
      }
      for (const [, s] of io.sockets.sockets) { if (s.user && s.user.isAdmin) s.emit('users-bulk-removed', { removed, ids }); }
      console.log(`🧹 Admin ${socket.user.username} bulk-removed ${removed} user(s)${ipBanned ? ` and ${ipBanned} IP(s)` : ''}`);
      return cb({ ok: true, removed, total: requested.length, ipBanned });
    }

    // ── PREVIEW: filter → candidate list for the checkbox review ──
    const f = (data.filter && typeof data.filter === 'object') ? data.filter : {};
    const joinedWithinHours = Number.isFinite(f.joinedWithinHours) && f.joinedWithinHours > 0
      ? Math.min(Math.floor(f.joinedWithinHours), 24 * 3650) : null;
    const zeroMessages = f.zeroMessages === true;
    const newOnly = f.newOnly === true;   // 'New' badge == joined within 7 days
    if (!joinedWithinHours && !zeroMessages && !newOnly) {
      return cb({ error: 'Pick at least one filter. Refusing to select every account.' });
    }

    // Hard exclusions keep staff safe no matter what filters are set. A
    // deliberately-granted (non-auto-assign) role marks staff; the default role
    // every account receives on registration is auto_assign and must not shield
    // a bot from cleanup. Neither does a group (level 0), which anyone can
    // give themselves.
    const where = [
      'u.is_admin = 0',
      'u.id != @actorId',
      'NOT EXISTS (SELECT 1 FROM user_roles ur JOIN roles r ON r.id = ur.role_id WHERE ur.user_id = u.id AND r.auto_assign = 0 AND r.level > 0)'
    ];
    const params = { actorId: socket.user.id };
    if (joinedWithinHours) { where.push("u.created_at >= datetime('now', @joinWindow)"); params.joinWindow = `-${joinedWithinHours} hours`; }
    if (newOnly)           where.push("u.created_at >= datetime('now', '-7 days')");
    if (zeroMessages)      where.push('NOT EXISTS (SELECT 1 FROM messages m WHERE m.user_id = u.id)');
    const whereSql = where.join(' AND ');

    const PREVIEW_CAP = 2000;
    let rows, total;
    try {
      total = db.prepare(`SELECT COUNT(*) AS c FROM users u WHERE ${whereSql}`).get(params).c;
      rows = db.prepare(
        `SELECT u.id, u.username, u.display_name, u.created_at,
                (SELECT COUNT(*) FROM messages m WHERE m.user_id = u.id) AS msg_count
         FROM users u WHERE ${whereSql} ORDER BY u.created_at DESC LIMIT ${PREVIEW_CAP}`
      ).all(params);
    } catch (err) {
      console.error('bulk-remove-users preview error:', err);
      return cb({ error: 'Failed to compute matches' });
    }
    return cb({
      ok: true, total, capped: total > PREVIEW_CAP,
      users: rows.map(r => ({ id: r.id, username: r.display_name || r.username, createdAt: r.created_at, msgCount: r.msg_count }))
    });
  });

  // ── Self-delete account ─────────────────────────────────
  socket.on('self-delete-account', async (data, callback) => {
    if (!data || typeof data !== 'object') return;
    const cb = typeof callback === 'function' ? callback : () => {};
    const uid = socket.user.id;

    if (socket.user.isOwner) {
      return cb({ error: 'The Owner has to transfer ownership to someone else before deleting their account' });
    }

    const password = typeof data.password === 'string' ? data.password : '';
    if (!password) return cb({ error: 'Password is required' });

    const userRow = db.prepare('SELECT password_hash, COALESCE(display_name, username) as username FROM users WHERE id = ?').get(uid);
    if (!userRow) return cb({ error: 'User not found' });

    let validPw;
    try {
      validPw = await bcrypt.compare(password, userRow.password_hash);
      if (!validPw) return cb({ error: 'Incorrect password' });
    } catch (err) {
      console.error('Self-delete password verification error:', err);
      return cb({ error: 'Password verification failed' });
    }

    const scrubMessages = !!data.scrubMessages;
    try {
      ctx.accountDeletion.deleteOwn({ id: uid, username: socket.user.username }, { scrub: scrubMessages });
    } catch (err) {
      console.error('Self-delete error:', err);
      // Surface the real SQL error to the client so users (and we) can
      // actually diagnose schema/FK issues instead of seeing the generic
      // "Failed to delete account" message (#5376).
      const detail = err && err.message ? String(err.message).slice(0, 240) : 'Unknown error';
      return cb({ error: `Failed to delete account: ${detail}` });
    }

    console.log(`🗑️  User self-deleted: "${userRow.username}" (id: ${uid}, scrub: ${scrubMessages})`);
    // The account row is gone, but the log keeps its id and username, so it
    // reads "bob deleted their own account" with both in the details too.
    _audit({ actor: { id: uid, username: socket.user.username }, action: 'user_self_delete',
      target_type: 'user', target_id: uid, details: { userId: uid, username: socket.user.username, scrubMessages } });
    cb({ success: true });
    for (const s of io.sockets.sockets.values()) if (s.user?.id === uid) s.disconnect(true);
  });

  // ── IP bans (v3.20.0) ───────────────────────────────────
  // Gated on the separate `ban_ip` permission (admins always have it).
  function _canBanIp() {
    return socket.user.isAdmin || userHasPermission(socket.user.id, 'ban_ip');
  }

  // Why an IP ban may not go in, or null. A ban that covers this machine, the
  // person placing it, or anyone ranked at or above them locks out the people
  // who would have to lift it, and one wide enough (0.0.0.0/0) locked out the
  // whole server, the admin included. The widest range is /16 (IPv4) or /48
  // (IPv6) for a moderator and /8 or /32 for the admin.
  function _ipBanRefusal(entry) {
    const { socketClientIp, isIPv4 } = require('../clientIp');
    const slash = entry.indexOf('/');
    if (slash !== -1) {
      const v4 = isIPv4(entry.slice(0, slash));
      const widest = socket.user.isAdmin ? (v4 ? 8 : 32) : (v4 ? 16 : 48);
      if (parseInt(entry.slice(slash + 1), 10) < widest) {
        return `That range is too wide. The widest you can ban is /${widest}.`;
      }
    }
    // Staff who have used an address in the range: nobody at or above the
    // rank of whoever places the ban.
    return ipBanRefusal(db, entry, {
      actorId: socket.user.id,
      actorIp: socketClientIp(socket),
      isProtected: id => getUserEffectiveLevel(id) >= getUserEffectiveLevel(socket.user.id),
    });
  }

  // Placing a ban again takes it over, so one this person could not lift is
  // not theirs to place again either.
  function _ipBanHeldAbove(ip) {
    const prior = db.prepare('SELECT banned_by FROM active_ip_bans WHERE ip = ?').get(ip);
    return !!prior && !mayUndo(prior.banned_by);
  }

  // Validation and canonicalisation now live in src/clientIp.js so that the
  // ban gates, the user_ips recorder and this handler all agree on what an
  // address is. v3.42.0 also accepts CIDR ranges: a single IPv6 subscriber is
  // routinely handed an entire /64, so banning one address of theirs used to
  // accomplish nothing at all.
  const { normalizeIp, isValidIpOrCidr } = require('../clientIp');

  // Preserve the prefix on CIDR input; normalise the address half only.
  function _canonicalBanEntry(s) {
    const raw = String(s || '').trim();
    const slash = raw.indexOf('/');
    if (slash === -1) return normalizeIp(raw);
    return normalizeIp(raw.slice(0, slash)) + '/' + parseInt(raw.slice(slash + 1), 10);
  }

  socket.on('ban-ip', (data) => {
    if (!data || typeof data !== 'object') return;
    if (!_canBanIp()) return socket.emit('error-msg', 'You don\'t have permission to ban IPs');
    const input = typeof data.ip === 'string' ? data.ip.trim() : '';
    if (!isValidIpOrCidr(input)) return socket.emit('error-msg', 'Invalid IP address or CIDR range');
    const ip = _canonicalBanEntry(input);
    const refusal = _ipBanRefusal(ip);
    if (refusal) return socket.emit('error-msg', refusal);
    if (_ipBanHeldAbove(ip)) return socket.emit('error-msg', 'That IP ban was placed by someone of equal or higher rank');
    const reason = typeof data.reason === 'string' ? data.reason.trim().slice(0, 200) : '';
    try {
      db.prepare('INSERT OR REPLACE INTO ip_bans (ip, banned_by, reason) VALUES (?, ?, ?)').run(ip, socket.user.id, reason);
      _invalidateIpCache();
      // Disconnect any live sockets coming from that address. Compared through
      // ipMatches so a /64 ban actually sweeps everyone inside it, and so a
      // ban on "1.2.3.4" still matches the "::ffff:1.2.3.4" a dual-stack
      // listener reports. The old identity check on handshake.address missed
      // both cases, leaving banned clients connected until they reloaded.
      const { ipMatches, socketClientIp } = require('../clientIp');
      for (const [, s] of io.sockets.sockets) {
        try {
          if (ipMatches(socketClientIp(s), ip)) { s.emit('banned', { reason }); s.disconnect(true); }
        } catch (err) {
          // Keep sweeping the rest. This client may stay connected until it
          // reloads; the ban still blocks its next connection.
          console.warn('ban-ip: could not check or disconnect a socket:', err.message);
        }
      }
      socket.emit('error-msg', `Banned IP ${ip}`);
      _audit({ actor: socket.user, action: 'ip_ban',
        target_type: 'ip', target_id: null, target_name: ip,
        details: { reason } });
    } catch (err) {
      console.error('IP ban error:', err);
      socket.emit('error-msg', 'Failed to ban IP');
    }
  });

  socket.on('unban-ip', (data) => {
    if (!data || typeof data !== 'object') return;
    if (!_canBanIp()) return socket.emit('error-msg', 'You don\'t have permission to unban IPs');
    const raw = typeof data.ip === 'string' ? data.ip.trim() : '';
    if (!raw) return;
    // Try the canonical form first, then the literal string, so entries stored
    // by older versions (pre-normalisation) can still be lifted from the UI.
    const ip = _canonicalBanEntry(raw);
    if (!socket.user.isOwner) {
      const placed = db.prepare('SELECT banned_by FROM active_ip_bans WHERE ip = ? OR ip = ?').get(ip, raw);
      if (placed && placed.banned_by && placed.banned_by !== socket.user.id) {
        const banner = db.prepare('SELECT is_admin FROM users WHERE id = ?').get(placed.banned_by);
        if (banner && banner.is_admin) return socket.emit('error-msg', 'You can\'t undo an IP ban placed by the Owner');
        if (getUserEffectiveLevel(placed.banned_by) >= getUserEffectiveLevel(socket.user.id)) {
          return socket.emit('error-msg', 'You can\'t undo an IP ban placed by someone of equal or higher rank');
        }
      }
    }
    try {
      let info = db.prepare('DELETE FROM ip_bans WHERE ip = ?').run(ip);
      if (info.changes === 0 && raw !== ip) info = db.prepare('DELETE FROM ip_bans WHERE ip = ?').run(raw);
      _invalidateIpCache();
      if (info.changes > 0) {
        socket.emit('error-msg', `Unbanned IP ${ip}`);
        _audit({ actor: socket.user, action: 'ip_unban',
          target_type: 'ip', target_id: null, target_name: ip });
      }
      sendIpBans();
    } catch (err) {
      console.error('IP unban error:', err);
      socket.emit('error-msg', 'Failed to unban IP');
    }
  });

  function sendIpBans() {
    const rows = db.prepare(`
      SELECT b.ip, b.reason, b.created_at, b.ends_at,
             COALESCE(u.display_name, u.username) as banned_by_name, COALESCE(t.display_name, t.username) as linked_to
      FROM active_ip_bans b LEFT JOIN users u ON b.banned_by = u.id LEFT JOIN users t ON b.user_id = t.id
      ORDER BY b.created_at DESC
    `).all();
    rows.forEach(r => { r.created_at = utcStamp(r.created_at); r.ends_at = utcStamp(r.ends_at); });
    socket.emit('ip-ban-list', rows);
  }
  socket.on('get-ip-bans', () => (_canBanIp() ? sendIpBans() : socket.emit('ip-ban-list', [])));
};

module.exports.bulkRemoveDetails = bulkRemoveDetails;
