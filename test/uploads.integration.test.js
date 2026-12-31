'use strict';

// Files sent over HTTP, for chat and for profile pictures, on the real server
// with SQLite and PostgreSQL: who may send what, what is kept, and when a
// replaced picture goes.

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const jwt = require('jsonwebtoken');
const { onBothServers, packet } = require('./bothServers');

// These servers have the chat routes open on PostgreSQL too.
const onBoth = (name, scenario) => onBothServers(name, scenario, { preload: ['openChatUploads.js'] });

const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63f8ffff3f0005fe02fea7d6a4bf0000000049454e44ae426082', 'hex');
const GIF = Buffer.concat([Buffer.from('GIF89a'), Buffer.from([1, 0, 1, 0, 0, 0, 0, 0x3b])]);
const MB = 1024 * 1024;
const big = bytes => Buffer.concat([GIF, Buffer.alloc(bytes - GIF.length)]);
const PICTURES = { avatar: '/api/upload-avatar', banner: '/api/upload-banner', border: '/api/upload-border' };
const FIELDS = { '/api/upload': 'image', '/api/upload-file': 'file', '/api/upload-avatar': 'avatar', '/api/upload-banner': 'banner', '/api/upload-border': 'border' };

function setup(server) {
  const { db, base, data, kind } = server;
  let calls = 0;
  async function call(route, person, { method = 'POST', body, json, address } = {}) {
    calls++; // an address of its own, so the limit per address stays out of the way
    const res = await fetch(base + route, { method, body: json ? JSON.stringify(json) : body, headers: {
      'x-forwarded-for': address || `203.0.113.${calls % 250}`,
      ...(person && { authorization: 'Bearer ' + person.token }), ...(json && { 'content-type': 'application/json' }),
    } });
    return { status: res.status, ...await res.json() };
  }
  function send(route, person, { bytes = PNG, type = 'image/png', name = 'pic.png', address, field = FIELDS[route], ...fields } = {}) {
    const body = new FormData();
    for (const [key, value] of Object.entries(fields)) body.append(key, value);
    if (bytes) body.append(field, new Blob([bytes], { type }), name);
    return call(route, person, { body, address });
  }
  const files = dir => (fs.existsSync(path.join(data, dir)) ? fs.readdirSync(path.join(data, dir), { withFileTypes: true }) : [])
    .filter(entry => entry.isFile()).map(entry => entry.name).sort();
  const rel = url => url.replace('/uploads/', '');
  const state = async url => (files('uploads').includes(rel(url)) ? 'live' : files('uploads/deleted-attachments').includes(rel(url)) ? 'deleted' : 'gone')
    + '/' + ((await db.prepare('SELECT state FROM media_objects WHERE rel_path = ?').get(rel(url)))?.state || 'gone');
  const user = person => db.prepare('SELECT avatar, avatar_color, banner, border, border_transform FROM users WHERE id = ?').get(person.id);
  const setting = (key, value) => db.prepare('INSERT INTO server_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, String(value));
  async function role(name, perms = [], fields = {}) {
    const columns = ['name', 'level', ...Object.keys(fields)];
    const { id } = await db.prepare(`INSERT INTO roles (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')}) RETURNING id`).get(name, 10, ...Object.values(fields));
    for (const perm of perms) await db.prepare('INSERT INTO role_permissions (role_id, permission, allowed) VALUES (?, ?, 1)').run(id, perm);
    return id;
  }
  const give = (person, roleId, channelId = null) => db.prepare('INSERT INTO user_roles (user_id, role_id, channel_id) VALUES (?, ?, ?)').run(person.id, roleId, channelId);
  const own = (person, roleId, allowed) => db.prepare("INSERT INTO user_role_perms (user_id, role_id, channel_id, permission, allowed) VALUES (?, ?, NULL, 'upload_files', ?)").run(person.id, roleId, allowed);
  const nothingLeft = async (had = []) => {
    assert.deepEqual(files('uploads'), [...had].sort(), 'no refused file is kept');
    assert.deepEqual([...files('unprocessed'), ...files('unprocessed/staging')], [], 'nor waits to be');
    assert.equal(Number((await db.prepare('SELECT COUNT(*) AS n FROM upload_ownership').get()).n), had.length);
  };
  // Make every write to users.<column> fail while `work` runs.
  async function failing(column, work) {
    if (kind === 'postgres') {
      await db.exec("CREATE FUNCTION test_refuse() RETURNS trigger LANGUAGE plpgsql AS $f$ BEGIN RAISE EXCEPTION 'test'; END $f$");
      await db.exec(`CREATE TRIGGER test_refuse BEFORE UPDATE OF ${column} ON users FOR EACH ROW EXECUTE FUNCTION test_refuse()`);
    } else db.exec(`CREATE TRIGGER test_refuse BEFORE UPDATE OF ${column} ON users BEGIN SELECT RAISE(ABORT, 'test'); END`);
    try { return await work(); } finally {
      await db.exec(kind === 'postgres' ? 'DROP TRIGGER test_refuse ON users' : 'DROP TRIGGER test_refuse');
      if (kind === 'postgres') await db.exec('DROP FUNCTION test_refuse()');
    }
  }
  return { ...server, call, send, files, rel, state, user, setting, role, give, own, nothingLeft, failing };
}

onBoth('who may upload', async (t, server) => {
  const { kind, db, account, send, call, role, give, own, nothingLeft, user } = setup(server);
  const [admin, bob, carol, dave] = [await account('host', { isAdmin: true }), await account('bob'), await account('carol'), await account('dave')];
  const stale = { token: jwt.sign({ id: bob.id, username: 'bob', pwv: 0.5 }, 'both-servers-test-secret') };
  for (const route of Object.keys(FIELDS)) {
    for (const person of [null, { token: 'nonsense' }, stale]) assert.equal((await send(route, person)).status, 401, route);
  }
  for (const what of ['avatar', 'banner', 'border']) assert.equal((await call('/api/remove-' + what, null, { json: {} })).status, 401);
  assert.equal((await call('/api/upload-status', null, { method: 'GET' })).status, 401);
  assert.deepEqual(await call('/api/upload-status?path=/uploads/a.png', bob, { method: 'GET' }), { status: 200, state: null });

  // Chat files and borders need the permission; it may come from a role held
  // anywhere, or be set on the person, and a personal deny wins over a role.
  const needs = ['/api/upload', '/api/upload-file', '/api/upload-border'];
  const refused = { status: 403, error: "You don't have permission to upload files" };
  for (const route of needs) assert.deepEqual(await send(route, bob), refused, route);
  await nothingLeft();
  const uploader = await role('Uploader', ['upload_files']), plain = await role('Plain');
  const channel = await db.prepare("INSERT INTO channels (name, code) VALUES ('room', 'aaaa0001') RETURNING id").get();
  await give(bob, uploader);
  await give(carol, uploader, channel.id);
  await give(dave, plain);
  await own(dave, plain, 1);
  for (const route of needs) for (const person of [admin, bob, carol, dave]) assert.equal((await send(route, person)).status, 200, route);
  await own(bob, uploader, 0);
  await db.prepare('UPDATE user_role_perms SET allowed = 0 WHERE user_id = ?').run(dave.id);
  for (const route of needs) for (const person of [bob, dave]) assert.deepEqual(await send(route, person), refused, route);
  // An avatar and a banner are anyone's to set, until they are banned.
  for (const what of ['avatar', 'banner']) assert.ok((await send(PICTURES[what], bob)).url);
  const before = await user(bob);
  await db.prepare('INSERT INTO bans (user_id, banned_by, reason) VALUES (?, ?, ?)').run(bob.id, admin.id, '');
  for (const route of Object.keys(FIELDS)) {
    const answer = await send(route, bob);
    assert.deepEqual([answer.status, answer.error], [403, kind === 'postgres' ? 'Forbidden' : 'Banned users cannot upload'], route);
  }
  assert.deepEqual(await user(bob), before);
});

onBoth('what may be uploaded', async (t, server) => {
  const { db, account, send, setting, role, give, nothingLeft, rel, files, data } = setup(server);
  const [admin, bob] = [await account('host', { isAdmin: true }), await account('bob')];
  await give(bob, await role('Uploader', ['upload_files']));
  const refuse = async (route, options, error, person = bob) => {
    const answer = await send(route, person, options);
    assert.equal(answer.status, 400, route + ' ' + error);
    assert.equal(answer.error, error, route);
  };
  await setting('max_upload_mb', 3);
  await setting('max_avatar_mb', 1);
  await setting('max_banner_mb', 2);
  await setting('blocked_upload_extensions', 'exe, bat');
  for (const [route, field] of Object.entries(FIELDS)) {
    await refuse(route, { bytes: null, note: 'x' }, 'No file uploaded');
    await refuse(route, { field: field + '2' }, 'Unexpected file field');
    await refuse(route, { bytes: big(3 * MB + 2), type: 'image/gif' }, 'File too large (max 3 MB)');
    if (field === 'file') continue;
    await refuse(route, { type: 'text/html', name: 'a.html' }, 'Only images allowed (jpg, png, gif, webp)');
    await refuse(route, { bytes: Buffer.from('<script>alert(1)</script>') }, 'File content does not match image type');
  }
  await refuse('/api/upload', { bytes: big(3 * MB + 1), type: 'image/gif' }, 'Image too large (max 3 MB)');
  await refuse('/api/upload-file', { bytes: big(3 * MB + 1), type: 'image/gif' }, 'File too large (max 3 MB)');
  await refuse('/api/upload-avatar', { bytes: big(MB + 1), type: 'image/gif' }, 'Avatar must be under 1 MB');
  await refuse('/api/upload-border', { bytes: big(MB + 1), type: 'image/gif' }, 'Border must be under 1 MB');
  await refuse('/api/upload-banner', { bytes: big(2 * MB + 1), type: 'image/gif' }, 'Banner must be under 2 MB');
  await refuse('/api/upload-file', { name: 'tool.EXE', type: 'application/octet-stream' }, ".exe files can't be uploaded on this server");
  // What a bot sends to a DM must already be encrypted.
  await db.prepare('UPDATE users SET is_bot = 1 WHERE id = ?').run(bob.id);
  for (const route of ['/api/upload', '/api/upload-file']) {
    const answer = await send(route, bob, { scope: 'dm' });
    assert.equal(answer.status, 400);
    assert.match(answer.error, /must be encrypted before it is uploaded/);
  }
  await nothingLeft();
  assert.ok((await send('/api/upload-file', bob, { scope: 'dm', bytes: crypto.randomBytes(2048), name: 'a.enc', type: 'application/octet-stream' })).url);
  await db.prepare('UPDATE users SET is_bot = 0 WHERE id = ?').run(bob.id);
  assert.ok((await send('/api/upload-file', bob, { scope: 'dm' })).url, 'a person decides that for themselves');

  // A role may raise the size, the admin's too, but not one held in a channel.
  const large = { bytes: big(3 * MB + 9), type: 'image/gif' };
  const channel = await db.prepare("INSERT INTO channels (name, code) VALUES ('room', 'aaaa0001') RETURNING id").get();
  const raised = await role('Large files', [], { max_upload_mb: 4 });
  await give(bob, raised, channel.id);
  for (const person of [bob, admin]) await refuse('/api/upload-file', large, 'File too large (max 3 MB)', person);
  await db.prepare('UPDATE user_roles SET channel_id = NULL WHERE role_id = ?').run(raised);
  assert.ok((await send('/api/upload-file', bob, large)).url);

  // A picture is stored under the extension its bytes have.
  for (const route of ['/api/upload', '/api/upload-avatar']) {
    const { url } = await send(route, bob, { name: 'page.html' });
    assert.match(url, /^\/uploads\/[\w-]+\.png$/);
    assert.deepEqual(fs.readFileSync(path.join(data, 'uploads', rel(url))), PNG);
  }
  assert.deepEqual(files('unprocessed/staging'), []);
});

onBoth('what is kept about an upload, and how it is served', async (t, server) => {
  const { base, db, account, send, role, give, rel, state, nothingLeft, data } = setup(server);
  const bob = await account('bob');
  await give(bob, await role('Uploader', ['upload_files']));
  const page = Buffer.from('<h1>hi</h1>');
  const file = await send('/api/upload-file', bob, { bytes: page, type: 'text/html', name: 'grüße 你.html' });
  assert.deepEqual({ ...file, url: null }, { status: 200, url: null, originalName: 'grüße 你.html', fileSize: page.length, isImage: false, mimetype: 'text/html' });
  const answer = await fetch(base + file.url);
  assert.deepEqual([answer.status, answer.headers.get('content-type'), answer.headers.get('content-disposition'), await answer.text()],
    [200, 'application/octet-stream', 'attachment', String(page)]);
  const sent = {
    channel: file.url,
    dm: (await send('/api/upload', bob, { scope: 'dm' })).url,
    'channel ': (await send('/api/upload-file', bob, { scope: 'mine' })).url,
    'dm ': (await send('/api/upload-file', bob, { bytes: crypto.randomBytes(64), name: 'x.enc', type: 'application/octet-stream' })).url,
    profile: (await send('/api/upload-avatar', bob, { scope: 'channel' })).url,
    'profile ': (await send('/api/upload-banner', bob)).url,
  };
  for (const [scope, url] of Object.entries(sent)) {
    const size = fs.statSync(path.join(data, 'uploads', rel(url))).size;
    assert.deepEqual({ ...await db.prepare('SELECT user_id, scope, bytes FROM upload_ownership WHERE rel_path = ?').get(rel(url)) }, { user_id: bob.id, scope: scope.trim(), bytes: size });
    assert.equal((await db.prepare('SELECT bytes FROM media_objects WHERE rel_path = ?').get(rel(url))).bytes, size);
    assert.equal(await state(url), 'live/live');
  }
  // A file that cannot be stored is reported and not left waiting.
  fs.chmodSync(path.join(data, 'uploads'), 0o555);
  try {
    for (const route of Object.keys(FIELDS)) assert.deepEqual(await send(route, bob), { status: 500, error: 'Failed to store the upload' });
  } finally { fs.chmodSync(path.join(data, 'uploads'), 0o755); }
  await nothingLeft(Object.values(sent).map(rel));
});

onBoth('how many uploads, and how full the disk may get', async (t, server) => {
  const { db, account, send, role, give, setting } = setup(server);
  const [admin, bob] = [await account('host', { isAdmin: true }), await account('bob')];
  await give(bob, await role('Uploader', ['upload_files']));
  const at = '198.51.100.7';
  // Ten a minute from one address, however close together; the admin has no limit.
  const statuses = await Promise.all(Array.from({ length: 13 }, (_, i) => send(i % 2 ? '/api/upload-avatar' : '/api/upload-file', bob, { address: at })));
  assert.deepEqual(statuses.map(answer => answer.status).sort(), [...Array(10).fill(200), 429, 429, 429]);
  assert.equal((await send('/api/upload-banner', bob, { address: at })).error, 'Upload rate limit: try again in a minute');
  assert.equal((await send('/api/upload-file', admin, { address: at })).status, 200);
  assert.equal((await send('/api/upload-file', bob, { address: '198.51.100.8' })).status, 200);
  // The largest file allowed, by the setting or a role, must still fit.
  const huge = 1024 * 1024 * 1024;
  await setting('max_upload_mb', huge);
  for (const route of Object.keys(FIELDS)) assert.equal((await send(route, admin)).status, 507, route);
  await setting('max_upload_mb', 25);
  const large = await role('Large files', [], { max_upload_mb: huge });
  assert.equal((await send('/api/upload-avatar', bob)).status, 507);
  await db.prepare('DELETE FROM roles WHERE id = ?').run(large);
  assert.equal((await send('/api/upload-avatar', bob)).status, 200);
});

onBoth('pictures are set, replaced and removed', async (t, server) => {
  const { kind, db, account, send, call, role, give, user, state, files, failing } = setup(server);
  const [admin, bob, carol] = [await account('host', { isAdmin: true }), await account('bob'), await account('carol')];
  await give(bob, await role('Uploader', ['upload_files']));
  const picture = async what => (await user(bob))[what];
  for (const what of Object.keys(PICTURES)) {
    const first = (await send(PICTURES[what], bob, { avatarColor: '#aabbcc' })).url;
    assert.equal(await picture(what), first);
    if (what === 'avatar') assert.equal((await user(bob)).avatar_color, '#aabbcc');
    await db.prepare("UPDATE users SET border_transform = '[]' WHERE id = ?").run(bob.id);
    const second = (await send(PICTURES[what], bob, { avatarColor: '#aabbcc' })).url;
    assert.deepEqual([await picture(what), await state(first), await state(second)], [second, 'deleted/deleted', 'live/live'], what);
    assert.equal((await user(bob)).border_transform, what === 'border' ? null : '[]');
    // One that cannot be saved is not kept, and the picture before it stays.
    const kept = files('uploads');
    const failed = await failing(what, () => send(PICTURES[what], bob));
    assert.deepEqual(failed, { status: 500, error: 'Failed to save ' + what });
    assert.deepEqual(await failing(what, () => call('/api/remove-' + what, bob, { json: {} })), { status: 500, error: 'Failed to remove ' + what });
    assert.deepEqual([await picture(what), await state(second)], [second, 'live/live']);
    assert.deepEqual(files('uploads'), kept, 'the new file is gone');
    // Several at once: the last one saved stays, and no other is left behind.
    const urls = (await Promise.all(Array.from({ length: 5 }, () => send(PICTURES[what], bob)))).map(answer => answer.url);
    const now = await picture(what);
    assert.deepEqual((await Promise.all(urls.map(state))).sort(), [...Array(4).fill('deleted/deleted'), 'live/live']);
    assert.equal(await state(now), 'live/live');
    if (what === 'avatar') { assert.equal((await user(bob)).avatar_color, null); continue; }
    await db.prepare("UPDATE users SET border_transform = '[]' WHERE id = ?").run(bob.id);
    assert.deepEqual(await call('/api/remove-' + what, bob, { json: {} }), { status: 200, ok: true });
    assert.deepEqual([await picture(what), await state(now), (await user(bob)).border_transform], [null, 'deleted/deleted', what === 'border' ? null : '[]']);
  }
  await send('/api/upload-avatar', bob, { avatarColor: '#123456' });
  const last = await picture('avatar');
  assert.equal((await call('/api/remove-avatar', bob, { json: {} })).ok, true);
  assert.deepEqual([await picture('avatar'), (await user(bob)).avatar_color, await state(last)], [null, null, 'deleted/deleted']);

  // A bot's picture: for those who manage it, on SQLite.
  await db.prepare("UPDATE users SET is_bot = 1, bot_created_by = ? WHERE id = ?").run(bob.id, carol.id);
  const { url: mine } = await send('/api/upload-avatar', bob);
  const had = files('uploads').length;
  const other = await account('dave');
  for (const [person, botId] of [[other, carol.id], [bob, other.id], [bob, 'x'], [bob, 0]]) {
    const status = kind === 'postgres' ? 501 : 403;
    assert.equal((await send('/api/upload-avatar', person, { botId: String(botId) })).status, status);
    assert.equal((await call('/api/remove-avatar', person, { json: { botId } })).status, status);
  }
  assert.deepEqual([files('uploads').length, files('unprocessed/staging')], [had, []], 'a refused picture is not kept');
  assert.deepEqual([(await user(carol)).avatar, await picture('avatar')], [null, mine], 'nor is anyone else\'s changed');
  for (const person of [bob, admin]) {
    const answer = await send('/api/upload-avatar', person, { botId: String(carol.id) });
    assert.equal(answer.status, kind === 'postgres' ? 501 : 200);
    if (kind !== 'postgres') assert.equal((await user(carol)).avatar, answer.url);
  }
  if (kind !== 'postgres') assert.equal((await call('/api/remove-avatar', bob, { json: { botId: carol.id } })).ok, true);
  assert.deepEqual([(await user(carol)).avatar, (await user(admin)).avatar, await picture('avatar')], [null, null, mine]);
});

onBoth('a picture still used somewhere stays', async (t, server) => {
  const { db, account, send, call, setting, state, rel, role } = setup(server);
  const bob = await account('bob');
  const room = await db.prepare("INSERT INTO channels (name, code) VALUES ('room', 'aaaa0001') RETURNING id").get();
  const dm = await db.prepare("INSERT INTO channels (name, code, is_dm) VALUES ('dm', 'aaaa0002', 1) RETURNING id").get();
  const say = (channel, person, content, more = {}) => {
    const fields = { channel_id: channel.id, user_id: person?.id ?? null, content, ...more };
    return db.prepare(`INSERT INTO messages (${Object.keys(fields).join(', ')}) VALUES (${Object.keys(fields).map(() => '?').join(', ')})`).run(...Object.values(fields));
  };
  const carol = await account('carol');
  const file = (table, columns) => url => db.prepare(`INSERT INTO ${table} (${columns}) VALUES ('${rel(url).slice(-9, -4)}', ?)`).run(rel(url));
  const uses = {
    'a message': url => say(room, carol, 'look ' + url),
    'a message that spells it another way': url => say(room, carol, `[file:a](/Uploads/x/..//${rel(url).replace('-', '%2D')}|1 B)`),
    'a persona message': url => say(room, carol, 'hi', { persona_avatar: url }),
    'a webhook message': url => say(room, null, 'hi', { webhook_avatar: url }),
    "someone's avatar": url => db.prepare('UPDATE users SET avatar = ? WHERE id = ?').run(url, carol.id),
    "someone's banner": url => db.prepare('UPDATE users SET banner = ? WHERE id = ?').run(url, carol.id),
    "someone's border": url => db.prepare('UPDATE users SET border = ? WHERE id = ?').run(url, carol.id),
    'a persona': url => db.prepare("INSERT INTO user_personas (user_id, name, avatar) VALUES (?, 'Mask', ?)").run(carol.id, url),
    'a webhook': url => db.prepare("INSERT INTO webhooks (channel_id, name, token, avatar_url) VALUES (?, 'hook', 'token', ?)").run(room.id, url),
    'a role': url => role('Icon', [], { icon: url }),
    'the server icon': url => setting('server_icon', url),
    'a sound': file('custom_sounds', 'name, filename'),
    'an emoji': file('custom_emojis', 'name, filename'),
    'a sticker': file('stickers', 'name, filename'),
    'the record of who owns it': url => db.prepare('UPDATE upload_ownership SET user_id = ? WHERE rel_path = ?').run(carol.id, rel(url)),
    'no record at all': url => db.prepare('DELETE FROM upload_ownership WHERE rel_path = ?').run(rel(url)),
    // Last: a later encrypted DM may name any of the sender's files.
    'an encrypted DM': () => say(dm, bob, 'ciphertext'),
  };
  // Other messages, so the one that counts is not in the first few read.
  await db.prepare(`INSERT INTO messages (channel_id, user_id, content)
    WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 1100)
    SELECT CAST(? AS BIGINT), CAST(? AS BIGINT), '/uploads/other-' || i || '.png' FROM n`).run(room.id, carol.id);
  for (const [name, use] of Object.entries(uses)) {
    const { url } = await send('/api/upload-avatar', bob);
    await use(url);
    assert.equal((await call('/api/remove-avatar', bob, { json: {} })).ok, true);
    assert.equal(await state(url), 'live/live', name);
  }
  await db.prepare('DELETE FROM messages WHERE channel_id = ?').run(dm.id);
  const { url } = await send('/api/upload-avatar', bob);
  await call('/api/remove-avatar', bob, { json: {} });
  assert.equal(await state(url), 'deleted/deleted');
});

onBoth('the picture picked at signup', async (t, server) => {
  const { db, base, account, send, call, setting, channelWith } = setup(server);
  await setting('max_avatar_mb', 3);
  assert.equal((await (await fetch(base + '/api/auth/registration-info')).json()).maxAvatarMb, 3);
  const host = await account('host', { isAdmin: true });
  const { channel, clients: [H] } = await channelWith([host], 'lounge', 'aaaa0001');
  await db.prepare('UPDATE channels SET show_welcome = 1 WHERE id = ?').run(channel.id);
  await setting('welcome_message', 'Hello {user}');
  await setting('welcome_attach_avatar', 'true');
  const join = async username => {
    const { token, user } = await call('/api/auth/register', null, { json: { username, password: 'signup-check-1', eulaVersion: '3.0', ageVerified: true } });
    return { token, id: user.id };
  };
  const shown = async person => (await db.prepare("SELECT id, persona_avatar FROM messages WHERE user_id = ? AND type = 'welcome'").get(person.id));
  const bob = await join('bob');
  const live = packet(H, 'welcome-avatar');
  const { url } = await send('/api/upload-avatar', bob, { signup: '1' });
  assert.equal((await shown(bob)).persona_avatar, url);
  assert.deepEqual(await live, { channelCode: channel.code, messageId: (await shown(bob)).id, avatar: url });
  // The message keeps showing it; a later picture is not put there.
  await send('/api/upload-avatar', bob, { signup: '1' });
  assert.equal((await shown(bob)).persona_avatar, url);

  const carol = await join('carol'), dave = await join('dave'), erin = await join('erin');
  await send('/api/upload-avatar', carol);
  assert.equal((await shown(carol)).persona_avatar, null, 'only the one from the sign up form');
  await send('/api/upload-avatar', carol, { signup: '1' });
  assert.equal((await shown(carol)).persona_avatar, null, 'only a first picture');
  await db.prepare("UPDATE messages SET created_at = '2020-01-01 00:00:00' WHERE user_id = ?").run(dave.id);
  await send('/api/upload-avatar', dave, { signup: '1' });
  assert.equal((await shown(dave)).persona_avatar, null, 'only soon after joining');
  await setting('welcome_attach_avatar', 'false');
  await send('/api/upload-avatar', erin, { signup: '1' });
  assert.equal((await shown(erin)).persona_avatar, null, 'only when the admin asked for it');
});
