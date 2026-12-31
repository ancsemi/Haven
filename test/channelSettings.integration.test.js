'use strict';

// Channel settings and the admin panels' lists through the real server, on
// SQLite and on PostgreSQL (src/socketHandlers/channelSettings.js,
// adminLists.js).
//
//   node --test test/channelSettings.integration.test.js

const assert = require('node:assert/strict');
const { onBothServers, packet, emit } = require('./bothServers');

// Resolves to whatever arrives as `event` while `work` runs and settles.
async function heardDuring(socket, event, work) {
  const heard = [];
  const listen = data => heard.push(data);
  socket.on(event, listen);
  await work();
  socket.off(event, listen);
  return heard;
}

function helpers({ db }) {
  // A role holding these permissions, given to someone everywhere or in one channel.
  async function grant(person, permissions, channelId = null) {
    const role = await db.prepare('INSERT INTO roles (name, level, scope) VALUES (?, 10, ?) RETURNING id')
      .get(`Role ${person.id} ${permissions.join(' ')}`, channelId ? 'channel' : 'server');
    for (const permission of permissions) await db.prepare('INSERT INTO role_permissions (role_id, permission, allowed) VALUES (?, ?, 1)').run(role.id, permission);
    await db.prepare('INSERT INTO user_roles (user_id, role_id, channel_id) VALUES (?, ?, ?)').run(person.id, role.id, channelId);
    return role.id;
  }
  const channel = id => db.prepare('SELECT * FROM channels WHERE id = ?').get(id);
  const audits = async id => (await db.prepare("SELECT action, target_name, details FROM audit_log WHERE target_type = 'channel' AND target_id = ? ORDER BY id").all(id))
    .map(({ details, ...row }) => ({ ...row, ...JSON.parse(details) }));
  return { grant, channel, audits };
}

