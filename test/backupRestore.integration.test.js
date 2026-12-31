'use strict';

// Backups and restores on the real server with SQLite and PostgreSQL: who may
// make one, what is in it and what is left out, putting a server back as it
// was, and backups that are refused and leave the server alone.
//
//   node --test test/backupRestore.integration.test.js

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { setTimeout: wait } = require('node:timers/promises');
const AdmZip = require('adm-zip');
const bcrypt = require('bcryptjs');
const { onBothServers, emit } = require('./bothServers');

const PASSWORD = 'correct horse';
const HASH = bcrypt.hashSync(PASSWORD, 4);

async function setup(server) {
  const { base, db, data, account } = server;
  const boss = await account('boss', { isAdmin: true });
  await db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(HASH, boss.id);
  async function ticket(person, body) {
    const res = await fetch(base + '/api/admin/download-ticket', {
      method: 'POST', headers: { 'content-type': 'application/json', ...(person ? { authorization: 'Bearer ' + person.token } : {}) }, body: JSON.stringify(body),
    });
    return { status: res.status, ...(await res.json()) };
  }
  const download = given => fetch(`${base}/api/admin/backup?ticket=${given}`);
  async function backup(include) {
    const given = await ticket(boss, { password: PASSWORD, include });
    assert.equal(given.status, 200, JSON.stringify(given));
    const res = await download(given.ticket);
    assert.equal(res.status, 200);
    return new AdmZip(Buffer.from(await res.arrayBuffer()));
  }
  async function restore(zip, { person = boss, password = PASSWORD } = {}) {
    const body = new FormData();
    body.append('backup', new Blob([Buffer.isBuffer(zip) ? zip : zip.toBuffer()], { type: 'application/zip' }), 'backup.zip');
    const res = await fetch(base + '/api/admin/restore', { method: 'POST', body, headers: { ...(person ? { authorization: 'Bearer ' + person.token } : {}), 'x-haven-password': encodeURIComponent(password) } });
    return { status: res.status, ...(await res.json()) };
  }
  const uploads = path.join(data, 'uploads');
  function put(name, text) { fs.writeFileSync(path.join(uploads, name), text); }
  const names = zip => zip.getEntries().map(entry => entry.entryName);
  return { ...server, boss, ticket, download, backup, restore, uploads, put, names };
}
// Everything in the database part of a backup, as text.
function databaseText(zip) {
  return Buffer.concat(zip.getEntries().filter(e => e.entryName === 'haven.db' || e.entryName.startsWith('postgres/')).map(e => e.getData())).toString('latin1');
}
// Text a line-by-line format could trip over.
const ODD_NAME = 'Änn "😀" \\ \t tab \r\u2028\u2029 end';
const count = async (db, sql, ...args) => (await db.prepare(`SELECT COUNT(*) AS n FROM ${sql}`).get(...args)).n;

onBothServers('who may make and restore a backup', async (t, server) => {
  const { db, base, account, boss, ticket, download, backup, restore } = await setup(server);
  const ann = await account('ann');
  const zip = await backup('messages');
  for (const [person, status] of [[null, 401], [ann, 403]]) {
    assert.equal((await ticket(person, { password: PASSWORD })).status, status);
    assert.equal((await restore(zip, { person })).status, status);
  }
  assert.deepEqual(await ticket(boss, {}), { status: 401, error: 'Enter your password' });
  assert.deepEqual(await ticket(boss, { password: 'wrong' }), { status: 401, error: 'Incorrect password' });
  assert.equal((await restore(zip, { password: 'wrong' })).status, 401);
  assert.equal((await ticket(await account('sso', { isAdmin: true }), { password: 'x' })).status, 401, 'an admin without a password');

  // A download link works once, and only while its maker is an admin.
  const { ticket: once } = await ticket(boss, { password: PASSWORD, include: 'settings' });
  assert.equal((await download(once)).status, 200);
  assert.equal((await download(once)).status, 401);
  assert.equal((await download('0'.repeat(64))).status, 401);
  assert.equal((await fetch(base + '/api/admin/backup')).status, 401);
  const { ticket: late } = await ticket(boss, { password: PASSWORD });
  await db.prepare('UPDATE users SET is_admin = 0 WHERE id = ?').run(boss.id);
  assert.equal((await download(late)).status, 403);
  await db.prepare('UPDATE users SET is_admin = 1 WHERE id = ?').run(boss.id);
  const { ticket: banned } = await ticket(boss, { password: PASSWORD });
  await db.prepare('INSERT INTO bans (user_id, banned_by) VALUES (?, ?)').run(boss.id, boss.id);
  assert.notEqual((await download(banned)).status, 200);
  const audit = await db.prepare("SELECT actor_username, details FROM audit_log WHERE action = 'backup_create' ORDER BY id").all();
  assert.deepEqual([audit[0].actor_username, JSON.parse(audit[0].details)], ['boss', { include: 'messages' }]);
});

