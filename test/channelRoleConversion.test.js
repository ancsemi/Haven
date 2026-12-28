'use strict';

// A server from before the channel permissions gets roles of its own for what
// could only be held inside a channel, or took several roles at once
// (src/channelRoleConversion.js), instead of a pile of lines on people.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

process.env.HAVEN_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'haven-channel-roles-'));
console.log = () => {};
const db = require('../src/database').initDatabase();
const access = require('../src/access').sync(db);
const { convertChannelAccess } = require('../src/accessConversion');
const { addRole } = require('../src/roleOrder');
require('../src/retiredColumns').add(db);
test.after(() => { db.close(); fs.rmSync(process.env.HAVEN_DATA_DIR, { recursive: true, force: true }); });

const add = (table, cols) => Number(db.prepare(`INSERT INTO ${table} (${Object.keys(cols)}) VALUES (${Object.keys(cols).map(() => '?')})`).run(...Object.values(cols)).lastInsertRowid);
const role = (name, level, scope, perms = [], look = {}) => {
  const id = add('roles', { name, level, scope, ...look });
  perms.forEach(permission => add('role_permissions', { role_id: id, permission, allowed: 1 }));
  return id;
};
const [OWNER, ANN, BEN, CAT, DAN, EVE] = ['owner', 'ann', 'ben', 'cat', 'dan', 'eve'].map((username, i) => add('users', { username, password_hash: 'x', is_admin: i ? 0 : 1 }));
const EVERYBODY = [OWNER, ANN, BEN, CAT, DAN, EVE];
let n = 0;
const channel = (name, people, cols = {}) => {
  const id = add('channels', { name, code: `c${++n}`, created_by: OWNER, ...cols });
  people.forEach(user_id => add('channel_members', { channel_id: id, user_id }));
  return id;
};
const give = (role_id, people, channel_id = null) => people.forEach(user_id => add('user_roles', { user_id, role_id, channel_id }));
const roleNamed = (name) => db.prepare('SELECT * FROM roles WHERE name = ?').get(name);
const heldBy = (name) => db.prepare('SELECT user_id FROM user_roles WHERE role_id = ? ORDER BY user_id').all(roleNamed(name).id).map(r => r.user_id);
const linesOf = (channelId) => db.prepare('SELECT r.name AS role, a.user_id AS person, a.permission, a.allowed FROM channel_access a LEFT JOIN roles r ON r.id = a.role_id WHERE channel_id = ? ORDER BY a.id')
  .all(channelId).map(l => `${l.role || l.person || 'Everyone'} ${l.allowed ? '+' : '-'}${l.permission}`);
const members = (channelId) => db.prepare('SELECT user_id FROM channel_members WHERE channel_id = ? ORDER BY user_id').all(channelId).map(r => r.user_id);

const MOD = ['delete_message', 'pin_message'];
const all = (...roles) => JSON.stringify({ mode: 'all', roles });
const any = (...roles) => JSON.stringify({ mode: 'any', roles });

db.exec("DELETE FROM server_settings WHERE key = 'channel_access_converted'; DELETE FROM channel_access");
const vip = role('VIP', 10, 'server'), artist = role('Artist', 11, 'server');
const chMod = role('Mod of one', 25, 'channel', MOD, { color: '#2ecc71', max_upload_mb: 500 }), writer = role('Writer', 24, 'channel', ['read_only_override']);
const guard = role('Guard', 23, 'channel', MOD), unused = role('Unused', 22, 'channel', MOD);
role('VIP + Artist', 9, 'server');
const memes = channel('memes', EVERYBODY), clips = channel('clips', EVERYBODY, { parent_channel_id: memes }), den = channel('den', [OWNER, ANN], { parent_channel_id: memes, is_private: 1 });
const news = channel('news', EVERYBODY, { read_only: 1 }), own = channel('own', EVERYBODY, { created_by: DAN });
const both = channel('both', [OWNER, CAT, DAN], { role_gate: all(vip, artist) }), again = channel('both again', [OWNER, CAT], { role_gate: all(artist, vip) });
const art = channel('an extremely long channel name', EVERYBODY), music = channel('music', EVERYBODY), gate = channel('gate', [OWNER, EVE], { role_gate: any(guard) });
give(vip, [BEN, CAT, DAN]); give(artist, [CAT, EVE]);
give(chMod, [ANN, BEN], memes); give(chMod, [DAN], own); give(chMod, [EVE], art); give(chMod, [EVE], music);
give(writer, [CAT], news);
give(guard, [EVE], gate);
const result = convertChannelAccess(db);