onBothServers('channel settings', async (t, server) => {
  const { db, account, connect, channelWith, drain } = server;
  const { grant, channel: saved, audits } = helpers(server);
  const boss = await account('Boss', { isAdmin: true });
  await db.prepare("INSERT INTO server_settings (key, value) VALUES ('automod_enabled', 'true') ON CONFLICT(key) DO UPDATE SET value = 'true'").run();
  await db.prepare("INSERT INTO server_settings (key, value) VALUES ('automod_link_mode', 'allowlist') ON CONFLICT(key) DO UPDATE SET value = 'allowlist'").run();
  const admin = await connect(boss.token);

  await t.test('renaming tells the people in the channel, remembers the old name and is recorded', async () => {
    const mod = await account('Renamer'), reader = await account('Reader'), outsider = await account('Outsider');
    await grant(mod, ['rename_channel']);
    await grant(outsider, ['rename_channel']);
    const { channel, clients: [own, peer] } = await channelWith([mod, reader], 'Old name', 'c0033001');
    const away = await connect(outsider.token);
    const rename = (client, name, code = channel.code) => emit(client, 'rename-channel', 'error-msg', { code, name });
    assert.equal(await rename(peer, 'Mine now'), "You don't have permission to rename channels");
    assert.equal(await rename(away, 'Mine now'), 'Channel not found');
    assert.equal(await rename(own, 'Mine now', 'c00330ff'), 'Channel not found');
    assert.equal(await rename(own, '   '), 'Channel name must be 1-50 characters');
    assert.equal(await rename(own, '<b>'), 'Channel name contains invalid characters');

    const heard = packet(peer, 'channel-renamed');
    own.emit('rename-channel', { code: channel.code, name: ' New name ' });
    assert.deepEqual(await heard, { code: channel.code, name: 'New name' });
    await drain(own);
    const row = await saved(channel.id);
    assert.deepEqual([row.name, JSON.parse(row.former_names)], ['New name', ['Old name']]);
    assert.deepEqual(await audits(channel.id), [{ action: 'channel_rename', target_name: 'New name', code: channel.code, oldName: 'Old name', newName: 'New name' }]);
  });

  await t.test('a sub-channel is renamed with its own permission', async () => {
    const mod = await account('SubRenamer');
    const { channel: parent } = await channelWith([], 'Parent', 'c0033002');
    const { channel: sub, clients: [own] } = await channelWith([mod], 'Sub', 'c0033003', { parent_channel_id: parent.id });
    const top = await grant(mod, ['rename_channel']);
    assert.match(await emit(own, 'rename-channel', 'error-msg', { code: sub.code, name: 'Nope' }), /permission to rename/);
    await db.prepare("UPDATE role_permissions SET permission = 'rename_sub_channel' WHERE role_id = ?").run(top);
    assert.equal((await emit(own, 'rename-channel', 'channel-renamed', { code: sub.code, name: 'Better' })).name, 'Better');
  });

  await t.test('a topic is cleaned, link checked and shown at once', async () => {
    const mod = await account('Writer'), reader = await account('TopicReader'), outsider = await account('TopicOutsider');
    await grant(mod, ['set_channel_topic']);
    await grant(outsider, ['set_channel_topic']);
    const { channel, clients: [own, peer] } = await channelWith([mod, reader], 'Topics', 'c0033004');
    const away = await connect(outsider.token);
    const topic = text => ({ code: channel.code, topic: text });
    assert.equal(await emit(peer, 'set-channel-topic', 'error-msg', topic('mine')), "You don't have permission to set channel topics");
    assert.equal(await emit(away, 'set-channel-topic', 'error-msg', topic('mine')), 'Channel not found');
    const refused = packet(own, 'automod-refused');
    const told = packet(own, 'error-msg');
    own.emit('set-channel-topic', topic('see https://evil.example/'));
    assert.deepEqual(await refused, { surface: 'channel' });
    assert.match(await told, /link/i);
    assert.equal((await saved(channel.id)).topic || '', '');

    const heard = packet(peer, 'channel-topic-changed');
    own.emit('set-channel-topic', topic('  Be nice  '));
    assert.deepEqual(await heard, { code: channel.code, topic: 'Be nice' });
    await drain(own);
    assert.equal((await saved(channel.id)).topic, 'Be nice');
    assert.deepEqual(await audits(channel.id), [{ action: 'channel_setting_update', target_name: 'Topics', setting: 'topic', value: 'Be nice' }]);
  });

  await t.test('slow mode, notifications, sorting and welcome messages', async () => {
    const mod = await account('Setter'), reader = await account('SetReader'), outsider = await account('SetOutsider');
    await grant(mod, ['manage_channel_settings']);
    await grant(outsider, ['manage_channel_settings']);
    const { channel, clients: [own, peer] } = await channelWith([mod, reader], 'Settings', 'c0033005');
    const away = await connect(outsider.token);
    const { code } = channel;
    for (const client of [peer, away]) {
      assert.equal(await emit(client, 'set-slow-mode', 'error-msg', { code, interval: 5 }), "You don't have permission to set slow mode");
      assert.equal(await emit(client, 'set-notification-type', 'error-msg', { code, type: 'announcement' }), "You don't have permission to change channel notification type");
      assert.equal(await emit(client, 'set-sort-alphabetical', 'error-msg', { code, mode: 'alpha' }), "You don't have permission to change sort settings");
    }
    assert.equal(await emit(own, 'toggle-welcome-channel', 'error-msg', { code }), 'Only admins can change welcome message settings');
    assert.equal(await emit(own, 'set-slow-mode', 'error-msg', { code, interval: 3601 }), 'Slow mode interval must be 0-3600 seconds');
    assert.equal(await emit(own, 'set-notification-type', 'error-msg', { code, type: 'loud' }), 'Invalid notification type');

    const heard = packet(peer, 'slow-mode-updated');
    assert.deepEqual(await emit(own, 'set-slow-mode', 'toast', { code, interval: '20' }), { message: 'Slow mode set to 20s', type: 'success' });
    assert.deepEqual(await heard, { code, interval: 20 });
    assert.equal((await emit(own, 'set-notification-type', 'toast', { code, type: 'announcement' })).message, '📢 Channel set to announcement mode');
    own.emit('set-sort-alphabetical', { code, mode: 'dynamic' });
    await drain(own);
    assert.match((await emit(admin, 'toggle-welcome-channel', 'toast', { code })).message, /^👋/);
    const row = await saved(channel.id);
    assert.deepEqual([row.slow_mode_interval, row.notification_type, row.sort_alphabetical, row.show_welcome], [20, 'announcement', 4, 1]);
    await emit(admin, 'toggle-welcome-channel', 'toast', { code });
    assert.equal((await saved(channel.id)).show_welcome, 0);
    await drain(admin);
    assert.deepEqual((await audits(channel.id)).map(({ setting, value }) => [setting, value]),
      [['slow_mode_seconds', 20], ['notification_type', 'announcement'], ['welcome_messages', true], ['welcome_messages', false]]);
  });

  await t.test('a role gate keeps out someone who is in the channel but lacks the role', async () => {
    const mod = await account('Gated');
    await grant(mod, ['manage_channel_settings', 'rename_channel', 'create_channel']);
    const { channel, clients: [own] } = await channelWith([mod], 'Gated', 'c0033006');
    await db.prepare('UPDATE channels SET role_gate = ? WHERE id = ?').run(JSON.stringify({ mode: 'all', roles: [999999] }), channel.id);
    const { code } = channel;
    assert.match(await emit(own, 'set-slow-mode', 'error-msg', { code, interval: 5 }), /permission/);
    assert.equal(await emit(own, 'rename-channel', 'error-msg', { code, name: 'Open' }), 'Channel not found');
    assert.match(await emit(own, 'set-channel-category', 'error-msg', { code, category: 'Mine' }), /permission/);
    assert.match(await emit(own, 'reorder-channels', 'error-msg', { order: [{ code, position: 3 }] }), /permission/);
  });

});

