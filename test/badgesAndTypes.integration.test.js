'use strict';

// The badge list, hand-given badges and channel types through the real
// server, on SQLite and on PostgreSQL (src/socketHandlers/badges.js,
// channelTypes.js). Icon uploads and earned badges are in
// badges.integration.test.js, which runs on SQLite only.
//
//   node --test test/badgesAndTypes.integration.test.js

const assert = require('node:assert/strict');
const { onBothServers, packet } = require('./bothServers');

const ask = (socket, event, data = {}) => socket.timeout(10000).emitWithAck(event, data);

function helpers({ db, drain }) {
  async function role(name, level, permissions = []) {
    const row = await db.prepare("INSERT INTO roles (name, level, scope) VALUES (?, ?, 'server') RETURNING id").get(name, level);
    for (const permission of permissions) await db.prepare('INSERT INTO role_permissions (role_id, permission, allowed) VALUES (?, ?, 1)').run(row.id, permission);
    return row.id;
  }
  const give = (person, roleId, channelId = null) => db.prepare('INSERT INTO user_roles (user_id, role_id, channel_id) VALUES (?, ?, ?)').run(person.id, roleId, channelId);
  // Audit rows of these actions, once the server has written them.
  async function audits(client, like) {
    await drain(client);
    return (await db.prepare('SELECT action, actor_username, target_type, target_id, target_name, details FROM audit_log WHERE action LIKE ? ORDER BY id').all(like))
      .map(row => ({ ...row, details: JSON.parse(row.details) }));
  }
  return { role, give, audits };
}