onBothServers('a full backup puts the server back as it was', async (t, server) => {
  const { db, kind, data, boss, account, channelWith, connect, backup, restore, uploads, put, names, restarted, reopen } = await setup(server);
  const [ann, ben] = [await account('ann'), await account('ben')];
  await db.prepare("UPDATE users SET totp_secret = 'JBSWY3DPEHPK3PXP', totp_enabled = 1, temp_password_hash = 'TEMPHASH', must_change_password = 1, display_name = ? WHERE id = ?").run(ODD_NAME, ann.id);
  await db.prepare("INSERT INTO totp_backup_codes (user_id, code_hash) VALUES (?, 'CODEHASH')").run(ann.id);
  const { channel, clients: [a, b] } = await channelWith([ann, ben], 'general', 'dddd0001', { topic: 'line one\nline two' });
  const { channel: dm } = await channelWith([ann, ben], 'dm', 'dddd0002', { is_dm: 1 });
  const first = (await emit(a, 'send-message', 'new-message', { code: channel.code, content: 'before the backup' })).message;
  const reply = (await emit(a, 'send-message', 'new-message', { code: channel.code, content: 'an answer', replyTo: first.id })).message;
  await a.timeout(10000).emitWithAck('send-thread-message', { parentId: first.id, content: 'in the thread' });
  await db.prepare('INSERT INTO messages (channel_id, user_id, content) VALUES (?, ?, ?)').run(dm.id, ann.id, 'DMSECRET');
  await db.prepare("INSERT INTO reactions (message_id, user_id, emoji) VALUES (?, ?, '👍')").run(first.id, ben.id);
  await db.prepare('INSERT INTO pinned_messages (message_id, channel_id, pinned_by) VALUES (?, ?, ?)').run(first.id, channel.id, ann.id);
  await db.prepare('UPDATE messages SET is_archived = 1 WHERE id = ?').run(reply.id);
  put('kept.txt', 'kept');
  fs.mkdirSync(path.join(uploads, 'deleted-attachments'), { recursive: true });
  put('deleted-attachments/gone.txt', 'gone');
  const everything = () => db.prepare('SELECT id, channel_id, user_id, content, thread_id, reply_to, is_archived, created_at FROM messages ORDER BY id').all();
  const before = await everything();

  const zip = await backup('channels,users,settings,messages,dms,files');
  const manifest = JSON.parse(zip.readAsText('manifest.json'));
  assert.deepEqual([manifest.app, manifest.mode], ['haven', 'full']);
  assert.ok(names(zip).includes('uploads/kept.txt') && !names(zip).some(name => name.includes('gone.txt')));
  const text = databaseText(zip);
  for (const secret of ['JBSWY3DPEHPK3PXP', 'TEMPHASH', 'CODEHASH']) assert.ok(!text.includes(secret), secret);
  assert.ok(text.includes('DMSECRET') && text.includes(HASH));
  const structure = JSON.parse(zip.readAsText('structure.json'));
  assert.ok(structure.users.length >= 3 && !('password_hash' in structure.users[0]) && !JSON.stringify(structure).includes('JBSWY3DPEHPK3PXP'));

  // Things go on after the backup, and are undone by restoring it.
  await emit(a, 'send-message', 'new-message', { code: channel.code, content: 'after the backup' });
  await db.prepare("UPDATE channels SET name = 'renamed' WHERE id = ?").run(channel.id);
  await account('late');
  put('late.txt', 'late');
  fs.rmSync(path.join(uploads, 'kept.txt'));
  // As if restored on another server, which never had as many accounts.
  if (kind === 'postgres') await db.prepare("SELECT setval(pg_get_serial_sequence('users', 'id'), 1)").get();
  // Someone keeps writing until the server stops. None of it may end up in
  // the restored database.
  const chatter = setInterval(() => a.emit('send-message', { code: channel.code, content: 'during the restore' }), 20);
  a.on('disconnect', () => clearInterval(chatter));
  t.after(() => clearInterval(chatter));
  // A write that has to wait for the restore fails. It does not go through
  // afterwards.
  let waited;
  const waiting = kind === 'postgres' && (async () => {
    const write = db.prepare("INSERT INTO server_settings (key, value) VALUES ('waited', '1') ON CONFLICT(key) DO UPDATE SET value = '1'");
    try { for (;;) await write.run(); } catch (err) { waited = err.code; }
  })();
  const done = await restore(zip);
  assert.deepEqual([done.status, done.ok], [200, true], JSON.stringify(done));
  for (let i = 0; i < 3; i++) b.emit('send-message', { code: channel.code, content: 'after the restore' });
  if (waiting) {
    await Promise.race([waiting, wait(1000)]);
    assert.equal(waited, '57014', 'the waiting write was ended');
  }
  await restarted();

  const now = reopen();
  const read = (sql, ...args) => now.prepare(sql).all(...args);
  assert.deepEqual(await read('SELECT id, channel_id, user_id, content, thread_id, reply_to, is_archived, created_at FROM messages ORDER BY id'), before);
  assert.deepEqual(await read('SELECT name, topic FROM channels WHERE id = ?', channel.id), [{ name: 'general', topic: 'line one\nline two' }]);
  assert.equal(await count(now, "users WHERE username = 'late'"), 0);
  assert.deepEqual(await read('SELECT display_name, totp_secret, totp_enabled, temp_password_hash, must_change_password FROM users WHERE id = ?', ann.id),
    [{ display_name: ODD_NAME, totp_secret: null, totp_enabled: 0, temp_password_hash: null, must_change_password: 0 }]);
  assert.equal(await count(now, 'totp_backup_codes'), 0);
  assert.equal(await count(now, "server_settings WHERE key = 'waited'"), 0);
  assert.deepEqual([await count(now, 'reactions'), await count(now, 'pinned_messages')], [1, 1]);
  assert.equal(fs.readFileSync(path.join(uploads, 'kept.txt'), 'utf8'), 'kept');
  assert.ok(!fs.existsSync(path.join(uploads, 'late.txt')));
  assert.ok(fs.existsSync(path.join(data, 'uploads.pre-restore', 'late.txt')), 'the files from before are kept for one round');
  const safety = path.join(data, kind === 'sqlite' ? 'haven.db.pre-restore' : 'haven-postgres.pre-restore.zip');
  assert.ok(fs.existsSync(safety), 'and so is the database');
  if (kind === 'postgres') {
    assert.equal(fs.statSync(safety).mode & 0o077, 0, 'only the server can read it');
    const old = databaseText(new AdmZip(safety));
    assert.ok(old.includes('after the backup') && old.includes('JBSWY3DPEHPK3PXP'));
  }
  const [audit] = await read("SELECT actor_username, details FROM audit_log WHERE action = 'backup_restore'");
  assert.deepEqual([audit.actor_username, JSON.parse(audit.details)], ['boss', { backupMadeAt: manifest.exportedAt }]);
  assert.equal(await count(now, "server_settings WHERE key = 'media_restore_pending'"), 0);
  // The index is built once the server is up.
  for (let i = 0; i < 50 && !await count(now, "server_settings WHERE key = 'media_index_built'"); i++) await wait(100);
  assert.equal(await count(now, "media_objects WHERE rel_path = 'kept.txt' AND state = 'live'"), 1, 'the media index lists the restored files');
  assert.equal(await count(now, "media_objects WHERE rel_path = 'late.txt' AND state = 'live'"), 0);

  // The server carries on from there: new ids, old logins, protected messages.
  assert.ok((await account('newcomer')).id > ben.id);
  const socket = await connect(ann.token);
  await emit(socket, 'enter-channel', 'online-users', { code: channel.code });
  const next = (await emit(socket, 'send-message', 'new-message', { code: channel.code, content: 'carrying on' })).message;
  assert.ok(next.id > before.at(-1).id);
  const history = (await emit(socket, 'get-messages', 'message-history', { code: channel.code })).messages;
  assert.deepEqual(history.map(m => m.content), ['before the backup', 'an answer', 'carrying on']);
  await assert.rejects(async () => now.prepare('DELETE FROM messages WHERE id = ?').run(reply.id));
  await assert.rejects(async () => now.prepare('INSERT INTO messages (channel_id, user_id, content) VALUES (999999, ?, ?)').run(ann.id, 'x'), 'foreign keys are back');
});

