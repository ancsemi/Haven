'use strict';

// Rank is the order roles are stacked in. roles.level holds a role's place:
// 1 is the lowest, and each role above it is one more. Nobody types a number;
// places are only ever written here. 0 is a group (update-groups): people
// join it themselves, it holds no permissions and has no place in the order.

// The Owner is not a role and stands above all of them.
const OWNER_RANK = 1000000;

const rankedIds = (db) => db.prepare('SELECT id FROM roles WHERE level > 0 ORDER BY level DESC, id').all().map(r => r.id);

// Highest first. Takes every role that is not a group.
function setRoleOrder(db, ids) {
  const set = db.prepare('UPDATE roles SET level = ? WHERE id = ?');
  db.transaction(() => ids.forEach((id, i) => set.run(ids.length - i, id)))();
}

// Puts a role right below another one (`below`). Without one it starts at the
// bottom, above only the role everyone gets. It always lands under everything
// ranked `under` or higher, so nobody places a role at or above their own.
function placeRole(db, roleId, { below = null, under = Infinity } = {}) {
  const ids = rankedIds(db).filter(id => id !== roleId);
  let at = below ? ids.indexOf(below) + 1 : 0;
  if (!at) {
    const auto = db.prepare('SELECT id FROM roles WHERE auto_assign = 1').get();
    at = auto && ids.includes(auto.id) ? ids.indexOf(auto.id) : ids.length;
  }
  const above = db.prepare('SELECT COUNT(*) AS n FROM roles WHERE level >= ? AND id != ?').get(Math.min(under, OWNER_RANK), roleId).n;
  ids.splice(Math.max(at, above), 0, roleId);
  setRoleOrder(db, ids);
}

/**
 * Makes a role at the bottom of the order. A name that is taken gets a number.
 * look is any of its other columns. Gives { id, name }.
 */
function addRole(db, wanted, look = {}) {
  const taken = new Set(db.prepare('SELECT name FROM roles').all().map(r => r.name.toLowerCase()));
  // Names are up to 30 characters (create-role).
  const cut = (max) => { let text = wanted; while (text.length > max) text = [...text].slice(0, -1).join(''); return text.trim(); };
  let name = cut(30);
  for (let n = 2; taken.has(name.toLowerCase()); n++) name = `${cut(29 - String(n).length)} ${n}`;
  const columns = { name, level: 0, scope: 'server', ...look };
  const id = Number(db.prepare(`INSERT INTO roles (${Object.keys(columns)}) VALUES (${Object.keys(columns).map(() => '?')})`).run(...Object.values(columns)).lastInsertRowid);
  placeRole(db, id);
  return { id, name };
}

// Someone's rank may have changed: whoever is online with one of their own
// keeps a list of the people above it (peopleAbove in access.js).
function tellRank(io, userId, rank) {
  for (const [, s] of io?.sockets?.sockets || []) {
    if (s.user?.effectiveLevel && s.user.id !== Number(userId)) s.emit('rank-changed', { userId: Number(userId), rank });
  }
}

/**
 * One-time: levels become an order. Roles keep the order their levels gave
 * them, and of two on the same level the older one goes on top. What a level
 * used to give by itself becomes a permission, so nobody loses or gains it:
 *   level 25                       Skip Slow Mode
 *   automod_link_exempt_level      Skip Link Filter
 * Ranks set on one person (custom_level) end, as rank now comes from roles
 * alone. The old numbers stay in the marker setting, in case they are needed.
 */
