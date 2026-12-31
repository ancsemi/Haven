'use strict';

// Temporary voice channels and a channel's voice limits, through the real
// server on SQLite and on PostgreSQL (src/socketHandlers/channelStructure.js
// and channelSettings.js).
//
//   node --test test/channelTools.integration.test.js

const assert = require('node:assert/strict');
const { onBothServers, packet, emit } = require('./bothServers');

async function grant(db, person, permission, channelId = null) {
  const { id } = await db.prepare("INSERT INTO roles (name, level, scope) VALUES (?, 20, 'server') RETURNING id").get('Can ' + permission + ' ' + person.id);
  await db.prepare('INSERT INTO role_permissions (role_id, permission, allowed) VALUES (?, ?, 1)').run(id, permission);
  await db.prepare('INSERT INTO user_roles (user_id, role_id, channel_id) VALUES (?, ?, ?)').run(person.id, id, channelId);
}

onBothServers('a temporary voice channel', async (t, server) => {
  const { db, account, connect, channelWith } = server;
  const maker = await account('Maker'), other = await account('Other'), plain = await account('Plain');
  const { clients: [M, O, P] } = await channelWith([maker, other, plain], 'Home', 'c1000001');
  await grant(db, maker, 'create_temp_channel');

  // Without the permission nothing is made.
  assert.equal(await emit(P, 'create-temp-channel', 'error-msg', { name: 'nope' }), 'You don\'t have permission to create temporary channels');
  assert.equal(await db.prepare("SELECT 1 FROM channels WHERE name = 'nope'").get(), undefined);

  for (const [name, refusal] of [['', 'Channel name required'], ['x'.repeat(51), 'Channel name too long (max 50)'], ['bad<name>', 'Channel name contains invalid characters']]) {
    assert.equal(await emit(M, 'create-temp-channel', 'error-msg', { name }), refusal);
  }

  // Everyone hears of it and is a member; the maker is sent into its call.
  const heard = packet(O, 'temp-channel-created');
  const into = packet(M, 'temp-channel-join-voice');
  M.emit('create-temp-channel', { name: ' Hangout ' });
  const made = await heard;
  assert.deepEqual(await into, { code: made.code });
  const row = await db.prepare('SELECT * FROM channels WHERE code = ?').get(made.code);
  assert.deepEqual(made, {
    id: row.id, name: 'Hangout', code: row.code, display_code: row.code, created_by: maker.id, topic: '', is_dm: 0, is_private: 0,
    expires_at: made.expires_at, voice_enabled: 1, is_temp_voice: 1,
  });
  assert.deepEqual([row.is_private, row.voice_enabled, row.is_temp_voice], [0, 1, 1]);
  // Saved as the same moment the members were told, an ISO time in UTC.
  const saved = String(row.expires_at).replace(' ', 'T').replace(/Z?$/, 'Z');
  assert.equal(Date.parse(saved), Date.parse(made.expires_at));
  const hours = (Date.parse(made.expires_at) - Date.now()) / 3600000;
  assert.ok(hours > 23.9 && hours <= 24, 'it lasts a day: ' + made.expires_at);
  const members = (await db.prepare('SELECT user_id FROM channel_members WHERE channel_id = ? ORDER BY user_id').all(row.id)).map(r => r.user_id);
  assert.deepEqual(members, [maker.id, other.id, plain.id].sort((a, b) => a - b));
  // Its live messages reach the others at once.
  const said = packet(O, 'new-message', data => data.channelCode === made.code);
  M.emit('send-message', { code: made.code, content: 'hello' });
  assert.equal((await said).message.content, 'hello');

  // Three at a time.
  for (const name of ['Two', 'Three']) {
    const next = packet(M, 'temp-channel-created');
    M.emit('create-temp-channel', { name });
    await next;
  }
  assert.equal(await emit(M, 'create-temp-channel', 'error-msg', { name: 'Four' }), 'You already have the maximum number of temporary channels (3)');
  assert.equal(await db.prepare("SELECT 1 FROM channels WHERE name = 'Four'").get(), undefined);
});

