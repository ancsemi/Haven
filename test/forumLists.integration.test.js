'use strict';

// Forum topic lists, cards, opened topics and the blog rules for replies,
// through the real server on SQLite and on PostgreSQL
// (src/socketHandlers/forumLists.js, src/forumBlog.js).
//
//   node --test test/forumLists.integration.test.js

const assert = require('node:assert/strict');
const { onBothServers, packet, emit } = require('./bothServers');

onBothServers('forum lists and blog posts', async (t, server) => {
  const { kind, db, account, connect, channelWith } = server;
  const owner = await account('Owner', { isAdmin: true });
  const reader = await account('Reader'), helper = await account('Helper'), outsider = await account('Outsider');
  const { channel: forum, clients: [boss, socket] } = await channelWith([owner, reader, helper], 'Topics', 'e9999999', { is_forum: 1, forum_votes: 2 });
  const topic = async (userId, title, tags, at, closed = 0) => (await db.prepare(`INSERT INTO messages (channel_id, user_id, content, title, tags, closed, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING id`).get(forum.id, userId, title + ' body', title, JSON.stringify(tags), closed, at)).id;
  const addReply = async (topicId, userId, at) => (await db.prepare(`INSERT INTO messages (channel_id, user_id, content, thread_id, created_at)
    VALUES (?, ?, 'reply', ?, ?) RETURNING id`).get(forum.id, userId, topicId, at)).id;
  const vote = (messageId, userId, value) => db.prepare('INSERT INTO forum_votes (message_id, user_id, value) VALUES (?, ?, ?)').run(messageId, userId, value);
  // Posted in order one, two, three; a reply makes one the most active;
  // three has the most likes and two the fewest; two is pinned and closed.
  const one = await topic(owner.id, 'One', ['news'], '2026-01-01 10:00:00');
  const two = await topic(reader.id, 'Two', ['news', 'help'], '2026-01-02 10:00:00', 1);
  const three = await topic(owner.id, 'Three', ['help'], '2026-01-03 10:00:00');
  const reply = await addReply(one, owner.id, '2026-01-04 10:00:00');
  await vote(three, owner.id, 1);
  await vote(three, reader.id, 1);
  await vote(two, owner.id, -1);
  await db.prepare('INSERT INTO pinned_messages (message_id, channel_id, pinned_by) VALUES (?, ?, ?)').run(two, forum.id, owner.id);
  await db.prepare('INSERT INTO forum_topic_mutes (user_id, topic_id) VALUES (?, ?)').run(reader.id, three);
  await db.prepare('INSERT INTO thread_reads (user_id, thread_id, last_read_reply_id) VALUES (?, ?, ?)').run(reader.id, one, reply);

  const topics = async (query, client = socket) => (await emit(client, 'get-messages', 'message-history', { code: forum.code, ...query })).messages;
  const ids = async query => (await topics(query)).map(message => message.id);
  const open = parentId => emit(socket, 'get-thread-messages', 'thread-messages', { parentId });

  await t.test('topics come by activity, date or likes, from a cursor and by tag', async () => {
    // The first page leads with the pinned topic, and the client shows the
    // page oldest first; a page after a cursor comes oldest first already.
    assert.deepEqual(await ids({}), [three, one, two]);
    assert.deepEqual(await ids({ sort: 'created' }), [one, three, two]);
    assert.deepEqual(await ids({ sort: 'created', before: three }), [one, two]);
    assert.deepEqual(await ids({ sort: 'top', before: three }), [two, one]);
    assert.deepEqual(await ids({ before: one }), [two, three]);
    assert.deepEqual(await ids({ before: one, limit: 1 }), [three]);
    assert.deepEqual(await ids({ after: three }), [one]);
    assert.deepEqual(await ids({ sort: 'top', after: two }), [one, three]);
    assert.deepEqual(await ids({ before: 999999 }), []);
    assert.deepEqual(await ids({ tags: ['help'] }), [three, two]);
    assert.deepEqual(await ids({ tags: ['news', 'help'], tagMode: 'all' }), [two]);
    assert.deepEqual(await ids({ tags: ['missing'] }), []);
    // The preview does not open a list at a linked message yet.
    if (kind === 'sqlite') assert.deepEqual(await ids({ sort: 'created', around: two }), [one, two, three]);
  });

  await t.test('topics with the same time or likes keep one order across pages', async () => {
    const tied = [];
    for (const name of ['a', 'b', 'c']) tied.push(await topic(owner.id, name, ['tied'], '2025-01-01 10:00:00'));
    for (const sort of ['active', 'created', 'top']) {
      assert.deepEqual(await ids({ sort, tags: ['tied'], before: tied[2] }), [tied[0], tied[1]], sort);
      assert.deepEqual(await ids({ sort, tags: ['tied'], after: tied[0] }), [tied[1], tied[2]], sort);
    }
    await db.prepare('DELETE FROM messages WHERE id IN (?, ?, ?)').run(...tied);
  });

  await t.test('a card shows votes, unread, mute, closed, co-hosts and the last editor', async () => {
    const byId = new Map((await topics({})).map(message => [message.id, message]));
    const card = id => {
      const { title, tags, closed, votes, thread } = byId.get(id);
      return { title, tags, closed, votes, count: thread.count, unread: thread.unread, muted: !!thread.muted, newCount: thread.newCount };
    };
    assert.deepEqual(card(one), { title: 'One', tags: ['news'], closed: false, votes: { likes: 0, dislikes: 0, mine: 0 }, count: 1, unread: false, muted: false, newCount: undefined });
    assert.deepEqual(card(two), { title: 'Two', tags: ['news', 'help'], closed: true, votes: { likes: 0, dislikes: 1, mine: 0 }, count: 0, unread: false, muted: false, newCount: undefined });
    assert.deepEqual(card(three), { title: 'Three', tags: ['help'], closed: false, votes: { likes: 2, dislikes: 0, mine: 1 }, count: 0, unread: true, muted: true, newCount: undefined });
    for (const extra of ['score', 'cohosts', 'edited_by_name', 'welcomeName']) assert.equal(extra in byId.get(three), false, extra);
    assert.equal(byId.get(two).pinned, true);

    await db.prepare('INSERT INTO topic_cohosts (topic_id, user_id, credited) VALUES (?, ?, 0), (?, ?, 1)').run(three, helper.id, three, outsider.id);
    await db.prepare('UPDATE messages SET edited_by = ? WHERE id = ?').run(outsider.id, three);
    await db.prepare('UPDATE messages SET edited_by = user_id WHERE id = ?').run(one);
    const find = async client => (await topics({}, client)).find(message => message.id === three);
    const seen = await find(socket);
    assert.deepEqual([seen.cohosts, seen.edited_by_name], [[{ id: outsider.id, name: 'Outsider', credited: true }], 'Outsider']);
    assert.deepEqual((await find(boss)).cohosts.map(host => host.name), ['Helper', 'Outsider']);
    assert.equal((await topics({})).find(message => message.id === one).edited_by_name, undefined);
  });

  await t.test('an opened topic says whether it is closed, and in blog mode what belongs to the post', async () => {
    const closed = await open(two);
    assert.deepEqual([closed.closed, closed.blog, closed.parentContent, closed.messages], [true, false, 'Two body', []]);
    const opened = await open(one);
    assert.deepEqual([opened.closed, opened.blog, opened.pieceVotes, opened.messages.map(message => message.id)], [false, false, undefined, [reply]]);
    assert.equal('post_part' in opened.messages[0], false);

    // A card counts the comments, not the author's own additions.
    await db.prepare('UPDATE channels SET forum_blog = 1 WHERE id = ?').run(forum.id);
    const comment = await addReply(one, reader.id, '2026-01-05 10:00:00');
    await vote(reply, reader.id, 1);
    const blog = new Map((await topics({})).map(message => [message.id, message]));
    assert.deepEqual([blog.get(one).thread.comments, blog.get(one).thread.unread, blog.get(three).thread.comments], [1, true, 0]);
    const post = await open(one);
    assert.deepEqual([post.blog, post.blogPicsOnly, post.closed], [true, false, false]);
    assert.deepEqual(post.messages.map(message => [message.id, message.post_part]), [[reply, true], [comment, false]]);
    assert.deepEqual(post.pieceVotes, { [one]: { likes: 0, dislikes: 0, mine: 0 }, [reply]: { likes: 1, dislikes: 0, mine: 1 } });
  });

  await t.test('a blog sorts replies into the post and its comments, and can keep comments to pictures', async () => {
    await db.prepare('UPDATE channels SET forum_blog = 1, forum_blog_pics_only = 1 WHERE id = ?').run(forum.id);
    const send = async (client, data) => {
      const heard = packet(socket, 'new-thread-message', d => d.message.content === data.content);
      const count = packet(socket, 'thread-updated', d => d.parentId === data.parentId);
      client.emit('send-thread-message', data);
      const { message } = await heard;
      return { id: message.id, part: message.post_part, comments: (await count).thread.comments };
    };
    const refused = data => emit(socket, 'send-thread-message', 'error-msg', { parentId: three, content: 'loose', ...data });
    assert.match(await refused({}), /comments go on a picture/);
    const addition = await send(boss, { parentId: three, content: 'more of the post' });
    assert.deepEqual([addition.part, addition.comments], [true, 0]);
    const onTopic = await send(socket, { parentId: three, content: 'on the first picture', replyTo: three });
    assert.deepEqual([onTopic.part, onTopic.comments], [false, 1]);
    const onAddition = await send(socket, { parentId: three, content: 'on the second picture', replyTo: addition.id });
    assert.deepEqual([onAddition.part, onAddition.comments], [false, 2]);
    const answer = await send(boss, { parentId: three, content: 'author answers', replyTo: onTopic.id });
    assert.deepEqual([answer.part, answer.comments], [false, 3]);
    const opening = await send(boss, { parentId: three, content: 'author comments', replyTo: three, asComment: true });
    assert.deepEqual([opening.part, opening.comments], [false, 4]);
    const pointed = await send(boss, { parentId: three, content: 'author adds', replyTo: three });
    assert.deepEqual([pointed.part, pointed.comments], [true, 4]);
    const loose = await addReply(three, reader.id, '2026-01-06 10:00:00');
    assert.match(await refused({ replyTo: loose }), /comments go on a picture/);
    // An answer to a comment counts as on a picture only if that comment is.
    const onLoose = await addReply(three, reader.id, '2026-01-06 11:00:00');
    await db.prepare('UPDATE messages SET reply_to = ? WHERE id = ?').run(loose, onLoose);
    assert.match(await refused({ replyTo: onLoose }), /comments go on a picture/);
    assert.equal((await send(socket, { parentId: three, content: 'on a comment', replyTo: onTopic.id })).part, false);
    assert.equal((await open(three)).blogPicsOnly, true);
  });

  await t.test('only members read a forum', async () => {
    const stranger = await connect(outsider.token);
    assert.match(await emit(stranger, 'get-messages', 'error-msg', { code: forum.code }), /not a member/i);
  });
});