// Its own server: SQLite's limits how many connections one address opens.
onBothServers('channel tags and order', async (t, server) => {
  const { db, account, connect, channelWith, drain } = server;
  const { grant, channel: saved, audits } = helpers(server);
  const boss = await account('Boss', { isAdmin: true });
  const admin = await connect(boss.token);

  await t.test('tags and order need organizing rights and a way into the channels', async () => {
    const keeper = await account('Keeper'), outsider = await account('Organizer');
    const { channel: parent } = await channelWith([keeper], 'Tree', 'c0033007');
    const { channel: one, clients: [own] } = await channelWith([keeper], 'One', 'c0033008', { parent_channel_id: parent.id });
    const { channel: two } = await channelWith([keeper], 'Two', 'c0033009', { parent_channel_id: parent.id });
    const { channel: shut } = await channelWith([], 'Shut', 'c003300a', { parent_channel_id: parent.id });
    await db.prepare("INSERT INTO channels (name, code, is_dm, position) VALUES ('DM', 'c003300b', 1, 7)").run();
    await grant(keeper, ['manage_sub_channels'], parent.id);
    await grant(outsider, ['create_channel']);
    const away = await connect(outsider.token);
    const tag = (client, code, category) => emit(client, 'set-channel-category', 'toast', { code, category });

    assert.equal((await tag(own, one.code, ' Lobby ')).message, 'Category set to "Lobby"');
    assert.equal((await tag(own, two.code, 'lobby')).message, 'Category set to "Lobby"');
    assert.equal((await tag(own, one.code, '')).message, 'Category removed');
    assert.deepEqual([(await saved(one.id)).category, (await saved(two.id)).category], [null, 'Lobby']);
    for (const [client, code] of [[away, one.code], [own, parent.code], [own, shut.code]]) {
      assert.equal(await emit(client, 'set-channel-category', 'error-msg', { code, category: 'X' }), "You don't have permission to set categories");
    }

    const reorder = async (client, ...items) => {
      client.emit('reorder-channels', { order: items.map(([code, position]) => ({ code, position })) });
      await drain(client);
    };
    // A deleted channel, a DM and a broken position do not stop the rest.
    await reorder(own, [one.code, 5], [two.code, 4], ['c00330fe', 1], ['c003300b', 1], [shut.code, 'x']);
    const positions = async () => [(await saved(one.id)).position, (await saved(two.id)).position];
    assert.deepEqual(await positions(), [5, 4]);
    assert.equal((await db.prepare("SELECT position FROM channels WHERE code = 'c003300b'").get()).position, 7);
    for (const [client, other] of [[away, two.code], [own, parent.code], [own, shut.code]]) {
      const heard = await heardDuring(client, 'error-msg', () => reorder(client, [one.code, 50], [other, 51]));
      assert.deepEqual(heard, ["You don't have permission to reorder channels"]);
    }
    assert.deepEqual(await positions(), [5, 4]);
  });

  await t.test('changes made at the same moment are announced in the order they were saved', async () => {
    const reader = await account('Watcher');
    const { channel, clients: [peer] } = await channelWith([reader], 'Busy', 'c003300c');
    const admins = [admin, await connect(boss.token), await connect(boss.token)];
    const heard = await heardDuring(peer, 'slow-mode-updated', async () => {
      for (let i = 1; i <= 18; i++) admins[i % 3].emit('set-slow-mode', { code: channel.code, interval: i });
      await Promise.all(admins.map(drain));
      await drain(peer);
    });
    assert.equal(heard.length, 18);
    const order = (await audits(channel.id)).map(row => row.value);
    assert.deepEqual(heard.map(data => data.interval), order);
    assert.equal((await saved(channel.id)).slow_mode_interval, order.at(-1));
  });
});

