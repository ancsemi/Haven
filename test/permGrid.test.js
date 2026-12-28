// Roles and permissions: the seeded defaults, giving and taking one role, the
// order of roles, overrides for one member, and what an administrator who is
// not the Owner still cannot do.
//
// Boots a real server on a scratch data dir and drives it over socket.io.

const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const { spawn } = require('node:child_process');
const { io } = require('socket.io-client');

const PORT = 3394;
const BASE = `http://localhost:${PORT}`;
const DATA = path.join(os.tmpdir(), `haven-permgrid-${Date.now()}`);

let server;

const post = (p, body) => new Promise((res, rej) => {
  const d = JSON.stringify(body);
  const r = http.request({ host: 'localhost', port: PORT, path: p, method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(d) } },
    (x) => { let b = ''; x.on('data', (c) => (b += c)); x.on('end', () => { try { res(JSON.parse(b)); } catch { res({ raw: b }); } }); });
  r.on('error', rej); r.write(d); r.end();
});

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

function connect(token) {
  const s = io(BASE, { auth: { token }, transports: ['websocket'], forceNew: true });
  return new Promise((res, rej) => { s.on('connect', () => res(s)); s.on('connect_error', rej); });
}

const ask = (sock, event, payload) => new Promise((res) => sock.emit(event, payload, res));

test.before(async () => {
  fs.mkdirSync(DATA, { recursive: true });
  server = spawn(process.execPath, ['server.js'], {
    cwd: path.join(__dirname, '..'),
    env: { ...process.env, PORT: String(PORT), HAVEN_DATA_DIR: DATA, ADMIN_USERNAME: 'admin', FORCE_HTTP: 'true' },
    stdio: 'ignore',
  });
  for (let i = 0; i < 60; i++) {
    try {
      await new Promise((res, rej) => http.get(`${BASE}/api/health`, (r) => (r.statusCode === 200 ? res() : rej())).on('error', rej));
      return;
    } catch { await wait(500); }
  }
  throw new Error('server did not start');
});

test.after(() => { server?.kill(); try { fs.rmSync(DATA, { recursive: true, force: true }); } catch {} });

