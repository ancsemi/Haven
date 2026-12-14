'use strict';

/**
 * Defensive security regression tests covering authentication, authorization,
 * RBAC, IDOR, read-state, and attachment ownership hardening across Haven.
 *
 *   node --test test/securityAuthzHardening.test.js
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const Database = require('better-sqlite3');
const OTPAuth = require('otpauth');
const { createHarness, wait } = require('./socketServerHarness');
const { releasableUploads } = require('../src/socketHandlers/helpers');
const registerBotInteractions = require('../src/socketHandlers/botInteractions');

const PORT = 3747;
const BASE = `http://localhost:${PORT}`;
const h = createHarness(PORT, 'sec-authz-hardening');

const PNG = Buffer.from(
  '89504e470d0a1a0a0000000d4948445200000001000000010806000000' +
  '1f15c4890000000d49444154789c6300010000000500010d0a2db40000000049454e44ae426082',
  'hex'
);

function withDb(fn) {
  const db = new Database(path.join(h.dataDir, 'haven.db'));
  db.pragma('busy_timeout = 5000');
  try { return fn(db); } finally { db.close(); }
}

async function api(urlPath, { method = 'GET', token, body, form } = {}) {
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  let payload;
  if (form) {
    payload = form;
  } else if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    payload = JSON.stringify(body);
  }
  const r = await fetch(`${BASE}${urlPath}`, { method, headers, body: payload });
  const json = await r.json().catch(() => ({}));
  return { status: r.status, body: json };
}

test.before(() => h.start());
test.after(() => h.stop());

// ── Unit tests (no live server needed, run in same file) ──

test('releasableUploads protects uploads referenced in e2e_files and poll_data', () => {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE messages (id INTEGER PRIMARY KEY, content TEXT, is_archived INTEGER DEFAULT 0, e2e_files TEXT, poll_data TEXT);
    CREATE TABLE upload_ownership (rel_path TEXT PRIMARY KEY, user_id INTEGER, scope TEXT);
    CREATE TABLE users (id INTEGER PRIMARY KEY, avatar TEXT, border TEXT, banner TEXT);
    CREATE TABLE user_personas (id INTEGER PRIMARY KEY, avatar TEXT);
    CREATE TABLE webhooks (id INTEGER PRIMARY KEY, avatar_url TEXT);
    CREATE TABLE roles (id INTEGER PRIMARY KEY, icon TEXT);
    CREATE TABLE server_settings (key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE custom_sounds (filename TEXT);
    CREATE TABLE custom_emojis (filename TEXT);
    CREATE TABLE stickers (filename TEXT);
    CREATE TABLE scheduled_messages (id INTEGER PRIMARY KEY, content TEXT);
  `);
  db.prepare("INSERT INTO upload_ownership VALUES ('e2e.bin', 7, 'dm'), ('poll.png', 7, 'channel'), ('orphan.png', 7, 'dm')").run();
  db.prepare("INSERT INTO messages (id, content, e2e_files, poll_data) VALUES (1, '{\"v\":2,\"ct\":\"x\"}', '[\"e2e.bin\"]', NULL)").run();
  db.prepare("INSERT INTO messages (id, content, e2e_files, poll_data) VALUES (2, 'Vote', NULL, '{\"images\":[\"/uploads/poll.png\"]}')").run();

  const out = releasableUploads(db, ['e2e.bin', 'poll.png', 'orphan.png'], [7]);
  assert.deepEqual(out, ['orphan.png']);
  db.close();
});

test('webhook modal AutoMod runs as unprivileged webhook without striking clicker or exempting admin', async () => {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE server_settings (key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE channels (id INTEGER PRIMARY KEY, code TEXT, is_dm INTEGER, role_gate TEXT);
    CREATE TABLE channel_members (channel_id INTEGER, user_id INTEGER);
    CREATE TABLE messages (id INTEGER PRIMARY KEY, channel_id INTEGER, thread_id INTEGER, is_webhook INTEGER, webhook_id INTEGER, user_id INTEGER);
    CREATE TABLE users (id INTEGER PRIMARY KEY, username TEXT, display_name TEXT, is_admin INTEGER, is_bot INTEGER);
    CREATE TABLE webhooks (id INTEGER PRIMARY KEY, channel_id INTEGER, name TEXT, callback_url TEXT, callback_secret TEXT, created_by INTEGER, is_active INTEGER);
    CREATE TABLE message_bot_parts (message_id INTEGER PRIMARY KEY, embeds TEXT, components TEXT);
    CREATE TABLE bans (id INTEGER PRIMARY KEY, user_id INTEGER);
  `);
  db.prepare("INSERT INTO channels VALUES (1, 'aabbccdd', 0, NULL)").run();
  db.prepare("INSERT INTO users VALUES (1, 'admin', 'Admin', 1, 0), (2, 'alice', 'Alice', 0, 0)").run();
  db.prepare("INSERT INTO channel_members VALUES (1, 1), (1, 2)").run();
  db.prepare("INSERT INTO webhooks VALUES (5, 1, 'Hook', 'https://hook.example/cb', 'sec', 1, 1)").run();
  db.prepare("INSERT INTO messages VALUES (10, 1, NULL, 1, 5, NULL)").run();
  db.prepare("INSERT INTO message_bot_parts VALUES (10, '[]', ?)").run(
    JSON.stringify([{ type: 1, components: [{ type: 2, label: 'Open', custom_id: 'btn1' }] }])
  );

  for (const user of [{ id: 2, username: 'alice', displayName: 'Alice', isAdmin: false }, { id: 1, username: 'admin', displayName: 'Admin', isAdmin: true }]) {
    const handlers = {};
    const emitted = [];
    const sock = {
      id: `s-${user.id}`,
      user,
      on(ev, fn) { handlers[ev] = fn; },
      emit(ev, payload) { emitted.push({ ev, payload }); },
    };
    let enforceCalls = 0;
    const checkCalls = [];
    const ctx = {
      io: { sockets: { sockets: new Map([[sock.id, sock]]) } },
      db,
      roleGateAllows: () => true,
      enforceAutomod: () => { enforceCalls++; return false; },
      automod: {
        checkText: (text, opts) => {
          checkCalls.push({ text, opts });
          return text.includes('forbidden') ? { ok: false, reason: 'word' } : { ok: true };
        },
      },
      deliverBotInteraction: async () => ({
        ok: true,
        body: JSON.stringify({
          type: 9,
          data: {
            custom_id: 'modal1',
            title: 'Contains forbidden text',
            components: [{ type: 1, components: [{ type: 4, custom_id: 'f1', label: 'Note', style: 1 }] }],
          },
        }),
      }),
    };
    registerBotInteractions(sock, ctx);
    const res = await new Promise((resolve) => handlers['bot-interaction']({ messageId: 10, customId: 'btn1' }, resolve));
    assert.equal(res.error, 'That form was blocked', `blocked for isAdmin=${user.isAdmin}`);
    assert.equal(enforceCalls, 0, 'clicker enforceAutomod/strikes never invoked for webhook modal');
    assert.equal(checkCalls.length, 1);
    assert.equal(checkCalls[0].opts.isAdmin, false, 'webhook modal never inherits admin exemption');
    assert.equal(checkCalls[0].opts.effectiveLevel, 0, 'webhook modal evaluated at level 0');
    assert.equal(emitted.filter(e => e.ev === 'bot-modal').length, 0);
  }
  db.close();
});

test('syncSeeAllMemberships cuts off live voice and room access when view_all_channels is lost', () => {
  const createRoleRefresh = require('../src/socketHandlers/roleRefresh');
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE users (id INTEGER PRIMARY KEY, is_admin INTEGER DEFAULT 0);
    CREATE TABLE channels (id INTEGER PRIMARY KEY, code TEXT);
    CREATE TABLE channel_members (channel_id INTEGER, user_id INTEGER, auto_all_channels INTEGER DEFAULT 0);
  `);
  db.prepare('INSERT INTO users VALUES (2, 0)').run();
  db.prepare("INSERT INTO channels VALUES (10, 'aaaa1111'), (11, 'bbbb2222')").run();
  db.prepare('INSERT INTO channel_members VALUES (10, 2, 1), (11, 2, 0)').run();

  const cutOffCalls = [];
  const onlineEmits = [];
  const leftRooms = [];
  const sock = {
    user: { id: 2, isAdmin: false },
    leave(room) { leftRooms.push(room); },
    join() {},
    emit() {},
  };
  const roleRefresh = createRoleRefresh({
    io: { sockets: { sockets: new Map([['s1', sock]]) } },
    db,
    state: { channelUsers: new Map() },
    userHasPermission: () => false,
    getUserEffectiveLevel: () => 0,
    getUserPermissions: () => [],
    getUserGlobalPermissions: () => [],
    getUserRoles: () => [],
    emitOnlineUsers: (code) => onlineEmits.push(code),
    getEnrichedChannels: () => [],
    getLiveAccess: () => ({ cutOff: (uid, codes, msg) => cutOffCalls.push({ uid, codes, msg }) }),
  });

  roleRefresh.syncSeeAllMemberships(2);
  assert.equal(cutOffCalls.length, 1);
  assert.equal(cutOffCalls[0].uid, 2);
  assert.deepEqual(cutOffCalls[0].codes, ['aaaa1111']);
  assert.deepEqual(leftRooms, ['channel:aaaa1111']);
  assert.deepEqual(onlineEmits, ['aaaa1111']);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM channel_members WHERE user_id = 2').get().n, 1);
  db.close();
});

// ── Live server integration tests ──

test('all authz, RBAC, IDOR, read-state, and attachment hardening checks hold on live server', async () => {
  const admin = await h.register('admin');
  const modA = await h.register('moda');
  const roleMgr = await h.register('rolemgr');
  const alice = await h.register('alice');
  const bob = await h.register('bob');
  const carol = await h.register('carol');
  const dave = await h.register('dave');
  const tempUser = await h.register('tempuser');
  const guest = await h.register('guestuser');

  const A = await h.connect(admin.token);
  const Alice = await h.connect(alice.token);
  const Bob = await h.connect(bob.token);

  // ── 1. Banned JWT rejected on HTTP routes immediately & unban evicts cache ──
  const preBan = await api('/api/auth/recovery-codes/status', { token: dave.token });
  assert.equal(preBan.status, 200, 'active user reaches authenticated HTTP route');

  const banAck = await h.ask(A, 'ban-user', { userId: dave.id, reason: 'policy' });
  assert.equal(banAck.success, true);
  const postBan = await api('/api/auth/recovery-codes/status', { token: dave.token });
  assert.equal(postBan.status, 401, 'banned user JWT is rejected immediately on HTTP route');

  // Unban clears cache so a fresh login works immediately.
  A.emit('unban-user', { userId: dave.id });
  await wait(250);
  const relogin = await api('/api/auth/login', { method: 'POST', body: { username: 'dave', password: 'access12345', eulaVersion: '2.0', ageVerified: true } });
  assert.equal(relogin.status, 200);
  assert.ok(relogin.body.token, 'unbanned user can log in immediately');
  const afterUnban = await api('/api/auth/recovery-codes/status', { token: relogin.body.token });
  assert.equal(afterUnban.status, 200);

  // HTTP /api/moderation/ban also revokes sessions immediately.
  const httpBan = await api('/api/moderation/ban', { method: 'POST', token: admin.token, body: { userId: dave.id, reason: 'http ban' } });
  assert.equal(httpBan.status, 200);
  const afterHttpBan = await api('/api/auth/recovery-codes/status', { token: relogin.body.token });
  assert.equal(afterHttpBan.status, 401, 'HTTP ban immediately revokes active JWT');

  // ── 2. Moderator ban / IP-ban ownership takeover blocked ──
  const modRoleId = withDb((db) => {
    const rid = Number(db.prepare("INSERT INTO roles (name, level, scope, color) VALUES ('TestMod', 50, 'server', '#aaa')").run().lastInsertRowid);
    for (const p of ['ban_user', 'ban_ip']) {
      db.prepare('INSERT INTO role_permissions (role_id, permission, allowed) VALUES (?, ?, 1)').run(rid, p);
    }
    db.prepare('INSERT INTO user_roles (user_id, role_id, channel_id) VALUES (?, ?, NULL)').run(modA.id, rid);
    return rid;
  });
  assert.ok(modRoleId);
  const ModA = await h.connect(modA.token);

  // Admin bans IP 198.51.100.42; ModA tries to take over both dave's user ban and the IP ban.
  const ipBanner = h.next(A, 'error-msg', (m) => /Banned IP/.test(String(m)));
  A.emit('ban-ip', { ip: '198.51.100.42', reason: 'admin ip ban' });
  assert.ok(await ipBanner);

  const takeoverUser = await h.ask(ModA, 'ban-user', { userId: dave.id, reason: 'mod takeover' });
  assert.match(String(takeoverUser?.error || ''), /admin|higher rank/i, 'mod cannot overwrite admin user ban');
  assert.equal(withDb((db) => db.prepare('SELECT banned_by FROM bans WHERE user_id = ?').get(dave.id)?.banned_by), admin.id);

  const takeoverIpMsg = h.next(ModA, 'error-msg', (m) => /admin|higher rank/i.test(String(m)));
  ModA.emit('ban-ip', { ip: '198.51.100.42', reason: 'mod ip takeover' });
  assert.ok(await takeoverIpMsg, 'mod cannot overwrite admin IP ban');
  assert.equal(withDb((db) => db.prepare("SELECT banned_by FROM ip_bans WHERE ip = '198.51.100.42'").get()?.banned_by), admin.id);

  // ── 3. Cross-user soft-deletion via delete-dm blocked ──
  const uploadFor = async (tok, scope = 'dm') => {
    const fd = new FormData();
    fd.append('scope', scope);
    fd.append('file', new Blob([PNG], { type: 'image/png' }), 'pic.png');
    const r = await api('/api/upload-file', { method: 'POST', token: tok, form: fd });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    return r.body.url;
  };
  const bobUrl = await uploadFor(bob.token, 'dm');
  const aliceUrl = await uploadFor(alice.token, 'dm');
  const bobRel = bobUrl.replace('/uploads/', '');
  const aliceRel = aliceUrl.replace('/uploads/', '');

  const dmOpened = h.next(Alice, 'dm-opened');
  Alice.emit('start-dm', { targetUserId: bob.id });
  const abDm = await dmOpened;
  assert.ok(abDm && abDm.code);

  // Alice deletes the DM and supplies Bob's unrelated upload + her own upload.
  const dmDelAck = await h.ask(Alice, 'delete-dm', { code: abDm.code, confirmed: true, attachments: [bobUrl, aliceUrl] });
  assert.equal(dmDelAck.success, true);
  assert.equal(fs.existsSync(path.join(h.dataDir, 'uploads', bobRel)), true, 'other user upload is not soft-deleted via delete-dm');
  assert.equal(fs.existsSync(path.join(h.dataDir, 'uploads', aliceRel)), false, 'caller own unreferenced upload is still released');

  // ── 5. delete-role / revoke-role enforce roleGrantRefusal & role_gate checks ──
  const { privRoleId, gateRoleId, secretCh } = withDb((db) => {
    const mgrRole = Number(db.prepare("INSERT INTO roles (name, level, scope, color) VALUES ('RoleMgr', 70, 'server', '#bbb')").run().lastInsertRowid);
    for (const p of ['manage_roles', 'promote_user']) {
      db.prepare('INSERT INTO role_permissions (role_id, permission, allowed) VALUES (?, ?, 1)').run(mgrRole, p);
    }
    db.prepare('INSERT INTO user_roles (user_id, role_id, channel_id) VALUES (?, ?, NULL)').run(roleMgr.id, mgrRole);

    const priv = Number(db.prepare("INSERT INTO roles (name, level, scope, color) VALUES ('BanHelper', 30, 'server', '#ccc')").run().lastInsertRowid);
    db.prepare("INSERT INTO role_permissions (role_id, permission, allowed) VALUES (?, 'ban_user', 1)").run(priv);
    db.prepare('INSERT INTO user_roles (user_id, role_id, channel_id) VALUES (?, ?, NULL)').run(bob.id, priv);

    const gateR = Number(db.prepare("INSERT INTO roles (name, level, scope, color) VALUES ('VipGate', 20, 'server', '#ddd')").run().lastInsertRowid);
    const secId = Number(db.prepare("INSERT INTO channels (name, code, created_by, is_dm, is_private, role_gate) VALUES ('vault', '1111aaaa', ?, 0, 1, ?)").run(admin.id, JSON.stringify({ mode: 'any', roles: [gateR] })).lastInsertRowid);
    db.prepare('INSERT INTO channel_members (channel_id, user_id) VALUES (?, ?)').run(secId, admin.id);
    return { privRoleId: priv, gateRoleId: gateR, secretCh: { id: secId, code: '1111aaaa' } };
  });
  const RoleMgr = await h.connect(roleMgr.token);

  const delPriv = await h.ask(RoleMgr, 'delete-role', { roleId: privRoleId });
  assert.match(String(delPriv?.error || ''), /permissions you do not have/i, 'cannot delete role carrying permissions actor lacks');
  const revPriv = await h.ask(RoleMgr, 'revoke-role', { userId: bob.id, roleId: privRoleId });
  assert.match(String(revPriv?.error || ''), /permissions you do not have/i, 'cannot revoke role carrying permissions actor lacks');
  const delGate = await h.ask(RoleMgr, 'delete-role', { roleId: gateRoleId });
  assert.ok(delGate?.error, 'cannot delete role gating an unreachable/private channel');
  withDb((db) => db.prepare('DELETE FROM user_roles WHERE user_id = ? AND role_id = ?').run(bob.id, privRoleId));

  // ── 6. Channel-scoped role does not escalate to global HTTP permissions ──
  const chanRoleChId = withDb((db) => {
    const cid = Number(db.prepare("INSERT INTO channels (name, code, created_by, is_dm) VALUES ('scoped', '2222bbbb', ?, 0)").run(admin.id).lastInsertRowid);
    db.prepare('INSERT INTO channel_members (channel_id, user_id) VALUES (?, ?), (?, ?)').run(cid, admin.id, cid, alice.id);
    const chRole = Number(db.prepare("INSERT INTO roles (name, level, scope, color) VALUES ('ChBadgeMod', 40, 'channel', '#eee')").run().lastInsertRowid);
    for (const p of ['manage_badges', 'manage_roles']) {
      db.prepare('INSERT INTO role_permissions (role_id, permission, allowed) VALUES (?, ?, 1)').run(chRole, p);
    }
    db.prepare('INSERT INTO user_roles (user_id, role_id, channel_id) VALUES (?, ?, ?)').run(alice.id, chRole, cid);
    return cid;
  });
  assert.ok(chanRoleChId);
  const badgeFd = new FormData();
  badgeFd.append('icon', new Blob([PNG], { type: 'image/png' }), 'b.png');
  const badgeUpload = await api('/api/upload-badge-icon', { method: 'POST', token: alice.token, form: badgeFd });
  assert.equal(badgeUpload.status, 403, 'channel-scoped manage_badges cannot upload global badge icon');

  const roleIconFd = new FormData();
  roleIconFd.append('icon', new Blob([PNG], { type: 'image/png' }), 'r.png');
  const roleIconUpload = await api('/api/upload-role-icon', { method: 'POST', token: alice.token, form: roleIconFd });
  assert.equal(roleIconUpload.status, 403, 'channel-scoped manage_roles cannot upload global role icon');

  // ── 7. set-channel-role-gate blocks hidden-code channels and subs under private parents ──
  const { hiddenCodeCh, subUnderPriv } = withDb((db) => {
    const setRole = Number(db.prepare("INSERT INTO roles (name, level, scope, color) VALUES ('SettingsMgr', 35, 'server', '#999')").run().lastInsertRowid);
    db.prepare("INSERT INTO role_permissions (role_id, permission, allowed) VALUES (?, 'manage_channel_settings', 1)").run(setRole);
    db.prepare('INSERT INTO user_roles (user_id, role_id, channel_id) VALUES (?, ?, NULL)').run(alice.id, setRole);

    const hiddenId = Number(db.prepare("INSERT INTO channels (name, code, created_by, is_dm, is_private, code_visibility) VALUES ('hiddencode', '3333cccc', ?, 0, 0, 'private')").run(admin.id).lastInsertRowid);
    db.prepare('INSERT INTO channel_members (channel_id, user_id) VALUES (?, ?), (?, ?)').run(hiddenId, admin.id, hiddenId, alice.id);

    const privParentId = Number(db.prepare("INSERT INTO channels (name, code, created_by, is_dm, is_private) VALUES ('privparent', '4444dddd', ?, 0, 1)").run(admin.id).lastInsertRowid);
    const subId = Number(db.prepare("INSERT INTO channels (name, code, created_by, parent_channel_id, is_dm, is_private) VALUES ('pubsub', '5555eeee', ?, ?, 0, 0)").run(admin.id, privParentId).lastInsertRowid);
    db.prepare('INSERT INTO channel_members (channel_id, user_id) VALUES (?, ?), (?, ?)').run(subId, admin.id, subId, alice.id);
    return { hiddenCodeCh: '3333cccc', subUnderPriv: '5555eeee' };
  });
  const gateHidden = await h.ask(Alice, 'set-channel-role-gate', { code: hiddenCodeCh, mode: 'any', roles: [gateRoleId] });
  assert.match(String(gateHidden?.error || ''), /admin/i, 'non-admin cannot role-gate a hidden-code channel');
  const gateSub = await h.ask(Alice, 'set-channel-role-gate', { code: subUnderPriv, mode: 'any', roles: [gateRoleId] });
  assert.match(String(gateSub?.error || ''), /admin/i, 'non-admin cannot role-gate a sub-channel under a private parent');

  // ── 8. join-channel & set-channel-default-role respect role_gate & reachability ──
  const { gatedDefCh, bonusRoleId } = withDb((db) => {
    const bonus = Number(db.prepare("INSERT INTO roles (name, level, scope, color) VALUES ('BonusRole', 15, 'channel', '#888')").run().lastInsertRowid);
    const cid = Number(db.prepare("INSERT INTO channels (name, code, created_by, is_dm, is_private, role_gate, default_role_id) VALUES ('gateddef', '7777aaaa', ?, 0, 0, ?, ?)").run(admin.id, JSON.stringify({ mode: 'any', roles: [gateRoleId] }), bonus).lastInsertRowid);
    db.prepare('INSERT INTO channel_members (channel_id, user_id) VALUES (?, ?)').run(cid, admin.id);
    return { gatedDefCh: { id: cid, code: '7777aaaa' }, bonusRoleId: bonus };
  });
  Bob.emit('join-channel', { code: gatedDefCh.code });
  await wait(350);
  const bobGotBonus = withDb((db) => db.prepare('SELECT 1 FROM user_roles WHERE user_id = ? AND role_id = ?').get(bob.id, bonusRoleId));
  assert.equal(bobGotBonus, undefined, 'joining a gated channel without the gate role does not grant its default role');

  // Non-member roleMgr cannot clear default_role_id with roleId: null.
  const clearRefused = h.next(RoleMgr, 'error-msg', (m) => /not found/i.test(String(m)));
  RoleMgr.emit('set-channel-default-role', { code: gatedDefCh.code, roleId: null });
  assert.ok(await clearRefused, 'unreachable channel rejects clearing default_role_id');
  assert.equal(withDb((db) => db.prepare('SELECT default_role_id FROM channels WHERE id = ?').get(gatedDefCh.id).default_role_id), bonusRoleId);

  // Admin re-setting default_role_id does not backfill gated-out member bob.
  A.emit('set-channel-default-role', { code: gatedDefCh.code, roleId: bonusRoleId });
  await wait(300);
  assert.equal(withDb((db) => db.prepare('SELECT 1 FROM user_roles WHERE user_id = ? AND role_id = ?').get(bob.id, bonusRoleId)), undefined, 'default-role backfill skips gated-out members');

  // ── 9. must_change_password issues a scoped token rejected by HTTP & Socket ──
  withDb((db) => db.prepare('UPDATE users SET must_change_password = 1 WHERE id = ?').run(tempUser.id));
  const forcedLogin = await api('/api/auth/login', { method: 'POST', body: { username: 'tempuser', password: 'access12345', eulaVersion: '2.0', ageVerified: true } });
  assert.equal(forcedLogin.status, 200);
  assert.equal(forcedLogin.body.mustChangePassword, true);
  assert.ok(forcedLogin.body.token);

  const scopedOnHttp = await api('/api/auth/recovery-codes/status', { token: forcedLogin.body.token });
  assert.equal(scopedOnHttp.status, 401, 'forced-change token is rejected on regular HTTP endpoints');
  await assert.rejects(() => h.connect(forcedLogin.body.token, { reconnection: false }), /Invalid|expired|auth/i, 'forced-change token is rejected at socket handshake');

  const changed = await api('/api/auth/change-password-required', {
    method: 'POST',
    token: forcedLogin.body.token,
    body: { oldPassword: 'access12345', newPassword: 'newpassword123' },
  });
  assert.equal(changed.status, 200, JSON.stringify(changed.body));
  assert.ok(changed.body.token);
  const fullAfterChange = await api('/api/auth/recovery-codes/status', { token: changed.body.token });
  assert.equal(fullAfterChange.status, 200, 'new session token after password change works normally');

  // ── 10. Read receipts, readPositions, threadReadState, & invisible status ──
  const gatedMsgId = withDb((db) => {
    const mid = Number(db.prepare("INSERT INTO messages (channel_id, user_id, content) VALUES (?, ?, 'gated secret')").run(gatedDefCh.id, admin.id).lastInsertRowid);
    db.prepare("INSERT OR REPLACE INTO user_preferences (user_id, key, value) VALUES (?, 'channel_read_receipts', 'on')").run(bob.id);
    db.prepare('INSERT OR REPLACE INTO thread_reads (user_id, thread_id, last_read_reply_id) VALUES (?, ?, 5)').run(bob.id, mid);
    return mid;
  });
  Bob.emit('mark-read', { code: gatedDefCh.code, messageId: gatedMsgId });
  await wait(300);
  assert.equal(withDb((db) => db.prepare('SELECT 1 FROM read_positions WHERE user_id = ? AND channel_id = ?').get(bob.id, gatedDefCh.id)), undefined, 'gated-out user cannot mark-read gated channel');
  assert.equal(withDb((db) => db.prepare('SELECT 1 FROM read_marks WHERE user_id = ? AND channel_id = ?').get(bob.id, gatedDefCh.id)), undefined, 'gated-out user cannot log read_marks in gated channel');

  const threadState = await h.ask(Bob, 'get-thread-read-state', { parentIds: [gatedMsgId] });
  assert.equal(threadState.reads[gatedMsgId], undefined, 'get-thread-read-state omits gated-out channels');

  // Invisible user does not leak online presence via DM delivered receipts.
  const carolDmCode = withDb((db) => {
    const cid = Number(db.prepare("INSERT INTO channels (name, code, is_dm) VALUES ('DM', '7777bbbb', 1)").run().lastInsertRowid);
    db.prepare('INSERT INTO channel_members (channel_id, user_id) VALUES (?, ?), (?, ?)').run(cid, alice.id, cid, carol.id);
    db.prepare("INSERT OR REPLACE INTO user_preferences (user_id, key, value) VALUES (?, 'read_receipts', 'on'), (?, 'read_receipts', 'on')").run(alice.id, carol.id);
    db.prepare("UPDATE users SET status = 'invisible' WHERE id = ?").run(carol.id);
    db.prepare("INSERT INTO messages (channel_id, user_id, content) VALUES (?, ?, '{\"v\":2,\"iv\":\"aa\",\"ct\":\"bb\"}')").run(cid, alice.id);
    return '7777bbbb';
  });
  const Carol = await h.connect(carol.token);
  await wait(300);
  const invReceipt = await h.ask(Alice, 'get-dm-receipt', { code: carolDmCode });
  assert.equal(invReceipt.delivered, 0, 'invisible peer online state is not leaked as delivered');

  // ── 11. member_list_needs_permission & member_visibility='none' ──
  const openCh = withDb((db) => {
    const cid = Number(db.prepare("INSERT INTO channels (name, code, created_by, is_dm) VALUES ('openroom', '8888aaaa', ?, 0)").run(admin.id).lastInsertRowid);
    db.prepare('INSERT INTO channel_members (channel_id, user_id) VALUES (?, ?), (?, ?), (?, ?)').run(cid, admin.id, cid, bob.id, cid, alice.id);
    db.prepare("INSERT INTO messages (channel_id, user_id, content) VALUES (?, ?, 'alice msg')").run(cid, alice.id);
    const mid = Number(db.prepare('SELECT MAX(id) AS m FROM messages WHERE channel_id = ?').get(cid).m);
    db.prepare("INSERT OR REPLACE INTO user_preferences (user_id, key, value) VALUES (?, 'channel_read_receipts', 'on'), (?, 'channel_read_receipts', 'on')").run(alice.id, bob.id);
    db.prepare('INSERT INTO read_marks (user_id, channel_id, upto_id) VALUES (?, ?, ?)').run(bob.id, cid, mid);
    // Strip view_channel_members from Bob's roles & enable member_list_needs_permission.
    db.prepare("DELETE FROM role_permissions WHERE permission = 'view_channel_members'").run();
    return { id: cid, code: '8888aaaa', mid };
  });
  A.emit('update-server-setting', { key: 'member_list_needs_permission', value: 'true' });
  await wait(300);

  const hiddenProfile = await h.ask(Bob, 'get-user-profile', { userId: carol.id });
  assert.equal(hiddenProfile.error, 'Member not found', 'get-user-profile enforces memberView.canSeeMember');

  const grpBlocked = h.next(Bob, 'error-msg', (m) => /not found/i.test(String(m)));
  Bob.emit('start-group-dm', { userIds: [alice.id, carol.id], name: 'Probe' });
  assert.ok(await grpBlocked, 'start-group-dm rejects hidden members without leaking key status');

  const invBlocked = h.next(Bob, 'error-msg', (m) => /not found/i.test(String(m)));
  Bob.emit('invite-to-channel', { channelId: openCh.id, targetUserId: carol.id });
  assert.ok(await invBlocked, 'invite-to-channel rejects hidden members');

  const memChBlocked = await h.ask(Bob, 'get-member-channels', { userId: carol.id });
  assert.equal(memChBlocked.error, 'User not found', 'get-member-channels rejects hidden members');

  const hiddenReaders = await h.ask(Alice, 'get-message-readers', { messageId: openCh.mid });
  assert.deepEqual(hiddenReaders.readers, [], 'get-message-readers hides readers without view_channel_members');

  A.emit('update-server-setting', { key: 'member_list_needs_permission', value: 'false' });
  A.emit('update-server-setting', { key: 'member_visibility', value: 'none' });
  await wait(300);

  const noneReaders = await h.ask(Alice, 'get-message-readers', { messageId: openCh.mid });
  assert.deepEqual(noneReaders.readers, [], 'get-message-readers hides readers when member_visibility is none');

  const noneMembers = await h.ask(Bob, 'get-all-members', { channelCode: openCh.code });
  assert.equal(noneMembers.error, 'Permission denied', 'get-all-members denied for non-staff when member_visibility is none');

  const sharedNoneProfile = await h.ask(Bob, 'get-user-profile', { userId: alice.id });
  assert.equal(sharedNoneProfile.online, false, 'get-user-profile suppresses online status under member_visibility=none');
  const unsharedNoneProfile = await h.ask(Bob, 'get-user-profile', { userId: roleMgr.id });
  assert.equal(unsharedNoneProfile.error, 'Member not found', 'get-user-profile blocks unshared users under member_visibility=none');

  A.emit('update-server-setting', { key: 'member_visibility', value: 'online' });
  await wait(250);

  // ── 12. roleViews.js IDORs ──
  const dmRoleView = await h.ask(RoleMgr, 'get-channel-member-roles', { code: carolDmCode });
  assert.equal(dmRoleView.error, 'Channel not found', 'get-channel-member-roles rejects DM codes');
  const secretRoleView = await h.ask(RoleMgr, 'get-channel-member-roles', { code: secretCh.code });
  assert.equal(secretRoleView.error, 'Channel not found', 'get-channel-member-roles rejects unreachable private channels');

  const rcaMgr = await h.ask(RoleMgr, 'get-role-channel-access', { roleId: gateRoleId });
  assert.equal(rcaMgr.success, true);
  assert.ok(!rcaMgr.channels.some(c => c.id === secretCh.id), 'non-admin role manager cannot see unreachable private channel names');

  const unlinkedGroupId = withDb((db) => {
    const gid = Number(db.prepare("INSERT INTO roles (name, level, scope, color, link_channel_access) VALUES ('UnlinkedGrp', 0, 'server', '#777', 0)").run().lastInsertRowid);
    db.prepare('INSERT INTO role_channel_access (role_id, channel_id, grant_on_promote, revoke_on_demote) VALUES (?, ?, 1, 0)').run(gid, secretCh.id);
    return gid;
  });
  const rcaMember = await h.ask(Bob, 'get-role-channel-access', { roleIds: [unlinkedGroupId] });
  assert.equal(rcaMember.success, true);
  assert.equal(rcaMember.channels.length, 0, 'unlinked level-0 group does not disclose private channels');

  withDb((db) => {
    db.prepare('INSERT OR IGNORE INTO channel_members (channel_id, user_id) VALUES (?, ?)').run(openCh.id, roleMgr.id);
    db.prepare('INSERT OR IGNORE INTO channel_members (channel_id, user_id) VALUES (?, ?)').run(gatedDefCh.id, roleMgr.id);
    db.prepare('INSERT OR IGNORE INTO user_roles (user_id, role_id, channel_id) VALUES (?, ?, ?)').run(bob.id, bonusRoleId, secretCh.id);
  });
  const rad = await h.ask(RoleMgr, 'get-role-assignment-data', {});
  assert.ok(Array.isArray(rad.channels));
  assert.ok(!rad.channels.some(c => c.id === gatedDefCh.id), 'get-role-assignment-data omits gated-out channels');
  const bobEntry = rad.users.find(u => u.id === bob.id);
  assert.ok(bobEntry);
  assert.ok(!bobEntry.currentRoles.some(r => r.channel_id === secretCh.id), 'get-role-assignment-data omits target roles in unreachable channels');

  // ── 13. transfer-admin requires TOTP for local admin with 2FA & rate-limits password checks ──
  const totpSecret = new OTPAuth.Secret({ size: 20 });
  withDb((db) => db.prepare('UPDATE users SET totp_secret = ?, totp_enabled = 1 WHERE id = ?').run(totpSecret.base32, admin.id));
  const missingTotp = await h.ask(A, 'transfer-admin', { userId: alice.id, password: 'access12345' });
  assert.equal(missingTotp.code, 'totp_required', 'local admin with 2FA enabled must supply TOTP on transfer-admin');
  const badTotp = await h.ask(A, 'transfer-admin', { userId: alice.id, password: 'access12345', totpCode: '000000' });
  assert.match(String(badTotp.error || ''), /Incorrect code/i);
  withDb((db) => db.prepare('UPDATE users SET totp_secret = NULL, totp_enabled = 0 WHERE id = ?').run(admin.id));

  // Password failure rate limiting on self-delete-account (PW_MAX_FAILS_PER_IP = 10 -> 11th blocked).
  let blockedDel = null;
  for (let i = 0; i < 12; i++) {
    const r = await h.ask(Carol, 'self-delete-account', { password: 'wrong-password' });
    if (/Too many/i.test(String(r?.error || ''))) { blockedDel = r; break; }
  }
  assert.ok(blockedDel, 'self-delete-account rate-limits repeated failed passwords');
  withDb((db) => db.prepare("INSERT OR REPLACE INTO server_settings (key, value) VALUES ('allow_self_purge', 'true')").run());
  const blockedPurge = await h.ask(Carol, 'self-purge-messages', { password: 'wrong-password' });
  assert.match(String(blockedPurge?.error || ''), /Too many/i, 'self-purge-messages honors the same per-account password lockout');

  // ── 14. create-temp-channel & create-channel (addAllMembers) exclude banned & non-whitelisted guests ──
  withDb((db) => db.prepare('UPDATE users SET is_guest = 1 WHERE id = ?').run(guest.id));
  const Guest = await h.connect(guest.token);
  let guestSawAddAll = false;
  let guestSawTemp = false;
  Guest.on('channel-created', () => { guestSawAddAll = true; });
  Guest.on('temp-channel-created', () => { guestSawTemp = true; });

  A.emit('create-channel', { name: 'everyonech', addAllMembers: true });
  A.emit('create-temp-channel', { name: 'tempvoice' });
  await wait(500);

  assert.equal(guestSawAddAll, false, 'guest socket does not receive addAllMembers channel-created');
  assert.equal(guestSawTemp, false, 'guest socket does not receive temp-channel-created');
  withDb((db) => {
    const evCh = db.prepare("SELECT id FROM channels WHERE name = 'everyonech'").get();
    const tmpCh = db.prepare("SELECT id FROM channels WHERE name = 'tempvoice'").get();
    assert.ok(evCh && tmpCh);
    for (const cid of [evCh.id, tmpCh.id]) {
      assert.equal(db.prepare('SELECT 1 FROM channel_members WHERE channel_id = ? AND user_id = ?').get(cid, guest.id), undefined, 'guest not inserted into channel_members');
      assert.equal(db.prepare('SELECT 1 FROM channel_members WHERE channel_id = ? AND user_id = ?').get(cid, dave.id), undefined, 'banned user not inserted into channel_members');
    }
  });

  // ── 15 & 16. edit-bot-parts, badges botAccount block, edit-message pingSafe, highlights, channel deletion, groupHistoryFloor ──
  const botCreated = await h.ask(A, 'create-bot', { name: 'secbot' });
  assert.ok(botCreated && botCreated.token, JSON.stringify(botCreated));
  const botId = botCreated.bot.id;
  withDb((db) => {
    db.prepare('INSERT OR IGNORE INTO channel_members (channel_id, user_id) VALUES (?, ?)').run(openCh.id, botId);
    const bRole = Number(db.prepare("INSERT INTO roles (name, level, scope, color) VALUES ('BotBadge', 25, 'server', '#555')").run().lastInsertRowid);
    db.prepare("INSERT INTO role_permissions (role_id, permission, allowed) VALUES (?, 'manage_badges', 1)").run(bRole);
    db.prepare('INSERT INTO user_roles (user_id, role_id, channel_id) VALUES (?, ?, NULL)').run(botId, bRole);
  });
  const Bot = await h.connect(botCreated.token);
  Alice.emit('join-channel', { code: openCh.code });
  Bob.emit('join-channel', { code: openCh.code });
  Bot.emit('join-channel', { code: openCh.code });
  await wait(300);

  // Bot cannot manage badges via socket or upload badge icon via HTTP even with manage_badges.
  const botBadges = await h.ask(Bot, 'get-badges', {});
  assert.match(String(botBadges?.error || ''), /permission/i, 'botAccount cannot call badge management socket handlers');
  const botBadgeFd = new FormData();
  botBadgeFd.append('icon', new Blob([PNG], { type: 'image/png' }), 'bb.png');
  const botBadgeUpload = await api('/api/upload-badge-icon', { method: 'POST', token: botCreated.token, form: botBadgeFd });
  assert.equal(botBadgeUpload.status, 403, 'botAccount cannot upload badge icon via HTTP');

  // Bot posts a component message, then is removed from channel -> edit-bot-parts refused.
  const botPosted = h.next(Alice, 'new-message', (d) => d.channelCode === openCh.code && d.message.user_id === botId);
  Bot.emit('send-message', { code: openCh.code, content: 'hi', components: [{ type: 1, components: [{ type: 2, label: 'Ok', custom_id: 'ok1' }] }] });
  const botMsg = (await botPosted).message;
  withDb((db) => db.prepare('DELETE FROM channel_members WHERE channel_id = ? AND user_id = ?').run(openCh.id, botId));
  const botEditRemoved = await h.ask(Bot, 'edit-bot-parts', { messageId: botMsg.id, embeds: [{ title: 'Sneaky' }] });
  assert.match(String(botEditRemoved?.error || ''), /Not a member/i, 'removed bot cannot edit-bot-parts');

  // Re-add bot and mute it -> edit-bot-parts refused.
  withDb((db) => {
    db.prepare('INSERT INTO channel_members (channel_id, user_id) VALUES (?, ?)').run(openCh.id, botId);
    db.prepare("INSERT INTO mutes (user_id, muted_by, reason, expires_at) VALUES (?, ?, 'test', datetime('now', '+10 minutes'))").run(botId, admin.id);
  });
  const botEditMuted = await h.ask(Bot, 'edit-bot-parts', { messageId: botMsg.id, embeds: [{ title: 'Muted' }] });
  assert.match(String(botEditMuted?.error || ''), /muted/i, 'muted bot cannot edit-bot-parts');

  // edit-message strips @everyone when sender lacks mention_everyone.
  withDb((db) => db.prepare("DELETE FROM role_permissions WHERE permission = 'mention_everyone'").run());
  const bobSent = h.next(Bob, 'new-message', (d) => d.channelCode === openCh.code && d.message.user_id === bob.id);
  Bob.emit('send-message', { code: openCh.code, content: 'plain text' });
  const bobMsg = (await bobSent).message;
  const bobEdited = h.next(Bob, 'message-edited', (d) => d.messageId === bobMsg.id);
  Bob.emit('edit-message', { channelCode: openCh.code, messageId: bobMsg.id, content: 'hey @everyone and @here' });
  const editedPayload = await bobEdited;
  assert.ok(editedPayload.content.includes('@\u200Beveryone'), 'edit-message neuters @everyone without mention_everyone');
  assert.ok(editedPayload.content.includes('@\u200Bhere'), 'edit-message neuters @here without mention_everyone');

  // set-message-highlight rejects unreachable channel for non-admin with delete_message.
  const secMsgId = withDb((db) => {
    const mid = Number(db.prepare("INSERT INTO messages (channel_id, user_id, content) VALUES (?, ?, 'official')").run(secretCh.id, admin.id).lastInsertRowid);
    db.prepare('INSERT INTO message_highlights (message_id, role_id, user_id) VALUES (?, NULL, ?)').run(mid, admin.id);
    const delRole = Number(db.prepare("INSERT INTO roles (name, level, scope, color) VALUES ('DelMod', 45, 'server', '#444')").run().lastInsertRowid);
    db.prepare("INSERT INTO role_permissions (role_id, permission, allowed) VALUES (?, 'delete_message', 1)").run(delRole);
    db.prepare('INSERT INTO user_roles (user_id, role_id, channel_id) VALUES (?, ?, NULL)').run(modA.id, delRole);
    return mid;
  });
  ModA.emit('set-message-highlight', { messageId: secMsgId, on: false });
  await wait(250);
  assert.ok(withDb((db) => db.prepare('SELECT 1 FROM message_highlights WHERE message_id = ?').get(secMsgId)), 'unreachable message highlight cannot be removed by non-admin');

  // delete-channel refuses non-admin if parent contains an unreachable private sub-channel.
  const { delParentCode, delSubId } = withDb((db) => {
    const pId = Number(db.prepare("INSERT INTO channels (name, code, created_by, is_dm, is_private) VALUES ('delparent', '9999aaaa', ?, 0, 0)").run(alice.id).lastInsertRowid);
    const sId = Number(db.prepare("INSERT INTO channels (name, code, created_by, parent_channel_id, is_dm, is_private) VALUES ('privchild', '9999bbbb', ?, ?, 0, 1)").run(admin.id, pId).lastInsertRowid);
    db.prepare('INSERT INTO channel_members (channel_id, user_id) VALUES (?, ?), (?, ?)').run(pId, admin.id, pId, alice.id);
    db.prepare('INSERT INTO channel_members (channel_id, user_id) VALUES (?, ?)').run(sId, admin.id);
    const dRole = Number(db.prepare("INSERT INTO roles (name, level, scope, color) VALUES ('ChDeleter', 30, 'channel', '#333')").run().lastInsertRowid);
    db.prepare("INSERT INTO role_permissions (role_id, permission, allowed) VALUES (?, 'delete_channel', 1)").run(dRole);
    db.prepare('INSERT INTO user_roles (user_id, role_id, channel_id) VALUES (?, ?, ?)').run(alice.id, dRole, pId);
    return { delParentCode: '9999aaaa', delSubId: sId };
  });
  const delParentRefused = h.next(Alice, 'error-msg', (m) => /sub-channel you cannot access/i.test(String(m)));
  Alice.emit('delete-channel', { code: delParentCode });
  assert.ok(await delParentRefused, 'delete-channel refuses when parent holds an unreachable sub-channel');
  assert.ok(withDb((db) => db.prepare('SELECT id FROM channels WHERE id = ?').get(delSubId)), 'unreachable private sub-channel survives');

  // groupHistoryFloor enforced on reactions in group DM.
  const preJoinMsgId = withDb((db) => {
    const gid = Number(db.prepare("INSERT INTO channels (name, code, is_dm, is_group) VALUES ('HistGrp', '9999cccc', 1, 1)").run().lastInsertRowid);
    db.prepare("INSERT INTO channel_members (channel_id, user_id, joined_at) VALUES (?, ?, '2025-01-01 00:00:00')").run(gid, alice.id);
    const mid = Number(db.prepare("INSERT INTO messages (channel_id, user_id, content, created_at) VALUES (?, ?, '{\"v\":3,\"epoch\":1,\"iv\":\"a\",\"ct\":\"b\"}', '2025-01-02 00:00:00')").run(gid, alice.id).lastInsertRowid);
    db.prepare("INSERT INTO channel_members (channel_id, user_id, joined_at) VALUES (?, ?, '2025-02-01 00:00:00')").run(gid, bob.id);
    return mid;
  });
  Bob.emit('add-reaction', { messageId: preJoinMsgId, emoji: '👍' });
  await wait(250);
  assert.equal(withDb((db) => db.prepare('SELECT 1 FROM reactions WHERE message_id = ? AND user_id = ?').get(preJoinMsgId, bob.id)), undefined, 'late group DM joiner cannot react to pre-join messages');
});