test('a role held in one channel becomes a role that does the same there, and nothing anywhere else', () => {
  const made = roleNamed('Mod of one (memes)');
  assert.deepEqual(heldBy('Mod of one (memes)'), [ANN, BEN]);
  assert.deepEqual(linesOf(memes), MOD.map(p => `Mod of one (memes) +${p}`), 'two lines, not two for every person');
  assert.equal(made.color, '#2ecc71');
  assert.equal(made.max_upload_mb, null, 'a larger upload size never came from a role held in a channel');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM role_permissions WHERE role_id = ?').get(made.id).n, 0);
  assert.deepEqual([memes, clips, news].map(c => access.userHasPermission(ANN, 'delete_message', c)), [true, true, false]);
  assert.equal(access.userHasPermission(ANN, 'delete_message'), false);
  assert.equal(access.userHasPermission(ANN, 'pin_message', den), true, 'in a sub-channel with a list of its own too');
  assert.ok(linesOf(den).includes('Mod of one (memes) +pin_message'));
  assert.ok(made.level < roleNamed('VIP').level, 'below every role there was');
});

test('several channels with the same people share one, and a name that is too long is cut', () => {
  assert.deepEqual(result.made.map(r => r.name), ['VIP + Artist 2', 'Mod of one (memes)', 'Mod of one (an extremely… +1)', 'Writer (news)', 'Guard (gate)']);
  assert.deepEqual(result.made.map(r => r.people), [1, 2, 1, 1, 1]);
  assert.ok(result.made.every(r => r.name.length <= 30));
  assert.deepEqual([art, music].map(c => access.userHasPermission(EVE, 'delete_message', c)), [true, true]);
  assert.deepEqual(linesOf(news).filter(l => l.startsWith('Writer')), ['send_messages', 'post_in_threads', 'create_threads'].map(p => `Writer (news) +${p}`));
  assert.deepEqual([CAT, BEN].map(id => access.userHasPermission(id, 'send_messages', news)), [true, false]);
});

test('a channel that needs two roles at once gets one role for both', () => {
  assert.deepEqual(linesOf(both), ['Everyone -see_channel', 'VIP + Artist 2 +see_channel']);
  assert.deepEqual(linesOf(again), linesOf(both), 'the same role, whichever order they were in');
  assert.deepEqual(heldBy('VIP + Artist 2'), [CAT]);
  assert.deepEqual(members(both), [OWNER, CAT], 'a member with only one of them never got in');
});

test('a channel only a role held in it opens stays open to them', () => {
  assert.deepEqual(members(gate), [OWNER, EVE]);
  assert.ok(linesOf(gate).includes('Guard (gate) +see_channel'));
});

test('who made a channel keeps lines of their own, as in a new one', () => {
  assert.deepEqual(linesOf(own), MOD.map(p => `${DAN} +${p}`));
});

test('the old roles go once others stand in for them, unless something names them', () => {
  assert.deepEqual(result.gone, ['Mod of one', 'Writer']);
  assert.equal(roleNamed('Mod of one'), undefined);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM role_permissions WHERE role_id = ?').get(guard).n, 0, 'a channel still names Guard, which gave nothing outside one');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM role_permissions WHERE role_id = ?').get(unused).n, 2);
  const kept = JSON.parse(db.prepare("SELECT value FROM server_settings WHERE key = 'channel_access_converted'").get().value);
  assert.deepEqual(kept.roles.find(r => r.name === 'Mod of one').permissions.sort(), MOD, 'what they were is kept');
  const levels = db.prepare('SELECT level FROM roles WHERE level > 0 ORDER BY level').all().map(r => r.level);
  assert.deepEqual(levels, levels.map((_, i) => i + 1), 'the order has no gaps');
});

test('a new role gets a free name of up to 30 characters', () => {
  const names = ['x'.repeat(40), 'X'.repeat(30), 'artist'].map(name => addRole(db, name).name);
  assert.deepEqual(names, ['x'.repeat(30), `${'X'.repeat(28)} 2`, 'artist 2']);
});