onBothServers('badges', async (t, server) => {
  const { kind, db, account, connect } = server;
  const { role, give, audits } = helpers(server);
  const people = {};
  for (const name of ['Boss', 'Keeper', 'Equal', 'Member', 'Plain']) people[name] = await account(name, { isAdmin: name === 'Boss' });
  const keeperRole = await role('Badge keeper', 30, ['manage_badges']);
  const equalRole = await role('Equal rank', 30);
  const lowRole = await role('Helper', 5);
  await give(people.Keeper, keeperRole);
  await give(people.Equal, equalRole);
  const [boss, keeper, plain] = await Promise.all(['Boss', 'Keeper', 'Plain'].map(name => connect(people[name].token)));
  const badge = (name, icon, extra = {}) => ({ name, iconType: 'emoji', icon, kind: 'manual', ...extra });
  const stored = id => db.prepare('SELECT * FROM badges WHERE id = ?').get(id);
  let helpful;

  await t.test('only the admin and people with Manage Badges use any of it', async () => {
    for (const event of ['get-badges', 'create-badge', 'update-badge', 'delete-badge', 'get-badge-holders', 'get-member-badges', 'grant-badge', 'revoke-badge']) {
      assert.deepEqual(await ask(plain, event, { badgeId: 1, userId: people.Member.id, ...badge('Mine', '🏅') }), { error: 'You do not have permission to manage badges' }, event);
    }
    const all = await ask(boss, 'get-badges');
    assert.deepEqual([all.ok, all.canEditAll, all.myLevel], [true, true, 100]);
    assert.deepEqual(all.badges.map(b => [b.name, b.enabled, b.holders, b.iconKey]).slice(0, 2), [['One month', false, 0, 'builtin:sprout'], ['Six months', false, 0, 'builtin:clock']]);
    assert.ok(all.roles.some(r => r.id === lowRole && r.level === 5) && all.builtinIcons.includes('heart'));
    const some = await ask(keeper, 'get-badges');
    assert.deepEqual([some.canEditAll, some.myLevel, some.badges.length], [false, 30, all.badges.length]);
  });

  await t.test('a badge is checked, made, changed and deleted, and each is recorded', async () => {
    for (const [data, why] of [
      [badge('', '🏅'), /needs a name/], [badge('X', '<b>'), /Pick an icon/], [badge('X', 'nope', { iconType: 'builtin' }), /Pick an icon/],
      [badge('X', '🏅', { kind: 'bought' }), /Unknown badge type/], [badge('X', '🏅', { kind: 'role', roleId: 999999 }), /Pick a server role/],
      [badge('X', '🏅', { enabled: 'yes' }), /Invalid request/],
      [badge('X', '/uploads/badges/1700000000000-0123456789abcdef.png', { iconType: 'image' }), /missing, upload it again/],
    ]) assert.match((await ask(boss, 'create-badge', data)).error, why);

    const made = await ask(keeper, 'create-badge', badge(' Temp  <b>x</b> ', '⭐', { description: 'short' }));
    assert.equal(made.ok, true, JSON.stringify(made));
    const listed = made.badges.find(b => b.id === made.badgeId);
    assert.deepEqual([listed.name, listed.description, listed.iconKey, listed.enabled], ['Temp bx/b', 'short', 'emoji:⭐', true]);
    const row = await stored(made.badgeId);
    assert.deepEqual([row.created_by, row.position], [people.Keeper.id, 5]);
    const changed = await ask(keeper, 'update-badge', { badgeId: made.badgeId, name: 'Renamed', enabled: false });
    assert.deepEqual(changed.badges.filter(b => b.id === made.badgeId).map(b => [b.name, b.icon, b.enabled]), [['Renamed', '⭐', false]]);
    const gone = await ask(keeper, 'delete-badge', { badgeId: made.badgeId });
    assert.ok(gone.ok && !gone.badges.some(b => b.id === made.badgeId));
    for (const event of ['update-badge', 'delete-badge']) assert.equal((await ask(keeper, event, { badgeId: made.badgeId })).error, 'Badge not found');
    assert.deepEqual((await audits(keeper, 'badge_%')).map(r => [r.action, r.actor_username, r.target_type, r.target_id, r.target_name, r.details.renamedFrom]), [
      ['badge_create', 'Keeper', 'badge', made.badgeId, 'Temp bx/b', undefined],
      ['badge_update', 'Keeper', 'badge', made.badgeId, 'Renamed', 'Temp bx/b'],
      ['badge_delete', 'Keeper', 'badge', made.badgeId, 'Renamed', undefined],
    ]);
  });

  await t.test('no two badges share an icon, not even when made at the same moment', async () => {
    const taken = /Another badge already uses this icon/;
    assert.match((await ask(boss, 'create-badge', badge('Seed', 'sprout', { iconType: 'builtin' }))).error, /already uses this icon \(One month\)/);
    const guard = await ask(boss, 'create-badge', badge('Guard', '\u{1F6E1}\uFE0F'));
    assert.match((await ask(boss, 'create-badge', badge('Shield', '\u{1F6E1}'))).error, taken);
    assert.match((await ask(boss, 'update-badge', { badgeId: guard.badgeId, iconType: 'builtin', icon: 'clock' })).error, taken);
    assert.equal((await ask(boss, 'update-badge', { badgeId: guard.badgeId, name: 'Guardian' })).ok, true);
    for (const icon of ['🎲', '🎯', '🎳', '🎻', '🎺', '🥁', '🎸', '🎹']) {
      const twins = await Promise.all([boss, keeper].map(client => ask(client, 'create-badge', badge('Twin', icon))));
      assert.equal(twins.filter(r => r.ok).length, 1, icon + JSON.stringify(twins.map(r => r.error)));
      assert.match(twins.find(r => !r.ok).error, taken);
    }
    const keys = (await db.prepare('SELECT icon_key FROM badges').all()).map(row => row.icon_key);
    assert.equal(new Set(keys).size, keys.length);
  });

  await t.test('role badges are tied, by staff, only to roles below their own', async () => {
    const below = /only tie badges to roles below your own/;
    assert.match((await ask(keeper, 'create-badge', badge('Staff', '🛡️', { kind: 'role', roleId: equalRole }))).error, below);
    const low = await ask(keeper, 'create-badge', badge('Helper', '🤝', { kind: 'role', roleId: lowRole }));
    assert.deepEqual(low.badges.filter(b => b.id === low.badgeId).map(b => [b.roleId, b.roleName]), [[lowRole, 'Helper']]);
    assert.match((await ask(keeper, 'update-badge', { badgeId: low.badgeId, roleId: equalRole })).error, below);
    const high = await ask(boss, 'create-badge', badge('Team', '🧭', { kind: 'role', roleId: equalRole }));
    assert.match((await ask(keeper, 'update-badge', { badgeId: high.badgeId, name: 'Mine now' })).error, below);
    assert.match((await ask(keeper, 'delete-badge', { badgeId: high.badgeId })).error, below);
    assert.equal((await stored(high.badgeId)).name, 'Team');
  });

  await t.test('hand-given badges follow rank, show on the card and are recorded', async () => {
    helpful = (await ask(boss, 'create-badge', badge('Helpful', '💡'))).badgeId;
    const hand = (client, event, person, badgeId = helpful) => ask(client, event, { userId: person.id ?? person, badgeId });
    for (const name of ['Keeper', 'Equal', 'Boss']) {
      assert.match((await hand(keeper, 'grant-badge', people[name])).error, /ranked below you/, name);
      assert.match((await ask(keeper, 'get-member-badges', { userId: people[name].id })).error, /ranked below you/, name);
    }
    assert.equal((await hand(boss, 'grant-badge', people.Member, 1)).error, 'Badge not found', 'earned badges are not handed out');
    assert.equal((await hand(boss, 'grant-badge', 999999)).error, 'Member not found');
    assert.equal((await ask(boss, 'get-member-badges', { userId: 999999 })).error, 'Member not found');

    for (let i = 0; i < 2; i++) assert.deepEqual(await hand(keeper, 'grant-badge', people.Member), { ok: true, held: true });
    assert.deepEqual(await hand(boss, 'grant-badge', people.Equal), { ok: true, held: true });
    const card = packet(plain, 'user-profile', profile => profile.id === people.Member.id);
    plain.emit('get-user-profile', { userId: people.Member.id });
    assert.ok((await card).badges.some(b => b.id === helpful && b.icon === '💡'));
    const held = (await ask(keeper, 'get-member-badges', { userId: people.Member.id })).badges;
    assert.deepEqual(held.filter(b => b.held).map(b => [b.id, b.name, b.iconType, b.icon, b.enabled]), [[helpful, 'Helpful', 'emoji', '💡', true]]);
    assert.ok(held.length > 1);
    const { holders } = await ask(keeper, 'get-badge-holders', { badgeId: helpful });
    assert.deepEqual(holders.map(h => [h.name, h.grantedBy, h.canRevoke]).sort(), [['Equal', 'Boss', false], ['Member', 'Keeper', true]]);
    assert.ok(holders.every(h => h.grantedAt));
    assert.equal((await ask(boss, 'get-badge-holders', { badgeId: 1 })).error, 'Badge not found');
    assert.equal((await ask(boss, 'get-badges')).badges.find(b => b.id === helpful).holders, 2);

    assert.match((await hand(keeper, 'revoke-badge', people.Equal)).error, /ranked below you/);
    for (let i = 0; i < 2; i++) assert.deepEqual(await hand(keeper, 'revoke-badge', people.Member), { ok: true, held: false });
    const log = (await audits(keeper, 'badge_%')).filter(r => /grant|revoke/.test(r.action));
    assert.deepEqual(log.map(r => [r.action, r.actor_username, r.target_id, r.details.badgeName]), [
      ['badge_grant', 'Keeper', people.Member.id, 'Helpful'], ['badge_grant', 'Boss', people.Equal.id, 'Helpful'], ['badge_revoke', 'Keeper', people.Member.id, 'Helpful'],
    ]);
  });

  await t.test('a badge that stops being hand-given loses its holders', async () => {
    assert.equal((await ask(boss, 'update-badge', { badgeId: helpful, kind: 'role', roleId: lowRole })).ok, true);
    assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM user_badges WHERE badge_id = ?').get(helpful)).n, 0);
    assert.equal((await audits(boss, 'badge_update')).at(-1).details.holdersRemoved, true);
  });

  await t.test('badges earned over time', async () => {
    const made = await ask(boss, 'create-badge', badge('Poster', '📮', { kind: 'messages', threshold: 5 }));
    if (kind === 'sqlite') {
      assert.equal((await stored(made.badgeId)).threshold, 5);
      assert.match((await ask(boss, 'create-badge', badge('None', '📭', { kind: 'messages', threshold: 0 }))).error, /whole number from 1/);
      return;
    }
    // Nothing counts messages, likes or days there yet, so nobody could earn one.
    const why = 'Badges earned over time are not available on this server yet';
    assert.equal(made.error, why);
    assert.equal((await ask(boss, 'update-badge', { badgeId: 1, enabled: true })).error, why);
    assert.equal((await ask(boss, 'update-badge', { badgeId: 1, name: 'A month' })).ok, true);
  });
});

