'use strict';

// Channel codes stopped being a way in, and old ones became invite links. A
// link lets people into the server and can give them a role.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const Database = require('better-sqlite3');
const { createHarness, wait } = require('./socketServerHarness');

const h = createHarness(3795, 'invite-codes');
test.before(() => h.start());
test.after(async () => { db?.close(); await h.stop(); });

const open = (dir, fn) => { const db = new Database(path.join(dir, 'haven.db')); db.pragma('busy_timeout = 5000'); try { return fn(db); } finally { db.close(); } };

test('old codes turn into invite links once, and only the ones that let people in', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'haven-invites-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const start = () => execFileSync(process.execPath, ['-e', "require('./src/database').initDatabase()"],
    { cwd: path.join(__dirname, '..'), env: { ...process.env, HAVEN_DATA_DIR: dir }, stdio: 'pipe' });
  start();
  open(dir, (db) => {
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM invite_codes').get().n, 0, 'a new server starts without links');
    // Back to how an older server looks.
    db.prepare("DELETE FROM server_settings WHERE key = 'channel_codes_converted'").run();
    db.exec("ALTER TABLE channels ADD COLUMN code_visibility TEXT DEFAULT 'public'; ALTER TABLE channels ADD COLUMN code_mode TEXT DEFAULT 'static'");
    const add = db.prepare('INSERT INTO channels (id, name, code, is_private, is_dm, parent_channel_id, code_visibility, code_mode, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
    add.run(1, 'general', 'aaaa0001', 0, 0, null, 'public', 'static', null);
    add.run(2, 'staff', 'aaaa0002', 1, 0, null, 'public', 'static', null);
    add.run(3, 'hidden', 'aaaa0003', 0, 0, null, 'private', 'static', null);
    add.run(4, 'sub', 'aaaa0004', 0, 0, 1, 'public', 'static', null);
    add.run(5, 'dm', 'aaaa0005', 0, 1, null, 'public', 'static', null);
    add.run(6, 'changing', 'aaaa0006', 0, 0, null, 'public', 'dynamic', null);
    add.run(7, 'event', 'aaaa0007', 0, 0, null, 'public', 'static', '2030-01-02T03:04:05.000Z');
    const set = db.prepare('INSERT OR REPLACE INTO server_settings (key, value) VALUES (?, ?)');
    set.run('server_code', 'bbbb0001'); set.run('vanity_code', 'my-server');
  });
  start();
  const links = (db) => db.prepare('SELECT code, label, enabled, max_uses, expires_at, created_by, old_code FROM invite_codes ORDER BY code').all();
  const plain = { enabled: 1, max_uses: 0, expires_at: null, created_by: null, old_code: 1 };
  open(dir, (db) => {
    assert.deepEqual(links(db), [
      { code: 'aaaa0001', label: '#general', ...plain },
      { code: 'aaaa0007', label: '#event', ...plain, expires_at: '2030-01-02 03:04:05' },
      { code: 'bbbb0001', label: 'Server code', ...plain },
      { code: 'my-server', label: 'Custom link', ...plain },
    ]);
    assert.deepEqual(db.prepare('SELECT id FROM channels WHERE is_private = 1 ORDER BY id').all().map((r) => r.id), [2, 3], 'a hidden code meant private');
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM server_settings WHERE key IN ('server_code', 'vanity_code')").get().n, 0);
    db.prepare("DELETE FROM invite_codes WHERE code = 'aaaa0001'").run();
  });
  start();
  open(dir, (db) => {
    assert.equal(links(db).length, 3, 'a deleted link stays deleted');
    const columns = db.prepare('PRAGMA table_info(channels)').all().map((c) => c.name);
    assert.ok(columns.includes('code') && !columns.some((c) => /^code_|role_gate/.test(c)), 'what only the upgrade reads is gone, and stays gone');
  });
});

const TOWN = 'cafe0001';
let db, admin, ann, bob, cat, mia, A, N, B, C, M, roles;
const row = (sql, ...args) => db.prepare(sql).get(...args);
const has = (user, role) => !!row('SELECT 1 FROM user_roles WHERE user_id = ? AND role_id = ? AND channel_id IS NULL', user.id, role);
const link = (id) => row('SELECT * FROM invite_codes WHERE id = ?', id);
// What the server answers: its refusal, or the notice that it worked.
const answer = (sock, event, data) => {
  const said = Promise.race([h.next(sock, 'error-msg'), h.next(sock, 'toast').then((d) => d && d.message)]);
  sock.emit(event, data);
  return said;
};
const redeem = (sock, code) => answer(sock, 'join-channel', { code });
const update = (sock, data) => answer(sock, 'update-invite-code', data);
const make = async (sock, label, data = {}) => {
  assert.match(await answer(sock, 'create-invite-code', { label, maxUses: 0, ...data }), /created/);
  return row('SELECT * FROM invite_codes WHERE label = ?', label);
};
const listed = async (sock) => { const list = h.next(sock, 'invite-codes-list'); sock.emit('get-invite-codes'); return list; };
const seen = async (sock, id) => (await listed(sock)).find((i) => i.id === id);
const setting = async (key, value) => { A.emit('update-server-setting', { key, value }); await wait(150); };
const signUp = (username, inviteCode) => h.post('/api/auth/register', { username, password: 'testpass123', eulaVersion: '2.0', ageVerified: true, inviteCode });
const guest = (username, inviteCode) => h.post('/api/auth/guest-login', { username, eulaVersion: '2.0', ageVerified: true, inviteCode });

