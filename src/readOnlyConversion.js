'use strict';

// One-time: Read-Only Override let someone write in every channel that is
// read-only. A channel's own list says the same with a yes for them, so
// whoever had it gets that where a channel is read-only now, and it is gone.
const { READ_ONLY } = require('./permissionRules');
const { EVERYONE, setLine } = require('./accessLists');
const { runSync } = require('./db/transactionSteps');

const OLD = 'read_only_override';
const TABLES = ['role_permissions', 'everyone_permissions', 'user_role_perms', 'channel_access'];

/** Lets whoever held it write in this channel, if it is read-only and has a list of its own. */
function letWrite(db, channelId) {
  const lines = db.prepare('SELECT role_id, user_id, permission, allowed FROM channel_access WHERE channel_id = ?').all(channelId);
  const said = (perm, roleId, userId) => lines.find(l => l.permission === perm && l.role_id === roleId && l.user_id === userId);
  const closed = READ_ONLY.filter(perm => said(perm, null, null)?.allowed === 0);
  if (!closed.length) return false;
  const set = (who, allowed) => closed.forEach(perm => {
    if (!said(perm, who.roleId ?? null, who.userId ?? null)) runSync(setLine(db, channelId, who, perm, allowed));
  });

  const forEveryone = said(OLD, null, null)?.allowed ?? db.prepare('SELECT 1 AS yes FROM everyone_permissions WHERE permission = ?').get(OLD)?.yes;
  if (forEveryone) closed.forEach(perm => runSync(setLine(db, channelId, EVERYONE, perm, null)));
  const roles = db.prepare(`SELECT r.id, MAX(CASE WHEN rp.permission = ? THEN 1 ELSE 0 END) AS has FROM roles r
    LEFT JOIN role_permissions rp ON rp.role_id = r.id AND rp.allowed = 1 WHERE r.scope = 'server'
    GROUP BY r.id HAVING MAX(CASE WHEN rp.permission = 'administrator' THEN 1 ELSE 0 END) = 0`).all(OLD);
  for (const role of roles) if (said(OLD, role.id, null)?.allowed ?? role.has) set({ roleId: role.id }, true);
  const people = new Map(db.prepare('SELECT user_id, allowed FROM user_role_perms WHERE channel_id IS NULL AND permission = ? ORDER BY allowed DESC').all(OLD).map(o => [o.user_id, o.allowed]));
  for (const l of lines) if (l.permission === OLD && l.user_id !== null) people.set(l.user_id, l.allowed);
  for (const [userId, allowed] of people) set({ userId }, !!allowed);
  return true;
}

function convertReadOnlyOverride(db) {
  if (!TABLES.some(table => db.prepare(`SELECT 1 FROM ${table} WHERE permission = ? LIMIT 1`).get(OLD))) return 0;
  return db.transaction(() => {
    const rooms = db.prepare('SELECT id FROM channels WHERE is_dm = 0 AND (parent_channel_id IS NULL OR access_synced = 0)').all();
    const opened = rooms.filter(room => letWrite(db, room.id)).length;
    for (const table of TABLES) db.prepare(`DELETE FROM ${table} WHERE permission = ?`).run(OLD);
    return opened;
  })();
}

module.exports = { letWrite, convertReadOnlyOverride };
