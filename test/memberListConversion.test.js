'use strict';

// The switch that said whether View Channel Members hides anyone, and the
// Hidden member list next to it, become the permission when a server updates.

const test = require('node:test');
const assert = require('node:assert/strict');
const { SqliteDatabase } = require('../src/db/sqlite');
const { convertMemberSwitch } = require('../src/memberListConversion');

const PERM = 'view_channel_members';
function open(settings, everyone = []) {
  const db = new SqliteDatabase(':memory:');
  db.exec(`
    CREATE TABLE server_settings (key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE everyone_permissions (permission TEXT PRIMARY KEY);
    CREATE TABLE role_permissions (role_id INTEGER, permission TEXT, allowed INTEGER);
    INSERT INTO role_permissions VALUES (1, '${PERM}', 1), (1, 'ban_user', 1);
  `);
  for (const [key, value] of Object.entries(settings)) db.prepare('INSERT INTO server_settings VALUES (?, ?)').run(key, value);
  everyone.forEach(perm => db.prepare('INSERT INTO everyone_permissions VALUES (?)').run(perm));
  const read = () => ({
    everyone: db.prepare('SELECT permission FROM everyone_permissions ORDER BY permission').all().map(r => r.permission),
    roles: db.prepare('SELECT permission FROM role_permissions ORDER BY permission').all().map(r => r.permission),
    list: db.prepare("SELECT value FROM server_settings WHERE key = 'member_visibility'").get()?.value,
    left: db.prepare("SELECT COUNT(*) AS n FROM server_settings WHERE key = 'member_list_needs_permission'").get().n,
  });
  return { db, read };
}
const after = (settings, everyone) => { const { db, read } = open(settings, everyone); convertMemberSwitch(db); return read(); };
const roles = ['ban_user', PERM];

test('nobody stops seeing members, or starts to, when the switch goes', () => {
  const off = { member_visibility: 'all', member_list_needs_permission: 'false' };
  assert.deepEqual(after(off, ['use_voice']), { everyone: ['use_voice', PERM], roles, list: 'all', left: 0 });
  assert.deepEqual(after(off, [PERM]), { everyone: [PERM], roles, list: 'all', left: 0 });
  assert.deepEqual(after({ member_visibility: 'online' }), { everyone: [PERM], roles, list: 'online', left: 0 }, 'from before there was a switch');
  assert.deepEqual(after({ ...off, member_list_needs_permission: 'true' }), { everyone: [], roles, list: 'all', left: 0 }, 'it was on');
  for (const needed of ['true', 'false']) {
    assert.deepEqual(after({ member_visibility: 'none', member_list_needs_permission: needed }, [PERM, 'use_voice']),
      { everyone: ['use_voice'], roles: ['ban_user'], list: 'online', left: 0 }, 'the list was hidden');
  }
});

test('it happens once, so taking the permission away later lasts', () => {
  const { db, read } = open({ member_list_needs_permission: 'false' });
  convertMemberSwitch(db);
  db.exec('DELETE FROM everyone_permissions');
  convertMemberSwitch(db);
  assert.deepEqual(read().everyone, []);
});