test('making links is all Invite Users covers, and a role on one takes being able to give it', async (t) => {
  [admin, ann, bob, cat, mia] = [await h.register('admin'), await h.register('ann'), await h.register('bob'), await h.register('cat'), await h.register('mia')];
  [A, N, B, C, M] = await Promise.all([admin, ann, bob, cat, mia].map((u) => h.connect(u.token)));
  db = new Database(path.join(h.dataDir, 'haven.db'));
  db.pragma('busy_timeout = 5000');
  db.prepare("INSERT INTO channels (name, code, created_by) VALUES ('town', ?, ?)").run(TOWN, admin.id);
  const role = (name, level, ...perms) => {
    const id = Number(db.prepare("INSERT INTO roles (name, level, scope) VALUES (?, ?, 'server')").run(name, level).lastInsertRowid);
    for (const p of perms) db.prepare('INSERT INTO role_permissions (role_id, permission, allowed) VALUES (?, ?, 1)').run(id, p);
    return id;
  };
  roles = { helper: role('Helper', 41), greeter: role('Greeter', 45, 'promote_user'), banner: role('Banner', 42, 'ban_user'),
    boss: role('Boss', 46), top: role('Top', 43, 'administrator'), manager: role('Manager', 47, 'manage_server') };
  const give = (user, id) => db.prepare('INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)').run(user.id, id);
  give(ann, roles.greeter);
  give(mia, roles.manager);

  // Any member of a new server may make a link. A role takes more.
  await make(B, 'bobs');
  assert.match(await answer(B, 'create-invite-code', { label: 'no', maxUses: 0, roleId: roles.helper }), /permission to assign roles/);
  assert.deepEqual(await h.ask(B, 'get-invite-roles', {}), { roles: [] });
  for (const [id, why] of [[roles.boss, /not below/], [roles.greeter, /not below/], [roles.banner, /permissions you do not have/], [roles.top, /Administrator/], [99999, /not found/]]) {
    assert.match(await answer(N, 'create-invite-code', { label: 'no', maxUses: 0, roleId: id }), why);
  }
  const offered = (await h.ask(N, 'get-invite-roles', {})).roles.map((r) => r.name);
  assert.ok(offered.includes('Helper') && !['Boss', 'Greeter', 'Banner', 'Top'].some((n) => offered.includes(n)), String(offered));
  assert.match(await answer(A, 'create-invite-code', { label: 'no', maxUses: 0, roleId: roles.top }), /Administrator/, 'not even the Owner puts that on a link');
  assert.equal(row("SELECT COUNT(*) AS n FROM invite_codes WHERE label = 'no'").n, 0);

  // Someone else's link stays out of reach, and so do the channel's members.
  const admins = await make(A, 'admins');
  assert.deepEqual((await listed(N)).map((i) => i.label), []);
  assert.match(await update(N, { id: admins.id, enabled: false }), /not found/);
  N.emit('delete-invite-code', { id: admins.id });
  await wait(150);
  assert.equal(link(admins.id).enabled, 1);
  for (const [event, data] of [['add-all-members', {}], ['add-channel-members', { userIds: [cat.id] }], ['update-channel-members', { add: [], remove: [bob.id] }]]) {
    assert.ok((await h.ask(B, event, { code: TOWN, ...data })).error, `${event} is refused`);
  }
  assert.equal(await redeem(B, TOWN), await redeem(B, 'ffffffff'), 'a channel code answers like a wrong one');
});

test('a link gives its role once to each person, and counts only that', async () => {
  const anns = await make(N, 'anns', { maxUses: 1, roleId: roles.helper });
  assert.match(await redeem(N, anns.code), /already/, 'nobody but the Owner changes their own roles');
  assert.ok(!has(ann, roles.helper));
  db.prepare('DELETE FROM invite_code_uses WHERE invite_code_id = ?').run(anns.id);
  assert.match(await redeem(B, anns.code), /you have the role Helper now/);
  assert.ok(has(bob, roles.helper));
  assert.equal(link(anns.id).spent, 1);
  assert.match(await redeem(C, anns.code), /use limit/);
  db.prepare('DELETE FROM user_roles WHERE user_id = ? AND role_id = ?').run(bob.id, roles.helper);
  assert.equal(await redeem(B, anns.code), 'Invite accepted');
  assert.ok(!has(bob, roles.helper), 'a role taken away does not come back with the same link');
  assert.equal(link(anns.id).spent, 1);

  // Someone who has the role already leaves the use to others.
  await update(N, { id: anns.id, maxUses: 2 });
  db.prepare('INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)').run(cat.id, roles.helper);
  assert.match(await redeem(C, anns.code), /already/);
  assert.equal(link(anns.id).spent, 1);
  assert.match(await update(A, { id: anns.id, enabled: false }), /updated/);
  assert.match(await redeem(B, anns.code), /disabled/, 'switched off, also for someone who used it');
  assert.match(await update(A, { id: anns.id, enabled: true }), /updated/);
});

