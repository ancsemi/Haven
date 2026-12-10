'use strict';

/**
 * The Channel Manager saves many moves, tags and orders in one go
 * (apply-channel-layout). Everything is written, or nothing is.
 *
 *   node --test test/channelLayout.integration.test.js
 */

const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const Database = require('better-sqlite3');
const { createHarness, wait } = require('./socketServerHarness');

const PORT = 3781;
const h = createHarness(PORT, 'channel-layout');

test.before(() => h.start());
test.after(() => h.stop());

test('moves, tags and orders save together, and a bad batch saves nothing', async (t) => {
  const admin = await h.register('admin');
  const user = await h.register('plainuser');
  const A = await h.connect(admin.token);
  const U = await h.connect(user.token);
  const db = new Database(path.join(h.dataDir, 'haven.db'));
  db.pragma('busy_timeout = 5000');
  t.after(() => db.close());

  const row = async (name) => {
    for (let i = 0; i < 30; i++) {
      const r = db.prepare('SELECT id, code, parent_channel_id, category, position FROM channels WHERE name = ?').get(name);
      if (r) return r;
      await wait(100);
    }
    throw new Error(`channel ${name} was not created`);
  };

  A.emit('create-channel', { name: 'hub' });
  const hub = await row('hub');
  A.emit('create-channel', { name: 'other' });
  const other = await row('other');
  A.emit('create-sub-channel', { parentCode: hub.code, name: 'one' });
  const one = await row('one');
  A.emit('create-sub-channel', { parentCode: hub.code, name: 'two' });
  const two = await row('two');
  A.emit('create-channel', { name: 'loose' });
  const loose = await row('loose');

  // Two subs move to another parent with a tag and an order, a top-level
  // channel goes under it, all in one save.
  let r = await h.ask(A, 'apply-channel-layout', { changes: [
    { code: two.code, parentCode: other.code, category: 'games', position: 0 },
    { code: one.code, parentCode: other.code, category: 'Games', position: 1 },
    { code: loose.code, parentCode: other.code, category: null, position: 2 },
  ] });
  assert.deepEqual(r, { ok: true, changed: 3 });
  for (const [name, pos] of [['two', 0], ['one', 1], ['loose', 2]]) {
    const now = await row(name);
    assert.equal(now.parent_channel_id, other.id, name);
    assert.equal(now.position, pos, name);
  }
  // Tags that differ only in case land under one casing.
  assert.equal((await row('one')).category, (await row('two')).category);
  assert.equal((await row('loose')).category, null);

  // Promote one back to top level with a tag.
  r = await h.ask(A, 'apply-channel-layout', { changes: [{ code: one.code, parentCode: null, category: 'Top' }] });
  assert.equal(r.ok, true);
  assert.equal((await row('one')).parent_channel_id, null);
  assert.equal((await row('one')).category, 'Top');

  // One impossible change (a parent with subs going under another) refuses
  // the whole batch, including the harmless change before it.
  const before = await row('two');
  r = await h.ask(A, 'apply-channel-layout', { changes: [
    { code: two.code, category: 'changed' },
    { code: other.code, parentCode: hub.code },
  ] });
  assert.ok(r.error, 'the batch is refused');
  assert.deepEqual(await row('two'), before);
  assert.equal((await row('other')).parent_channel_id, null);

  // A channel cannot go under a sub-channel.
  r = await h.ask(A, 'apply-channel-layout', { changes: [{ code: hub.code, parentCode: two.code }] });
  assert.ok(r.error);

  // Someone without the permissions changes nothing.
  r = await h.ask(U, 'apply-channel-layout', { changes: [{ code: two.code, parentCode: null }] });
  assert.ok(r.error);
  assert.equal((await row('two')).parent_channel_id, other.id);

  // Junk is refused.
  assert.ok((await h.ask(A, 'apply-channel-layout', { changes: [] })).error);
  assert.ok((await h.ask(A, 'apply-channel-layout', { changes: [{ code: 'nope' }] })).error);
  assert.ok((await h.ask(A, 'apply-channel-layout', { changes: [{ code: two.code, position: 1.5 }] })).error);

  A.disconnect();
  U.disconnect();
});
