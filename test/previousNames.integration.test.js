'use strict';
const assert = require('node:assert/strict');
const test = require('node:test');
const { createHarness } = require('./socketServerHarness');
const h = createHarness(3777, 'previous-names');
test.before(() => h.start());
test.after(() => h.stop());
test('a profile card carries recent past display names, newest first, capped, without the current one', async () => {
  const admin = await h.register('admin');
  const alice = await h.register('alice');
  const A = await h.connect(admin.token);
  const B = await h.connect(alice.token);
  const rename = async (username) => { const done = h.next(B, 'renamed'); B.emit('rename-user', { username }); assert.ok(await done, `rename to ${username}`); };
  const pastNames = async () => { const card = h.next(A, 'user-profile'); A.emit('get-user-profile', { userId: alice.id }); return (await card)?.pastNames; };
  assert.deepEqual(await pastNames(), []);
  await rename('North');
  assert.deepEqual(await pastNames(), ['alice']);
  for (const name of ['East', 'South', 'East']) await rename(name);
  assert.deepEqual(await pastNames(), ['South', 'North', 'alice'], 'a name taken back leaves the list and nothing repeats');
  for (const name of ['West', 'Up', 'Down', 'Left']) await rename(name);
  assert.deepEqual(await pastNames(), ['Down', 'Up', 'West', 'East', 'South'], 'only the five newest are kept');
  await h.ask(A, 'set-blocked-names', { words: 'West' });
  assert.deepEqual(await pastNames(), ['Down', 'Up', 'East', 'South'], 'a blocked word is not shown');
  const moderated = h.next(A, 'user-profile');
  A.emit('rename-user-global', { targetId: alice.id, displayName: 'Renamed' });
  A.emit('get-user-profile', { userId: alice.id });
  assert.equal((await moderated).displayName, 'Renamed');
  // A login name is taken even while its owner shows another name.
  const bob = await h.register('bob');
  const C = await h.connect(bob.token);
  for (const name of ['alice', 'ALICE', 'Renamed']) {
    const refused = h.next(C, 'error-msg');
    C.emit('rename-user', { username: name });
    assert.match(await refused, /already taken/, name);
  }
  const refusedForAdmin = h.next(A, 'error-msg');
  A.emit('rename-user-global', { targetId: bob.id, displayName: 'Alice' });
  assert.match(await refusedForAdmin, /already taken/);
  assert.deepEqual(await pastNames(), ['Down', 'Up', 'East', 'South'], 'the name a moderator replaced is not recorded');
});