onBothServers('channel types', async (t, server) => {
  const { kind, db, account, connect, channelWith, drain } = server;
  const { role, give, audits } = helpers(server);
  const people = {};
  for (const name of ['Boss', 'Manager', 'Mod', 'Reader', 'Outsider']) people[name] = await account(name, { isAdmin: name === 'Boss' });
  await give(people.Manager, await role('Server manager', 40, ['manage_server']));
  const settings = await role('Channel settings', 20, ['manage_channel_settings']);
  await give(people.Mod, settings);
  await give(people.Outsider, settings);
  const { channel, clients: [mod, reader] } = await channelWith([people.Mod, people.Reader], 'Typed', 'c0051001');
  const { channel: other } = await channelWith([], 'Other', 'c0051002');
  const [boss, manager, outsider] = await Promise.all(['Boss', 'Manager', 'Outsider'].map(name => connect(people[name].token)));
  const saved = id => db.prepare('SELECT * FROM channels WHERE id = ?').get(id);
  const columns = ['text_enabled', 'media_enabled', 'reactions_enabled', 'read_only', 'voice_enabled', 'streams_enabled', 'music_enabled', 'soundboard_enabled'];
  const functionsOf = async id => { const row = await saved(id); return columns.map(c => row[c] ? 1 : 0); };
  // Which functions someone in the channel hears change while `work` runs.
  async function changes(work) {
    const heard = [];
    const listen = d => heard.push([d.code, d.permission, d.enabled]);
    reader.on('channel-permission-updated', listen);
    const result = await work();
    await drain(reader);
    reader.off('channel-permission-updated', listen);
    return [result, heard];
  }
  let quiet;

  await t.test('there are three to start from, and only Manage Server changes them', async () => {
    const { types } = await ask(reader, 'get-channel-types');
    assert.deepEqual(types.map(type => [type.name, type.icon, type.channelCount]), [['Voice only', '🔊', 0], ['Text only', '💬', 0], ['Announcements', '📢', 0]]);
    assert.deepEqual(types[1].functions, { text: 1, media: 1, reactions: 1, read_only: 0, voice: 0, streams: 0, music: 0, soundboard: 0 });
    for (const [event, data] of [['save-channel-type', { name: 'Mine', icon: '❌' }], ['save-channel-type', { id: types[0].id, name: 'Mine', icon: '❌' }], ['delete-channel-type', { id: types[0].id }]]) {
      assert.equal((await ask(mod, event, data)).error, 'You need Manage Server to change channel types');
    }
    assert.equal((await ask(manager, 'save-channel-type', { name: ' ', icon: '❌' })).error, 'Give the type a name');
    assert.equal((await ask(manager, 'save-channel-type', { id: 999999, name: 'X', icon: '❌' })).error, 'That channel type no longer exists');
    assert.equal((await ask(manager, 'delete-channel-type', { id: 999999 })).error, 'That channel type no longer exists');
  });

  await t.test('a new type goes last and everyone hears of it', async () => {
    const heard = packet(reader, 'channel-types');
    const made = await ask(manager, 'save-channel-type', { name: ' Quiet  room ', icon: '🤫', functions: { text: 1, music: 1 } });
    assert.equal(made.ok, true, JSON.stringify(made));
    quiet = made.type;
    assert.deepEqual([quiet.name, quiet.icon, quiet.functions], ['Quiet room', '🤫', { text: 1, media: 0, reactions: 0, read_only: 0, voice: 0, streams: 0, music: 0, soundboard: 0 }]);
    assert.deepEqual((await heard).types.map(type => type.id).at(-1), quiet.id);
  });

  await t.test('setting a type needs the channel, and gives it the functions', async () => {
    const set = (client, code, typeId) => ask(client, 'set-channel-type', { code, typeId });
    for (const [client, code] of [[reader, channel.code], [outsider, channel.code], [mod, other.code]]) {
      assert.equal((await set(client, code, quiet.id)).error, 'You don\'t have permission to change this channel\'s functions');
    }
    assert.equal((await set(mod, 'nope', quiet.id)).error, 'Invalid channel');
    assert.equal((await set(mod, 'c00510ff', quiet.id)).error, 'Channel not found');
    assert.equal((await set(mod, channel.code, 999999)).error, 'That channel type no longer exists');
    assert.equal((await saved(channel.id)).type_id, null);

    const [result, heard] = await changes(() => set(mod, channel.code, quiet.id));
    assert.deepEqual(result, { ok: true });
    assert.deepEqual(heard, ['media', 'reactions', 'voice', 'streams', 'music', 'soundboard'].map(fn => [channel.code, fn, false]));
    assert.deepEqual([(await saved(channel.id)).type_id, await functionsOf(channel.id)], [quiet.id, [1, 0, 0, 0, 0, 0, 0, 0]]);
    assert.equal((await ask(reader, 'get-channel-types')).types.at(-1).channelCount, 1);
    // The sidebar shows it from the list.
    const list = packet(reader, 'channels-list', rows => rows.some(ch => ch.id === channel.id));
    reader.emit('get-channels');
    assert.equal((await list).find(ch => ch.id === channel.id).type_id, quiet.id);
  });

  await t.test('editing a type changes its channels and no others', async () => {
    const before = await functionsOf(other.id);
    const [result, heard] = await changes(() => ask(boss, 'save-channel-type', { id: quiet.id, name: 'Loud room', icon: '📣', functions: { text: 1, media: 1, voice: 1 } }));
    assert.deepEqual([result.ok, result.type.name], [true, 'Loud room']);
    assert.deepEqual(heard, [[channel.code, 'media', true], [channel.code, 'voice', true]]);
    assert.deepEqual([(await saved(channel.id)).type_id, await functionsOf(channel.id)], [quiet.id, [1, 1, 0, 0, 1, 0, 0, 0]]);
    assert.deepEqual(await functionsOf(other.id), before);
  });

  await t.test('taking the type off, or deleting it, leaves the functions', async () => {
    const before = await functionsOf(channel.id);
    assert.equal((await ask(mod, 'set-channel-type', { code: channel.code, typeId: null })).ok, true);
    assert.deepEqual([(await saved(channel.id)).type_id, await functionsOf(channel.id)], [null, before]);
    await ask(mod, 'set-channel-type', { code: channel.code, typeId: quiet.id });
    const without = packet(reader, 'channel-types', d => !d.types.some(type => type.id === quiet.id));
    assert.deepEqual(await ask(manager, 'delete-channel-type', { id: quiet.id }), { ok: true });
    await without;
    assert.deepEqual([(await saved(channel.id)).type_id, await functionsOf(channel.id)], [null, before]);
    assert.deepEqual((await audits(mod, 'channel_type_%')).map(r => [r.action, r.actor_username, r.target_type, r.target_name, r.details]), [
      ['channel_type_create', 'Manager', 'channel_type', 'Quiet room', null], ['channel_type_set', 'Mod', 'channel', 'Typed', 'Quiet room'],
      ['channel_type_edit', 'Boss', 'channel_type', 'Loud room', null], ['channel_type_set', 'Mod', 'channel', 'Typed', 'none'],
      ['channel_type_set', 'Mod', 'channel', 'Typed', 'Loud room'], ['channel_type_delete', 'Manager', 'channel_type', 'Loud room', null],
    ]);
  });

  await t.test('a server holds 50 types', async () => {
    const { n } = await db.prepare('SELECT COUNT(*) AS n FROM channel_types').get();
    for (let i = n; i < 49; i++) await db.prepare("INSERT INTO channel_types (name, icon, functions) VALUES (?, '🧪', '{}')").run(`Type ${i}`);
    const results = await Promise.all([boss, manager].map(client => ask(client, 'save-channel-type', { name: 'Last', icon: '🏁' })));
    assert.deepEqual(results.map(r => r.error).filter(Boolean), ['A server can have at most 50 channel types']);
  });

  await t.test('a type without voice ends the call', { skip: kind === 'postgres' && 'no voice there yet' }, async () => {
    await give(people.Reader, await role('Talker', 1, ['use_voice']));
    await db.prepare('UPDATE channels SET voice_enabled = 1 WHERE id = ?').run(channel.id);
    const joined = packet(reader, 'voice-existing-users');
    reader.emit('voice-join', { code: channel.code });
    await joined;
    const gone = packet(reader, 'voice-channel-gone');
    const { types } = await ask(boss, 'get-channel-types');
    assert.equal((await ask(boss, 'set-channel-type', { code: channel.code, typeId: types.find(type => type.name === 'Text only').id })).ok, true);
    assert.deepEqual(await gone, { code: channel.code });
  });
});