onBothServers('a backup without direct messages', async (t, server) => {
  const { db, account, channelWith, backup, restore, restarted, reopen, names } = await setup(server);
  const [ann, ben] = [await account('ann'), await account('ben')];
  const { channel } = await channelWith([ann, ben], 'general', 'dddd0003');
  const { channel: dm } = await channelWith([ann, ben], 'dm', 'dddd0004', { is_dm: 1 });
  const { id: secret } = await db.prepare("INSERT INTO messages (channel_id, user_id, content) VALUES (?, ?, 'DMSECRET') RETURNING id").get(dm.id, ann.id);
  await db.prepare("INSERT INTO messages (channel_id, user_id, content, thread_id) VALUES (?, ?, 'DMTHREAD', ?)").run(dm.id, ben.id, secret);
  await db.prepare("INSERT INTO messages (channel_id, user_id, content, thread_id) VALUES (?, ?, 'DMSTRAY', ?)").run(channel.id, ben.id, secret);
  await db.prepare("INSERT INTO messages (channel_id, user_id, content, is_archived) VALUES (?, ?, 'DMKEPT', 1)").run(dm.id, ben.id);
  await db.prepare("INSERT INTO reactions (message_id, user_id, emoji) VALUES (?, ?, 'DMSMILE')").run(secret, ben.id);
  await db.prepare("INSERT INTO messages (channel_id, user_id, content, reply_to) VALUES (?, ?, 'in the open', ?)").run(channel.id, ann.id, secret);
  await db.prepare("INSERT INTO dm_group_keys (channel_id, epoch, recipient_id, wrapped_key, wrapped_by) VALUES (?, 1, ?, 'DMKEY', ?)").run(dm.id, ann.id, ben.id);
  const zip = await backup('channels,users,settings,messages');
  assert.ok(!names(zip).some(name => name.startsWith('uploads/')));
  const text = databaseText(zip);
  for (const secret of ['DMSECRET', 'DMTHREAD', 'DMSTRAY', 'DMKEPT', 'DMSMILE', 'DMKEY', 'dddd0004']) assert.ok(!text.includes(secret), secret);
  assert.ok(!zip.readAsText('structure.json').includes('dddd0004'));
  assert.equal((await restore(zip)).status, 200);
  await restarted();
  const now = reopen();
  assert.deepEqual(await now.prepare('SELECT content, reply_to FROM messages').all(), [{ content: 'in the open', reply_to: null }]);
  assert.deepEqual([await count(now, 'channels WHERE is_dm = 1'), await count(now, 'channel_members WHERE channel_id = ?', dm.id), await count(now, 'reactions')], [0, 0, 0]);
});