onBothServers('channel functions', async (t, server) => {
  const { kind, db, account, connect, channelWith, drain } = server;
  const { grant, channel: saved, audits } = helpers(server);
  const boss = await account('Boss', { isAdmin: true });
  const mod = await account('Switcher'), reader = await account('Watcher'), outsider = await account('Stranger');
  await grant(mod, ['manage_channel_settings']);
  await grant(outsider, ['manage_channel_settings']);
  const { channel, clients: [admin, own, peer] } = await channelWith([boss, mod, reader], 'Functions', 'c0035001', { type_id: 1 });
  const { code } = channel;
  const toggle = async (permission, client = own) => {
    const heard = packet(peer, 'channel-permission-updated', data => data.code === code);
    const { message } = await emit(client, 'toggle-channel-permission', 'toast', { code, permission });
    const { enabled, ...rest } = await heard;
    assert.deepEqual(rest, { code, permission });
    return [message, enabled];
  };
  const refusal = (client, permission, target = code) => emit(client, 'toggle-channel-permission', 'error-msg', { code: target, permission });

  await t.test('only people who manage the channel switch its functions', async () => {
    const away = await connect(outsider.token);
    for (const client of [peer, away]) assert.equal(await refusal(client, 'forum'), "You don't have permission to toggle channel permissions");
    assert.equal(await refusal(own, 'forum', 'c00350ff'), 'Channel not found');
    for (const wrong of ['is_forum', 'constructor', '', 7]) assert.equal(await refusal(own, wrong), 'Invalid permission');
    assert.equal((await saved(channel.id)).is_forum || 0, 0);
    await drain(own);
    assert.deepEqual(await audits(channel.id), []);
  });

  await t.test('forum, blog and NSFW switches keep the channel type; text and media end it', async () => {
    for (const [permission, column, label] of [
      ['forum', 'is_forum', 'Forum mode'], ['forum_blog', 'forum_blog', 'Blog mode'],
      ['forum_blog_pics_only', 'forum_blog_pics_only', 'Comments on pictures only'], ['nsfw', 'is_nsfw', 'NSFW'],
    ]) {
      assert.deepEqual(await toggle(permission), [`${label} enabled for this channel`, true]);
      assert.equal((await saved(channel.id))[column], 1);
      assert.deepEqual(await toggle(permission), [`${label} disabled for this channel`, false]);
      assert.equal((await saved(channel.id))[column], 0);
    }
    assert.equal((await saved(channel.id)).type_id, 1);
    for (const [permission, column, label, after] of [
      ['media', 'media_enabled', 'Media uploads', 0], ['text', 'text_enabled', 'Text chat', 0],
      ['reactions', 'reactions_enabled', 'Reactions', 0], ['read_only', 'read_only', 'Read-only mode', 1],
    ]) {
      await db.prepare('UPDATE channels SET type_id = 1 WHERE id = ?').run(channel.id);
      assert.deepEqual(await toggle(permission), [`${label} ${after ? 'enabled' : 'disabled'} for this channel`, !!after]);
      const row = await saved(channel.id);
      assert.deepEqual([row[column], row.type_id], [after, null], permission);
      await toggle(permission);
    }
    await drain(own);
    assert.deepEqual((await audits(channel.id)).slice(0, 2).map(({ setting, value }) => [setting, value]), [['forum', true], ['forum', false]]);
  });

  await t.test('turning the forum on makes messages topics, and turns a calendar off', async () => {
    await db.prepare('UPDATE channels SET is_calendar = 1 WHERE id = ?').run(channel.id);
    await toggle('forum');
    const row = await saved(channel.id);
    assert.deepEqual([row.is_forum, row.is_calendar], [1, 0]);
    const posted = packet(peer, 'new-message');
    own.emit('send-message', { code, content: 'the text', title: 'A topic' });
    const { message } = await posted;
    assert.equal(message.title, 'A topic');
    const open = async () => (await emit(peer, 'get-thread-messages', 'thread-messages', { parentId: message.id }));
    assert.equal((await open()).blog, false);
    await toggle('forum_blog');
    await toggle('forum_blog_pics_only');
    const blog = await open();
    assert.deepEqual([blog.blog, blog.blogPicsOnly], [true, true]);
    assert.match(await emit(peer, 'send-thread-message', 'error-msg', { parentId: message.id, content: 'loose' }), /comments go on a picture/);
    await toggle('forum_blog');
    const reply = packet(peer, 'new-thread-message');
    peer.emit('send-thread-message', { parentId: message.id, content: 'fine now' });
    assert.equal((await reply).message.content, 'fine now');
  });

  await t.test('with media off, only admins post a picture poll', async () => {
    await db.prepare('UPDATE channels SET is_forum = 0 WHERE id = ?').run(channel.id);
    const poll = { code, question: 'Which?', options: ['One', 'Two'], images: ['/uploads/a.png', '/uploads/b.png'] };
    await toggle('media');
    assert.equal(await emit(peer, 'create-poll', 'error-msg', poll), 'Media uploads are disabled in this channel');
    const heard = packet(peer, 'new-message');
    admin.emit('create-poll', poll);
    await heard;
    await toggle('media');
  });

  await t.test('two people switching at once each switch it', async () => {
    const before = (await saved(channel.id)).is_nsfw;
    const heard = await heardDuring(peer, 'channel-permission-updated', async () => {
      for (let i = 0; i < 5; i++) for (const client of [admin, own]) client.emit('toggle-channel-permission', { code, permission: 'nsfw' });
      await Promise.all([admin, own].map(drain));
      await drain(peer);
    });
    assert.deepEqual(heard.map(data => data.enabled), Array.from({ length: 10 }, (_, i) => i % 2 === 0));
    assert.equal((await saved(channel.id)).is_nsfw, before);
  });

  await t.test('turning the calendar on opens it, and turns a forum off', async () => {
    const list = () => peer.timeout(10000).emitWithAck('calendar-events', { code, from: '2027-01-01T00:00:00Z', to: '2027-02-01T00:00:00Z' });
    await toggle('forum');
    assert.ok((await list()).error, 'not a calendar yet');
    assert.deepEqual(await toggle('calendar'), ['Calendar enabled for this channel', true]);
    const row = await saved(channel.id);
    assert.deepEqual([row.is_calendar, row.is_forum], [1, 0]);
    assert.deepEqual((await list()).events, []);
    assert.deepEqual(await toggle('calendar'), ['Calendar disabled for this channel', false]);
    assert.ok((await list()).error, 'and closed again');
  });

  await t.test('private and voice functions', async () => {
    if (kind === 'postgres') {
      for (const permission of ['private', 'voice', 'streams', 'music', 'soundboard']) {
        assert.equal(await refusal(own, permission), 'This channel function is not available on this server yet');
      }
      return;
    }
    // Whoever is in the call is put out of it.
    await grant(reader, ['use_voice']);
    await emit(peer, 'voice-join', 'voice-existing-users', { code });
    const gone = packet(peer, 'voice-channel-gone');
    await toggle('voice');
    assert.deepEqual(await gone, { code });
    const row = await saved(channel.id);
    assert.deepEqual([row.voice_enabled, row.streams_enabled, row.music_enabled, row.soundboard_enabled], [0, 0, 0, 1]);
    for (const permission of ['streams', 'music']) assert.match(await refusal(own, permission), /Enable voice first/);
    await toggle('voice');
    assert.deepEqual(await toggle('music'), ['Music sharing enabled for this channel', true]);

    // Someone who left still has the room open on a socket.
    await db.prepare('DELETE FROM channel_members WHERE channel_id = ? AND user_id = ?').run(channel.id, reader.id);
    const heard = await heardDuring(peer, 'channel-permission-updated', async () => {
      await emit(own, 'toggle-channel-permission', 'toast', { code, permission: 'private' });
      await drain(peer);
    });
    assert.deepEqual(heard, []);
    assert.equal((await saved(channel.id)).is_private, 1);
  });
});