function convertRoleLevels(db) {
  const setting = (key) => db.prepare('SELECT value FROM server_settings WHERE key = ?').get(key)?.value;
  if (setting('role_order')) return;
  // 50 is what a server that never touched the setting ran with.
  const exempt = parseInt(setting('automod_link_exempt_level') ?? '50', 10);
  const gave = [['skip_slow_mode', 25]];
  if (Number.isFinite(exempt) && exempt >= 0) gave.push(['skip_link_filter', exempt]);

  db.transaction(() => {
    const roles = db.prepare('SELECT id, level FROM roles').all();
    const levelOf = new Map(roles.map(r => [r.id, r.level]));
    const personal = db.prepare('SELECT user_id, role_id, channel_id, custom_level FROM user_roles WHERE custom_level IS NOT NULL').all();
    const tick = db.prepare('INSERT OR REPLACE INTO role_permissions (role_id, permission, allowed) VALUES (?, ?, 1)');
    const exception = db.prepare('INSERT INTO user_role_perms (user_id, role_id, channel_id, permission, allowed) VALUES (?, ?, ?, ?, ?)');
    for (const [perm, min] of gave) {
      for (const r of roles) if (r.level > 0 && r.level >= min) tick.run(r.id, perm);
      for (const p of personal) {
        const had = p.custom_level >= min, has = levelOf.get(p.role_id) >= min;
        if (had === has) continue;
        // Another role of theirs that reaches there may have given it anyway.
        const other = db.prepare(`SELECT MAX(COALESCE(ur.custom_level, r.level)) AS top FROM user_roles ur JOIN roles r ON r.id = ur.role_id
          WHERE ur.user_id = ? AND ur.role_id != ? AND (ur.channel_id IS NULL OR ur.channel_id = ?)`).get(p.user_id, p.role_id, p.channel_id);
        if (!had && other.top >= min) continue;
        exception.run(p.user_id, p.role_id, p.channel_id, perm, had ? 1 : 0);
      }
    }
    db.prepare('UPDATE user_roles SET custom_level = NULL').run();

    // An exception for one person is theirs, not part of a role, so taking a
    // role away no longer takes it along. A no wins over a yes for the same
    // permission, as it always has.
    db.prepare(`DELETE FROM user_role_perms WHERE channel_id IS NULL AND EXISTS (
      SELECT 1 FROM user_role_perms o WHERE o.user_id = user_role_perms.user_id AND o.permission = user_role_perms.permission
        AND o.channel_id IS NULL AND (o.allowed < user_role_perms.allowed OR (o.allowed = user_role_perms.allowed AND o.id < user_role_perms.id)))`).run();
    db.prepare('UPDATE user_role_perms SET role_id = NULL WHERE channel_id IS NULL').run();

    // Handing over the server is the Owner's own action, not a permission.
    db.prepare("DELETE FROM role_permissions WHERE permission = 'transfer_admin'").run();
    db.prepare("DELETE FROM user_role_perms WHERE permission = 'transfer_admin'").run();

    // A role on level 0 that new members get, or that gives something, is not
    // a group. It joins the order at the bottom, where its permissions show.
    const lifted = db.prepare(`SELECT id FROM roles r WHERE level = 0 AND (auto_assign = 1 OR EXISTS (
      SELECT 1 FROM role_permissions WHERE role_id = r.id AND allowed = 1)) ORDER BY auto_assign, id`).all().map(r => r.id);
    setRoleOrder(db, [...rankedIds(db), ...lifted]);
    db.prepare("DELETE FROM server_settings WHERE key = 'automod_link_exempt_level'").run();
    const before = { exempt, levels: roles.map(r => [r.id, r.level]), personal };
    db.prepare("INSERT INTO server_settings (key, value) VALUES ('role_order', ?)").run(JSON.stringify(before));
  })();
}

// user_role_perms was made with a role on every row. SQLite can only drop
// that rule by making the table again.
function freeExceptionsFromRoles(db) {
  const column = db.prepare('PRAGMA table_info(user_role_perms)').all().find(c => c.name === 'role_id');
  if (!column || !column.notnull) return;
  db.transaction(() => {
    db.exec(`
      CREATE TABLE user_role_perms_new (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        role_id INTEGER DEFAULT NULL REFERENCES roles(id) ON DELETE CASCADE,
        channel_id INTEGER DEFAULT NULL REFERENCES channels(id) ON DELETE CASCADE,
        permission TEXT NOT NULL,
        allowed INTEGER NOT NULL DEFAULT 1
      );
      INSERT INTO user_role_perms_new SELECT id, user_id, role_id, channel_id, permission, allowed FROM user_role_perms;
      DROP TABLE user_role_perms;
      ALTER TABLE user_role_perms_new RENAME TO user_role_perms;
    `);
  })();
}

module.exports = { OWNER_RANK, rankedIds, setRoleOrder, placeRole, addRole, tellRank, convertRoleLevels, freeExceptionsFromRoles };
