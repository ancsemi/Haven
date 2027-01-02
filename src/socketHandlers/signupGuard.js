'use strict';
const { isInt } = require('./helpers');
const { ipBanRefusal } = require('../ipBanGuard');
const { normalizeIp } = require('../clientIp');
const MAX_ASK = 50;
const MAX_AGE_DAYS = 7;
const FACTS = `SELECT u.id, u.username, u.display_name, u.is_admin, u.is_bot, COALESCE(u.is_guest, 0) AS is_guest,
  CAST((julianday('now') - julianday(u.created_at)) * 86400 AS INTEGER) AS age,
  u.public_key IS NOT NULL AS keys, EXISTS(SELECT 1 FROM user_ips i WHERE i.user_id = u.id) AS opened,
  (SELECT COUNT(*) FROM channel_members c WHERE c.user_id = u.id) AS channels,
  (SELECT COUNT(*) FROM messages m WHERE m.user_id = u.id AND COALESCE(m.type, '') <> 'welcome') AS messages,
  EXISTS(SELECT 1 FROM user_roles ur JOIN roles r ON r.id = ur.role_id WHERE ur.user_id = u.id AND r.auto_assign = 0 AND r.level > 0) AS staff
  FROM users u WHERE u.id = ?`;
const ADDRESSES = `SELECT user_id, ip_address AS ip FROM eula_acceptances WHERE COALESCE(ip_address, '') <> '' UNION SELECT user_id, ip FROM user_ips`;
module.exports = function register(socket, ctx) {
  const { io, db, userHasPermission, getUserEffectiveLevel, invalidateIpBanCache, logAudit } = ctx;
  const can = (perm) => socket.user.isAdmin || userHasPermission(socket.user.id, perm);
  const online = (id) => Array.from(io.sockets.sockets.values()).some(s => s.user && s.user.id === id);
  const isProtected = (u) => !!(u.is_admin || u.is_bot || u.is_guest || u.staff || u.id === socket.user.id || (!socket.user.isAdmin && getUserEffectiveLevel(u.id) >= getUserEffectiveLevel(socket.user.id)));
  const isUsed = (u) => !!(u.messages || u.keys || (u.opened && u.channels) || online(u.id));
  const addressesOf = (id) => [...new Set(db.prepare(`SELECT ip FROM (${ADDRESSES}) WHERE user_id = ?`).all(id).map(r => normalizeIp(r.ip)).filter(Boolean))];
  const sharedWithMember = (ip, id) => db.prepare(`SELECT DISTINCT user_id FROM (${ADDRESSES}) WHERE user_id <> ? AND ip IN (?, ?)`).all(id, ip, `::ffff:${ip}`).some(r => isUsed(db.prepare(FACTS).get(r.user_id)));
  socket.on('signup-facts', (data, callback) => {
    const cb = typeof callback === 'function' ? callback : () => {};
    if (!can('ban_user')) return cb({ error: 'You don\'t have permission to check sign-ups' });
    const ids = Array.isArray(data?.userIds) ? [...new Set(data.userIds.filter(isInt))].slice(0, MAX_ASK) : [];
    try {
      const recent = new Map();
      for (const r of db.prepare(`SELECT a.user_id, a.ip FROM (${ADDRESSES}) a JOIN users u ON u.id = a.user_id WHERE u.created_at >= datetime('now', '-1 day')`).all()) {
        const ip = normalizeIp(r.ip);
        if (ip) recent.set(ip, (recent.get(ip) || new Set()).add(r.user_id));
      }
      const signups = ids.map(id => db.prepare(FACTS).get(id)).filter(Boolean).map(u => ({
        id: u.id, username: u.username, ageSeconds: u.age, opened: !!u.opened, used: isUsed(u), protected: isProtected(u),
        sameAddress: Math.max(1, ...addressesOf(u.id).map(ip => recent.get(ip)?.size || 0)),
      }));
      cb({ ok: true, signups });
    } catch (err) {
      console.error('[signup-guard] facts failed:', err.message);
      cb({ error: 'Could not check those sign-ups' });
    }
  });
  socket.on('remove-signup', (data, callback) => {
    const cb = typeof callback === 'function' ? callback : () => {};
    if (!can('ban_user')) return cb({ error: 'You don\'t have permission to remove sign-ups' });
    if (!isInt(data?.userId)) return cb({ error: 'Invalid request' });
    const u = db.prepare(FACTS).get(data.userId);
    if (!u) return cb({ error: 'User not found' });
    if (isProtected(u)) return cb({ error: 'That account is staff, a bot or of equal or higher rank' });
    if (isUsed(u)) return cb({ error: 'That account has been used. Ban it instead.' });
    if (u.age > MAX_AGE_DAYS * 86400) return cb({ error: `Only accounts made in the last ${MAX_AGE_DAYS} days can be removed this way` });
    const reason = (typeof data.reason === 'string' && data.reason.trim() ? data.reason.trim() : 'Spam sign-up').slice(0, 200);
    try {
      const guard = { getUserEffectiveLevel, actorId: socket.user.id, protectAdmins: true, protectLevel: 50 };
      const ips = can('ban_ip') ? addressesOf(u.id).filter(ip => !sharedWithMember(ip, u.id) && !ipBanRefusal(db, ip, guard)) : [];
      for (const ip of ips) db.prepare('INSERT OR IGNORE INTO ip_bans (ip, banned_by, reason) VALUES (?, ?, ?)').run(ip, socket.user.id, `[${u.username}] ${reason}`.slice(0, 200));
      if (ips.length) invalidateIpBanCache?.();
      ctx.removeAccount(u, true, reason);
      logAudit?.({ actor: socket.user, action: 'user_delete', target_type: 'user', target_id: u.id, target_name: u.username, details: { userId: u.id, username: u.username, reason, ipBanned: ips.length, signupGuard: true } });
      for (const s of io.sockets.sockets.values()) if (s.user?.isAdmin) s.emit('user-deleted', { userId: u.id, username: u.username });
      cb({ ok: true, username: u.username, ipBanned: ips.length });
    } catch (err) {
      console.error('[signup-guard] remove failed:', err);
      cb({ error: 'Could not remove that account' });
    }
  });
};
