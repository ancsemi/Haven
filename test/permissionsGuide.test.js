'use strict';

// The guide's "Roles & Permissions" section says how permissions work. These
// read it and hold its rules, examples and lists to what src/access.js does,
// so a change to one without the other fails here.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { SqliteDatabase } = require('../src/db/sqlite');
const access = require('../src/access');
const { seesMembers } = require('../src/memberView');
const { runSync } = require('../src/db/transactionSteps');
const { CHANNEL_ONLY, NEEDS, PART_OF, READ_ONLY } = require('../src/permissionRules');

const read = (file) => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
const { permissions: names, permission_hints: hints } = JSON.parse(read('public/locales/en.json'));
const permOf = Object.fromEntries(Object.entries(names).map(([perm, name]) => [name, perm]));
const text = read('GUIDE.md').split('\n## Roles & Permissions\n')[1].split('\n---\n')[0];
const part = (title) => text.split(`### ${title}\n`)[1].split('\n### ')[0];
const table = (md) => md.split('\n').filter((l) => l.startsWith('| ')).slice(1).map((l) => l.split('|').slice(1, -1).map((c) => c.trim()));
const says = (md, words) => assert.ok(md.replace(/\*\*/g, '').includes(words), `the guide says: ${words}`);

const OWNER = 1, ANN = 2, GUEST = 3, BOT = 4, ROOM = 1, DM = 2, GROUP = 3;
const ROLES = { Mod: 3, Muted: 2, Member: 1, Admins: 4, GroupA: 5, GroupB: 6 };

function open() {
  const db = new SqliteDatabase(':memory:');
  db.exec(`
    CREATE TABLE users (id INTEGER PRIMARY KEY, is_admin INTEGER DEFAULT 0, is_bot INTEGER DEFAULT 0, is_guest INTEGER DEFAULT 0);
    CREATE TABLE bans (user_id INTEGER); CREATE VIEW active_bans AS SELECT * FROM bans;
    CREATE TABLE channels (id INTEGER PRIMARY KEY, parent_channel_id INTEGER, is_dm INTEGER DEFAULT 0, access_synced INTEGER DEFAULT 0, is_group INTEGER DEFAULT 0);
    CREATE TABLE channel_members (channel_id INTEGER, user_id INTEGER, joined_at TEXT);
    CREATE TABLE roles (id INTEGER PRIMARY KEY, level INTEGER, scope TEXT DEFAULT 'server');
    CREATE TABLE role_permissions (role_id INTEGER, permission TEXT, allowed INTEGER);
    CREATE TABLE everyone_permissions (permission TEXT PRIMARY KEY);
    CREATE TABLE user_roles (user_id INTEGER, role_id INTEGER, channel_id INTEGER);
    CREATE TABLE channel_access (channel_id INTEGER, role_id INTEGER, user_id INTEGER, permission TEXT, allowed INTEGER);
    CREATE TABLE user_role_perms (user_id INTEGER, channel_id INTEGER, permission TEXT, allowed INTEGER);
    INSERT INTO users VALUES (1, 1, 0, 0), (2, 0, 0, 0), (3, 0, 0, 1), (4, 0, 1, 0);
    INSERT INTO channels (id, is_dm, is_group) VALUES (1, 0, 0), (2, 1, 0), (3, 1, 1);
    INSERT INTO roles (id, level) VALUES (1, 1), (2, 2), (3, 3), (4, 2), (5, 0), (6, 0);
    INSERT INTO role_permissions VALUES (4, 'administrator', 1);
    INSERT INTO channel_members SELECT c.id, u.id, '2025-06-01 00:00:00' FROM channels c, users u;
  `);
  return {
    db, ...access.sync(db),
    give: (user, ...roles) => roles.forEach((role) => db.prepare('INSERT INTO user_roles VALUES (?, ?, NULL)').run(user, ROLES[role])),
    roleHas: (role, perm) => db.prepare('INSERT INTO role_permissions VALUES (?, ?, 1)').run(ROLES[role], perm),
    everyoneHas: (perm) => db.prepare('INSERT INTO everyone_permissions VALUES (?)').run(perm),
    override: (perm, allowed) => db.prepare('INSERT INTO user_role_perms VALUES (?, NULL, ?, ?)').run(ANN, perm, allowed),
    line: (perm, allowed, { role = null, user = null } = {}) => db.prepare('INSERT INTO channel_access VALUES (1, ?, ?, ?, ?)').run(role && ROLES[role], user, perm, allowed),
  };
}