test('roles, their order and member overrides', async (t) => {
  const admin = await post('/api/auth/register', { username: 'admin', password: 'permgrid123', eulaVersion: '2.0', ageVerified: true });
  const bob = await post('/api/auth/register', { username: 'bob', password: 'permgrid123', eulaVersion: '2.0', ageVerified: true });
  const cara = await post('/api/auth/register', { username: 'cara', password: 'permgrid123', eulaVersion: '2.0', ageVerified: true });
  assert.ok(admin.token && bob.token && cara.token, 'three accounts registered');

  const A = await connect(admin.token);
  const C = await connect(cara.token);
  await wait(300);

  const { roles: seeded } = await ask(A, 'get-roles', {});
  const byName = Object.fromEntries(seeded.map((r) => [r.name, r]));

  await t.test('a new server seeds Member (auto-assign) and Mod', () => {
    assert.ok(byName.Member && byName.Mod, `seeded: ${seeded.map((r) => r.name).join(', ')}`);
    assert.strictEqual(byName.Member.auto_assign, 1);
    assert.ok(seeded.every((r) => r.scope === 'server'), 'roles count in the whole server');
    assert.ok(byName.Mod.permissions.includes('manage_tags'), 'Mod can manage tags like the Server Mod on main');
  });

  await t.test('get-perm-panel lists every role with perms and every user with role ids', async () => {
    const panel = await ask(A, 'get-perm-panel', {});
    assert.ok(Array.isArray(panel.roles) && Array.isArray(panel.users), 'panel has roles and users');
    assert.ok(panel.roles.every((r) => r.level > 0), 'roles above level 0');
    const bobRow = panel.users.find((u) => u.id === bob.user.id);
    assert.ok(bobRow && bobRow.roleIds.includes(byName.Member.id), 'bob holds the auto-assigned Member role');
    const denied = await ask(C, 'get-perm-panel', {});
    assert.ok(denied.error, 'someone without manage_roles cannot open the panel');
  });

  const helper = await ask(A, 'create-role', { name: 'Helper', level: 10, color: '#00ff00', permissions: ['upload_files'] });
  assert.ok(helper.roleId, 'helper role created');

  await t.test('chips add and remove one role, other roles stay', async () => {
    assert.ok((await ask(A, 'assign-role', { userId: bob.user.id, roleId: helper.roleId })).success);
    let panel = await ask(A, 'get-perm-panel', {});
    let ids = panel.users.find((u) => u.id === bob.user.id).roleIds;
    assert.ok(ids.includes(byName.Member.id) && ids.includes(helper.roleId), 'bob now holds Member and Helper');

    assert.ok((await ask(A, 'revoke-role', { userId: bob.user.id, roleId: helper.roleId })).success);
    panel = await ask(A, 'get-perm-panel', {});
    ids = panel.users.find((u) => u.id === bob.user.id).roleIds;
    assert.ok(ids.includes(byName.Member.id) && !ids.includes(helper.roleId), 'Helper is gone, Member stays');
  });

  await t.test('the old replace-every-role event is gone', async () => {
    const res = await Promise.race([
      ask(A, 'set-user-server-role', { userId: bob.user.id, roleId: helper.roleId }),
      wait(1500).then(() => 'no-handler'),
    ]);
    assert.strictEqual(res, 'no-handler');
  });

  const set = (sock, user, permission, allowed) => ask(sock, 'set-user-server-perm', { userId: user.user.id, permission, allowed });
  const order = async () => (await ask(A, 'get-roles', {})).roles.filter((r) => r.level > 0).sort((a, b) => b.level - a.level).map((r) => r.id);
  // The Owner puts a role right on top of another one.
  const putAbove = async (id, other) => {
    const ids = (await order()).filter((x) => x !== id);
    ids.splice(ids.indexOf(other), 0, id);
    const res = await ask(A, 'set-role-order', { roleIds: ids });
    assert.ok(res.success, JSON.stringify(res));
  };

  await t.test('an override touches one permission and neutral gives it back to the roles', async () => {
    let res = await set(A, bob, 'use_tts', false);
    assert.ok(res.success && !res.permissions.includes('use_tts') && res.permissions.includes('view_history'));
    res = await set(A, bob, 'use_tts', null);
    assert.ok(res.permissions.includes('use_tts'), 'Member says yes again');
    res = await set(A, bob, 'ban_user', true);
    assert.ok(res.permissions.includes('ban_user'));
    assert.ok((await ask(A, 'revoke-role', { userId: bob.user.id, roleId: byName.Member.id })).success);
    const row = (await ask(A, 'get-perm-panel', {})).users.find((u) => u.id === bob.user.id);
    assert.ok(row.permissions.includes('ban_user'), 'an override outlives the roles');
    assert.ok((await ask(A, 'assign-role', { userId: bob.user.id, roleId: byName.Member.id })).success);
    assert.ok((await set(A, bob, 'transfer_admin', true)).error, 'handing over the server is no permission');
  });

  const editor = await ask(A, 'create-role', { name: 'Editor', permissions: ['manage_roles', 'promote_user', 'view_history'] });
  const boss = await ask(A, 'create-role', { name: 'Boss', permissions: [] });
  await putAbove(editor.roleId, helper.roleId);
  await putAbove(boss.roleId, editor.roleId);
  assert.ok((await ask(A, 'assign-role', { userId: cara.user.id, roleId: editor.roleId })).success);
  await wait(200);

  await t.test('a role manager gives only what they hold, to people below them', async () => {
    assert.ok((await set(C, bob, 'ban_user', false)).error, 'cara does not hold ban_user');
    assert.ok((await set(C, bob, 'administrator', true)).error);
    assert.ok((await set(C, bob, 'view_history', false)).success);
    assert.ok((await set(C, bob, 'view_history', null)).success);
    assert.ok((await set(C, cara, 'ban_user', true)).error, 'not herself');
    assert.ok((await set(C, admin, 'view_history', false)).error, 'not the Owner');

    await ask(C, 'update-role', { roleId: helper.roleId, permissions: ['upload_files', 'administrator'] });
    assert.ok(!(await ask(A, 'get-roles', {})).roles.find((r) => r.id === helper.roleId).permissions.includes('administrator'));
    assert.ok((await ask(C, 'update-role', { roleId: editor.roleId, name: 'Mine' })).error, 'her own role is not hers to change');
    assert.ok((await ask(C, 'delete-role', { roleId: boss.roleId })).error);
    assert.ok((await ask(C, 'assign-role', { userId: bob.user.id, roleId: boss.roleId })).error);

    assert.ok((await ask(A, 'assign-role', { userId: bob.user.id, roleId: boss.roleId })).success);
    await wait(200);
    assert.ok((await set(C, bob, 'view_history', false)).error, 'bob ranks above her now');
    assert.ok((await ask(A, 'revoke-role', { userId: bob.user.id, roleId: boss.roleId })).success);
  });

  await t.test('roles are only moved below your own', async () => {
    const now = await order();
    const swap = (a, b) => now.map((id) => (id === a ? b : id === b ? a : id));
    assert.ok((await ask(C, 'set-role-order', { roleIds: swap(helper.roleId, boss.roleId) })).error);
    assert.ok((await ask(C, 'set-role-order', { roleIds: swap(helper.roleId, editor.roleId) })).error);
    assert.ok((await ask(C, 'set-role-order', { roleIds: now.slice(1) })).error, 'every role has to be there');
    assert.ok((await ask(C, 'set-role-order', { roleIds: [...now.slice(1), now[1]] })).error, 'and once each');
    assert.deepStrictEqual(await order(), now, 'nothing moved');
    assert.ok((await ask(C, 'set-role-order', { roleIds: swap(helper.roleId, byName.Member.id) })).success, 'below her she may');
    const made = await ask(C, 'create-role', { name: 'Hers', below: boss.roleId, permissions: ['ban_user', 'administrator', 'view_history'] });
    const role = (await ask(A, 'get-roles', {})).roles.find((r) => r.id === made.roleId);
    assert.deepStrictEqual(role.permissions, ['view_history']);
    const after = await order();
    assert.ok(after.indexOf(made.roleId) > after.indexOf(editor.roleId), 'a new role lands below its maker');
  });

  await t.test('an administrator passes every permission check but has no rank from it', async () => {
    assert.ok((await ask(A, 'update-role', { roleId: editor.roleId, permissions: ['administrator'] })).success);
    await wait(300);
    assert.ok((await set(C, bob, 'ban_user', null)).success, 'every permission is hers to give');
    assert.ok((await ask(C, 'get-audit-log', {})).rows, 'and she passes other checks');
    assert.ok((await ask(C, 'delete-role', { roleId: boss.roleId })).error, 'not a role above her');
    assert.ok((await ask(C, 'update-role', { roleId: editor.roleId, color: '#ffffff' })).error, 'nor her own');
    assert.ok((await set(C, admin, 'view_history', false)).error, 'nor the Owner');
    assert.ok((await ask(C, 'reset-roles-to-default', {})).error);
    assert.ok((await ask(C, 'transfer-admin', { userId: cara.user.id, password: 'permgrid123' })).error);
    assert.ok((await ask(A, 'update-role', { roleId: byName.Member.id, permissions: ['administrator'] })).error, 'never on the role everyone gets');
    assert.ok((await ask(A, 'update-role', { roleId: editor.roleId, autoAssign: true })).error, 'and the role with it is never automatic');
    assert.ok((await ask(A, 'revoke-role', { userId: cara.user.id, roleId: editor.roleId })).success);
    await wait(300);
    assert.ok((await ask(C, 'get-perm-panel', {})).error, 'gone at once with the role');
  });

  await t.test('Reset to Default seeds the stock roles and the Admin role, as on a new server', async () => {
    const res = await ask(A, 'reset-roles-to-default', {});
    assert.ok(res.success || !res.error, `reset ok: ${res.error || ''}`);
    const { roles } = await ask(A, 'get-roles', {});
    assert.deepStrictEqual(roles.map((r) => r.name).sort(), ['Admin', 'Member', 'Mod']);
  });

  A.close(); C.close();
});
