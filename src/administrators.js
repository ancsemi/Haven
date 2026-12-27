'use strict';

// Who passes every permission check: the Owner (users.is_admin) and whoever
// has the Administrator permission. A setting on the person decides before
// their roles, and only a role held server-wide counts. Never a guest, never
// a bot, whose token other people hold, and nobody who is banned, whose old
// session may still be good for the web routes.
//
// This is about permissions only. An administrator still has a rank, so what
// acts on a person or a role compares that too (src/roleOrder.js).
const ADMINISTRATOR = `(COALESCE(u.is_admin, 0) = 1 OR (COALESCE(u.is_bot, 0) = 0 AND COALESCE(u.is_guest, 0) = 0
  AND NOT EXISTS (SELECT 1 FROM active_bans b WHERE b.user_id = u.id) AND COALESCE(
  (SELECT MIN(o.allowed) FROM user_role_perms o WHERE o.user_id = u.id AND o.permission = 'administrator' AND o.channel_id IS NULL),
  (SELECT MAX(rp.allowed) FROM role_permissions rp JOIN user_roles ur ON ur.role_id = rp.role_id JOIN roles r ON r.id = rp.role_id
    WHERE ur.user_id = u.id AND ur.channel_id IS NULL AND r.scope = 'server' AND rp.permission = 'administrator'), 0) = 1))`;

const ONE = `SELECT 1 AS yes FROM users u WHERE u.id = ? AND ${ADMINISTRATOR}`;
const ALL = `SELECT u.id FROM users u WHERE ${ADMINISTRATOR}`;

const isAdministrator = (db, userId) => !!db.prepare(ONE).get(userId);
const administratorIds = (db) => new Set(db.prepare(ALL).all().map(r => r.id));

module.exports = { ONE, ALL, isAdministrator, administratorIds };
