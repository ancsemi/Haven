'use strict';

// Forum votes, picture votes, topic mutes and the unread dot
// (src/socketHandlers/forumVotes.js and forumUnread.js): one set of handlers,
// so one set of checks, run on SQLite and on PostgreSQL. The PostgreSQL pass
// needs HAVEN_TEST_POSTGRES_URL pointing at a disposable test database; it
// works in its own schema and drops it afterwards.
//
//   node --test test/forumVoteHandlers.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'haven-forum-votes-'));
process.env.HAVEN_DATA_DIR = DATA;
delete process.env.HAVEN_DATABASE_URL;

test.after(() => fs.rmSync(DATA, { recursive: true, force: true }));

const registerForumVotes = require('../src/socketHandlers/forumVotes');
const registerForumUnread = require('../src/socketHandlers/forumUnread');

test('forum votes, picture votes and topic mutes on SQLite', async t => {
  const db = require('../src/database').initDatabase();
  t.after(() => db.close());
  await forumChecks(t, db, require('../src/socketHandlers/permissions')(db));
});

test('forum votes, picture votes and topic mutes on PostgreSQL', {
  skip: !process.env.HAVEN_TEST_POSTGRES_URL, timeout: 60000,
}, async t => {
  const { Client } = require('../src/db/pgAddon').loadPg();
  const { PostgresDatabase } = require('../src/db/postgres');
  const { initializePostgres } = require('../src/db/postgres/schema');

  const admin = new Client({ connectionString: process.env.HAVEN_TEST_POSTGRES_URL });
  await admin.connect();
  const schema = 'haven_forum_' + crypto.randomBytes(8).toString('hex');
  await admin.query('CREATE SCHEMA "' + schema + '"');
  const url = new URL(process.env.HAVEN_TEST_POSTGRES_URL);
  url.searchParams.set('options', '-c search_path=' + schema);
  const db = new PostgresDatabase({ url: url.href });
  t.after(async () => {
    await db.close();
    await admin.query('DROP SCHEMA "' + schema + '" CASCADE');
    await admin.end();
  });
  await initializePostgres(db);
  await forumChecks(t, db, { voteChanges: new Map() });
});

