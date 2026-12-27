'use strict';

// Polls, topic edits and read markers through the real server, on SQLite and
// on PostgreSQL (src/socketHandlers/polls.js, forumTopics.js, readMarkers.js).
//
//   node --test test/pollsAndTopics.integration.test.js

const assert = require('node:assert/strict');
const { onBothServers, packet, emit } = require('./bothServers');

onBothServers('polls, topic edits and read markers', async (t, server) => {
  const { db, account, connect, channelWith, drain } = server;
  const admin = await account('Boss', { isAdmin: true });
  const author = await account('Author');
  const member = await account('Voter');
  const outsider = await account('Outsider');
  const named = { user_id: member.id, username: 'Voter' };
  const count = async (sql, ...args) => (await db.prepare(`SELECT COUNT(*) AS n FROM ${sql}`).get(...args)).n;

  await t.test('polls are created, voted on and shown in history as each member sees them', async () => {
    const { channel, clients: [creator, voter, moderator] } = await channelWith([author, member, admin], 'Polls', 'e0011001');
    const update = (client, messageId, total) => packet(client, 'poll-updated', data => data.messageId === messageId && (total === undefined || data.totalVotes === total));
    const cast = async (client, event, messageId, optionIndex, watcher = creator) => {
      const seen = update(watcher, messageId);
      client.emit(event, { messageId, optionIndex });
      return seen;
    };

    // Blank answers and pictures that are not uploads here are dropped, and
    // @everyone is defused for someone who may not ping everyone.
    const { message: poll } = await emit(creator, 'send-message', 'new-message', { code: channel.code, content: 'before the poll' })
      .then(() => emit(creator, 'create-poll', 'new-message', {
        question: ' Lunch @everyone? ', options: ['Pizza', '  ', 'Tacos', 'Soup'],
        images: ['/uploads/a.png', '/uploads/b.png', 'javascript:alert(1)', '/uploads/c.png'], columns: 3,
      }));
    assert.equal(poll.content, '📊 Poll: Lunch @​everyone?');
    assert.deepEqual(poll.poll, {
      question: 'Lunch @​everyone?', options: ['Pizza', 'Tacos', 'Soup'], multiVote: false, anonymous: false,
      images: ['/uploads/a.png', null, '/uploads/c.png'], columns: 3, votes: { 0: [], 1: [], 2: [] }, totalVotes: 0,
    });
    const stored = await db.prepare('SELECT content, poll_data FROM messages WHERE id = ?').get(poll.id);
    assert.deepEqual(JSON.parse(stored.poll_data).options, ['Pizza', 'Tacos', 'Soup']);
    creator.emit('create-poll', { question: 'One answer only', options: ['Yes'] });
    await drain(creator);
    assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM messages WHERE channel_id = ? AND poll_data IS NOT NULL').get(channel.id)).n, 1);

    // A single-choice poll moves the vote; taking it back empties it.
    assert.deepEqual(await cast(voter, 'vote-poll', poll.id, 0),
      { channelCode: channel.code, messageId: poll.id, totalVotes: 1, votes: { 0: [named], 1: [], 2: [] } });
    assert.deepEqual((await cast(voter, 'vote-poll', poll.id, 2)).votes, { 0: [], 1: [], 2: [named] });
    assert.deepEqual((await cast(voter, 'unvote-poll', poll.id, 2)).totalVotes, 0);
    voter.emit('vote-poll', { messageId: poll.id, optionIndex: 3 });
    await drain(voter);
    assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM poll_votes WHERE message_id = ?').get(poll.id)).n, 0);

    // In an anonymous poll each member sees only their own name.
    const { message: secret } = await emit(creator, 'create-poll', 'new-message', {
      question: 'Which days?', options: ['Monday', 'Tuesday'], multiVote: true, anonymous: true,
    });
    await cast(voter, 'vote-poll', secret.id, 0);
    await cast(voter, 'vote-poll', secret.id, 1);
    const voterView = update(voter, secret.id, 3);
    const creatorView = await cast(moderator, 'vote-poll', secret.id, 0);
    const blank = { user_id: 0, username: '' };
    assert.deepEqual([creatorView.totalVotes, creatorView.votes], [3, { 0: [blank, blank], 1: [blank] }]);
    assert.deepEqual((await voterView).votes, { 0: [named, blank], 1: [named] });

    const history = (await emit(voter, 'get-messages', 'message-history', { code: channel.code })).messages;
    const byId = new Map(history.map(message => [message.id, message]));
    assert.deepEqual(byId.get(secret.id).poll, {
      question: 'Which days?', options: ['Monday', 'Tuesday'], multiVote: true, anonymous: true,
      votes: { 0: [named, blank], 1: [named] }, totalVotes: 3,
    });
    assert.equal(byId.get(poll.id).poll.totalVotes, 0);
    assert.equal(history.find(message => message.content === 'before the poll').poll, undefined);

    // Someone removed from the channel can no longer vote.
    await db.prepare('DELETE FROM channel_members WHERE channel_id = ? AND user_id = ?').run(channel.id, member.id);
    voter.emit('unvote-poll', { messageId: secret.id, optionIndex: 0 });
    await drain(voter);
    assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM poll_votes WHERE message_id = ? AND user_id = ?').get(secret.id, member.id)).n, 2);
  });

  await t.test('polls follow the channel\'s rules', async st => {
    // Posting is flood limited per account, so the two halves use their own.
    const ruled = await account('Ruled'), slowed = await account('Slowed');
    const { channel, clients: [creator, slow, boss] } = await channelWith([ruled, slowed, admin], 'Poll rules', 'e0011002');
    const request = { question: 'Well?', options: ['Yes', 'No'] };
    const refused = (data = request, client = creator) => emit(client, 'create-poll', 'error-msg', data);
    const set = async values => {
      for (const [column, value] of Object.entries(values)) await db.prepare(`UPDATE channels SET ${column} = ? WHERE id = ?`).run(value, channel.id);
    };
    // A line for Everyone in the channel's access list, while the check runs.
    const without = async (permission, check) => {
      await db.prepare('INSERT INTO channel_access (channel_id, permission, allowed) VALUES (?, ?, 0)').run(channel.id, permission);
      await check();
      await db.prepare('DELETE FROM channel_access WHERE channel_id = ? AND permission = ?').run(channel.id, permission);
    };
    const rule = (name, check) => st.test(name, async () => {
      const before = await count('messages WHERE channel_id = ?', channel.id);
      await check();
      assert.equal(await count('messages WHERE channel_id = ?', channel.id), before, 'nothing was posted');
    });
    await rule('text off', async () => {
      await set({ text_enabled: 0 });
      assert.equal(await refused(), 'Polls are not allowed when text is disabled');
      await set({ text_enabled: 1 });
    });
    await rule('pictures need media on', async () => {
      await set({ media_enabled: 0 });
      assert.equal(await refused({ ...request, images: ['/uploads/a.png'] }), 'Media uploads are disabled in this channel');
      await set({ media_enabled: 1 });
    });
    await rule('pictures need uploading there', () => without('upload_files', async () => {
      assert.equal(await refused({ ...request, images: ['/uploads/a.png'] }), 'You can\'t post files in this channel');
    }));
    await rule('read-only', () => without('send_messages', async () => {
      assert.equal(await refused(), 'This channel is read-only');
    }));
    await rule('sending taken from one person', async () => {
      await db.prepare("INSERT INTO channel_access (channel_id, user_id, permission, allowed) VALUES (?, ?, 'send_messages', 0)").run(channel.id, ruled.id);
      assert.equal(await refused(), 'This channel is read-only');
      await db.prepare('DELETE FROM channel_access WHERE channel_id = ? AND user_id = ?').run(channel.id, ruled.id);
    });
    await rule('timeout', async () => {
      await db.prepare('INSERT INTO mutes (user_id, muted_by, expires_at) VALUES (?, ?, ?)')
        .run(ruled.id, admin.id, new Date(Date.now() + 600000).toISOString().slice(0, 19).replace('T', ' '));
      assert.match(await refused(), /^You are in a timeout for \d+ more minutes$/);
      await db.prepare('DELETE FROM mutes WHERE user_id = ?').run(ruled.id);
    });
    await st.test('nobody votes or takes a vote back during a timeout', async () => {
      const { message: poll } = await emit(boss, 'create-poll', 'new-message', request);
      const votes = async () => (await db.prepare('SELECT option_index FROM poll_votes WHERE message_id = ? AND user_id = ?').all(poll.id, slowed.id)).map(v => v.option_index);
      const cast = () => { const seen = packet(boss, 'poll-updated', d => d.messageId === poll.id); slow.emit('vote-poll', { messageId: poll.id, optionIndex: 0 }); return seen; };
      await cast();
      await db.prepare('INSERT INTO mutes (user_id, muted_by, expires_at) VALUES (?, ?, ?)')
        .run(slowed.id, admin.id, new Date(Date.now() + 600000).toISOString().slice(0, 19).replace('T', ' '));
      for (const [event, optionIndex] of [['vote-poll', 1], ['unvote-poll', 0]]) {
        assert.match(await emit(slow, event, 'error-msg', { messageId: poll.id, optionIndex }), /^You are in a timeout for \d+ more minutes$/);
      }
      assert.deepEqual(await votes(), [0], 'the vote cast before the timeout stands');
      await db.prepare('DELETE FROM mutes WHERE user_id = ?').run(slowed.id);
      await emit(slow, 'unvote-poll', 'poll-updated', { messageId: poll.id, optionIndex: 0 });
      assert.deepEqual(await votes(), []);
    });
    await rule('seeing the channel', () => without('see_channel', async () => {
      assert.equal(await refused(), 'Not a member of this channel');
    }));
    await rule('blocked link', async () => {
      const told = new Promise(resolve => creator.once('automod-refused', resolve));
      assert.ok(await refused({ question: 'Look?', options: ['https://not-allowed.example/x', 'No'] }));
      assert.deepEqual(await told, { surface: 'message' });
    });
    await st.test('slow mode counts polls, one clock per person', async () => {
      await set({ slow_mode_interval: 60 });
      await emit(slow, 'create-poll', 'new-message', request);
      assert.match(await refused(request, slow), /^Slow mode: wait \d+s before sending another message$/);
      await emit(boss, 'create-poll', 'new-message', request);
      await emit(boss, 'create-poll', 'new-message', request);
      await set({ slow_mode_interval: 0 });
    });
    await st.test('the poster\'s own poll is read', async () => {
      const { message } = await emit(slow, 'create-poll', 'new-message', request);
      await drain(slow);
      const mark = await db.prepare('SELECT last_read_message_id AS n FROM read_positions WHERE user_id = ? AND channel_id = ?').get(slowed.id, channel.id);
      assert.equal(mark.n, message.id);
      assert.ok(Math.abs(Date.now() - Date.parse(message.created_at)) < 60000, 'created_at is UTC with its zone');
    });
  });

  await t.test('topics are edited by their author and moderators only', async () => {
    const { channel, clients: [writer, peer, moderator] } = await channelWith([author, member, admin], 'Topics', 'e0011003',
      { is_forum: 1, forum_tags: JSON.stringify([{ name: 'news' }, { name: 'help' }]) });
    const topic = await db.prepare("INSERT INTO messages (channel_id, user_id, content, title, nsfw) VALUES (?, ?, 'post', 'Old', 1) RETURNING id").get(channel.id, author.id);
    const reply = await db.prepare("INSERT INTO messages (channel_id, user_id, content, thread_id) VALUES (?, ?, 'reply', ?) RETURNING id").get(channel.id, author.id, topic.id);
    const row = () => db.prepare('SELECT title, tags, closed, nsfw FROM messages WHERE id = ?').get(topic.id);
    const refused = (client, data) => emit(client, 'set-topic-meta', 'error-msg', { messageId: topic.id, title: 'Mine now', ...data });

    // Everyone holds it on a new server.
    await db.prepare("DELETE FROM everyone_permissions WHERE permission = 'edit_own_messages'").run();
    assert.match(await refused(writer), /permission to edit messages/);
    const role = await db.prepare("INSERT INTO roles (name, level) VALUES ('Editors', 1) RETURNING id").get();
    await db.prepare("INSERT INTO role_permissions (role_id, permission, allowed) VALUES (?, 'edit_own_messages', 1)").run(role.id);
    await db.prepare('INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)').run(author.id, role.id);

    const seen = packet(peer, 'topic-updated');
    writer.emit('set-topic-meta', { messageId: topic.id, title: '  New \n title ', tags: ['help', 'bogus', 'help'], closed: true });
    assert.deepEqual(await seen, { channelCode: channel.code, messageId: topic.id, title: 'New title', tags: ['help'], closed: true, nsfw: true });
    assert.deepEqual(await row(), { title: 'New title', tags: '["help"]', closed: 1, nsfw: 1 });

    const notTopic = 'Not a forum topic';
    assert.equal(await refused(peer), "You don't have permission to edit this topic");
    assert.equal(await refused(writer, { messageId: reply.id }), notTopic);
    assert.equal(await refused(writer, { messageId: 999999 }), notTopic);
    assert.equal(await refused(await connect(outsider.token)), notTopic);
    await db.prepare('UPDATE messages SET is_archived = 1 WHERE id = ?').run(topic.id);
    assert.equal(await refused(writer), 'This message is protected. Unprotect it first.');
    await db.prepare('UPDATE messages SET is_archived = 0 WHERE id = ?').run(topic.id);
    assert.equal((await row()).title, 'New title');

    // A moderator's edit leaves closed and NSFW alone when not sent, and is audited.
    const moderated = packet(writer, 'topic-updated');
    moderator.emit('set-topic-meta', { messageId: topic.id, title: 'Moderated' });
    assert.deepEqual(await moderated, { channelCode: channel.code, messageId: topic.id, title: 'Moderated', tags: [], closed: true, nsfw: true });
    await drain(moderator);
    const audit = await db.prepare("SELECT target_id, target_name, details FROM audit_log WHERE action = 'topic_edit'").all();
    assert.deepEqual(audit.map(entry => [entry.target_id, entry.target_name, JSON.parse(entry.details)]),
      [[topic.id, 'Author', { channel: 'Topics', title: 'Moderated', tags: [], closed: true }]]);

    // The author closed it, so the author may reopen it. Once a moderator has
    // closed it, the author may still retitle it but not open it again.
    const closedState = async () => {
      const { messages } = await emit(writer, 'get-messages', 'message-history', { code: channel.code });
      const shown = messages.find(message => message.id === topic.id);
      assert.equal('closed_by' in shown, false, 'who closed it is not sent');
      return [shown.closed, shown.closedByMod === true];
    };
    // Each edit has its own title, so a late packet from the one before is not taken for it.
    let edits = 0;
    const edit = (client, data) => {
      const title = `State ${++edits}`;
      const seen = packet(client, 'topic-updated', update => update.title === title);
      client.emit('set-topic-meta', { messageId: topic.id, title, ...data });
      return seen;
    };
    assert.deepEqual(await closedState(), [true, false]);
    assert.equal((await edit(writer, { closed: false })).closed, false);
    assert.equal((await edit(moderator, { closed: true })).closedByMod, true);
    assert.equal(await refused(writer, { closed: false }), 'A moderator closed this topic, so only a moderator can reopen it');
    assert.equal((await edit(writer, { closed: true })).closedByMod, true, 'closing it again does not take it over');
    assert.equal(await refused(writer, { closed: false }), 'A moderator closed this topic, so only a moderator can reopen it');
    assert.deepEqual(await closedState(), [true, true]);
    assert.equal('closedByMod' in (await edit(moderator, { closed: false })), false);
    await edit(writer, { closed: true });
    assert.deepEqual(await closedState(), [true, false]);

    // The mark a moderator set stays put for the author.
    await db.prepare('UPDATE messages SET nsfw_by = ? WHERE id = ?').run(admin.id, topic.id);
    assert.equal(await refused(writer, { nsfw: false }), "You can't change the NSFW mark on this message");
  });

  await t.test('read markers reach the account\'s other devices and nobody else', async () => {
    const { channel, clients: [desk, peer] } = await channelWith([author, member], 'Reads', 'e0011004');
    const laptop = await connect(author.token);
    const post = (threadId = null) => db.prepare("INSERT INTO messages (channel_id, user_id, content, thread_id) VALUES (?, ?, 'x', ?) RETURNING id").get(channel.id, member.id, threadId);
    const first = await post(), last = await post(), reply = await post(first.id);
    let strayed = 0;
    for (const event of ['channel-read', 'thread-read']) peer.on(event, () => { strayed++; });

    let heard = packet(laptop, 'channel-read');
    desk.emit('mark-read', { code: channel.code, messageId: first.id });
    assert.deepEqual(await heard, { channelCode: channel.code, messageId: first.id });
    // Thread replies have their own markers, so the channel stops at `last`.
    heard = packet(laptop, 'channel-read');
    desk.emit('mark-read-channel', { code: channel.code });
    assert.deepEqual(await heard, { channelCode: channel.code, messageId: last.id });
    const all = [];
    laptop.on('channel-read', read => all.push(read));
    assert.ok((await desk.timeout(10000).emitWithAck('mark-all-read', {})).ok);
    await drain(laptop);
    assert.ok(all.some(read => read.channelCode === channel.code && read.messageId === last.id));

    const state = client => client.timeout(10000).emitWithAck('get-thread-read-state', { parentIds: [first.id] });
    assert.deepEqual(await state(desk), { reads: { [first.id]: 0 } });
    heard = packet(laptop, 'thread-read');
    desk.emit('mark-thread-read', { parentId: first.id });
    assert.deepEqual(await heard, { channelCode: channel.code, parentId: first.id });
    assert.deepEqual(await state(desk), { reads: { [first.id]: reply.id } });
    assert.deepEqual(await state(await connect(outsider.token)), { reads: {} });

    // A gate the member no longer passes hides the thread too.
    const role = await db.prepare("INSERT INTO roles (name, level) VALUES ('Read gate', 5) RETURNING id").get();
    await db.prepare('UPDATE channels SET role_gate = ? WHERE id = ?').run(JSON.stringify({ mode: 'any', roles: [role.id] }), channel.id);
    assert.deepEqual(await state(desk), { reads: {} });
    await drain(peer);
    assert.equal(strayed, 0);
  });
});
