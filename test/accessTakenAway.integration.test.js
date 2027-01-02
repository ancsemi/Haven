'use strict';

/**
 * Losing access to a channel stays lost, tried against a running server:
 * nobody is handed the join code of a channel they cannot open, and taking a
 * role, an exception or a membership away takes everything it opened.
 *
 *   node --test test/accessTakenAway.integration.test.js
 */

const test = require('node:test');
const assert = require('node:assert');
const { io } = require('socket.io-client');
const { wait } = require('./socketServerHarness');
const accessFixture = require('./accessFixture');

const PORT = 3706;
const f = accessFixture(PORT, 'access-taken');
const { h, channelRow, isMember, until, channel, person, join, say, knows, role, assign, http } = f;

test('moving or merging messages does not give away the other channel\'s code', async () => {
  const lobby = await channel('lobby');
  const staff = await channel('staff', { hidden: true });
  const mod = await person('mod', 'Mod');
  const bob = await person('bob');
  for (const id of [lobby, staff]) await join(mod, id);
  await join(bob, lobby);
  const code = channelRow(staff).code;
  const lobbyCode = channelRow(lobby).code;

  const move = (fromChannel, toChannel, id) => h.ask(mod.sock, 'move-messages', { fromChannel, toChannel, messageIds: [id] });
  assert.ok((await move(lobbyCode, code, say(lobby, 'one'))).success);
  assert.ok((await move(code, lobbyCode, say(staff, 'two'))).success);
  const root = say(staff, 'root');
  assert.ok((await h.ask(mod.sock, 'move-messages-to-thread', { code: lobbyCode, rootId: root, messageIds: [say(lobby, 'three')] })).success);
  const openRoot = say(lobby, 'open root');
  assert.ok((await h.ask(mod.sock, 'move-messages-to-thread', { code, rootId: openRoot, messageIds: [say(staff, 'four')] })).success);
  await wait(200);
  const events = new Set(bob.heard.map((e) => e[0]));
  for (const e of ['messages-moved', 'messages-received', 'messages-threaded']) assert.ok(events.has(e), `${e} still reaches the channel`);
  assert.ok(!knows(bob, code), 'the member was not sent the hidden code');
  assert.ok(mod.heard.some(([e, d]) => e === 'messages-moved' && d.toChannel === code), 'someone in both still gets it');

  const old = await channel('old');
  await join(bob, old);
  await join(mod, old);
  assert.ok((await h.ask(f.A, 'merge-channels', { fromCode: channelRow(old).code, toCode: code })).success);
  await wait(200);
  assert.ok(bob.heard.some(([e]) => e === 'channel-merged'), 'told that the channel is gone');
  assert.ok(!knows(bob, code) && !knows(bob, channelRow(staff).name), 'without where it went');
  assert.ok(mod.heard.some(([e, d]) => e === 'channel-merged' && d.into === code));
});

test('a removed member does not learn the new code from their mutes or scheduled messages', async () => {
  const id = await channel('hidden', { hidden: true });
  const bob = await person('bob');
  const kim = await person('kim');
  await join(bob, id);
  await join(kim, id);
  const before = channelRow(id).code;
  for (const p of [bob, kim]) assert.ok((await http('POST', '/api/user/channel-prefs/mute', p.token, { code: before, muted: true })).ok);
  assert.ok((await h.ask(bob.sock, 'schedule-message', { code: before, content: 'later', sendAt: new Date(Date.now() + 86400000).toISOString() })).success);
  f.A.emit('remove-from-channel', { userId: bob.id, channelId: id });
  const after = await until(() => (channelRow(id).code !== before ? channelRow(id).code : null), 'rotation');
  const prefs = await http('GET', '/api/user/channel-prefs', bob.token);
  assert.deepStrictEqual(prefs, { muted: [], all: [] });
  assert.deepStrictEqual((await http('GET', '/api/user/channel-prefs', kim.token)).muted, [after], 'a member keeps their mute');
  assert.deepStrictEqual((await h.ask(bob.sock, 'get-scheduled-messages', {})).items, []);
  const waiting = f.db.prepare('SELECT id FROM scheduled_messages WHERE user_id = ?').get(bob.id);
  const edit = await h.ask(bob.sock, 'update-scheduled-message', { id: waiting.id, content: 'x', sendAt: new Date(Date.now() + 86400000).toISOString() });
  assert.ok(edit.error);
  // A row an older version moved to the new code is not handed out either.
  f.db.prepare('INSERT INTO user_channel_prefs (user_id, channel_code, muted) VALUES (?, ?, 1)').run(bob.id, after);
  assert.deepStrictEqual((await http('GET', '/api/user/channel-prefs', bob.token)).muted, []);
  assert.ok(!knows(bob, after));
});