async function forumChecks(t, db, extras) {
  // A stand-in for socket.io: rooms record what was broadcast, sockets what
  // they were sent directly.
  const broadcasts = [];
  const sockets = new Map();
  const io = {
    sockets: { sockets },
    to: room => ({ emit: (event, payload) => broadcasts.push({ room, event, payload }) }),
  };
  let listBroadcasts = 0;
  const ctx = { ...extras, io, db, broadcastChannelLists: () => { listBroadcasts++; } };
  function connect(user) {
    const handlers = new Map();
    const socket = { id: crypto.randomUUID(), user: { ...user }, sent: [], emit(event, payload) { this.sent.push({ event, payload }); } };
    sockets.set(socket.id, socket);
    const on = (event, handler) => handlers.set(event, handler);
    registerForumVotes(socket, ctx, on);
    registerForumUnread(socket, ctx, on);
    socket.handlers = handlers;
    socket.call = (event, data) => new Promise((resolve, reject) => {
      let replied = false;
      Promise.resolve(handlers.get(event)(data, result => { replied = true; resolve(result); }))
        .then(() => { if (!replied) resolve(undefined); }, reject);
    });
    return socket;
  }

  const account = async name => (await db.prepare("INSERT INTO users (username, password_hash) VALUES (?, 'fixture') RETURNING id, username").get(name));
  const join = (channelId, userId) => db.prepare('INSERT INTO channel_members (channel_id, user_id) VALUES (?, ?)').run(channelId, userId);
  const post = (channelId, userId, content, threadId = null, extra = {}) => db.prepare(`INSERT INTO messages
    (channel_id, user_id, content, thread_id, is_webhook, blog_comment) VALUES (?, ?, ?, ?, ?, ?) RETURNING id`)
    .get(channelId, userId, content, threadId, extra.webhook ? 1 : 0, extra.comment ? 1 : 0);
  const vote = (messageId, userId) => db.prepare('SELECT value FROM forum_votes WHERE message_id = ? AND user_id = ?').get(messageId, userId);

  const owner = await account('owner');
  const alice = await account('alice');
  const bob = await account('bob');
  const outsider = await account('outsider');
  const forum = await db.prepare("INSERT INTO channels (name, code, is_forum, forum_votes) VALUES ('Forum', 'f0000001', 1, 1) RETURNING id").get();
  const blog = await db.prepare("INSERT INTO channels (name, code, is_forum, forum_blog, forum_votes) VALUES ('Blog', 'f0000002', 1, 1, 2) RETURNING id").get();
  const plain = await db.prepare("INSERT INTO channels (name, code) VALUES ('Plain', 'f0000003') RETURNING id").get();
  for (const user of [owner, alice, bob]) for (const ch of [forum, blog, plain]) await join(ch.id, user.id);

  const aliceSocket = connect({ id: alice.id, username: alice.username, isAdmin: false });
  const aliceTab = connect({ id: alice.id, username: alice.username, isAdmin: false });
  const bobSocket = connect({ id: bob.id, username: bob.username, isAdmin: false });
  const outsiderSocket = connect({ id: outsider.id, username: outsider.username, isAdmin: false });
  const ownerSocket = connect({ id: owner.id, username: owner.username, isAdmin: true });

  await t.test('topic votes count likes, switch and take back, and reach the voter\'s other tabs', async () => {
    const topic = await post(forum.id, owner.id, 'topic');
    assert.deepEqual(await aliceSocket.call('vote-topic', { messageId: topic.id, value: 1 }),
      { success: true, messageId: topic.id, mine: 1, likes: 1, dislikes: 0 });
    assert.deepEqual(await bobSocket.call('vote-topic', { messageId: topic.id, value: 1 }),
      { success: true, messageId: topic.id, mine: 1, likes: 2, dislikes: 0 });
    assert.deepEqual(broadcasts.at(-1), { room: 'channel:f0000001', event: 'topic-votes', payload: { channelCode: 'f0000001', messageId: topic.id, likes: 2, dislikes: 0 } });
    assert.deepEqual(aliceTab.sent.at(-1), { event: 'topic-vote-mine', payload: { channelCode: 'f0000001', messageId: topic.id, value: 1 } });
    assert.equal(aliceSocket.sent.length, 0);
    // Likes only: no dislikes, and a refused vote leaves the old one alone.
    assert.deepEqual(await aliceSocket.call('vote-topic', { messageId: topic.id, value: -1 }), { error: 'Dislikes are turned off in this forum' });
    assert.equal((await vote(topic.id, alice.id)).value, 1);
    assert.deepEqual(await aliceSocket.call('vote-topic', { messageId: topic.id, value: 0 }),
      { success: true, messageId: topic.id, mine: 0, likes: 1, dislikes: 0 });
    assert.equal(await vote(topic.id, alice.id), undefined);
  });

  await t.test('topic votes refuse replies, other channels, outsiders, timeouts and a forum with votes off', async () => {
    const topic = await post(forum.id, owner.id, 'another topic');
    const reply = await post(forum.id, owner.id, 'reply', topic.id);
    const plainPost = await post(plain.id, owner.id, 'not a forum');
    const notTopic = { error: 'That is not a forum topic' };
    assert.deepEqual(await aliceSocket.call('vote-topic', { messageId: reply.id, value: 1 }), notTopic);
    assert.deepEqual(await aliceSocket.call('vote-topic', { messageId: plainPost.id, value: 1 }), notTopic);
    assert.deepEqual(await aliceSocket.call('vote-topic', { messageId: 999999, value: 1 }), notTopic);
    assert.deepEqual(await aliceSocket.call('vote-topic', { messageId: topic.id, value: 2 }), { error: 'Invalid vote' });
    assert.deepEqual(await aliceSocket.call('vote-topic', null), { error: 'Invalid request' });
    assert.deepEqual(await outsiderSocket.call('vote-topic', { messageId: topic.id, value: 1 }), { error: 'Not a member of this channel' });

    await db.prepare("INSERT INTO mutes (user_id, muted_by, expires_at) VALUES (?, ?, ?)").run(bob.id, owner.id, new Date(Date.now() + 600000).toISOString().slice(0, 19).replace('T', ' '));
    assert.deepEqual(await bobSocket.call('vote-topic', { messageId: topic.id, value: 1 }), { error: 'You are in a timeout' });
    await db.prepare('DELETE FROM mutes WHERE user_id = ?').run(bob.id);

    await db.prepare('UPDATE channels SET forum_votes = 0 WHERE id = ?').run(forum.id);
    assert.deepEqual(await aliceSocket.call('vote-topic', { messageId: topic.id, value: 1 }), { error: 'Votes are turned off in this forum' });
    await db.prepare('UPDATE channels SET forum_votes = 1 WHERE id = ?').run(forum.id);

    // The role gate closes the forum to a member without the role.
    const role = await db.prepare("INSERT INTO roles (name, level) VALUES ('Forum gate', 5) RETURNING id").get();
    await db.prepare('UPDATE channels SET role_gate = ? WHERE id = ?').run(JSON.stringify({ mode: 'any', roles: [role.id] }), forum.id);
    assert.deepEqual(await aliceSocket.call('vote-topic', { messageId: topic.id, value: 1 }), { error: 'Not a member of this channel' });
    await db.prepare('UPDATE channels SET role_gate = NULL WHERE id = ?').run(forum.id);
    assert.equal(await vote(topic.id, alice.id), undefined);
  });

  await t.test('only people who manage the forum change its vote setting', async () => {
    assert.deepEqual(await aliceSocket.call('set-forum-votes', { code: 'f0000001', mode: 'both' }),
      { error: 'You don\'t have permission to change this channel\'s settings' });
    assert.deepEqual(await ownerSocket.call('set-forum-votes', { code: 'f0000001', mode: 'sometimes' }), { error: 'Invalid setting' });
    assert.deepEqual(await ownerSocket.call('set-forum-votes', { code: 'nope', mode: 'both' }), { error: 'Invalid channel' });
    assert.deepEqual(await ownerSocket.call('set-forum-votes', { code: 'ffffffff', mode: 'both' }), { error: 'Channel not found' });
    const before = listBroadcasts;
    assert.deepEqual(await ownerSocket.call('set-forum-votes', { code: 'f0000001', mode: 'both' }), { success: true, mode: 'both' });
    assert.equal(listBroadcasts, before + 1);
    assert.deepEqual(broadcasts.at(-1), { room: 'channel:f0000001', event: 'forum-votes-mode', payload: { code: 'f0000001', mode: 'both' } });
    assert.equal((await db.prepare('SELECT forum_votes FROM channels WHERE id = ?').get(forum.id)).forum_votes, 2);
    const topic = await post(forum.id, owner.id, 'disliked topic');
    assert.deepEqual(await aliceSocket.call('vote-topic', { messageId: topic.id, value: -1 }),
      { success: true, messageId: topic.id, mine: -1, likes: 0, dislikes: 1 });
  });

  await t.test('picture votes count only the topic and its author\'s own additions in a blog forum', async () => {
    const topic = await post(blog.id, owner.id, 'photo post');
    const addition = await post(blog.id, owner.id, 'another photo', topic.id);
    const comment = await post(blog.id, alice.id, 'nice', topic.id);
    const authorComment = await post(blog.id, owner.id, 'thanks', topic.id, { comment: true });
    const relayed = await post(blog.id, owner.id, 'relayed', topic.id, { webhook: true });
    const forumTopic = await post(forum.id, owner.id, 'not a blog');
    assert.deepEqual(await aliceSocket.call('vote-piece', { messageId: topic.id, value: -1 }),
      { success: true, messageId: topic.id, mine: -1, likes: 0, dislikes: 1 });
    assert.deepEqual(await bobSocket.call('vote-piece', { messageId: addition.id, value: 1 }),
      { success: true, messageId: addition.id, mine: 1, likes: 1, dislikes: 0 });
    assert.deepEqual(broadcasts.at(-1).payload, { channelCode: 'f0000002', messageId: addition.id, likes: 1, dislikes: 0 });
    const notPiece = { error: 'That is not a picture in a blog post' };
    for (const id of [comment.id, authorComment.id, relayed.id, forumTopic.id, 999999]) {
      assert.deepEqual(await aliceSocket.call('vote-piece', { messageId: id, value: 1 }), notPiece, 'message ' + id);
    }
    assert.deepEqual(await outsiderSocket.call('vote-piece', { messageId: topic.id, value: 1 }), { error: 'Not a member of this channel' });
  });

  await t.test('muting a topic drops it from the unread count on every tab', async () => {
    const quiet = await post(forum.id, owner.id, 'quiet topic');
    await aliceSocket.call('get-forum-unread', { code: 'f0000001' });
    const before = aliceTab.sent.at(-1);
    assert.equal(before.event, 'forum-unread');
    assert.equal(before.payload.channelCode, 'f0000001');
    assert.ok(before.payload.count > 0);

    await aliceSocket.call('set-topic-mute', { topicId: quiet.id, muted: true });
    assert.deepEqual(aliceTab.sent.at(-2), { event: 'topic-muted', payload: { channelCode: 'f0000001', topicId: quiet.id, muted: true } });
    assert.deepEqual(aliceTab.sent.at(-1), { event: 'forum-unread', payload: { channelCode: 'f0000001', count: before.payload.count - 1 } });
    await aliceSocket.call('set-topic-mute', { topicId: quiet.id, muted: true }); // muting twice is harmless
    assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM forum_topic_mutes WHERE user_id = ?').get(alice.id)).n, 1);

    await aliceSocket.call('set-topic-mute', { topicId: quiet.id, muted: false });
    assert.deepEqual(aliceTab.sent.at(-1), { event: 'forum-unread', payload: { channelCode: 'f0000001', count: before.payload.count } });

    // Outsiders, replies and other channels change nothing and hear nothing.
    const reply = await post(forum.id, owner.id, 'a reply', quiet.id);
    const plainPost = await post(plain.id, owner.id, 'plain');
    const heard = outsiderSocket.sent.length + aliceTab.sent.length;
    await outsiderSocket.call('set-topic-mute', { topicId: quiet.id, muted: true });
    await outsiderSocket.call('get-forum-unread', { code: 'f0000001' });
    await aliceSocket.call('set-topic-mute', { topicId: reply.id, muted: true });
    await aliceSocket.call('set-topic-mute', { topicId: plainPost.id, muted: true });
    await aliceSocket.call('get-forum-unread', { code: 'f0000003' });
    assert.equal(outsiderSocket.sent.length + aliceTab.sent.length, heard);
    assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM forum_topic_mutes').get()).n, 0);
  });

  await t.test('votes cast together all count, and viewers see the totals only go up', async () => {
    const topic = await post(forum.id, owner.id, 'busy topic');
    const from = broadcasts.length;
    await Promise.all([aliceSocket, bobSocket, ownerSocket].map(s => s.call('vote-topic', { messageId: topic.id, value: 1 })));
    assert.deepEqual(broadcasts.slice(from).map(b => b.payload.likes), [1, 2, 3]);
  });

  await t.test('a vote that cannot be saved is reported and nobody hears of it', async () => {
    const topic = await post(forum.id, owner.id, 'unlucky topic');
    const from = broadcasts.length;
    await db.exec('ALTER TABLE forum_votes RENAME TO forum_votes_away');
    const silenced = t.mock.method(console, 'error', () => {});
    try {
      assert.deepEqual(await aliceSocket.call('vote-topic', { messageId: topic.id, value: 1 }), { error: 'Failed to save the vote' });
    } finally {
      silenced.mock.restore();
      await db.exec('ALTER TABLE forum_votes_away RENAME TO forum_votes');
    }
    assert.equal(broadcasts.length, from);
    assert.equal(await vote(topic.id, alice.id), undefined);
    assert.equal((await aliceSocket.call('vote-topic', { messageId: topic.id, value: 1 })).likes, 1);
  });

  if (db.kind === 'sqlite') {
    await t.test('SQLite answers inside the socket event, so no other handler runs in between', async () => {
      const topic = await post(forum.id, owner.id, 'one turn');
      let answer = null;
      aliceSocket.handlers.get('vote-topic')({ messageId: topic.id, value: 1 }, result => { answer = result; });
      assert.equal(answer?.likes, 1);
      const heard = aliceTab.sent.length;
      aliceSocket.handlers.get('set-topic-mute')({ topicId: topic.id, muted: true });
      assert.deepEqual(aliceTab.sent.slice(heard).map(s => s.event), ['topic-muted', 'forum-unread']);
    });
  }
}