onBothServers('admin lists', async (t, server) => {
  const { db, account, connect, channelWith } = server;
  const { grant } = helpers(server);
  // New servers come with the filter on and a list of allowed sites.
  await db.prepare("DELETE FROM server_settings WHERE key = 'automod_enabled'").run();
  await db.prepare('DELETE FROM automod_domains').run();
  const boss = await account('Chief', { isAdmin: true });
  const manager = await account('Manager'), inviter = await account('Inviter'), member = await account('Member');
  await grant(manager, ['manage_server', 'view_audit_log']);
  await grant(inviter, ['invite_users']);
  const { channel: open } = await channelWith([manager], 'Open room', 'c0034001');
  const { channel: shut } = await channelWith([], 'Shut room', 'c0034002');
  const [admin, staff, guide, visitor] = await Promise.all([boss, manager, inviter, member].map(person => connect(person.token)));
  const silent = async (client, event, answer) => assert.deepEqual(await heardDuring(client, answer, async () => {
    client.emit(event);
    await server.drain(client);
  }), []);

  await t.test('invite links: all of them, only your own, or none', async () => {
    const add = db.prepare('INSERT INTO invite_codes (code, created_by, expires_at, channels, enabled) VALUES (?, ?, ?, ?, ?)');
    await add.run('chiefone', boss.id, '2020-01-01 00:00:00', '[3,4]', 1);
    await add.run('guideone', inviter.id, '2999-01-01 00:00:00', 'broken', 0);
    const list = async client => (await emit(client, 'get-invite-codes', 'invite-codes-list')).sort((a, b) => a.code.localeCompare(b.code));
    const all = await list(admin);
    assert.deepEqual(all.map(({ code, is_expired: expired, enabled, channels, expires_at: at }) => [code, expired, enabled, channels, at]), [
      ['chiefone', true, true, [3, 4], '2020-01-01T00:00:00Z'],
      ['guideone', false, false, [], '2999-01-01T00:00:00Z'],
    ]);
    assert.deepEqual(await list(staff), all);
    assert.deepEqual((await list(guide)).map(row => row.code), ['guideone']);
    await silent(visitor, 'get-invite-codes', 'invite-codes-list');
  });

  await t.test('the link filter: its list, its activity and what browsers are told', async () => {
    const off = await emit(visitor, 'get-link-policy', 'link-policy');
    assert.deepEqual(off, { enabled: false, mode: 'off', allow: [], deny: [], scanDms: false });
    assert.deepEqual(await visitor.timeout(10000).emitWithAck('get-link-policy', null), off);

    await db.prepare("INSERT INTO automod_domains (domain, mode, include_subdomains, added_by) VALUES ('good.example', 'allow', 1, ?), ('bad.example', 'deny', 0, ?)").run(boss.id, boss.id);
    const domains = await emit(staff, 'get-automod-domains', 'automod-domain-list');
    assert.deepEqual(domains.map(row => [row.domain, row.mode, row.added_by_name]),
      [['good.example', 'allow', 'Chief'], ['bad.example', 'deny', 'Chief']]);
    assert.deepEqual(await emit(visitor, 'get-automod-domains', 'automod-domain-list'), []);

    const add = db.prepare('INSERT INTO automod_infractions (user_id, channel_id, rule, host, excerpt, created_at) VALUES (?, ?, ?, ?, ?, ?)');
    const stamp = days => new Date(Date.now() - days * 86400000).toISOString().slice(0, 19).replace('T', ' ');
    await add.run(member.id, open.id, 'link', 'old.example', 'old', stamp(8));
    await add.run(member.id, shut.id, 'link', 'bad.example', 'shut', stamp(2));
    await add.run(member.id, open.id, 'link', 'bad.example', 'open', stamp(1));
    const log = (client, data) => emit(client, 'get-automod-log', 'automod-log', data);
    const full = await log(admin);
    assert.deepEqual(full.entries.map(row => [row.excerpt, row.channel_code, row.username, 'channel_id' in row]),
      [['open', open.code, 'Member', false], ['shut', shut.code, 'Member', false], ['old', open.code, 'Member', false]]);
    assert.deepEqual(full.hostCounts, [{ host: 'bad.example', hits: 2 }]);
    assert.match(full.entries[0].created_at, /Z$/);
    assert.deepEqual((await log(admin, { limit: 1 })).entries.map(row => row.excerpt), ['open']);
    assert.deepEqual((await log(staff)).entries.map(row => [row.excerpt, row.channel_code]), [['open', null], ['old', null]]);
    assert.deepEqual(await log(visitor), { entries: [], hostCounts: [] });
  });

  await t.test('the audit log and the media cache answer staff only', async () => {
    const audit = client => client.timeout(10000).emitWithAck('get-audit-log', {});
    await emit(admin, 'set-slow-mode', 'toast', { code: open.code, interval: 3 });
    await server.drain(admin);
    assert.deepEqual(await audit(visitor), { error: 'Permission denied' });
    for (const client of [admin, staff]) assert.equal(JSON.parse((await audit(client)).rows[0].details).setting, 'slow_mode_seconds');
    assert.deepEqual(Object.keys(await emit(staff, 'get-media-cache-stats', 'media-cache-stats')).sort(), ['bytes', 'items']);
    await silent(visitor, 'get-media-cache-stats', 'media-cache-stats');
  });
});

onBothServers('the link policy while the filter is on', async (t, { db, account, connect }) => {
  for (const [key, value] of [['automod_enabled', 'true'], ['automod_link_mode', 'blocklist'], ['automod_block_ip_urls', 'false']]) {
    await db.prepare('INSERT INTO server_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value);
  }
  await db.prepare('DELETE FROM automod_domains').run();
  await db.prepare("INSERT INTO automod_domains (domain, mode, include_subdomains) VALUES ('good.example', 'allow', 1), ('bad.example', 'deny', 0)").run();
  const client = await connect((await account('Reader')).token);
  assert.deepEqual(await emit(client, 'get-link-policy', 'link-policy'), {
    enabled: true, mode: 'blocklist', scanDms: true,
    allow: [{ domain: 'good.example', includeSubdomains: true }], deny: [{ domain: 'bad.example', includeSubdomains: false }],
    blockIpUrls: false, blockPunycode: true, blockObfuscated: true,
  });
});
