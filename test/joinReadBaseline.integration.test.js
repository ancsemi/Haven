'use strict';

/**
 * A new account starts level with the server: everything posted before it was
 * made reads as seen, in channels and in forums, and only what happens after
 * the account exists can light the sidebar up.
 *
 *   node --test test/joinReadBaseline.integration.test.js
 */

const test = require('node:test');
const assert = require('node:assert');
const { createHarness, wait } = require('./socketServerHarness');

const PORT = 3782;
const h = createHarness(PORT, 'join-read-baseline');
test.before(() => h.start());
test.after(() => h.stop());

const byName = (list, name) => list.find((c) => c.name === name);

test('a new member joins to a clean sidebar', async () => {
  const admin = await h.register('admin');
  const A = await h.connect(admin.token);

  // A plain channel with history, and a forum with topics.
  let list = h.next(A, 'channels-list', (chs) => Array.isArray(chs) && byName(chs, 'lobby'));
  A.emit('create-channel', { name: 'lobby' });
  const lobby = byName(await list, 'lobby');
  list = h.next(A, 'channels-list', (chs) => Array.isArray(chs) && byName(chs, 'topics'));
  A.emit('create-channel', { name: 'topics' });
  const topics = byName(await list, 'topics');
  list = h.next(A, 'channels-list', (chs) => Array.isArray(chs) && chs.some((c) => c.code === topics.code && c.is_forum === 1));
  A.emit('toggle-channel-permission', { code: topics.code, permission: 'forum' });
  assert.ok(await list, 'the channel is a forum');

  A.emit('enter-channel', { code: lobby.code });
  await wait(200);
  for (const content of ['one', 'two', 'three']) {
    A.emit('send-message', { code: lobby.code, content });
    await wait(150);
  }
  A.emit('enter-channel', { code: topics.code });
  await wait(200);
  for (const content of ['topic one', 'topic two']) {
    A.emit('send-message', { code: topics.code, content });
    await wait(150);
  }

  // The newcomer arrives after all of it.
  const newbie = await h.register('newbie');
  const N = await h.connect(newbie.token);
  let seen = await h.channels(N);
  assert.strictEqual(byName(seen, 'lobby').unreadCount, 0, 'the backlog is not unread');
  assert.strictEqual(byName(seen, 'topics').forumUnread, 0, 'nor are the topics that were already there');

  // What happens after they join still reaches them.
  A.emit('send-message', { code: lobby.code, content: 'four' });
  await wait(300);
  seen = await h.channels(N);
  assert.strictEqual(byName(seen, 'lobby').unreadCount, 1, 'a message sent after they joined is unread');

  A.emit('enter-channel', { code: topics.code });
  await wait(200);
  A.emit('send-message', { code: topics.code, content: 'topic three' });
  await wait(300);
  seen = await h.channels(N);
  assert.strictEqual(byName(seen, 'topics').forumUnread, 1, 'a topic started after they joined is unread');
});
