'use strict';

// Who may hand out which role: to someone in particular, in a role menu or on
// an invite link. The steps are generators, so they run on both databases
// (db/transactionSteps.js).
const access = require('./access');

const NO_ADMINISTRATOR = 'Administrator can only be on a role you give to people yourself';

// Why this role is not theirs to give, or null when it is. Being below them is
// not enough: a lower role can carry permissions they do not have, or open
// channels they can't, and handing it out passed those on.
function* grantRefusal(db, roleId, granterId) {
  const rules = access.rules(db);
  if (yield* rules.isOwner(granterId)) return null;
  const role = yield db.prepare('SELECT id, name, level FROM roles WHERE id = ?').get(roleId);
  if (!role) return 'Role not found';
  if (role.level >= (yield* rules.getUserEffectiveLevel(granterId))) return `${role.name} is not below your highest role`;
  if (yield* rules.isAdministrator(granterId)) return null;
  const mine = new Set(yield* rules.getUserGlobalPermissions(granterId));
  const perms = yield db.prepare('SELECT permission FROM role_permissions WHERE role_id = ? AND allowed = 1').all(roleId);
  const lacking = perms.map(r => r.permission).filter(p => !mine.has(p));
  if (lacking.length) return `${role.name} carries permissions you do not have (${lacking.join(', ')})`;
  // The same for what it gives in single channels (src/accessLists.js).
  for (const l of yield db.prepare('SELECT channel_id, permission FROM channel_access WHERE role_id = ? AND allowed = 1').all(roleId)) {
    if (!(yield* rules.userHasPermission(granterId, 'see_channel', l.channel_id))) return `${role.name} opens channels you are not in`;
    if (!(yield* rules.userHasPermission(granterId, l.permission, l.channel_id))) return `${role.name} gives permissions in a channel that you do not have there`;
  }
  return null;
}

const carriesAdministrator = (db, roleId) => db.prepare(
  "SELECT 1 AS yes FROM role_permissions WHERE role_id = ? AND permission = 'administrator' AND allowed = 1").get(roleId);

/** The same where people take the role themselves. Administrator never goes that way. */
function* selfServeRefusal(db, roleId, granterId) {
  if (yield carriesAdministrator(db, roleId)) return NO_ADMINISTRATOR;
  return yield* grantRefusal(db, roleId, granterId);
}

module.exports = { grantRefusal, selfServeRefusal, carriesAdministrator, NO_ADMINISTRATOR };
