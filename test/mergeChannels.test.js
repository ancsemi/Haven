'use strict';

/**
 * "Merge into...": the admin folds a channel into another, for the duplicates
 * a Ferry import leaves next to channels copied by hand (src/mergeChannels.js
 * and socketHandlers/channelMerge.js), through the real server on SQLite and
 * on PostgreSQL.
 *
 *   node --test test/mergeChannels.test.js
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const { onBothServers, packet } = require('./bothServers');
const { normalize } = require('../src/mergeChannels');

const ask = (client, event, data) => client.timeout(10000).emitWithAck(event, data);
const previewOf = (sock, fromCode, toCode) => ask(sock, 'merge-channels-preview', { fromCode, toCode });
const merge = (sock, fromCode, toCode, dropReposts = []) => ask(sock, 'merge-channels', { fromCode, toCode, dropReposts });

test('re-posts match on text the way a paste leaves it', () => {
  assert.equal(normalize('  hello\n\n  there  '), 'hello there');
  assert.equal(normalize(null), '');
});

onBothServers('merging a Ferry import into the channel copied by hand', async (t, server) => {
  const { db, account, connect } = server;
  const admin = await account('Admin', { isAdmin: true });
  const bob = await account('Bob'), carol = await account('Carol');
  const [A, B, C] = await Promise.all([admin, bob, carol].map(person => connect(person.token)));

  let codes = 0;
  async function makeChannel(name, people = [admin, bob]) {
    const code = 'b' + String(++codes).padStart(7, '0');
    const { id } = await db.prepare('INSERT INTO channels (name, code, created_by) VALUES (?, ?, ?) RETURNING id').get(name, code, admin.id);
    for (const person of people) await db.prepare('INSERT INTO channel_members (channel_id, user_id) VALUES (?, ?)').run(id, person.id);
    return { id, code };
  }
  const post = async (channelId, { userId = null, content, at, discordId = null, threadId = null, replyTo = null, author = null }) =>
    (await db.prepare(`INSERT INTO messages (channel_id, user_id, content, created_at, discord_message_id, thread_id, reply_to, webhook_username, imported_from)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`)
      .get(channelId, userId, content, at, discordId, threadId, replyTo, author, userId ? null : 'discord')).id;
  const row = id => db.prepare('SELECT channel_id, thread_id, reply_to FROM messages WHERE id = ?').get(id);
  const exists = async channel => !!await db.prepare('SELECT 1 FROM channels WHERE id = ?').get(channel.id);

  await t.test('only the admin can merge', async () => {
    const x = await makeChannel('x');
    const y = await makeChannel('y');
    assert.match((await previewOf(B, x.code, y.code)).error, /admin/);
    assert.match((await merge(B, x.code, y.code)).error, /admin/);
    assert.ok(await exists(x));
    assert.equal((await merge(A, x.code, 'nope')).error, 'Invalid channels');
    assert.equal((await merge(A, x.code, 'ffff0000')).error, 'Channel not found');
  });

  await t.test('the two histories become one, each Discord message once', async () => {
    const hand = await makeChannel('general');          // copied by hand, had a Ferry link
    const imported = await makeChannel('general-2', [admin, bob, carol]);    // made by the history import

    // The hand-made copy: its own chat, a paste of a Discord message, and a
    // message Ferry relayed while it was linked.
    const live = await post(hand.id, { userId: bob.id, content: 'said in Haven', at: '2026-10-01 10:00:00' });
    const pasted = await post(hand.id, { userId: admin.id, content: 'welcome   to the guild', at: '2026-09-20 09:00:00' });
    const relayedHere = await post(hand.id, { content: 'raid tonight', at: '2026-09-15 20:00:00', discordId: '1000000000000000003', author: 'Kira' });
    // An older relay with only the Ferry map to say which Discord message it is.
    const mappedHere = await post(hand.id, { content: 'gg', at: '2026-09-16 20:00:00', author: 'Kira' });
    await db.prepare("INSERT INTO ferry_message_map (haven_message_id, discord_message_id, discord_channel_id) VALUES (?, '1000000000000000004', '900000000000000001')").run(mappedHere);

    // The import: the same Discord history.
    const original = await post(imported.id, { content: 'welcome to the guild', at: '2023-01-01 12:00:00', discordId: '1000000000000000001', author: 'Kira' });
    const old = await post(imported.id, { content: 'first!', at: '2023-01-01 12:01:00', discordId: '1000000000000000002', author: 'Sam' });
    const dupe = await post(imported.id, { content: 'raid tonight', at: '2026-09-15 20:00:00', discordId: '1000000000000000003', author: 'Kira' });
    const dupeReply = await post(imported.id, { content: 'count me in', at: '2026-09-15 20:05:00', discordId: '1000000000000000005', author: 'Sam', threadId: dupe });
    const answersDupe = await post(imported.id, { content: 'same', at: '2026-09-15 20:06:00', discordId: '1000000000000000006', author: 'Lee', replyTo: dupe });
    const mappedThere = await post(imported.id, { content: 'gg', at: '2026-09-16 20:00:00', discordId: '1000000000000000004', author: 'Kira' });
    await db.prepare("INSERT INTO reactions (message_id, user_id, emoji) VALUES (?, ?, '🔥')").run(dupe, bob.id);
    await db.prepare("INSERT INTO reactions (message_id, user_id, emoji) VALUES (?, ?, '🔥')").run(relayedHere, bob.id);
    await db.prepare("INSERT INTO reactions (message_id, user_id, emoji) VALUES (?, ?, '👍')").run(dupe, admin.id);
    await db.prepare('INSERT INTO pinned_messages (message_id, channel_id, pinned_by) VALUES (?, ?, ?)').run(dupe, imported.id, admin.id);
    // Ferry knew the dropped copy too, under the Discord id both share.
    await db.prepare("INSERT INTO ferry_message_map (haven_message_id, discord_message_id, discord_channel_id) VALUES (?, '1000000000000000004', '900000000000000001')").run(mappedThere);

    // The import's setup that should come along, and the hand copy's that stays.
    await db.prepare("UPDATE channels SET discord_channel_id = '900000000000000001', topic = 'imported topic' WHERE id = ?").run(imported.id);
    await db.prepare("UPDATE channels SET topic = 'my topic' WHERE id = ?").run(hand.id);
    await db.prepare("INSERT INTO ferry_links (channel_id, guild_id, discord_channel_id) VALUES (?, '800000000000000001', '900000000000000001')").run(hand.id);
    await db.prepare("INSERT INTO ferry_links (channel_id, guild_id, discord_channel_id) VALUES (?, '800000000000000001', '900000000000000001')").run(imported.id);
    await db.prepare("INSERT INTO ferry_links (channel_id, guild_id, discord_channel_id) VALUES (?, '800000000000000001', '900000000000000002')").run(imported.id);
    await db.prepare("INSERT INTO webhooks (channel_id, name, token) VALUES (?, 'raid-bot', 'tok-merge-test')").run(imported.id);
    await db.prepare("INSERT INTO scheduled_messages (user_id, channel_id, content, send_at) VALUES (?, ?, 'later', '2099-01-01T00:00:00.000Z')").run(bob.id, imported.id);

    // Bob had read all of the hand copy; the imported history must not read
    // as new to him.
    await db.prepare('INSERT INTO read_positions (user_id, channel_id, last_read_message_id) VALUES (?, ?, ?)').run(bob.id, hand.id, mappedHere);

    const p = await previewOf(A, imported.code, hand.code);
    assert.deepEqual(p.counts, { messages: 6, duplicates: 2, webhooks: 1, scheduled: 1, roleMenus: 0, ferryLinks: 2 }, 'one duplicate by discord id, one through the Ferry map');
    assert.equal(p.repostCount, 1);
    assert.equal(p.reposts[0].drop.id, pasted);
    assert.deepEqual(p.reposts[0].keep, { id: original, inSource: true, author: 'Kira', at: '2023-01-01 12:00:00', content: 'welcome to the guild' });

    // Bob may open the merged channel and is told where it went; Carol is
    // not a member there and only hears that it is gone.
    for (const client of [B, C]) client.emit('enter-channel', { code: imported.code });
    await Promise.all([packet(B, 'online-users'), packet(C, 'online-users')]);
    const told = packet(B, 'channel-merged');
    const toldCarol = packet(C, 'channel-merged');
    const reload = packet(A, 'messages-received', data => data.channelCode === hand.code);
    A.emit('enter-channel', { code: hand.code });
    await packet(A, 'online-users');
    const r = await merge(A, imported.code, hand.code, [pasted]);
    assert.ok(r.success, JSON.stringify(r));
    assert.deepEqual({ moved: r.moved, duplicates: r.duplicates, reposts: r.reposts }, { moved: 4, duplicates: 2, reposts: 1 });
    assert.deepEqual(await told, { code: imported.code, into: hand.code, name: 'general' });
    assert.deepEqual(await toldCarol, { code: imported.code });
    assert.deepEqual(await reload, { channelCode: hand.code, messageIds: [] });

    assert.equal(await exists(imported), false, 'the import is gone');
    const ch = await db.prepare('SELECT topic, discord_channel_id FROM channels WHERE id = ?').get(hand.id);
    assert.equal(ch.topic, 'my topic', 'the hand copy keeps its setup');
    assert.equal(ch.discord_channel_id, '900000000000000001', 'a later history import finds the merged channel');

    for (const id of [live, relayedHere, mappedHere, original, old, dupeReply, answersDupe]) assert.equal((await row(id)).channel_id, hand.id, `message ${id} is in the merged channel`);
    for (const id of [pasted, dupe, mappedThere]) assert.equal(await row(id), undefined, `message ${id} went`);
    assert.equal((await row(dupeReply)).thread_id, relayedHere, 'the reply hangs from the copy that stayed');
    assert.equal((await row(answersDupe)).reply_to, relayedHere, 'the answer points at the copy that stayed');
    const reactions = await db.prepare('SELECT user_id, emoji FROM reactions WHERE message_id = ? ORDER BY emoji').all(relayedHere);
    assert.deepEqual(reactions.map(r => [r.user_id, r.emoji]), [[admin.id, '👍'], [bob.id, '🔥']], 'the reactions came along, once each');
    assert.deepEqual(await db.prepare('SELECT message_id, channel_id FROM pinned_messages WHERE pinned_by = ?').get(admin.id), { message_id: relayedHere, channel_id: hand.id }, 'the pin came along');
    assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM messages WHERE channel_id = ? AND discord_message_id = ?').get(hand.id, '1000000000000000003')).n, 1);
    assert.deepEqual((await db.prepare("SELECT haven_message_id FROM ferry_message_map WHERE discord_message_id = '1000000000000000004'").all()).map(m => m.haven_message_id), [mappedHere], 'one Ferry pairing left');

    const links = (await db.prepare('SELECT discord_channel_id FROM ferry_links WHERE channel_id = ? ORDER BY discord_channel_id').all(hand.id)).map(l => l.discord_channel_id);
    assert.deepEqual(links, ['900000000000000001', '900000000000000002'], 'no doubled bridge');
    assert.equal((await db.prepare("SELECT channel_id FROM webhooks WHERE token = 'tok-merge-test'").get()).channel_id, hand.id);
    assert.equal((await db.prepare("SELECT channel_id FROM scheduled_messages WHERE content = 'later'").get()).channel_id, hand.id);

    const latest = (await db.prepare('SELECT MAX(id) AS n FROM messages WHERE channel_id = ? AND thread_id IS NULL').get(hand.id)).n;
    assert.equal((await db.prepare('SELECT last_read_message_id AS n FROM read_positions WHERE user_id = ? AND channel_id = ?').get(bob.id, hand.id)).n, latest);
    const audit = await db.prepare("SELECT target_id, details FROM audit_log WHERE action = 'channel_merge'").get();
    assert.equal(audit.target_id, hand.id);
    assert.deepEqual(JSON.parse(audit.details), { fromChannel: 'general-2', fromCode: imported.code, moved: 4, duplicates: 2, reposts: 1 });
  });

  await t.test('an unticked re-post stays', async () => {
    const a = await makeChannel('lfg');
    const b = await makeChannel('lfg-2');
    const pasted = await post(a.id, { userId: admin.id, content: 'need a healer', at: '2026-05-01 10:00:00' });
    await post(b.id, { content: 'need a healer', at: '2024-05-01 10:00:00', discordId: '1100000000000000001', author: 'Sam' });
    // Said in Haven before the Discord message: not a re-post of it.
    const earlier = await post(a.id, { userId: bob.id, content: 'lol', at: '2024-01-01 10:00:00' });
    await post(b.id, { content: 'lol', at: '2024-06-01 10:00:00', discordId: '1100000000000000002', author: 'Sam' });
    const p = await previewOf(A, b.code, a.code);
    assert.deepEqual(p.reposts.map(r => r.drop.id), [pasted]);
    assert.ok((await merge(A, b.code, a.code, [])).success);
    assert.equal((await row(pasted)).channel_id, a.id);
    assert.equal((await row(earlier)).channel_id, a.id);
  });

  await t.test('what cannot be merged is refused and nothing changes', async () => {
    const text = await makeChannel('text');
    const forum = await makeChannel('forum');
    await db.prepare('UPDATE channels SET is_forum = 1 WHERE id = ?').run(forum.id);
    assert.match((await merge(A, forum.code, text.code)).error, /forum/);
    assert.match((await previewOf(A, forum.code, text.code)).error, /forum/);
    assert.match((await merge(A, text.code, text.code)).error, /different/);

    const parent = await makeChannel('parent');
    const sub = await makeChannel('sub');
    await db.prepare('UPDATE channels SET parent_channel_id = ? WHERE id = ?').run(parent.id, sub.id);
    assert.match((await merge(A, parent.code, text.code)).error, /sub-channels/);

    const p1 = await makeChannel('prot-1');
    const p2 = await makeChannel('prot-2');
    const m1 = await post(p1.id, { content: 'keep me', at: '2024-01-01 10:00:00', discordId: '1200000000000000001', author: 'Sam' });
    const m2 = await post(p2.id, { content: 'keep me', at: '2024-01-01 10:00:00', discordId: '1200000000000000001', author: 'Sam' });
    await db.prepare('UPDATE messages SET is_archived = 1 WHERE id IN (?, ?)').run(m1, m2);
    assert.match((await merge(A, p1.code, p2.code)).error, /protected/);
    assert.equal((await row(m1)).channel_id, p1.id);
    for (const c of [forum, parent, p1]) assert.ok(await exists(c));
  });

  await t.test('a message that is a reply on one side and heads a thread on the other', async () => {
    const a = await makeChannel('thr-a');
    const b = await makeChannel('thr-b');
    // In the import it heads a thread; in the hand copy Ferry put it in one.
    const head = await post(a.id, { content: 'patch notes', at: '2024-02-01 10:00:00', discordId: '1400000000000000001', author: 'Sam' });
    const reply = await post(a.id, { content: 'nice', at: '2024-02-01 10:05:00', discordId: '1400000000000000002', author: 'Lee', threadId: head });
    const root = await post(b.id, { content: 'news', at: '2024-02-01 09:00:00', discordId: '1400000000000000003', author: 'Sam' });
    const asReply = await post(b.id, { content: 'patch notes', at: '2024-02-01 10:00:00', discordId: '1400000000000000001', author: 'Sam', threadId: root });
    const r = await merge(A, a.code, b.code);
    assert.ok(r.success, JSON.stringify(r));
    assert.equal(r.duplicates, 1);
    assert.equal(await row(asReply), undefined, 'the reply copy went');
    assert.deepEqual(await row(head), { channel_id: b.id, thread_id: null, reply_to: null });
    assert.equal((await row(reply)).thread_id, head, 'its thread is whole');
  });

  await t.test('a protected copy in the source is the one that stays', async () => {
    const a = await makeChannel('keep-a');
    const b = await makeChannel('keep-b');
    const there = await post(a.id, { content: 'evidence', at: '2024-01-01 10:00:00', discordId: '1300000000000000001', author: 'Sam' });
    const here = await post(b.id, { content: 'evidence', at: '2024-01-01 10:00:00', discordId: '1300000000000000001', author: 'Sam' });
    await db.prepare('UPDATE messages SET is_archived = 1 WHERE id = ?').run(there);
    assert.ok((await merge(A, a.code, b.code)).success);
    assert.equal((await row(there)).channel_id, b.id);
    assert.equal(await row(here), undefined);
  });

  await t.test('a forum topic keeps the tags the forum it lands in also has', async () => {
    const a = await makeChannel('forum-a');
    const b = await makeChannel('forum-b');
    await db.prepare('UPDATE channels SET is_forum = 1, forum_tags = ? WHERE id = ?').run(JSON.stringify([{ name: 'bug' }, { name: 'idea' }]), a.id);
    await db.prepare('UPDATE channels SET is_forum = 1, forum_tags = ? WHERE id = ?').run(JSON.stringify([{ name: 'bug' }]), b.id);
    const topic = await post(a.id, { userId: bob.id, content: 'crash on start', at: '2024-03-01 10:00:00' });
    await db.prepare('UPDATE messages SET tags = ? WHERE id = ?').run(JSON.stringify(['bug', 'idea']), topic);
    assert.ok((await merge(A, a.code, b.code)).success);
    assert.deepEqual(JSON.parse((await db.prepare('SELECT tags FROM messages WHERE id = ?').get(topic)).tags), ['bug']);
  });
});