onBothServers('a channel\'s voice limits', async (t, server) => {
  const { db, account, connect, channelWith } = server;
  const admin = await account('Admin', { isAdmin: true });
  const mod = await account('Mod'), plain = await account('Plain'), outsider = await account('Outsider');
  const { channel, clients: [A, M, P] } = await channelWith([admin, mod, plain], 'Voice', 'c2000001');
  await channelWith([outsider], 'Elsewhere', 'c2000002');
  const X = await connect(outsider.token);
  await grant(db, mod, 'manage_channel_settings');
  await grant(db, outsider, 'manage_channel_settings');
  const settings = () => db.prepare('SELECT voice_user_limit, voice_bitrate FROM channels WHERE id = ?').get(channel.id);
  const toast = (client, event, data) => emit(client, event, 'toast', data);

  // Without the permission, or outside the channel, nothing changes.
  assert.equal(await emit(P, 'set-voice-user-limit', 'error-msg', { code: channel.code, limit: 5 }), 'You don\'t have permission to change the voice user limit');
  assert.equal(await emit(X, 'set-voice-user-limit', 'error-msg', { code: channel.code, limit: 5 }), 'You don\'t have permission to change the voice user limit');
  assert.equal(await emit(P, 'set-voice-bitrate', 'error-msg', { code: channel.code, bitrate: 64 }), 'You don\'t have permission to change voice bitrate');
  assert.equal(await emit(X, 'set-voice-bitrate', 'error-msg', { code: channel.code, bitrate: 64 }), 'You don\'t have permission to change voice bitrate');
  assert.deepEqual(await settings(), { voice_user_limit: 0, voice_bitrate: 0 });

  // The member list of channels is sent again with the new limit.
  const listed = packet(P, 'channels-list', list => list.find(ch => ch.code === channel.code)?.voice_user_limit === 5);
  P.emit('get-channels');
  await packet(P, 'channels-list');
  assert.deepEqual(await toast(M, 'set-voice-user-limit', { code: channel.code, limit: '5' }), { message: '👥 Voice limit set to 5', type: 'success' });
  await listed;
  assert.equal((await settings()).voice_user_limit, 5);
  // One person is no limit.
  assert.deepEqual(await toast(A, 'set-voice-user-limit', { code: channel.code, limit: 1 }), { message: '👥 Voice user limit removed', type: 'success' });
  assert.equal((await settings()).voice_user_limit, 0);
  assert.equal(await emit(M, 'set-voice-user-limit', 'error-msg', { code: channel.code, limit: 100 }), 'Voice user limit must be 0 (unlimited) or 2 to 99');
  assert.equal(await emit(M, 'set-voice-user-limit', 'error-msg', { code: 'ffff0000', limit: 3 }), 'Channel not found');

  assert.deepEqual(await toast(M, 'set-voice-bitrate', { code: channel.code, bitrate: 96 }), { message: '🎙️ Voice bitrate set to 96 kbps', type: 'success' });
  assert.equal((await settings()).voice_bitrate, 96);
  assert.deepEqual(await toast(M, 'set-voice-bitrate', { code: channel.code, bitrate: 0 }), { message: '🎙️ Voice bitrate set to auto', type: 'success' });
  assert.equal(await emit(M, 'set-voice-bitrate', 'error-msg', { code: channel.code, bitrate: 100 }), 'Invalid bitrate value');
  assert.equal(await emit(M, 'set-voice-bitrate', 'error-msg', { code: 'ffff0000', bitrate: 64 }), 'Channel not found');

  const audits = await db.prepare("SELECT details FROM audit_log WHERE action = 'channel_setting_update' AND target_id = ? ORDER BY id").all(channel.id);
  assert.deepEqual(audits.map(a => JSON.parse(a.details)), [
    { setting: 'voice_user_limit', value: 5 }, { setting: 'voice_user_limit', value: 0 },
    { setting: 'voice_bitrate', value: 96 }, { setting: 'voice_bitrate', value: 0 },
  ]);
});
