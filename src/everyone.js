'use strict';

// Everyone: what any member may do, whatever roles they have. Other roles add
// to it, and an exception on one person can take from it. It is a rule and
// not a role that is handed out, so nobody can be missing it: there is no row
// per person, no member list and nothing to take away.
//
// It is below every role, so anyone who may change roles and has one of their
// own may change it (socketHandlers/roles.js). It never holds Administrator,
// which the table itself refuses. Bots count as members, guests do not: what
// they may do is set for guests alone, but for deleting what they wrote and
// reading what was there before them.
const HELD = `SELECT e.permission FROM everyone_permissions e JOIN users u ON u.id = ?
  WHERE (COALESCE(u.is_guest, 0) = 0 OR e.permission IN ('delete_own_messages', 'view_history'))`;
const HOLDS = `${HELD} AND e.permission = ?`;
const LIST = 'SELECT permission FROM everyone_permissions ORDER BY permission';

const everyonePerms = (db) => db.prepare(LIST).all().map(r => r.permission);

function setEveryonePerms(db, perms) {
  const add = db.prepare('INSERT INTO everyone_permissions (permission) VALUES (?)');
  db.transaction(() => {
    db.prepare('DELETE FROM everyone_permissions').run();
    new Set(perms).forEach(p => add.run(p));
  })();
}

/**
 * One-time: what the role new members get allowed moves to Everyone, and the
 * role stays for its color and the channels it opens. Only when every member
 * already has all of it, by whatever role, so nobody gains anything. A server
 * that keeps people without that role on purpose starts with an empty
 * Everyone. The marker keeps what was moved, in case it is needed.
 */
function convertToEveryone(db) {
  if (db.prepare("SELECT 1 FROM server_settings WHERE key = 'everyone_from_role'").get()) return;
  db.transaction(() => {
    const role = db.prepare("SELECT id FROM roles WHERE auto_assign = 1 AND scope = 'server'").get();
    const perms = role ? db.prepare("SELECT permission FROM role_permissions WHERE role_id = ? AND allowed = 1 AND permission != 'administrator'")
      .all(role.id).map(r => r.permission) : [];
    // A setting on the person decides before any role, so it stays theirs.
    const gains = db.prepare(`
      SELECT 1 FROM users u WHERE COALESCE(u.is_guest, 0) = 0 AND COALESCE(u.is_admin, 0) = 0
        AND NOT EXISTS (SELECT 1 FROM user_role_perms o WHERE o.user_id = u.id AND o.permission = @perm AND o.channel_id IS NULL)
        AND NOT EXISTS (SELECT 1 FROM user_roles ur JOIN roles r ON r.id = ur.role_id JOIN role_permissions rp ON rp.role_id = r.id
          WHERE ur.user_id = u.id AND ur.channel_id IS NULL AND r.scope = 'server' AND rp.permission = @perm AND rp.allowed = 1)
      LIMIT 1`);
    const moved = perms.some(perm => gains.get({ perm })) ? [] : perms;
    if (moved.length) {
      setEveryonePerms(db, [...everyonePerms(db), ...moved]);
      const drop = db.prepare('DELETE FROM role_permissions WHERE role_id = ? AND permission = ?');
      moved.forEach(perm => drop.run(role.id, perm));
    }
    db.prepare("INSERT INTO server_settings (key, value) VALUES ('everyone_from_role', ?)").run(JSON.stringify({ role: role?.id ?? null, moved }));
  })();
}

module.exports = { HELD, HOLDS, LIST, everyonePerms, setEveryonePerms, convertToEveryone };