test('roles only add, and one role is enough', () => {
  const md = part('Roles');
  says(md, "Role A has View Message History and role B doesn't. Someone with both can read the history.");
  for (const has of ['Mod', 'Member']) {
    const a = open();
    a.give(ANN, 'Mod', 'Member');
    assert.equal(a.userHasPermission(ANN, 'view_history'), false);
    a.roleHas(has, 'view_history');
    assert.equal(a.userHasPermission(ANN, 'view_history'), true, `whichever of the two has it: ${has}`);
  }
  says(md, 'What is set there comes before all of their roles, on or off.');
  for (const allowed of [0, 1]) {
    const a = open();
    a.give(ANN, 'Mod');
    if (!allowed) { a.roleHas('Mod', 'pin_message'); a.everyoneHas('pin_message'); }
    a.override('pin_message', allowed);
    assert.equal(a.userHasPermission(ANN, 'pin_message'), !!allowed);
  }
});

test('in a channel, the first in the list that says anything decides', () => {
  const md = part('Channel Permissions');
  const steps = {
    'What is set for the person in the channel': (a, allowed) => a.line('pin_message', allowed, { user: ANN }),
    'What is set for the person under **Member overrides**': (a, allowed) => a.override('pin_message', allowed),
    'The highest of their roles that has something set in the channel': (a, allowed) => { a.line('pin_message', allowed, { role: 'Muted' }); a.line('pin_message', 1 - allowed, { role: 'Member' }); },
    'What is set for Everyone in the channel': (a, allowed) => a.line('pin_message', allowed),
  };
  const listed = [...md.matchAll(/^\d\. (.+)$/gm)].map((m) => m[1]);
  assert.deepEqual(listed, Object.keys(steps));
  for (let first = 0; first < listed.length; first++) for (const allowed of [0, 1]) {
    const a = open();
    a.give(ANN, 'Mod', 'Muted', 'Member');
    if (!allowed) a.everyoneHas('pin_message');
    listed.forEach((step, i) => { if (i >= first) steps[step](a, i === first ? allowed : 1 - allowed); });
    assert.equal(a.userHasPermission(ANN, 'pin_message', ROOM), !!allowed, `${listed[first]}: ${allowed}`);
  }
  says(md, 'If none of them says anything, seeing the channel and writing in it are allowed, and everything else is what the person can do on the whole server.');
  const a = open();
  a.everyoneHas('upload_files');
  for (const perm of Object.keys(names)) assert.equal(a.userHasPermission(ANN, perm, ROOM), CHANNEL_ONLY.includes(perm) || perm === 'upload_files', perm);
});

test('the Muted example comes out as the table says', () => {
  const md = part('Channel Permissions');
  says(md, 'The roles from high to low are Mod, Muted, Member. In a channel, Send Messages is denied for Everyone, allowed for Member and denied for Muted.');
  const rows = table(md);
  assert.equal(rows.length, 5);
  for (const [roles, mod, answer] of rows) {
    const a = open();
    if (roles !== 'none') a.give(ANN, ...roles.split(', '));
    a.line('send_messages', 0);
    a.line('send_messages', 1, { role: 'Member' });
    a.line('send_messages', 0, { role: 'Muted' });
    if (mod !== '/') a.line('send_messages', mod === '✓' ? 1 : 0, { role: 'Mod' });
    assert.equal(a.userHasPermission(ANN, 'send_messages', ROOM), answer.startsWith('✓'), `${roles}, Mod ${mod}`);
  }
});

