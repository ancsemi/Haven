'use strict';

// The role menu edits a copy of the roles and saves the differences. Someone
// else can change a role while the menu is open, so edits are carried over to
// what the server has by then, and nothing they did not touch goes back.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const src = fs.readFileSync(path.join(__dirname, '..', 'public/js/modules/role-draft.js'), 'utf8');
const box = { module: { exports: {} }, structuredClone };
vm.runInNewContext(src.replace(/^export \{/m, 'module.exports = {'), box);
const { copy, fromPanel, newRole, merge, changes, ranked } = box.module.exports;
const plain = (v) => JSON.parse(JSON.stringify(v));

const role = (id, level, permissions = [], more = {}) => ({ id, level, name: `r${id}`, scope: 'server', color: null, permissions, auto_assign: 0, mentionable: 1, show_on_profile: 1, ...more });
const person = (id, roleIds, exceptions = {}) => ({ id, roleIds, exceptions });
const panel = () => ({
  roles: [role(3, 3, ['ban_user']), role(2, 2, ['use_voice']), role(1, 1, ['use_tts'], { auto_assign: 1 }), role(9, 0)],
  users: [person(10, [3]), person(11, [2, 1], { upload_files: false }), person(12, [1])],
});

test('nothing changed is no change, and a round trip keeps the panel', () => {
  const s = fromPanel(panel());
  assert.deepEqual(plain(ranked(s)), [3, 2, 1]);
  assert.equal(s.auto, 1);
  assert.deepEqual(plain(changes(s, copy(s))), []);
  assert.deepEqual(plain(merge(s, copy(s), s)), plain(s));
});

test('every kind of edit is found', () => {
  const base = fromPanel(panel()), mine = copy(base), [top, mid, low] = mine.roles;
  mine.roles = [mid, top, low, mine.roles[3], newRole(-1, { name: 'new', group: true })];
  mid.perms = ['mute_user'];
  mid.color = '#ff0000';
  top.members = [12];
  mine.auto = null;
  mine.overrides = { 11: { upload_files: true }, 12: {} };
  const found = plain(changes(base, mine)).map(c => [c.type, c.role?.id ?? null, c.perm ?? c.field ?? c.user ?? null, c.on ?? c.allowed ?? null]);
  assert.deepEqual(found, [
    ['add', -1, null, null], ['order', null, null, null], ['auto', null, null, null],
    ['field', 2, 'color', null], ['perm', 2, 'mute_user', true], ['perm', 2, 'use_voice', false],
    ['member', 3, 12, true], ['member', 3, 10, false], ['override', null, 'upload_files', true],
  ]);
});

test('someone else\'s change survives, and so does the edit', () => {
  const base = fromPanel(panel()), mine = copy(base), now = panel();
  mine.roles[1].perms.push('mute_user');
  mine.roles[1].name = 'mine';
  mine.overrides[12] = { use_voice: false };
  // Meanwhile: a permission went, the colour changed, someone got the role.
  Object.assign(now.roles[1], { permissions: [], color: '#00ff00' });
  now.users[2].roleIds.push(2);
  now.users[1].exceptions = {};
  const out = merge(base, mine, fromPanel(now)), mid = out.roles.find(r => r.id === 2);
  assert.deepEqual(plain(mid.perms), ['mute_user']);
  assert.equal(mid.name, 'mine');
  assert.equal(mid.color, '#00ff00');
  assert.deepEqual(plain(mid.members), [11, 12]);
  assert.deepEqual(plain(out.overrides), { 12: { use_voice: false } });
});

test('the order: mine when I moved something, theirs when I did not', () => {
  const base = fromPanel(panel()), still = copy(base), moved = copy(base), now = panel();
  moved.roles = [moved.roles[1], moved.roles[0], ...moved.roles.slice(2)];
  now.roles = [role(1, 4), role(3, 3), role(7, 2), role(2, 1), role(9, 0)];
  assert.deepEqual(plain(ranked(merge(base, still, fromPanel(now)))), [1, 3, 7, 2]);
  assert.deepEqual(plain(ranked(merge(base, moved, fromPanel(now)))), [2, 3, 7, 1]);
});

test('a role deleted on either side is gone, and new ones stay', () => {
  const base = fromPanel(panel()), mine = copy(base), now = panel();
  mine.roles = mine.roles.filter(r => r.id !== 3);
  mine.roles.splice(1, 0, newRole(-1, { name: 'new' }));
  mine.auto = -1;
  now.roles = now.roles.filter(r => r.id !== 2);
  const out = merge(base, mine, fromPanel(now));
  assert.deepEqual(plain(out.roles.map(r => r.id)), [-1, 1, 9]);
  assert.equal(out.auto, -1);
  assert.equal(merge(base, base, fromPanel({ roles: [], users: [] })).auto, null);
});

test('Everyone is edited like a role, but is in no list', () => {
  const base = fromPanel({ ...panel(), everyone: ['use_voice', 'use_tts'] }), mine = copy(base), theirs = copy(base);
  assert.ok(!ranked(base).includes(0) && base.roles.every(r => !r.everyone));
  mine.everyone.perms = ['use_voice', 'pin_message'];
  assert.deepEqual(plain(changes(base, mine)).map(c => [c.type, c.role.everyone, c.perm, c.on]),
    [['perm', true, 'pin_message', true], ['perm', true, 'use_tts', false]]);
  theirs.everyone.perms = ['use_voice', 'use_tts', 'ban_user'];
  assert.deepEqual(plain(merge(base, mine, theirs).everyone.perms).sort(), ['ban_user', 'pin_message', 'use_voice']);
});