test('someone who lost a channel\'s role no longer sees or edits what they scheduled there', async () => {
  const id = await channel('gatedlater');
  const bob = await person('bob');
  await join(bob, id);
  // Straight into the database: the admin's requests are counted.
  const key = Number(f.db.prepare("INSERT INTO roles (name, level, scope) VALUES ('Later', 5, 'server')").run().lastInsertRowid);
  f.db.prepare('INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)').run(bob.id, key);
  f.db.prepare('UPDATE channels SET role_gate = ? WHERE id = ?').run(JSON.stringify({ mode: 'any', roles: [key] }), id);
  const sendAt = new Date(Date.now() + 86400000).toISOString();
  const made = await h.ask(bob.sock, 'schedule-message', { code: channelRow(id).code, content: 'later', sendAt });
  assert.ok(made.success, JSON.stringify(made));
  assert.deepStrictEqual(made.items.map((i) => i.id), [made.id]);
  f.db.prepare('DELETE FROM user_roles WHERE user_id = ? AND role_id = ?').run(bob.id, key);
  assert.deepStrictEqual((await h.ask(bob.sock, 'get-scheduled-messages', {})).items, []);
  assert.match((await h.ask(bob.sock, 'update-scheduled-message', { id: made.id, content: 'x', sendAt })).error, /gone/);
  // Taking it back is still theirs to do.
  assert.ok((await h.ask(bob.sock, 'cancel-scheduled-message', { id: made.id })).success);
  assert.ok(!f.db.prepare('SELECT 1 FROM scheduled_messages WHERE id = ?').get(made.id));
  // New members join open channels, so do not leave a gated one behind.
  f.db.prepare('UPDATE channels SET role_gate = NULL WHERE id = ?').run(id);
});

test('a removed member\'s voice bot is cut off before the code changes', async () => {
  const id = await channel('botroom', { hidden: true });
  const maker = await person('maker');
  await join(maker, id);
  const token = 'ab'.repeat(32);
  f.db.prepare('INSERT INTO webhooks (channel_id, name, token, created_by, is_active, can_use_voice) VALUES (?, ?, ?, ?, 1, 1)').run(id, 'helper', token, maker.id);
  const bot = io(`http://localhost:${PORT}`, { auth: { botToken: token }, transports: ['websocket'], forceNew: true, reconnection: false });
  const heard = [];
  bot.onAny((event, data) => heard.push([event, data]));
  await new Promise((res, rej) => { bot.on('connect', res); bot.on('connect_error', rej); });
  const before = channelRow(id).code;
  f.A.emit('remove-from-channel', { userId: maker.id, channelId: id });
  const after = await until(() => (channelRow(id).code !== before ? channelRow(id).code : null), 'rotation');
  await until(() => !bot.connected, 'bot disconnected');
  bot.close();
  assert.ok(!JSON.stringify(heard).includes(after), 'the bot was not sent the new code');
});