onBothServers('backups that cannot be restored change nothing', async (t, server) => {
  const { db, kind, account, channelWith, base, uploads, put, backup, restore, names } = await setup(server);
  const ann = await account('ann');
  const { channel, clients: [a] } = await channelWith([ann], 'general', 'dddd0005');
  await db.prepare("INSERT INTO server_settings (key, value) VALUES ('vanity_code', 'VANITY') ON CONFLICT(key) DO UPDATE SET value = excluded.value").run();
  put('here.txt', 'here');
  const partial = await backup('channels,users,settings');
  assert.deepEqual(names(partial).sort(), ['manifest.json', 'structure.json']);
  const structure = JSON.parse(partial.readAsText('structure.json'));
  assert.ok(structure.channels.some(c => c.code === channel.code));
  assert.ok(!JSON.stringify(structure).includes('VANITY'));

  const refused = async (zip, pattern) => {
    const { status, error } = await restore(zip);
    assert.equal(status, 400, error);
    assert.match(error, pattern);
  };
  const made = files => { const zip = new AdmZip(); for (const [name, text] of Object.entries(files)) zip.addFile(name, Buffer.from(text)); return zip; };
  await refused(Buffer.from('not a zip'), /not a readable zip/);
  await refused(partial, /has no database in it/);
  await refused(made({ 'x.txt': 'x' }), /missing manifest/);
  await refused(made({ 'manifest.json': '{"app":"other"}' }), /Not a Haven backup/);
  if (kind === 'sqlite') await refused(made({ 'manifest.json': '{"app":"haven","database":"postgres"}', 'postgres/users.jsonl': '{}' }), /made on a server that uses PostgreSQL/);
  else await refused(made({ 'manifest.json': '{"app":"haven"}', 'haven.db': 'x' }), /made on a server that uses SQLite/);

  // Still the same server, still running.
  assert.equal((await fetch(base + '/api/health')).status, 200);
  assert.equal((await emit(a, 'send-message', 'new-message', { code: channel.code, content: 'still here' })).message.content, 'still here');
  assert.ok(fs.existsSync(path.join(uploads, 'here.txt')));
});