test('whoever could not give the role can neither read such a link nor let more people in with it', async () => {
  const anns = row("SELECT * FROM invite_codes WHERE label = 'anns'");
  const forMia = await seen(M, anns.id);
  assert.deepEqual([forMia.code, forMia.may_give, forMia.waiting, forMia.role.name], [null, false, false, 'Helper']);
  for (const change of [{ maxUses: 50 }, { expiresInHours: 0 }]) assert.match(await update(M, { id: anns.id, ...change }), /permission to assign roles/);
  assert.equal(link(anns.id).max_uses, 2);
  assert.match(await update(M, { id: anns.id, enabled: false }), /updated/, 'switching it off is fine');
  assert.match(await update(M, { id: anns.id, enabled: true }), /permission to assign roles/);
  assert.match(await update(A, { id: anns.id, enabled: true }), /updated/);
  assert.equal((await seen(A, anns.id)).code, anns.code);
});

test('a link waits for whoever put its role on it', async () => {
  const anns = row("SELECT * FROM invite_codes WHERE label = 'anns'");
  db.prepare("DELETE FROM role_permissions WHERE role_id = ? AND permission = 'promote_user'").run(roles.greeter);
  assert.match(await redeem(B, anns.code), /does not work right now/);
  assert.match((await signUp('late', anns.code)).error, /does not work right now/);
  assert.equal((await seen(A, anns.id)).waiting, true);
  assert.match(await update(M, { id: anns.id, roleId: roles.helper }), /permission to assign roles/, 'only someone who can give it takes over');
  assert.match(await update(A, { id: anns.id, maxUses: 3 }), /updated/);
  assert.equal(link(anns.id).role_by, ann.id, 'more uses do not change who answers for the role');
  assert.match(await update(A, { id: anns.id, roleId: roles.helper }), /updated/);
  assert.deepEqual([link(anns.id).role_by, (await seen(A, anns.id)).waiting], [admin.id, false]);
  db.prepare("INSERT INTO role_permissions (role_id, permission, allowed) VALUES (?, 'administrator', 1)").run(roles.helper);
  assert.match((await signUp('late', anns.code)).error, /does not work right now/, 'nobody becomes an administrator by link');
  db.prepare("DELETE FROM role_permissions WHERE role_id = ? AND permission = 'administrator'").run(roles.helper);
});

test('a server that only takes people with a link asks guests for one too, and guests are like new members', async () => {
  await setting('guests_enabled', 'true');
  await setting('who_can_join', 'link');
  assert.match((await signUp('eve')).error, /need an invite link/);
  assert.match((await guest('visitor')).error, /need an invite link/);
  for (const enter of [signUp, guest]) assert.match((await enter('eve', 'nosuchlink')).error, /does not work/);
  const single = await make(A, 'single', { maxUses: 2, roleId: roles.helper });
  const eve = await signUp('eve', single.code), visitor = await guest('visitor', single.code);
  assert.deepEqual([!!eve.token, !!visitor.token, link(single.id).spent], [true, true, 2], JSON.stringify([eve, visitor]));
  assert.ok(has(eve.user, roles.helper) && has(visitor.user, roles.helper));
  assert.match((await guest('second', single.code)).error, /use limit/);
  const [E, G] = [await h.connect(eve.token), await h.connect(visitor.token)];
  assert.equal(await redeem(E, single.code), 'Invite accepted');
  assert.equal(link(single.id).spent, 2, 'a sign-up is the one use');
  const names = async (sock) => (await h.channels(sock)).map((c) => c.name).sort();
  assert.deepEqual(await names(G), await names(E));
  assert.ok((await names(G)).includes('town'));
  const wrote = async (sock) => { const got = h.next(sock, 'new-message', (d) => d.message.content === 'hello', 1500); sock.emit('enter-channel', { code: TOWN }); await wait(100); sock.emit('send-message', { code: TOWN, content: 'hello' }); return !!(await got); };
  assert.ok(await wrote(G));
  await h.ask(A, 'set-channel-permissions', { channelId: row('SELECT id FROM channels WHERE code = ?', TOWN).id, changes: [{ permission: 'send_messages', allowed: false }] });
  assert.ok(!(await wrote(G)), 'a no for Everyone is one for guests');

  // A guest is gone once they leave, and so are the links they made.
  const theirs = await make(G, 'visitors');
  G.disconnect();
  for (let i = 0; i < 30 && row('SELECT 1 FROM users WHERE id = ?', visitor.user.id); i++) await wait(200);
  assert.equal(row('SELECT 1 FROM users WHERE id = ?', visitor.user.id), undefined);
  assert.equal(link(theirs.id).enabled, 0);
  await setting('who_can_join', 'anyone');
});
