'use strict';

// Every permission does something: without it the server refuses, and with it
// alone the same request goes through. A permission that is never asked for,
// or that counts as given until someone takes it, fails here.

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const Database = require('better-sqlite3');
const { createHarness, wait } = require('./socketServerHarness');
const { VALID_ROLE_PERMS } = require('../src/socketHandlers/helpers');

const PORT = 3862;
const h = createHarness(PORT, 'everyperm');
// administrator is never Everyone's (everyone.integration.test.js) and
// use_ferry takes a Discord server on the other side (ferry tests).
const ELSEWHERE = ['administrator', 'use_ferry'];
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
const WAV = Buffer.concat([Buffer.from('RIFF\x2c\0\0\0WAVEfmt \x10\0\0\0\x01\0\x01\0', 'latin1'), Buffer.from([0x40, 0x1f, 0, 0, 0x40, 0x1f, 0, 0, 1, 0, 8, 0]), Buffer.from('data\x08\0\0\0', 'latin1'), Buffer.alloc(8, 128)]);

let db, A, P, T, owner, person, target, room, other, sub, spare;
let n = 0;
const name = (what) => `${what}${++n}`;
const make = async (event, data, called) => {
  const made = h.next(A, 'channels-list', (chs) => chs.some((c) => c.name === called));
  A.emit(event, { ...data, name: called });
  return (await made).find((c) => c.name === called);
};
const wrote = (user, content = 'words', channel = room) => db.prepare('INSERT INTO messages (channel_id, user_id, content) VALUES (?, ?, ?)').run(channel.id, user.id, content).lastInsertRowid;
const enter = async (channel) => { P.emit('enter-channel', { code: channel.code }); await wait(40); };
// Whether a request went through: the event that says so came, and no refusal.
const got = async (event, data, sign, filter, on = P) => {
  const yes = h.next(on, sign, filter, 900), no = h.next(P, 'error-msg', () => true, 900);
  P.emit(event, data);
  return Promise.race([yes.then((v) => (v === null ? wait(50).then(() => false) : true)), no.then((v) => (v === null ? wait(60).then(() => false) : sign === 'error-msg' && filter(v)))]);
};
// The server stops anyone who sends more than 60 requests in ten seconds, and
// that must not pass for a refusal.
const sent = new Map();
const count = (sock) => { const times = [], emit = sock.emit.bind(sock); sent.set(sock, times); sock.emit = (...args) => { times.push(Date.now()); return emit(...args); }; };
const calm = async () => { for (const times of sent.values()) while (times.filter((at) => Date.now() - at < 10500).length > 35) await wait(200); };
const asked = async (event, data) => { const res = await h.ask(P, event, data, 1500); return !!res && !res.error; };
const upload = async (route, field, file, fields = {}) => {
  const body = new FormData();
  for (const [k, v] of Object.entries(fields)) body.append(k, v);
  body.append(field, new Blob([file.data], { type: file.type }), file.name);
  return (await fetch(`http://localhost:${PORT}${route}`, { method: 'POST', headers: { Authorization: `Bearer ${person.token}` }, body })).status === 200;
};
const png = () => ({ data: PNG, type: 'image/png', name: `${name('pic')}.png` });
const says = async (data, filter, channel = room) => { await enter(channel); return got('send-message', { code: channel.code, ...data }, 'new-message', (d) => d.message.user_id === person.id && filter(d.message)); };
const row = (sql, ...args) => db.prepare(sql).get(...args);

