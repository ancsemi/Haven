'use strict';

// Starting, changing and stopping View server as role (src/viewAs.js), for
// both socket runtimes. All of it goes by what the person may do themselves,
// so it can always be changed or stopped from the inside.

const access = require('../access');
const viewAs = require('../viewAs');
const { runSync, runAsync } = require('../db/transactionSteps');
const { isInt } = require('./helpers');

const PERMISSION = 'view_as_role';
const MAX_ROLES = 100;

// Which of these roles someone may view the server as: only those below their
// own highest, as those can never do more than they could give themselves.
// Null when they may not do this at all.
function* pickable(db, user, roleIds) {
  const may = access.rules(db);
  if (user.isGuest || !(yield* may.userHasPermission(user.id, PERMISSION))) return null;
  const rank = yield* may.getUserEffectiveLevel(user.id);
  const roles = yield db.prepare("SELECT id, level FROM roles WHERE scope = 'server'").all();
  return roles.filter(r => roleIds.includes(r.id) && r.level < rank).map(r => r.id);
}

/** Drops the roles someone may no longer view the server as, and ends it when
 *  they may not do it any more. SQLite only: nothing changes roles elsewhere. */
function recheck(db, socket) {
  if (socket.viewAs) socket.viewAs = viewAs.asThemselves(() => runSync(pickable(db, socket.user, socket.viewAs)));
}

// When it began: now, or what the app says after it lost its connection. That
// only sets how much of what they may read themselves is shown.
function beganAt(since) {
  const at = typeof since === 'string' ? Date.parse(since) : NaN;
  return new Date(Math.min(Number.isFinite(at) ? at : Infinity, Date.now())).toISOString();
}

/**
 * data: { roleIds, since? }, with roleIds empty for what everyone may do and
 * null to stop. show(socket) sends that connection what it sees now.
 */
function registerViewAs(socket, { db, show }, on = socket.on.bind(socket)) {
  function* change(ids, since) {
    const picked = ids && (yield* pickable(db, socket.user, ids));
    if (ids && !picked) return { error: 'You lack permission to view the server as a role' };
    if (ids && picked.length !== new Set(ids).size) return { error: 'You can only view the server as roles below your own' };
    // Changing the roles goes on from the same start.
    socket.viewAsSince = picked && ((socket.viewAs && socket.viewAsSince) || beganAt(since));
    socket.viewAs = picked;
    // Those were filled with the answers from before.
    socket.memberView?.clear();
    socket.presenceSynced?.clear();
    yield show(socket);
    return { success: true };
  }

  on('view-as', (data, callback) => {
    const reply = typeof callback === 'function' ? callback : () => {};
    const ids = data ? data.roleIds : undefined;
    if (ids !== null && !(Array.isArray(ids) && ids.length <= MAX_ROLES && ids.every(isInt))) return reply({ error: 'Invalid request' });
    if (db.kind === 'postgres') return viewAs.asThemselves(() => runAsync(change(ids, data.since))).then(reply);
    try {
      reply(viewAs.asThemselves(() => runSync(change(ids, data.since))));
    } catch (err) {
      console.error('view-as error:', err);
      reply({ error: 'Could not change the view' });
    }
  });
}

module.exports = { registerViewAs, recheck };
