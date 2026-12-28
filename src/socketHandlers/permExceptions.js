'use strict';

// Exceptions for one person: a permission allowed or denied to them whatever
// their roles say. Each stands on its own and belongs to the person, so it is
// kept exactly as set and does not move when their roles change.

const { isInt, VALID_ROLE_PERMS } = require('./helpers');

module.exports = function register(socket, ctx) {
  const { db, getUserGlobalPermissions, isOwner, outranks, logAudit, permPanel } = ctx;
  const audit = typeof logAudit === 'function' ? logAudit : () => {};

  // Who may edit whom: only people ranked below, whatever permissions either
  // holds. Returns an error string, or null when allowed.
  const refuse = (userId) => {
    if (!permPanel || !permPanel.canManagePermPanel(socket)) return 'You lack permission to manage roles';
    if (userId === socket.user.id) return 'You cannot change your own permissions here';
    if (!db.prepare('SELECT 1 FROM users WHERE id = ?').get(userId)) return 'User not found';
    if (isOwner(userId)) return 'The Owner already has every permission';
    return outranks(socket.user.id, userId) ? null : 'You can only change people ranked below you';
  };

  const nameOf = (userId) => db.prepare('SELECT COALESCE(display_name, username) AS u FROM users WHERE id = ?').get(userId)?.u || null;

  socket.on('set-user-server-perm', (data, callback) => {
    const cb = typeof callback === 'function' ? callback : () => {};
    if (!socket.user || !data || typeof data !== 'object') return cb({ error: 'Invalid request' });
    const userId = isInt(data.userId) ? data.userId : null;
    const perm = typeof data.permission === 'string' ? data.permission : '';
    if (!userId || !VALID_ROLE_PERMS.includes(perm) || ![true, false, null].includes(data.allowed)) return cb({ error: 'Invalid request' });
    const why = refuse(userId);
    if (why) return cb({ error: why });
    if (!permPanel.mayHandOut()(perm)) return cb({ error: 'You can only hand out permissions you have yourself' });
    const clash = data.allowed && permPanel.exceptionRefusal(userId, perm);
    if (clash) return cb({ error: clash });
    if (perm === 'administrator' && data.allowed) {
      const who = db.prepare('SELECT is_bot, is_guest FROM users WHERE id = ?').get(userId);
      if (who.is_bot || who.is_guest) return cb({ error: 'A bot or a guest cannot be an administrator' });
    }

    try {
      // null is neutral: back to what their roles say.
      db.transaction(() => {
        db.prepare('DELETE FROM user_role_perms WHERE user_id = ? AND permission = ? AND channel_id IS NULL').run(userId, perm);
        if (data.allowed !== null) {
          db.prepare('INSERT INTO user_role_perms (user_id, role_id, channel_id, permission, allowed) VALUES (?, NULL, NULL, ?, ?)')
            .run(userId, perm, data.allowed ? 1 : 0);
        }
      })();
      permPanel.refreshUserRoles(userId);
      cb({ success: true, permissions: getUserGlobalPermissions(userId), exception: data.allowed !== null });
      audit({ actor: socket.user, action: 'user_perms_update', target_type: 'user', target_id: userId,
        target_name: nameOf(userId), details: { permission: perm, allowed: data.allowed, exception: data.allowed !== null } });
    } catch (err) {
      console.error('set-user-server-perm error:', err);
      cb({ error: 'Failed to update permissions' });
    }
  });

  socket.on('reset-user-server-perms', (data, callback) => {
    const cb = typeof callback === 'function' ? callback : () => {};
    if (!socket.user || !data || typeof data !== 'object') return cb({ error: 'Invalid request' });
    const userId = isInt(data.userId) ? data.userId : null;
    if (!userId) return cb({ error: 'Invalid request' });
    const why = refuse(userId);
    if (why) return cb({ error: why });
    try {
      // Only exceptions they could have set themselves.
      const mayGive = permPanel.mayHandOut();
      const rows = db.prepare('SELECT id, permission FROM user_role_perms WHERE user_id = ? AND channel_id IS NULL').all(userId);
      const del = db.prepare('DELETE FROM user_role_perms WHERE id = ?');
      let cleared = 0;
      db.transaction(() => {
        for (const r of rows) {
          if (!mayGive(r.permission)) continue;
          del.run(r.id);
          cleared++;
        }
      })();
      permPanel.refreshUserRoles(userId);
      cb({ success: true, cleared, permissions: getUserGlobalPermissions(userId) });
      audit({ actor: socket.user, action: 'user_perms_reset', target_type: 'user', target_id: userId,
        target_name: nameOf(userId), details: { cleared } });
    } catch (err) {
      console.error('reset-user-server-perms error:', err);
      cb({ error: 'Failed to reset permissions' });
    }
  });
};