// What each one is for, by something only it allows. with: what else it takes.
const DOES = {
  view_as_role: { try: async () => { const ok = await asked('view-as', { roleIds: [] }); await h.ask(P, 'view-as', { roleIds: null }); return ok; } },
  manage_access: { try: async () => {
    const lets = await asked('set-channel-permissions', { channelId: other.id, changes: [{ userId: target.id, permission: 'see_channel', allowed: true }] });
    T.emit('enter-channel', { code: other.code });
    await enter(other);
    assert.equal(await got('kick-user', { userId: target.id }, 'kicked', () => true, T), lets, 'letting in and taking out go together');
    return lets;
  } },
  view_history: { try: async () => {
    const old = db.prepare("INSERT INTO messages (channel_id, user_id, content, created_at) VALUES (?, ?, 'old', '2020-01-01 00:00:00')").run(room.id, owner.id).lastInsertRowid;
    return got('get-messages', { code: room.code, before: old + 1, limit: 100 }, 'message-history', (d) => d.messages.some((m) => m.id === old));
  } },
  edit_own_messages: { try: async () => { await enter(room); const messageId = wrote(person); return got('edit-message', { messageId, content: 'changed' }, 'message-edited', (d) => d.messageId === messageId); } },
  delete_own_messages: { try: async () => {
    await enter(room);
    const [one, two] = [wrote(person), wrote(person)];
    const single = await got('delete-message', { messageId: one }, 'message-deleted', (d) => d.messageId === one);
    const many = await asked('delete-messages', { code: room.code, messageIds: [two] });
    assert.equal(many, single, 'one at a time and several at once agree');
    return single;
  } },
  delete_message: { try: async () => { await enter(room); const messageId = wrote(owner); return got('delete-message', { messageId }, 'message-deleted', (d) => d.messageId === messageId); } },
  delete_lower_messages: { try: async () => {
    await enter(room);
    const [below, above] = [wrote(target), wrote(owner)];
    assert.equal(await got('delete-message', { messageId: above }, 'message-deleted', (d) => d.messageId === above), false, 'not of someone above');
    return got('delete-message', { messageId: below }, 'message-deleted', (d) => d.messageId === below);
  } },
  move_messages: { try: () => asked('move-messages', { messageIds: [wrote(owner)], fromChannel: room.code, toChannel: other.code }) },
  pin_message: { try: async () => { await enter(room); return got('pin-message', { messageId: wrote(owner) }, 'message-pinned'); } },
  archive_messages: { try: async () => { await enter(room); return got('archive-message', { messageId: wrote(owner) }, 'message-archived'); } },
  // The one in the call needs Use Voice Chat, not whoever takes them out.
  remove_from_voice: { with: ['use_voice'], try: async () => {
    T.emit('voice-join', { code: room.code });
    await wait(200);
    const ok = await got('voice-kick', { code: room.code, userId: target.id }, 'voice-kicked', () => true, T);
    T.emit('voice-leave', { code: room.code });
    return ok;
  } },
  mute_user: { try: async () => { P.emit('mute-user', { userId: target.id, duration: 5 }); await wait(250); return !!row('SELECT 1 FROM mutes WHERE user_id = ?', target.id); } },
  ban_user: { try: () => asked('ban-user', { userId: spare.id }) },
  ban_ip: { try: async () => { P.emit('ban-ip', { ip: '203.0.113.9' }); await wait(250); return !!row("SELECT 1 FROM ip_bans WHERE ip = '203.0.113.9'"); } },
  rename_channel: { try: () => got('rename-channel', { code: room.code, name: name('room') }, 'channel-renamed') },
  rename_sub_channel: { try: () => got('rename-channel', { code: sub.code, name: name('sub') }, 'channel-renamed') },
  set_channel_topic: { try: () => got('set-channel-topic', { code: room.code, topic: name('topic') }, 'channel-topic-changed') },
  manage_sub_channels: { try: async () => { const called = name('under'); P.emit('create-sub-channel', { parentCode: room.code, name: called }); await wait(250); return !!row('SELECT 1 FROM channels WHERE name = ?', called); } },
  manage_channel_settings: { try: () => got('set-slow-mode', { code: other.code, interval: 0 }, 'slow-mode-updated') },
  create_channel: { try: async () => { const called = name('new'); P.emit('create-channel', { name: called }); await wait(250); return !!row('SELECT 1 FROM channels WHERE name = ?', called); } },
  create_temp_channel: { try: async () => { const called = name('temp'); P.emit('create-temp-channel', { name: called }); await wait(250); return !!row('SELECT 1 FROM channels WHERE name = ?', called); } },
  delete_channel: { try: async () => { const gone = await make('create-channel', {}, name('gone')); P.emit('delete-channel', { code: gone.code }); await wait(300); return !row('SELECT 1 FROM channels WHERE id = ?', gone.id); } },
  invite_users: { try: async () => { const count = () => row('SELECT COUNT(*) AS n FROM invite_codes WHERE created_by = ?', person.id).n, before = count(); P.emit('create-invite-code', { channels: [room.id], maxUses: 0 }); await wait(250); return count() > before; } },
  upload_files: { try: () => upload('/api/upload', 'image', png()) },
  use_voice: { try: async () => { await enter(room); const ok = await got('voice-join', { code: room.code }, 'voice-existing-users'); P.emit('voice-leave', { code: room.code }); return ok; } },
  use_tts: { try: () => says({ content: '/tts hello' }, (m) => m.tts && m.content === 'hello') },
  send_self_destruct: { with: ['delete_own_messages'], try: () => says({ content: name('boom'), destructSeconds: 60 }, (m) => !!m.destruct_at) },
  manage_webhooks: { try: () => got('create-webhook', { name: name('hook'), channelCode: room.code }, 'webhook-created') },
  manage_bots: { try: () => asked('create-bot', { name: name('robot') }) },
  mention_everyone: { try: () => says({ content: '@everyone hello' }, (m) => m.content.includes('@everyone')) },
  view_all_members: { try: () => asked('get-all-members', {}) },
  view_all_channels: { try: async () => (await h.channels(P)).some((c) => c.name === 'hidden') },
  view_channel_members: { try: () => asked('get-all-members', { channelCode: room.code }) },
  manage_emojis: { try: () => upload('/api/upload-emoji', 'emoji', png(), { name: name('emo') }) },
  manage_stickers: { try: () => upload('/api/upload-sticker', 'sticker', png(), { name: name('stick'), pack_name: 'pack' }) },
  manage_soundboard: { try: () => upload('/api/upload-sound', 'sound', { data: WAV, type: 'audio/wav', name: 'a.wav' }, { name: name('snd') }) },
  manage_music_queue: { with: ['use_voice'], try: async () => {
    await enter(room);
    P.emit('voice-join', { code: room.code });
    await wait(150);
    const refused = await h.next((P.emit('music-queue-shuffle', { code: room.code }), P), 'error-msg', () => true, 400);
    P.emit('voice-leave', { code: room.code });
    return refused === null;
  } },
  manage_tags: { try: () => asked('admin-list-tags', {}) },
  manage_badges: { try: () => asked('create-badge', { name: name('badge'), kind: 'manual', iconType: 'emoji', icon: '⭐' }) },
  promote_user: { try: async () => { const ok = await asked('assign-role', { userId: target.id, roleId: person.lower }); db.prepare('DELETE FROM user_roles WHERE user_id = ? AND role_id = ?').run(target.id, person.lower); return ok; } },
  manage_roles: { try: () => asked('create-role', { name: name('role'), permissions: [] }) },
  manage_server: { try: async () => { P.emit('whitelist-toggle', { enabled: false }); return (await h.next(P, 'error-msg', () => true, 400)) === 'Whitelist disabled'; } },
  read_only_override: { try: () => says({ content: name('over') }, () => true, person.readOnly) },
  view_audit_log: { try: () => asked('get-audit-log', {}) },
  manage_display_names: { try: async () => { const called = name('Known'); P.emit('rename-user-global', { targetId: target.id, displayName: called }); await wait(250); return row('SELECT display_name FROM users WHERE id = ?', target.id).display_name === called; } },
  highlight_messages: { try: async () => { await enter(room); const messageId = wrote(person); return got('set-message-highlight', { messageId, on: true }, 'message-highlight', (d) => d.messageId === messageId && !!d.highlight); } },
  skip_slow_mode: { try: async () => { await says({ content: name('slow') }, () => true, person.slow); return says({ content: name('slow') }, () => true, person.slow); } },
  skip_link_filter: { try: () => says({ content: 'see https://not-on-the-list.example/x' }, () => true) },
};

