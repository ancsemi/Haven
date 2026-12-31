'use strict';

// Custom sounds, emojis and stickers on the real server with SQLite and
// PostgreSQL: who may manage them, uploading one or many, replacing, renaming
// and deleting, and what everyone connected hears about it.
//
//   node --test test/mediaLibrary.integration.test.js

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { onBothServers, packet } = require('./bothServers');

const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63f8ffff3f0005fe02fea7d6a4bf0000000049454e44ae426082', 'hex');
const WAV = Buffer.concat([Buffer.from('RIFF'), Buffer.from([36, 0, 0, 0]), Buffer.from('WAVEfmt '), Buffer.alloc(28)]);
const BUILTIN = 'AOL - Message';

function setup(server) {
  const { db, base, data } = server;
  let calls = 0;
  async function call(method, route, person, { body, json } = {}) {
    calls++; // an address of its own, so the limit per address stays out of the way
    const res = await fetch(base + route, { method, body: json ? JSON.stringify(json) : body, headers: {
      'x-forwarded-for': `203.0.113.${calls % 250}`,
      ...(person && { authorization: 'Bearer ' + person.token }), ...(json && { 'content-type': 'application/json' }),
    } });
    return { status: res.status, ...await res.json() };
  }
  // files: [field, name, bytes, type] each.
  function send(route, person, files, fields = {}) {
    const body = new FormData();
    for (const [key, value] of Object.entries(fields)) body.append(key, value);
    for (const [field, name, bytes = PNG, type = 'image/png'] of files) body.append(field, new Blob([bytes], { type }), name);
    return call('POST', route, person, { body });
  }
  const sound = (person, name, bytes = WAV) => send('/api/upload-sound', person, [['sound', 'beep.wav', bytes, 'audio/wav']], { name });
  const emoji = (person, name) => send('/api/upload-emoji', person, [['emoji', 'party.png']], { name });
  const sticker = (person, name, pack) => send('/api/upload-sticker', person, [['sticker', 'cat.png']], { name, ...(pack && { pack_name: pack }) });
  const list = async (kind, person) => (await call('GET', '/api/' + kind, person))[kind];
  const setting = (key, value) => db.prepare('INSERT INTO server_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, String(value));
  async function allowed(person, permission) {
    const { id } = await db.prepare('INSERT INTO roles (name, level) VALUES (?, 10) RETURNING id').get('May ' + permission);
    await db.prepare('INSERT INTO role_permissions (role_id, permission, allowed) VALUES (?, ?, 1)').run(id, permission);
    await db.prepare('INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)').run(person.id, id);
  }
  const onDisk = url => fs.existsSync(path.join(data, url));
  const staged = () => ['unprocessed', 'unprocessed/staging', 'uploads', 'uploads/stickers'].flatMap(dir =>
    (fs.existsSync(path.join(data, dir)) ? fs.readdirSync(path.join(data, dir), { withFileTypes: true }) : [])
      .filter(entry => entry.isFile() && !entry.name.startsWith('starter-')).map(entry => entry.name));
  const audit = async () => (await db.prepare("SELECT actor_id, action, target_name, details FROM audit_log WHERE action LIKE 'sound%' OR action LIKE 'emoji%' OR action LIKE 'sticker%' ORDER BY id").all())
    .map(row => [row.actor_id, row.action, row.target_name, row.details && JSON.parse(row.details)]);
  return { ...server, call, send, sound, emoji, sticker, list, setting, allowed, onDisk, staged, audit };
}

onBothServers('who may manage sounds, emojis and stickers', async (t, server) => {
  const { account, call, sound, emoji, sticker, send, allowed, staged, audit } = setup(server);
  const [ann, noise, faces, pictures, host] = [await account('ann'), await account('noise'), await account('faces'), await account('pictures'), await account('host', { isAdmin: true })];
  await allowed(noise, 'manage_soundboard');
  await allowed(faces, 'manage_emojis');
  await allowed(pictures, 'manage_stickers');
  const actions = {
    sound: [person => sound(person, 'beep'), person => call('PATCH', '/api/sounds/none', person, { json: { newName: 'x' } }), person => call('DELETE', '/api/sounds/none', person)],
    emoji: [person => emoji(person, 'party'), person => send('/api/upload-emojis', person, [['emojis', 'wave.png']]), person => call('DELETE', '/api/emojis/none', person)],
    sticker: [person => sticker(person, 'cat'), person => send('/api/upload-stickers', person, [['stickers', 'dog.png']]), person => call('DELETE', '/api/stickers/none', person)],
  };
  const denied = {
    sound: 'Requires admin or Manage Soundboard permission', emoji: 'Requires admin or Manage Emojis permission', sticker: 'Requires admin or Manage Stickers permission',
  };
  const status = { 200: true, 404: true }; // renaming a sound that is not there
  for (const [kind, tries] of Object.entries(actions)) {
    for (const attempt of tries) {
      for (const nobody of [null, { token: 'nonsense' }]) assert.equal((await attempt(nobody)).status, 401, kind);
      assert.deepEqual(await attempt(ann), { status: 403, error: denied[kind] });
    }
  }
  assert.deepEqual(staged(), [], 'a refused file is not kept');
  assert.deepEqual(await audit(), []);
  // Managing emojis has always covered stickers too.
  for (const [kind, people] of Object.entries({ sound: [noise, host], emoji: [faces, host], sticker: [pictures, faces, host] })) {
    for (const person of people) for (const attempt of actions[kind]) assert.ok(status[(await attempt(person)).status], `${kind} by ${person.username}`);
  }
  assert.equal((await sound(faces, 'beep')).status, 403);
  assert.equal((await emoji(pictures, 'party')).status, 403);
});

onBothServers('sounds: upload, replace, rename and delete', async (t, server) => {
  const { db, account, connect, call, send, sound, list, setting, onDisk, staged, audit } = setup(server);
  const [host, ann] = [await account('host', { isAdmin: true }), await account('ann')];
  const socket = await connect(ann.token);
  const kinds = [];
  socket.on('library-updated', ({ kind }) => kinds.push(kind));
  const custom = async () => (await list('sounds', ann)).filter(s => !s.builtin);
  const heard = packet(socket, 'library-updated');
  const first = await sound(host, ' Beep! ');
  assert.equal(first.status, 200);
  await heard;
  assert.deepEqual(await custom(), [{ name: first.name, url: first.url }]);
  assert.ok(onDisk(first.url));
  const second = await sound(host, first.name);
  assert.deepEqual(await custom(), [{ name: first.name, url: second.url }], 'the same name takes the new file');
  assert.equal((await db.prepare('SELECT uploaded_by FROM custom_sounds').get()).uploaded_by, host.id);
  // No name given: the file's.
  const unnamed = await send('/api/upload-sound', host, [['sound', 'x.wav', WAV, 'audio/wav']]);
  assert.equal(unnamed.url, `/uploads/${unnamed.name}.wav`);

  // Refusals, and nothing of them is kept.
  const before = staged().length;
  assert.equal((await sound(host, 'fake', PNG)).error, 'File content does not match audio type');
  assert.equal((await send('/api/upload-sound', host, [['sound', 'a.png']])).error, 'Only audio files allowed (mp3, ogg, wav, webm)');
  assert.equal((await send('/api/upload-sound', host, [], { name: 'x' })).error, 'No file uploaded');
  await setting('max_sound_kb', 1);
  assert.equal((await sound(host, 'long', Buffer.concat([WAV, Buffer.alloc(1024)]))).status, 400);
  assert.equal(staged().length, before);

  // A sound's volume follows its new name and goes with it.
  assert.equal((await call('PUT', `/api/sounds/${encodeURIComponent(first.name)}/volume`, host, { json: { volume: 40 } })).status, 200);
  const rename = (from, newName) => call('PATCH', '/api/sounds/' + encodeURIComponent(from), host, { json: { newName } });
  assert.deepEqual(await rename(first.name, 'Boop'), { status: 200, ok: true, name: 'Boop' });
  assert.equal((await custom()).find(s => s.name === 'Boop').volume, 40);
  assert.deepEqual(await rename('Boop', unnamed.name), { status: 409, error: 'Name already taken' });
  assert.deepEqual(await rename('Boop', 'Boop'), { status: 200, ok: true, name: 'Boop' });
  assert.deepEqual(await rename('Boop', ''), { status: 400, error: 'Invalid new name' });
  assert.deepEqual(await rename('nothing', 'x'), { status: 404, error: 'Sound not found' });
  assert.deepEqual(await rename(BUILTIN, 'x'), { status: 403, error: 'Cannot rename built-in sounds' });
  assert.deepEqual(await call('DELETE', '/api/sounds/Boop', host), { status: 200, ok: true });
  assert.equal(onDisk(second.url), false);
  assert.equal(await db.prepare('SELECT 1 FROM sound_volumes').get(), undefined);
  // A built-in sound is only switched off, however often.
  for (let i = 0; i < 2; i++) assert.equal((await call('DELETE', '/api/sounds/' + encodeURIComponent(BUILTIN), host)).status, 200);
  assert.ok(!(await list('sounds', ann)).some(s => s.name === BUILTIN));
  assert.equal((await call('DELETE', '/api/sounds/nothing', host)).status, 200);

  assert.deepEqual(await audit(), [
    [host.id, 'sound_add', first.name, null], [host.id, 'sound_add', first.name, null], [host.id, 'sound_add', unnamed.name, null],
    [host.id, 'sound_volume', first.name, { volume: 40 }], [host.id, 'sound_rename', 'Boop', { from: first.name }],
    [host.id, 'sound_rename', 'Boop', { from: 'Boop' }], [host.id, 'sound_delete', 'Boop', null],
    [host.id, 'sound_delete', BUILTIN, null], [host.id, 'sound_delete', BUILTIN, null],
  ]);
  await server.drain(socket);
  assert.deepEqual(kinds, Array(10).fill('sounds'), 'once per change, and for each delete');
});

onBothServers('two people giving two sounds the same name', async (t, server) => {
  const { db, kind, account, call, sound, list } = setup(server);
  const host = await account('host', { isAdmin: true });
  await sound(host, 'One');
  await sound(host, 'Two');
  const answers = await Promise.all(['One', 'Two'].map(from => call('PATCH', '/api/sounds/' + from, host, { json: { newName: 'Same' } })));
  assert.deepEqual(answers.map(a => a.status).sort(), [200, 409]);
  assert.equal((await list('sounds', host)).filter(s => s.name === 'Same').length, 1);
  assert.equal(Number((await db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'sound_rename'").get()).n), 1);
  if (kind !== 'postgres') return;
  // The name is taken after the rename looked, by an upload not yet committed.
  await sound(host, 'Three');
  let answer;
  await db.withTransaction(async tx => {
    await tx.prepare("INSERT INTO custom_sounds (name, filename) VALUES ('Late', 'late.wav')").run();
    answer = call('PATCH', '/api/sounds/Three', host, { json: { newName: 'Late' } });
    for (let i = 0; i < 100; i++) {
      if (await db.prepare("SELECT 1 FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query LIKE 'UPDATE custom_sounds SET name%'").get()) return;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    throw new Error('the rename never waited');
  });
  assert.deepEqual(await answer, { status: 409, error: 'Name already taken' });
});

onBothServers('emojis: one, many, replace and delete', async (t, server) => {
  const { account, connect, call, send, emoji, list, onDisk, staged, audit, setting } = setup(server);
  const [host, ann] = [await account('host', { isAdmin: true }), await account('ann')];
  const socket = await connect(ann.token);
  const kinds = [];
  socket.on('library-updated', ({ kind }) => kinds.push(kind));
  const first = await emoji(host, 'party');
  const second = await emoji(host, 'party');
  assert.deepEqual(await list('emojis', ann), [{ name: 'party', url: second.url }]);
  assert.notEqual(first.url, second.url);

  // Many at once are named after their files; one bad file does not stop the rest.
  const many = await send('/api/upload-emojis', host, [['emojis', 'größe.png'], ['emojis', 'party.png'], ['emojis', 'bad.png', WAV], ['emojis', 'wave.png']]);
  assert.deepEqual(many.uploaded.map(e => e.name), ['größe', 'party', 'wave']);
  assert.deepEqual(many.errors, [{ name: 'bad', error: 'File content does not match image type' }]);
  assert.deepEqual((await list('emojis', ann)).map(e => e.name).sort(), ['größe', 'party', 'wave']);
  assert.ok(many.uploaded.every(e => onDisk(e.url)));

  const before = staged().length;
  assert.equal((await send('/api/upload-emoji', host, [['emoji', 'a.png', WAV]], { name: 'fake' })).error, 'File content does not match image type');
  assert.equal((await send('/api/upload-emojis', host, [])).status, 400);
  await setting('max_emoji_kb', 1);
  assert.equal((await send('/api/upload-emoji', host, [['emoji', 'a.png', Buffer.concat([PNG, Buffer.alloc(1024)])]], { name: 'large' })).status, 400);
  assert.equal(staged().length, before);

  assert.deepEqual(await call('DELETE', '/api/emojis/' + encodeURIComponent('größe'), host), { status: 200, ok: true });
  assert.equal(onDisk(many.uploaded[0].url), false);
  assert.equal((await call('DELETE', '/api/emojis/nothing', host)).status, 200);
  assert.deepEqual(await audit(), [
    [host.id, 'emoji_add', 'party', null], [host.id, 'emoji_add', 'party', null],
    [host.id, 'emoji_add', 'größe, party, wave', { count: 3 }], [host.id, 'emoji_delete', 'größe', null],
  ]);
  await server.drain(socket);
  assert.deepEqual(kinds, Array(5).fill('emojis'));
});

onBothServers('stickers: the starter pack, one, many, replace and delete', async (t, server) => {
  const { db, account, connect, call, send, sticker, list, onDisk, staged, audit, setting } = setup(server);
  const [host, ann] = [await account('host', { isAdmin: true }), await account('ann')];
  const socket = await connect(ann.token);
  const kinds = [];
  socket.on('library-updated', ({ kind }) => kinds.push(kind));
  // A new server comes with a few, so the picker is not empty.
  const shipped = fs.readdirSync(path.join(__dirname, '..', 'public', 'starter-stickers')).filter(f => /\.(svg|png|gif|webp|jpe?g)$/i.test(f));
  let starters = [];
  for (let i = 0; i < 40 && starters.length < shipped.length; i++) {
    starters = await list('stickers', ann);
    if (starters.length < shipped.length) await new Promise(resolve => setTimeout(resolve, 100));
  }
  assert.equal(starters.length, shipped.length);
  assert.ok(starters.every(s => s.pack_name === 'Starter' && onDisk(s.url)));

  const first = await sticker(host, 'Cat!', 'animals');
  assert.deepEqual([first.name, first.pack_name], ['cat', 'animals']);
  const second = await sticker(host, 'cat');
  const many = await send('/api/upload-stickers', host, [['stickers', 'Dog.png'], ['stickers', 'bad.png', WAV]], { pack_name: 'Zoo' });
  assert.deepEqual([many.uploaded.map(s => [s.name, s.pack_name]), many.errors.map(e => e.name)], [[['dog', 'Zoo']], ['bad']]);
  const own = async () => (await list('stickers', ann)).filter(s => s.pack_name !== 'Starter');
  assert.deepEqual((await own()).map(s => [s.name, s.pack_name, s.url]), [['cat', 'General', second.url], ['dog', 'Zoo', many.uploaded[0].url]], 'by pack, then name');
  assert.ok((await own()).every(s => Number.isInteger(s.id)));

  const before = staged().length;
  await setting('max_sticker_kb', 1);
  assert.equal((await send('/api/upload-sticker', host, [['sticker', 'a.png', Buffer.concat([PNG, Buffer.alloc(1024)])]], { name: 'large' })).status, 400);
  assert.equal(staged().length, before);
  assert.equal((await call('DELETE', '/api/stickers/cat', host)).status, 200);
  assert.equal(onDisk(second.url), false);
  assert.equal(await db.prepare("SELECT 1 FROM stickers WHERE name = 'cat'").get(), undefined);
  assert.deepEqual(await audit(), [
    [host.id, 'sticker_add', 'cat', { pack: 'animals' }], [host.id, 'sticker_add', 'cat', { pack: 'General' }],
    [host.id, 'sticker_add', 'dog', { count: 1 }], [host.id, 'sticker_delete', 'cat', null],
  ]);
  await server.drain(socket);
  assert.deepEqual(kinds, Array(4).fill('stickers'));
});
