'use strict';

// What members set for themselves and what a moderator may set for them,
// through the real server on SQLite and on PostgreSQL: pictures, card
// colors, name color, activity, defaults for new members, and renaming
// someone else (src/socketHandlers/profiles.js, memberRename.js,
// nameColor.js, appActivity.js, gameActivity.js, memberDefaults.js).
//
//   node --test test/memberSettings.integration.test.js

const assert = require('node:assert/strict');
const jwt = require('jsonwebtoken');
const { onBothServers, packet, emit } = require('./bothServers');

const ask = (socket, event, ...data) => socket.timeout(10000).emitWithAck(event, ...data);
// The next member list that shows this person the way `matches` wants.
const listed = (socket, id, matches) => packet(socket, 'online-users', data => data.users.some(user => user.id === id && matches(user)));
// Everything that arrives as `event` while `work` runs.
async function heardDuring(socket, event, work) {
  const heard = [];
  const listen = data => heard.push(data);
  socket.on(event, listen);
  await work();
  socket.off(event, listen);
  return heard;
}
const saveSetting = (db, key, value) => db.prepare('INSERT INTO server_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value);
const savePref = (db, id, key, value) => db.prepare('INSERT INTO user_preferences (user_id, key, value) VALUES (?, ?, ?) ON CONFLICT(user_id, key) DO UPDATE SET value = excluded.value').run(id, key, value);
async function role(db, name, level, fields = {}, permissions = []) {
  const columns = ['name', 'level', 'scope', ...Object.keys(fields)];
  const row = await db.prepare(`INSERT INTO roles (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')}) RETURNING id`)
    .get(name, level, 'server', ...Object.values(fields));
  for (const permission of permissions) await db.prepare('INSERT INTO role_permissions (role_id, permission, allowed) VALUES (?, ?, 1)').run(row.id, permission);
  return row.id;
}
const grant = (db, person, roleId, channelId = null) => db.prepare('INSERT INTO user_roles (user_id, role_id, channel_id) VALUES (?, ?, ?)').run(person.id, roleId, channelId);

onBothServers('pictures, card colors and name color', async (t, server) => {
  const { db, account, connect, channelWith, drain } = server;
  const actor = await account('Painter'), viewer = await account('Viewer');
  const { clients: [own, other] } = await channelWith([actor, viewer], 'Colors', 'e0033001');
  const card = () => emit(other, 'get-user-profile', 'user-profile', { userId: actor.id });

  await t.test('the saved picture goes out, whatever the event carries', async () => {
    for (const [event, field] of [['set-avatar', 'avatar'], ['set-border', 'border']]) {
      await db.prepare(`UPDATE users SET ${field} = ? WHERE id = ?`).run(`/uploads/${field}-1.png`, actor.id);
      const shown = listed(other, actor.id, user => user[field]);
      own.emit(event, { url: 'https://elsewhere.example/x.png' });
      assert.equal((await shown).users.find(user => user.id === actor.id)[field], `/uploads/${field}-1.png`);
      await db.prepare(`UPDATE users SET ${field} = NULL WHERE id = ?`).run(actor.id);
      const gone = listed(other, actor.id, user => !user[field]);
      own.emit(event, { url: `/uploads/${field}-2.png` });
      await gone;
    }
  });

  await t.test('banner color and profile theme are saved exactly or refused', async () => {
    assert.deepEqual(await emit(own, 'set-banner-color', 'banner-color-updated', { color: '#3A7BFF' }), { color: '#3a7bff' });
    assert.equal(await emit(own, 'set-banner-color', 'error-msg', { color: 'red' }), 'Invalid banner color');
    assert.equal(await emit(own, 'set-banner-color', 'error-msg', {}), 'Invalid banner color');
    const theme = { top: '#112233', bottom: '#445566' };
    assert.deepEqual(await emit(own, 'set-profile-theme', 'profile-theme-updated', theme), { theme });
    assert.equal(await emit(own, 'set-profile-theme', 'error-msg', { top: '#112233', bottom: null }), 'Invalid profile theme');
    const seen = await card();
    assert.deepEqual([seen.bannerColor, seen.profileTheme], ['#3a7bff', theme]);

    // The settings screen reads them back from the session.
    const later = await connect(actor.token);
    const session = packet(later, 'session-info');
    later.disconnect().connect();
    const info = await session;
    assert.deepEqual([info.bannerColor, info.profileTheme], ['#3a7bff', theme]);
    later.disconnect();

    assert.deepEqual(await emit(own, 'set-banner-color', 'banner-color-updated', { color: null }), { color: null });
    assert.deepEqual(await emit(own, 'set-profile-theme', 'profile-theme-updated', { top: null, bottom: null }), { theme: null });
    const reset = await card();
    assert.deepEqual([reset.bannerColor, reset.profileTheme], [null, null]);
  });

  await t.test('a member picks which of their colored roles colors their name', async () => {
    const top = await role(db, 'Top', 30, { color: '#aa0000' });
    const sunset = await role(db, 'Sunset', 5, { color: '#ff0000', color2: '#ffff00', color_shimmer: 1 });
    const hidden = await role(db, 'Hidden', 6, { color: '#0000ff', transparent: 1 });
    const plain = await role(db, 'Colorless', 7);
    const foreign = await role(db, 'Foreign', 8, { color: '#00ffff' });
    for (const id of [top, sunset, hidden, plain]) await grant(db, actor, id);

    const start = await ask(own, 'get-name-color');
    assert.deepEqual(start, { chosen: null, choices: [
      { id: top, name: 'Top', color: '#aa0000', color2: null, color_shimmer: 0 },
      { id: sunset, name: 'Sunset', color: '#ff0000', color2: '#ffff00', color_shimmer: 1 },
    ] });
    for (const roleId of [foreign, hidden, plain, 999999, 'x']) assert.deepEqual(await ask(own, 'set-name-color', { roleId }), { error: 'not-held' });
    assert.equal((await ask(own, 'get-name-color')).chosen, null);

    const recolored = listed(other, actor.id, user => user.role?.color === '#ff0000');
    assert.equal((await ask(own, 'set-name-color', { roleId: sunset })).chosen, sunset);
    const shown = (await recolored).users.find(user => user.id === actor.id).role;
    assert.deepEqual([shown.name, shown.color2, shown.color_shimmer, shown.own_color], ['Top', '#ffff00', 1, '#aa0000']);

    // A role taken away stops counting.
    await db.prepare('DELETE FROM user_roles WHERE user_id = ? AND role_id = ?').run(actor.id, sunset);
    assert.equal((await ask(own, 'get-name-color')).chosen, null);
    const back = listed(other, actor.id, user => user.role?.color === '#aa0000');
    assert.equal((await ask(own, 'set-name-color', { roleId: null })).chosen, null);
    await back;
    await drain(own);
    assert.equal(await db.prepare("SELECT value FROM user_preferences WHERE user_id = ? AND key = 'name_color_role'").get(actor.id), undefined);
  });
});

onBothServers('renaming another member', async (t, server) => {
  const { db, account, connect, channelWith, drain } = server;
  await saveSetting(db, 'automod_enabled', 'true');
  await saveSetting(db, 'automod_words', JSON.stringify([{ name: 'reserved', words: ['filteredword'], strikes: 0 }]));
  await saveSetting(db, 'blocked_name_words', 'badword');
  const admin = await account('Boss', { isAdmin: true }), mod = await account('Mod');
  const equal = await account('Equal'), above = await account('Above'), target = await account('Target');
  const friend = await account('Friend'), plain = await account('Plain'), roomMod = await account('RoomMod');
  const modRole = await role(db, 'Namer', 40, {}, ['manage_display_names']);
  await grant(db, mod, modRole);
  await grant(db, equal, await role(db, 'Peer', 40));
  await grant(db, above, await role(db, 'Senior', 45));
  const { channel, clients: [boss, moderator, own, member, local] } = await channelWith([admin, mod, target, plain, roomMod], 'Names', 'e0033002');
  await grant(db, roomMod, modRole, channel.id);
  const partner = await connect(friend.token);
  await emit(own, 'start-dm', 'dm-opened', { targetUserId: friend.id });

  const saved = id => db.prepare('SELECT display_name, display_name_locked FROM users WHERE id = ?').get(id);
  const refused = async (socket, targetId, displayName = 'Changed') => {
    const answer = await emit(socket, 'rename-user-global', 'error-msg', { targetId, displayName });
    assert.deepEqual({ ...await saved(targetId) }, { display_name: null, display_name_locked: 0 });
    return answer;
  };

  await t.test('people without the permission or the rank are refused', async () => {
    const noPermission = 'You do not have permission to manage display names';
    assert.equal(await refused(member, target.id), noPermission);
    assert.equal(await refused(member, plain.id), noPermission);
    assert.equal(await refused(local, target.id), noPermission, 'a role held in one channel is not enough');
    assert.equal(await refused(moderator, admin.id), "You cannot change an admin's display name");
    const rank = 'You cannot change the display name of someone at or above your level';
    assert.equal(await refused(moderator, equal.id), rank);
    assert.equal(await refused(moderator, above.id), rank);
    assert.equal(await refused(moderator, mod.id), rank);
    assert.equal(await emit(moderator, 'rename-user-global', 'error-msg', { targetId: 999999, displayName: 'Nobody' }), 'User not found');
    // A deny on the person beats what their role allows.
    await db.prepare("INSERT INTO user_role_perms (user_id, role_id, permission, allowed) VALUES (?, ?, 'manage_display_names', 0)").run(mod.id, modRole);
    assert.equal(await refused(moderator, target.id), noPermission);
    await db.prepare('DELETE FROM user_role_perms WHERE user_id = ?').run(mod.id);
  });

  await t.test('a name still has to follow the rules', async () => {
    assert.equal(await refused(moderator, target.id, 'fRIEND'), 'That display name is already taken on this server');
    assert.equal(await refused(moderator, target.id, 'B4d W0rd'), 'That name is not allowed on this server');
    assert.match(await refused(moderator, target.id, 'filteredword'), /does not allow \(reserved\)/);
    assert.match(await refused(moderator, target.id, 'a.example'), /^Letters, numbers/);
  });

  await t.test('a new name reaches everyone, holds, and can be reset', async () => {
    const list = listed(member, target.id, user => user.username === 'New Name');
    const told = packet(own, 'renamed'), label = packet(partner, 'dm-name-updated');
    const announced = await heardDuring(member, 'user-renamed', async () => {
      moderator.emit('rename-user-global', { targetId: target.id, displayName: '  New   Name ' });
      await list;
    });
    assert.deepEqual(announced, [], 'the channel is not told');
    const renamed = await told;
    assert.deepEqual([renamed.oldName, renamed.user], ['Target', { id: target.id, username: 'Target', isAdmin: false, displayName: 'New Name' }]);
    const claims = jwt.decode(renamed.token);
    assert.deepEqual([claims.id, claims.displayName, claims.pwv], [target.id, 'New Name', 1]);
    assert.deepEqual(await label, { userId: target.id, newName: 'New Name' });
    assert.deepEqual({ ...await saved(target.id) }, { display_name: 'New Name', display_name_locked: 1 });
    assert.match(await emit(own, 'rename-user', 'error-msg', { username: 'My Own' }), /^A moderator set your display name/);

    // The same name again is saved without a second log entry.
    moderator.emit('rename-user-global', { targetId: target.id, displayName: 'New Name' });
    await drain(moderator);
    const reset = packet(own, 'renamed', data => data.user.displayName === 'Target');
    moderator.emit('rename-user-global', { targetId: target.id, displayName: '' });
    await reset;
    await drain(moderator);
    assert.deepEqual({ ...await saved(target.id) }, { display_name: null, display_name_locked: 0 });
    const audit = await db.prepare("SELECT actor_id, target_id, details FROM audit_log WHERE action = 'user_rename' ORDER BY id").all();
    assert.deepEqual(audit.map(row => [row.actor_id, row.target_id, JSON.parse(row.details)]), [
      [mod.id, target.id, { oldName: 'Target', newName: 'New Name' }],
      [mod.id, target.id, { oldName: 'New Name', newName: 'Target' }],
    ]);
  });

  await t.test('the admin outranks everyone and is not held to blocked names', async () => {
    const list = listed(member, plain.id, user => user.username === 'Badword');
    boss.emit('rename-user-global', { targetId: plain.id, displayName: 'Badword' });
    await list;
    // Someone in a channel the admin does not have open hears it too.
    const { clients: [, neighbor] } = await channelWith([above, friend], 'Elsewhere', 'e0033005');
    const elsewhere = listed(neighbor, above.id, user => user.username === 'Lower Now');
    boss.emit('rename-user-global', { targetId: above.id, displayName: 'Lower Now' });
    await elsewhere;
    assert.equal((await saved(above.id)).display_name, 'Lower Now');
  });
});

onBothServers('activity', async (t, server) => {
  const { db, account, connect, channelWith, drain } = server;
  await saveSetting(db, 'automod_enabled', 'true');
  await saveSetting(db, 'automod_words', JSON.stringify([{ name: 'reserved', words: ['filteredword'], strikes: 1 }]));
  const player = await account('Player'), viewer = await account('Viewer'), quiet = await account('Quiet');
  const ghost = await account('Ghost'), guest = await account('Visitor');
  await savePref(db, quiet.id, 'share_activity', 'false');
  await db.prepare("UPDATE users SET status = 'invisible' WHERE id = ?").run(ghost.id);
  await db.prepare('UPDATE users SET is_guest = 1 WHERE id = ?').run(guest.id);
  const { clients: [own, other, silent, unseen, visitor] } = await channelWith([player, viewer, quiet, ghost, guest], 'Play', 'e0033003');
  const activity = async person => (await emit(other, 'get-user-profile', 'user-profile', { userId: person.id })).activity;

  await t.test('a game from Activities shows by its own name until the last tab closes it', async () => {
    const playing = listed(other, player.id, user => user.activity?.playing?.name === 'Shippy Container');
    own.emit('set-game-activity', { game: 'flappy' });
    await playing;
    const tab = await connect(player.token);
    tab.emit('set-game-activity', { game: 'flight' });
    await drain(tab);
    assert.equal((await activity(player)).playing.name, 'Flight');
    own.emit('set-game-activity', { game: 'constructor' }); // not a game Haven knows
    await drain(own);
    tab.emit('set-game-activity', { game: 'tanks' });
    await drain(tab);
    const closed = listed(other, player.id, user => !user.activity);
    tab.disconnect();
    await closed;
    assert.equal(await activity(player), null);
  });

  await t.test('what an app reports shows, and clears when the device goes', async () => {
    const desktop = await connect(player.token);
    const shown = listed(other, player.id, user => user.activity?.listening?.name === 'Song');
    desktop.emit('set-app-activity', { listening: { name: 'Song', details: 'Artist', app: 'Player', image: 'https://elsewhere.example/x.png' } });
    const { listening } = (await shown).users.find(user => user.id === player.id).activity;
    assert.deepEqual([listening.details, listening.source, listening.image], ['Artist', 'app', null]);
    const gone = listed(other, player.id, user => !user.activity);
    desktop.disconnect();
    await gone;
  });

  await t.test('the sharing switches, Invisible, guests and refused text show nothing', async () => {
    own.emit('set-app-activity', { playing: { name: 'Quest' } });
    await drain(own);
    assert.equal((await activity(player)).playing.name, 'Quest');
    const off = listed(other, player.id, user => !user.activity);
    await emit(own, 'set-preference', 'preference-saved', { key: 'share_game_activity', value: 'false' });
    await off;
    assert.equal(await activity(player), null);
    await emit(own, 'set-preference', 'preference-saved', { key: 'share_game_activity', value: 'true' });
    assert.equal((await activity(player)).playing.name, 'Quest');

    await emit(own, 'set-preference', 'preference-saved', { key: 'share_activity', value: 'false' });
    assert.equal(await activity(player), null);
    await emit(own, 'set-preference', 'preference-saved', { key: 'share_activity', value: 'true' });

    // Going invisible hides what was already showing, also in a list that
    // keeps offline members.
    await saveSetting(db, 'member_visibility', 'all');
    const hidden = listed(other, player.id, user => user.status === 'offline');
    await emit(own, 'set-status', 'status-updated', { status: 'invisible', statusText: '' });
    assert.equal((await hidden).users.find(user => user.id === player.id).activity ?? null, null);
    assert.equal(await activity(player), null);
    await emit(own, 'set-status', 'status-updated', { status: 'online', statusText: '' });
    assert.equal((await activity(player)).playing.name, 'Quest');

    for (const [socket, person] of [[silent, quiet], [unseen, ghost], [visitor, guest]]) {
      socket.emit('set-app-activity', { playing: { name: 'Hidden Game' } });
      await drain(socket);
      assert.equal(await activity(person), null, person.username);
    }
    // Nothing was kept from while sharing was off.
    await savePref(db, quiet.id, 'share_activity', 'true');
    assert.equal(await activity(quiet), null);

    const refused = await connect(viewer.token);
    refused.emit('set-app-activity', { listening: { name: 'A filteredword song' } });
    await drain(refused);
    assert.equal(await activity(viewer), null);
    assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM automod_infractions').get()).n, 0, 'never a strike');
  });
});

onBothServers('defaults for new members', async (t, server) => {
  const { db, account, channelWith, drain } = server;
  const admin = await account('Boss', { isAdmin: true }), manager = await account('Manager');
  const member = await account('Member'), roomManager = await account('RoomManager');
  const manage = await role(db, 'Manager', 60, {}, ['manage_server']);
  await grant(db, manager, manage);
  const { channel, clients: [boss, staff, own, local] } = await channelWith([admin, manager, member, roomManager], 'Defaults', 'e0033004');
  await grant(db, roomManager, manage, channel.id);
  const stored = async key => (await db.prepare('SELECT value FROM server_settings WHERE key = ?').get(key))?.value;
  const applied = () => emit(own, 'apply-member-defaults', 'member-defaults-applied');
  const changed = key => packet(own, 'server-setting-changed', data => data.key === key);

  await t.test('only people who manage the server may change them', async () => {
    const before = await stored('member_defaults');
    for (const socket of [own, local]) {
      for (const event of ['set-member-defaults', 'push-member-defaults', 'clear-member-defaults']) {
        assert.equal(await emit(socket, event, 'error-msg', { settings: { theme: 'nord' } }), 'Only admins can change server settings');
      }
    }
    assert.equal(await stored('member_defaults'), before);
    assert.equal(await emit(staff, 'push-member-defaults', 'error-msg'), 'Save some defaults first');
    assert.equal(await emit(staff, 'set-member-defaults', 'error-msg', { settings: { bogus: 1 } }), 'Pick at least one setting to share');
  });

  await t.test('a member starts from them once and keeps what they picked', async () => {
    const live = changed('member_defaults'), theme = changed('default_theme');
    await emit(staff, 'set-member-defaults', 'toast', { settings: { theme: 'nord', effects: 'none', density: 'compact', bogus: 1 } });
    assert.deepEqual(JSON.parse((await live).value), { v: 1, s: { theme: 'nord', effects: 'none', density: 'compact' } });
    assert.equal((await theme).value, 'nord');
    assert.equal(await stored('default_theme'), 'nord');

    await savePref(db, member.id, 'effects', 'auto');
    assert.deepEqual(await applied(), { theme: 'nord' });
    assert.deepEqual(await applied(), {});
    // Saving again reaches nobody who already has them; sending it to everyone does.
    await emit(boss, 'set-member-defaults', 'toast', { settings: { theme: 'dracula', effects: 'none' } });
    assert.deepEqual(await applied(), {});
    await emit(boss, 'push-member-defaults', 'toast');
    assert.deepEqual(await applied(), { theme: 'dracula' });
    const prefs = await db.prepare("SELECT key, value FROM user_preferences WHERE user_id = ? AND key IN ('theme', 'effects') ORDER BY key").all(member.id);
    assert.deepEqual(prefs.map(row => [row.key, row.value]), [['effects', 'auto'], ['theme', 'dracula']]);

    await emit(boss, 'clear-member-defaults', 'toast');
    assert.deepEqual(JSON.parse(await stored('member_defaults')).s, {});
    await drain(boss);
    const audit = await db.prepare("SELECT actor_id, target_name FROM audit_log WHERE action = 'server_setting_update' ORDER BY id").all();
    assert.deepEqual(audit.map(row => [row.actor_id, row.target_name]), [
      [manager.id, 'member_defaults'], [manager.id, 'default_theme'], [admin.id, 'member_defaults'], [admin.id, 'default_theme'],
      [admin.id, 'member_defaults'], [admin.id, 'member_defaults'],
    ]);
  });
});