test.before(async () => {
  await h.start();
  [owner, person, target, spare] = [await h.register('admin'), await h.register('person'), await h.register('target'), await h.register('spare')];
  [A, P, T] = [await h.connect(owner.token), await h.connect(person.token), await h.connect(target.token)];
  [A, P].forEach(count);
  db = new Database(path.join(h.dataDir, 'haven.db'));
  db.pragma('busy_timeout = 5000');
  [room, other] = [await make('create-channel', {}, 'room'), await make('create-channel', {}, 'other')];
  sub = await make('create-sub-channel', { parentCode: room.code }, 'under');
  [person.readOnly, person.slow] = [await make('create-channel', {}, 'readonly'), await make('create-channel', {}, 'slow')];
  const hidden = await make('create-channel', {}, 'hidden');
  const close = async (channel, permission) => assert.ok((await h.ask(A, 'set-channel-permissions', { channelId: channel.id, changes: [{ permission, allowed: false }] })).success);
  await close(person.readOnly, 'send_messages');
  await close(hidden, 'see_channel');
  A.emit('set-slow-mode', { code: person.slow.code, interval: 600 });
  for (const [key, value] of [['automod_enabled', 'true'], ['automod_link_mode', 'allowlist']]) A.emit('update-server-setting', { key, value });
  // Above everyone else but the Owner, by roles that allow nothing.
  person.lower = (await h.ask(A, 'create-role', { name: 'Lower', permissions: [] })).roleId;
  const rank = (await h.ask(A, 'create-role', { name: 'Ranked', permissions: [] })).roleId;
  assert.ok((await h.ask(A, 'assign-role', { userId: person.id, roleId: rank })).success);
  db.prepare('UPDATE roles SET level = 50 WHERE id = ?').run(rank);
  await wait(200);
});
test.after(async () => { db?.close(); await h.stop(); });

test('the list below has every permission there is', () => {
  assert.deepEqual([...Object.keys(DOES), ...ELSEWHERE].sort(), [...VALID_ROLE_PERMS].sort());
});

for (const [permission, does] of Object.entries(DOES)) {
  test(`${permission}: refused without it, allowed with it alone`, async () => {
    const everyone = async (permissions) => {
      await calm();
      const res = await h.ask(A, 'set-everyone-permissions', { permissions });
      assert.ok(res?.success, JSON.stringify(res));
      await wait(60);
    };
    await everyone(does.with || []);
    assert.equal(await does.try(), false, 'without it');
    await everyone([...(does.with || []), permission]);
    assert.equal(await does.try(), true, 'with it');
  });
}