test('what gets past a no for Everyone does not get past one for the person or their role', () => {
  const md = part('Channel Permissions');
  says(md, 'See All Channels gets past a ✕ for Everyone on See Channel, but not past a ✕ for the person or their role.');
  for (const no of [null, { role: 'Mod' }, { user: ANN }]) {
    const a = open();
    a.give(ANN, 'Mod');
    a.roleHas('Mod', 'view_all_channels');
    a.line('see_channel', 0);
    if (no) a.line('see_channel', 0, no);
    assert.equal(a.userHasPermission(ANN, 'see_channel', ROOM), !no);
  }
  says(md, 'even where Send Messages is off');
  const a = open();
  a.line('send_messages', 0);
  assert.equal(a.userHasPermission(ANN, 'post_in_threads', ROOM), true);
});

test('the permissions that need another are the ones listed', () => {
  const md = part('Permissions That Need Another');
  const bold = (cell) => [...cell.matchAll(/\*\*(.+?)\*\*/g)].map((m) => permOf[m[1]]);
  const listed = Object.fromEntries(table(md).flatMap(([perms, needs]) => bold(perms).map((p) => [p, bold(needs)])));
  assert.deepEqual(listed, NEEDS);
  assert.deepEqual(Object.entries(PART_OF), [['delete_lower_messages', 'delete_message']]);
  says(md, `${names.delete_lower_messages} comes with ${names.delete_message}.`);
  says(md, 'Editing your own message takes what writing it there would: Send Messages in the channel, Post in Existing Threads in a thread.');
  for (const closed of ['send_messages', 'post_in_threads']) {
    const a = open();
    a.everyoneHas('edit_own_messages');
    a.line(closed, 0);
    assert.deepEqual([false, true].map((inThread) => a.mayEditOwn(ANN, ROOM, inThread)), [closed !== 'send_messages', closed !== 'post_in_threads']);
  }
  says(md, 'In a channel, everything needs See Channel.');
  const a = open();
  a.give(ANN, 'Mod');
  a.line('see_channel', 0, { role: 'Mod' });
  for (const perm of Object.keys(names)) { if (perm !== 'administrator') a.line(perm, 1, { role: 'Member' }); a.everyoneHas(perm); }
  assert.deepEqual(Object.keys(names).filter((p) => a.userHasPermission(ANN, p, ROOM)), []);
});

test('rank, the Owner, administrators and groups', () => {
  const md = part('Rank');
  says(md, 'Equal rank is not below.');
  says(md, 'Rank still counts for administrators.');
  const a = open();
  a.give(ANN, 'Admins');
  a.give(BOT, 'Muted');
  a.give(GUEST, 'GroupA');
  assert.equal(a.getUserEffectiveLevel(ANN), a.getUserEffectiveLevel(BOT));
  assert.deepEqual(a.peopleAbove(ANN).sort(), [OWNER, BOT], 'an administrator is not above their equal');
  assert.deepEqual(a.peopleAbove(OWNER), []);
  assert.equal(a.peopleAbove(GUEST), null, 'a group has no rank');
  for (const id of [ANN, OWNER]) for (const perm of Object.keys(names)) assert.equal(a.userHasPermission(id, perm, ROOM), true, perm);
  says(md, "Neither can open other people's DMs.");
  a.db.exec(`DELETE FROM channel_members WHERE channel_id = ${DM}`);
  for (const id of [ANN, OWNER]) assert.ok(a.openRefusal({ id, isAdmin: true }, DM));

  says(md, 'They come after all other roles, and among groups a ✓ beats a ✕.');
  const g = open();
  g.give(ANN, 'GroupA', 'GroupB');
  g.line('send_messages', 0);
  g.line('send_messages', 0, { role: 'GroupA' });
  g.line('send_messages', 1, { role: 'GroupB' });
  assert.equal(g.userHasPermission(ANN, 'send_messages', ROOM), true);
  g.give(ANN, 'Member');
  g.line('send_messages', 0, { role: 'Member' });
  assert.equal(g.userHasPermission(ANN, 'send_messages', ROOM), false);
});

