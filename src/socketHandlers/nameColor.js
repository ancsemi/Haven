'use strict';

// Picking which of your colored roles colors your name (see src/nameColor.js),
// for both backends.

const nameColor = require('../nameColor');
const { deliverSteps } = require('../db/transactionSteps');
const { lockUserPreferences } = require('../db/userPreferences');
const createPermissions = require('./asyncPermissions');
const refreshLists = require('./memberLists');

module.exports = function register(socket, ctx, on = socket.on.bind(socket)) {
  const { db } = ctx;
  const pg = db.kind === 'postgres';
  const refreshAccount = ctx.members?.refreshAccount || ((...args) => refreshLists(ctx, ...args));

  // Server-wide roles only: a role held in one channel colors nothing else.
  function* options(tx) {
    const roles = yield (pg ? createPermissions(tx) : ctx).getUserAllRoles(socket.user.id);
    const choices = nameColor.colorChoices(roles).map(r => ({
      id: r.id, name: r.name, color: r.color, color2: r.color2 || null, color_shimmer: r.color2 ? r.color_shimmer : 0,
    }));
    const chosen = yield nameColor.chosenRoleId(tx, socket.user.id);
    return { choices, chosen: choices.some(r => r.id === chosen) ? chosen : null };
  }

  on('get-name-color', (callback) => {
    if (!socket.user || typeof callback !== 'function') return;
    return deliverSteps(db, function* (tx) {
      const answer = yield* options(tx);
      return () => callback(answer);
    }, err => {
      console.warn('[name color] could not list the choices:', err.message);
      callback({ choices: [], chosen: null });
    });
  });

  on('set-name-color', (data, callback) => {
    if (!socket.user || !data || typeof data !== 'object') return;
    const cb = typeof callback === 'function' ? callback : () => {};
    const roleId = data.roleId == null ? null : Number(data.roleId);
    return deliverSteps(db, function* (tx) {
      if (pg) yield lockUserPreferences(tx, socket.user.id);
      // Only a colored role this person holds can color their name.
      if (roleId !== null && !(yield* options(tx)).choices.some(r => r.id === roleId)) return () => cb({ error: 'not-held' });
      yield nameColor.setChoice(tx, socket.user.id, roleId);
      const answer = yield* options(tx);
      return () => {
        cb(answer);
        // Everyone who lists this person sees the new color right away.
        return refreshAccount(socket.user.id, {}, { dms: true, voice: true });
      };
    }, err => {
      console.warn('[name color] could not save the choice:', err.message);
      cb({ error: 'failed' });
    });
  });
};
