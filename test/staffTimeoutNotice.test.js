'use strict';

// A timeout is announced to the staff who are online (src/staffTimeoutNotice.js):
// admins and Timeout Users, never the member, whoever gave it, or anyone else.

const assert = require('node:assert/strict');
const test = require('node:test');

const { notifyStaffOfTimeout } = require('../src/staffTimeoutNotice');

function setup(perms = {}) {
  const sock = (user) => ({ user, got: [], emit(...a) { this.got.push(a); } });
  const sockets = {
    admin: sock({ id: 1, isAdmin: true }),
    mod: sock({ id: 2, isAdmin: false, displayName: 'Mod' }),
    otherMod: sock({ id: 3, isAdmin: false }),
    member: sock({ id: 4, isAdmin: false }),
    target: sock({ id: 5, isAdmin: false }),
    signedOut: sock(null),
  };
  const io = { sockets: { sockets: new Map(Object.entries(sockets)) } };
  const has = (id, perm) => {
    if (perms.throwFor === id) throw new Error('db gone');
    return perm === 'mute_user' && [2, 3, 5].includes(id);
  };
  return { io, has, sockets };
}

test('a moderator\'s timeout reaches the other staff, with who, how long and why', () => {
  const { io, has, sockets } = setup();
  const sent = notifyStaffOfTimeout(io, has, { userId: 5, username: 'Bob', minutes: 30, reason: 'spam', by: sockets.mod.user });
  assert.equal(sent, 2);
  assert.deepEqual(sockets.admin.got, [['member-timed-out', { userId: 5, username: 'Bob', minutes: 30, reason: 'spam', by: { id: 2, username: 'Mod' }, auto: false }]]);
  assert.equal(sockets.otherMod.got.length, 1);
  for (const who of ['mod', 'member', 'target', 'signedOut']) assert.equal(sockets[who].got.length, 0, who);
});

test('an automatic timeout names no moderator and reaches every staff member', () => {
  const { io, has, sockets } = setup();
  const sent = notifyStaffOfTimeout(io, has, { userId: 4, username: 'Dan', minutes: 60, reason: 'Auto-mod: links', auto: true });
  assert.equal(sent, 4);
  assert.equal(sockets.admin.got[0][1].by, null);
  assert.equal(sockets.admin.got[0][1].auto, true);
  assert.equal(sockets.member.got.length, 0);
});

test('a failed permission check sends that person nothing', () => {
  const { io, has, sockets } = setup({ throwFor: 3 });
  notifyStaffOfTimeout(io, has, { userId: 5, username: 'Bob', minutes: 10, reason: '', by: sockets.mod.user });
  assert.equal(sockets.otherMod.got.length, 0);
  assert.equal(sockets.admin.got.length, 1);
});
