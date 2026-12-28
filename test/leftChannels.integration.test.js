'use strict';

// Whoever may see a channel is in it unless they left, so the way back is a
// list of the channels they left. The same rules decide which of their own
// messages they may delete all at once.

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const Database = require('better-sqlite3');
const { createHarness, wait } = require('./socketServerHarness');

const h = createHarness(3798, 'left-channels');
test.before(() => h.start());
test.after(() => h.stop());

test('a channel someone left can be joined again, as long as they may see it', async (t) => {
  const admin = await h.register('admin'), ann = await h.register('ann');
  const A = await h.connect(admin.token), N = await h.connect(ann.token);
  const db = new Database(path.join(h.dataDir, 'haven.db'));
  db.pragma('busy_timeout = 5000');
  t.after(() => db.close());
  const make = async (event, data) => { A.emit(event, data); await wait(200); return db.prepare('SELECT id, code, name FROM channels WHERE name = ?').get(data.name); };
  const town = await make('create-channel', { name: 'town' }), under = await make('create-sub-channel', { parentCode: town.code, name: 'under' }), other = await make('create-channel', { name: 'other' });
  const left = async (sock = N) => (await h.ask(sock, 'get-left-channels', {})).channels.map((c) => c.name);
  const names = async () => (await h.channels(N)).map((c) => c.name).filter((n) => ['town', 'under', 'other'].includes(n)).sort();
  assert.deepEqual([await left(), await names()], [[], ['other', 'town', 'under']]);

  assert.ok((await h.ask(N, 'leave-channel', { code: town.code })).success);
  assert.deepEqual([await left(), await names()], [['town'], ['other']], 'what is under it comes along, and is not listed by itself');
  assert.ok((await h.ask(N, 'rejoin-channel', { code: other.code })).error, 'only what they left');
  assert.ok((await h.ask(N, 'rejoin-channel', { code: town.code })).success);
  assert.deepEqual([await left(), await names()], [[], ['other', 'town', 'under']]);

  await h.ask(N, 'leave-channel', { code: town.code });
  const set = (allowed) => h.ask(A, 'set-channel-permissions', { channelId: town.id, changes: [{ permission: 'see_channel', allowed }] });
  await set(false);
  assert.deepEqual(await left(), [], 'a channel they may not see is not named');
  assert.ok((await h.ask(N, 'rejoin-channel', { code: town.code })).error);
  for (const bad of [{}, null, { code: 5 }, { code: under.code }]) assert.ok((await h.ask(N, 'rejoin-channel', bad)).error);
  assert.deepEqual(await left(A), []);

  // Deleting all their messages goes by Delete Own Messages, channel by channel.
  await set(true);
  const post = (channel, content) => db.prepare('INSERT INTO messages (channel_id, user_id, content) VALUES (?, ?, ?)').run(channel.id, ann.id, content);
  const texts = () => db.prepare('SELECT content FROM messages WHERE user_id = ? ORDER BY id').all(ann.id).map((m) => m.content);
  post(town, 'one'); post(other, 'two'); post(other, 'three');
  const purge = (password = 'access12345') => h.ask(N, 'self-purge-messages', { password });
  assert.match((await purge('wrong')).error, /password/);
  await h.ask(A, 'set-channel-permissions', { channelId: other.id, changes: [{ permission: 'delete_own_messages', allowed: false }] });
  assert.deepEqual(await purge(), { success: true, deleted: 1, kept: 2 });
  assert.deepEqual(texts(), ['two', 'three']);
  const mine = db.prepare('SELECT permission FROM everyone_permissions').all().map((r) => r.permission).filter((p) => p !== 'delete_own_messages');
  assert.ok((await h.ask(A, 'set-everyone-permissions', { permissions: mine })).success);
  assert.match((await purge()).error, /permission to delete your own/);
  assert.deepEqual(texts(), ['two', 'three']);
});