onBothServers('a restore that fails while loading leaves the database alone', async (t, server) => {
  if (server.kind !== 'postgres') return t.skip('SQLite swaps the whole file');
  const { db, data, base, account, channelWith, uploads, put, backup, restore, restarted } = await setup(server);
  const ann = await account('ann');
  const { channel, clients: [a] } = await channelWith([ann], 'general', 'dddd0006');
  await db.prepare("INSERT INTO messages (channel_id, user_id, content) VALUES (?, ?, 'one')").run(channel.id, ann.id);
  put('here.txt', 'here');
  const zip = await backup('channels,users,settings,messages,files');
  const edit = (name, change) => { const copy = new AdmZip(zip.toBuffer()); copy.updateFile(name, Buffer.from(change(copy.readAsText(name)))); return copy; };
  await db.prepare("INSERT INTO messages (channel_id, user_id, content) VALUES (?, ?, 'two')").run(channel.id, ann.id);
  const contents = async () => (await db.prepare('SELECT content FROM messages ORDER BY id').all()).map(row => row.content);
  const orphan = edit('postgres/messages.jsonl', text => text.replace(/"channel_id":\s*\d+/, '"channel_id":999999'));
  const garbled = edit('postgres/messages.jsonl', text => text + '{oops\n');
  for (const broken of [orphan, garbled]) {
    const failed = await restore(broken);
    assert.ok(failed.status >= 400, JSON.stringify(failed));
    assert.deepEqual(await contents(), ['one', 'two']);
  }
  // One with a table missing, or from a newer version, is turned away.
  const holed = new AdmZip(zip.toBuffer());
  holed.deleteFile('postgres/messages.jsonl');
  const newer = edit('postgres/tables.json', text => JSON.stringify({ ...JSON.parse(text), schema: 999 }));
  for (const [refused, why] of [[holed, /incomplete/], [newer, /newer version/]]) {
    const { status, error } = await restore(refused);
    assert.equal(status, 400, error);
    assert.match(error, why);
    assert.deepEqual(await contents(), ['one', 'two']);
  }
  assert.ok(fs.existsSync(path.join(uploads, 'here.txt')));
  assert.ok(!fs.existsSync(path.join(data, 'uploads.restore')));
  assert.equal((await fetch(base + '/api/health')).status, 200);
  assert.equal((await emit(a, 'send-message', 'new-message', { code: channel.code, content: 'three' })).message.content, 'three');

  // Tables and columns this version does not know are left out, never run as SQL.
  const odd = edit('postgres/channels.jsonl', text => text.replace(/^\{/gm, '{"not_a_column":1,'));
  odd.addFile('postgres/users; DROP TABLE users.jsonl', Buffer.from('{"id":1}\n'));
  assert.equal((await restore(odd)).status, 200);
  await restarted();
  assert.deepEqual(await contents(), ['one']);
});