test('message history, guests and bots', () => {
  const md = part('Message History');
  says(md, 'Without View Message History, people only see what was posted since they got into the channel.');
  says(md, 'In a group DM it always works this way. A DM between two people always shows everything.');
  const a = open(), start = (channel) => a.historyStart(ANN, channel);
  assert.deepEqual([ROOM, GROUP, DM].map(start), ['2025-06-01 00:00:00', '2025-06-01 00:00:00', null]);
  a.everyoneHas('view_history');
  assert.deepEqual([ROOM, GROUP, DM].map(start), [null, '2025-06-01 00:00:00', null]);

  const members = part('Who Sees the Members');
  says(members, 'People with View All Server Members, Manage Access or Ban Users see the members either way.');
  const sees = (perm, inChannel = false) => {
    const m = open();
    m.give(ANN, 'Mod');
    if (perm && inChannel) m.line(perm, 1); else if (perm) m.roleHas('Mod', perm);
    return runSync(seesMembers(m, { id: ANN }, ROOM));
  };
  assert.equal(sees(null), false);
  assert.ok(sees('view_channel_members', true));
  for (const perm of ['view_channel_members', ...Object.keys(names).filter((p) => /\*\*(View All Server Members|Manage Access|Ban Users)\*\*/.test(`**${names[p]}**`))]) assert.ok(sees(perm), perm);

  const guests = part('Guests and Bots');
  says(guests, 'Guests and bots count as members: they get what Everyone gets, on the server and in every channel.');
  says(guests, 'Neither can be an administrator.');
  const e = open();
  Object.keys(names).filter((p) => !CHANNEL_ONLY.includes(p) && p !== 'administrator').forEach(e.everyoneHas);
  for (const id of [GUEST, BOT]) assert.deepEqual(e.getUserGlobalPermissions(id).sort(), e.getUserGlobalPermissions(ANN).sort());
  e.line('pin_message', 0);
  assert.equal(e.userHasPermission(GUEST, 'pin_message', ROOM), false);
  for (const id of [GUEST, BOT]) { e.give(id, 'Admins'); assert.equal(e.userHasPermission(id, 'administrator'), false); }
});

test('every permission is listed, in the app\'s own words', async () => {
  const { PERM_GROUPS } = await import('../public/js/modules/perm-catalog.js');
  const { CHANNEL_PERMS } = require('../src/accessLists');
  const where = (p) => (CHANNEL_ONLY.includes(p) ? 'Only there' : CHANNEL_PERMS.includes(p) ? 'Yes' : '');
  const all = [...CHANNEL_ONLY, ...PERM_GROUPS.flatMap((g) => g.perms)];
  assert.deepEqual(table(part('Every Permission')), all.map((p) => [`**${names[p]}**`, hints[p], where(p)]));
});

test('forums and calendars go by the names in the app', async () => {
  const { CHANNEL_KINDS } = await import('../public/js/modules/perm-catalog.js');
  const { CHANNEL_PERMS } = require('../src/accessLists');
  const own = JSON.parse(read('public/locales/en.json')).channel_permissions;
  const called = (kind, p) => own[kind].names[p] || (CHANNEL_KINDS[kind].idle.includes(p) ? 'Not used' : names[p]);
  const md = part('Forums and Calendars');
  const listed = CHANNEL_PERMS.filter((p) => own.forum.names[p] || CHANNEL_KINDS.forum.idle.includes(p));
  assert.deepEqual(table(md).sort(), listed.map((p) => [`**${names[p]}**`, called('forum', p), called('calendar', p)]).sort());
  assert.ok(CHANNEL_KINDS.calendar.idle.includes(permOf['Upload Files']));
});