test('a removed moderator cannot move a sub-channel out, nor delete one they cannot see', async () => {
  const parent = await channel('council', { isPrivate: true });
  const sub = await channel('notes', { parent });
  const mod = await person('mod', 'Mod');
  for (const id of [parent, sub]) if (!isMember(id, mod.id)) f.db.prepare('INSERT INTO channel_members (channel_id, user_id) VALUES (?, ?)').run(id, mod.id);
  f.A.emit('remove-from-channel', { userId: mod.id, channelId: parent });
  await until(() => !isMember(sub, mod.id), 'removed');
  const refused = h.next(mod.sock, 'error-msg');
  mod.sock.emit('reparent-channel', { code: channelRow(sub).code, newParentCode: null });
  assert.match(await refused, /not found/i);
  assert.equal(channelRow(sub).parent_channel_id, parent);

  // Into a parent they are not in, from one they are.
  const open = await channel('open');
  const openSub = await channel('opensub', { parent: open });
  await join(mod, open);
  if (!isMember(openSub, mod.id)) await join(mod, openSub);
  const refused2 = h.next(mod.sock, 'error-msg');
  mod.sock.emit('reparent-channel', { code: channelRow(openSub).code, newParentCode: channelRow(parent).code });
  assert.match(await refused2, /not found/i);
  // Their own channels still move.
  mod.sock.emit('reparent-channel', { code: channelRow(openSub).code, newParentCode: null });
  await until(() => channelRow(openSub).parent_channel_id === null, 'moved');

  const secret = await channel('secret', { parent: open, isPrivate: true });
  const deleter = await role('Deleter', ['delete_channel'], 30);
  await assign(mod.id, deleter);
  const refused3 = h.next(mod.sock, 'error-msg');
  mod.sock.emit('delete-channel', { code: channelRow(open).code });
  assert.match(await refused3, /sub-channels you are not in/);
  assert.ok(channelRow(secret) && channelRow(open));
  const mine = await channel('mine');
  await join(mod, mine);
  mod.sock.emit('delete-channel', { code: channelRow(mine).code });
  await until(() => !channelRow(mine), 'deleted');
});

test('a bot\'s role in one channel counts when deciding who may manage it', async () => {
  const room = await channel('vault', { isPrivate: true });
  const made = await h.ask(f.A, 'create-bot', { name: `robot` });
  const manager = await person('manager');
  await assign(manager.id, await role('BotKeeper', ['manage_bots']));
  const regenerate = () => h.ask(manager.sock, 'regenerate-bot-token', { botId: made.bot.id, id: made.bot.id });
  assert.ok((await regenerate()).token, 'a plain bot is theirs to manage');
  f.db.prepare('INSERT OR IGNORE INTO channel_members (channel_id, user_id) VALUES (?, ?)').run(room, made.bot.id);
  assert.match((await regenerate()).error, /channel you cannot open/);
  await assign(made.bot.id, f.roles['Channel Mod'], room);
  assert.deepStrictEqual(await regenerate(), { error: 'Bot not found' });
  assert.ok((await h.ask(f.A, 'regenerate-bot-token', { botId: made.bot.id, id: made.bot.id })).token, 'the admin still can');
});

test('View all channels taken away as an exception, or by a reset, closes its channels', async () => {
  const room = await channel('board', { isPrivate: true });
  const hidden = await channel('hush', { hidden: true });
  const bob = await person('bob');
  const seeAll = async (allowed) => assert.ok((await h.ask(f.A, 'set-user-server-perm', { userId: bob.id, permission: 'view_all_channels', allowed })).success);
  await seeAll(true);
  await h.channels(bob.sock);
  assert.ok(isMember(room, bob.id) && isMember(hidden, bob.id));
  const oldCode = channelRow(hidden).code;
  await seeAll(false);
  assert.ok(!isMember(room, bob.id) && !isMember(hidden, bob.id));
  assert.notEqual(channelRow(hidden).code, oldCode, 'the hidden code they knew is replaced');
  const quiet = h.next(bob.sock, 'new-message', () => true, 600);
  f.A.emit('send-message', { code: channelRow(room).code, content: 'after' });
  assert.equal(await quiet, null);

  await seeAll(true);
  await h.channels(bob.sock);
  assert.ok((await h.ask(f.A, 'reset-user-server-perms', { userId: bob.id })).success);
  assert.ok(!isMember(room, bob.id), 'Reset to roles');

  // Deleting one of several accepted roles closes the channel to its holders.
  const one = await role('One', []);
  const two = await role('Two', []);
  await assign(bob.id, one);
  const gated = await channel('gated');
  f.db.prepare('UPDATE channels SET role_gate = ? WHERE id = ?').run(JSON.stringify({ mode: 'any', roles: [one, two] }), gated);
  await h.channels(bob.sock);
  if (!isMember(gated, bob.id)) f.db.prepare('INSERT INTO channel_members (channel_id, user_id) VALUES (?, ?)').run(gated, bob.id);
  await h.channels(bob.sock);
  const heard = h.next(bob.sock, 'new-message', () => true, 1500);
  f.A.emit('send-message', { code: channelRow(gated).code, content: 'before' });
  assert.ok(await heard, 'in the channel to begin with');
  assert.ok((await h.ask(f.A, 'delete-role', { roleId: one })).success);
  const silent = h.next(bob.sock, 'new-message', () => true, 600);
  f.A.emit('send-message', { code: channelRow(gated).code, content: 'after' });
  assert.equal(await silent, null);
});

test('revoking a role keeps a denial the person revoking could not lift', async () => {
  const helper = await role('Helper', ['use_tts'], 6);
  const speaker = await role('Speaker', ['use_tts'], 4);
  const bob = await person('bob');
  const mod = await person('mod', 'Mod');
  await assign(bob.id, helper);
  await assign(bob.id, speaker);
  const deny = async () => assert.ok((await h.ask(f.A, 'set-user-server-perm', { userId: bob.id, permission: 'use_tts', allowed: false })).success);
  const denied = () => !!f.db.prepare("SELECT 1 FROM user_role_perms WHERE user_id = ? AND permission = 'use_tts' AND allowed = 0").get(bob.id);
  await deny();
  const revoked = await h.ask(mod.sock, 'revoke-role', { userId: bob.id, roleId: helper });
  assert.ok(revoked.success, JSON.stringify(revoked));
  assert.ok(denied(), 'the denial stays');
  await assign(bob.id, helper);
  assert.ok((await h.ask(f.A, 'revoke-role', { userId: bob.id, roleId: helper })).success);
  assert.ok(!denied(), 'the admin takes it away with the role, as before');
});

test('a denial set on the role form goes with the role for whoever set it, and nobody lifts one from above', async () => {
  const helper = await role('Helper', ['use_tts', 'use_voice'], 6);
  const speaker = await role('Speaker', ['use_tts'], 4);
  const bob = await person('bob');
  const mod = await person('mod', 'Mod');
  await assign(bob.id, speaker);
  const denied = () => f.db.prepare("SELECT COUNT(*) AS n FROM user_role_perms WHERE user_id = ? AND permission = 'use_tts' AND allowed = 0").get(bob.id).n;
  const form = async (sock, customPerms) => assert.ok((await h.ask(sock, 'assign-role', { userId: bob.id, roleId: helper, customPerms })).success);
  await form(mod.sock, ['use_voice']);
  assert.equal(denied(), 1);
  assert.ok((await h.ask(mod.sock, 'revoke-role', { userId: bob.id, roleId: helper })).success);
  assert.equal(denied(), 0, 'their own');
  await form(f.A, ['use_voice']);
  await form(mod.sock, ['use_voice', 'use_tts']);
  assert.equal(denied(), 1, 'the admin\'s stays when a moderator ticks the box');
  assert.ok((await h.ask(mod.sock, 'revoke-role', { userId: bob.id, roleId: helper })).success);
  assert.equal(denied(), 1);
});
