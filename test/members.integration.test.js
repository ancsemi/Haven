'use strict';

// Profiles, preferences and encryption keys through the real server, on
// SQLite and on PostgreSQL (src/socketHandlers/profiles.js, preferences.js,
// encryptionKeys.js).
//
//   node --test test/members.integration.test.js

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const jwt = require('jsonwebtoken');
const { onBothServers, packet, emit } = require('./bothServers');

const newKey = () => {
  const { kty, crv, x, y } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' }).publicKey.export({ format: 'jwk' });
  return { kty, crv, x, y };
};
// Resolves to whatever arrives as `event` while `work` runs and settles.
async function heardDuring(socket, event, work) {
  const heard = [];
  const listen = data => heard.push(data);
  socket.on(event, listen);
  await work();
  socket.off(event, listen);
  return heard;
}

onBothServers('profiles, preferences and encryption keys', async (t, server) => {
  const { db, account, connect, channelWith, drain } = server;
  const admin = await account('Boss', { isAdmin: true });
  // Profile links are held to the link rules, so one site is allowed.
  await db.prepare("INSERT INTO automod_domains (domain, mode) VALUES ('example.com', 'allow')").run();
  const setting = (key, value) => db.prepare('INSERT INTO server_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value);

  await t.test('a new name reaches the room, DM partners and other devices, and follows the rules', async () => {
    const actor = await account('Renamer'), friend = await account('Friend'), rival = await account('Rival');
    const { channel, clients: [own, peer] } = await channelWith([actor, rival], 'Names', 'e0022001');
    const partner = await connect(friend.token), laptop = await connect(actor.token);
    await emit(own, 'start-dm', 'dm-opened', { targetUserId: friend.id });
    const refused = async username => {
      const answer = await emit(own, 'rename-user', 'error-msg', { username });
      assert.equal((await db.prepare('SELECT display_name FROM users WHERE id = ?').get(actor.id)).display_name, null);
      return answer;
    };
    await db.prepare('UPDATE users SET display_name_locked = 1 WHERE id = ?').run(actor.id);
    assert.match(await refused('Locked Out'), /^A moderator set your display name/);
    await db.prepare('UPDATE users SET display_name_locked = 0 WHERE id = ?').run(actor.id);
    await setting('blocked_name_words', 'badword');
    assert.equal(await refused('B4d W0rd'), 'That name is not allowed on this server');
    assert.equal(await refused('rIVAL'), 'That display name is already taken on this server');

    const label = packet(partner, 'dm-name-updated'), room = packet(peer, 'user-renamed');
    const list = packet(peer, 'online-users', data => data.users.some(user => user.username === 'New Name'));
    const renamed = await emit(own, 'rename-user', 'renamed', { username: '  New   Name ' });
    assert.deepEqual([renamed.oldName, renamed.user], ['Renamer', { id: actor.id, username: 'Renamer', isAdmin: false, displayName: 'New Name' }]);
    assert.deepEqual((({ id, displayName, pwv }) => ({ id, displayName, pwv }))(jwt.decode(renamed.token)), { id: actor.id, displayName: 'New Name', pwv: 1 });
    assert.deepEqual(await label, { userId: actor.id, newName: 'New Name' });
    assert.deepEqual(await room, { channelCode: channel.code, oldName: 'Renamer', newName: 'New Name' });
    await list;
    // The other device already goes by the new name, so sending it is no change.
    assert.deepEqual(await heardDuring(laptop, 'renamed', async () => {
      laptop.emit('rename-user', { username: 'New Name' });
      await drain(laptop);
    }), []);
    await drain(own);
    const audit = await db.prepare("SELECT target_id, details FROM audit_log WHERE action = 'user_rename'").all();
    assert.deepEqual(audit.map(row => [row.target_id, JSON.parse(row.details)]), [[actor.id, { oldName: 'Renamer', newName: 'New Name' }]]);
    const card = await emit(peer, 'get-user-profile', 'user-profile', { userId: actor.id });
    assert.deepEqual([card.displayName, card.pastNames, card.online], ['New Name', ['Renamer'], true]);
  });

  await t.test('card details are saved, shown and checked', async () => {
    const actor = await account('Owner'), viewer = await account('Viewer');
    await db.prepare("UPDATE users SET created_at = '2020-01-01 00:00:00' WHERE id = ?").run(actor.id); // may post links
    const { clients: [own, other] } = await channelWith([actor, viewer], 'Cards', 'e0022002');
    const card = client => emit(client, 'get-user-profile', 'user-profile', { userId: actor.id });
    assert.deepEqual(await emit(own, 'set-bio', 'bio-updated', { bio: '  About me ' }), { bio: 'About me' });
    assert.equal(await emit(own, 'set-profile-links', 'error-msg', { links: 'nope' }), 'Invalid profile links');
    const { links } = await emit(own, 'set-profile-links', 'profile-links-updated', { links: [{ label: 'Site', url: 'https://example.com/' }] });
    assert.equal(links.length, 1);

    assert.equal(await emit(own, 'set-birthday', 'error-msg', { birthday: '1994-02-31' }), 'Invalid birthday');
    const listed = packet(other, 'online-users', data => data.users.some(user => user.id === actor.id && user.birthday === '02-15'));
    assert.equal((await emit(own, 'set-birthday', 'birthday-updated', { birthday: '1994-02-15' })).birthday, '1994-02-15');
    await listed;
    assert.equal(await emit(own, 'set-birthday', 'error-msg', { birthday: '1995-03-20' }), 'Your birthday can only be set once.');

    const shown = predicate => packet(other, 'online-users', data => data.users.some(user => user.id === actor.id && predicate(user)));
    const hex = shown(user => user.avatarShape === 'hex');
    assert.deepEqual(await emit(own, 'set-avatar-shape', 'avatar-shape-updated', { shape: 'hex' }), { shape: 'hex' });
    await hex;
    const still = shown(user => user.animateProfile === 'disabled');
    await emit(own, 'set-animate-profile', 'animate-profile-updated', { mode: 'disabled' });
    await still;
    // What was saved over HTTP goes out, whatever the event carries.
    await db.prepare('UPDATE users SET border_transform = ? WHERE id = ?').run(JSON.stringify([{ type: 'rotate', deg: 90 }]), actor.id);
    const fitted = shown(user => user.borderTransform?.[0]?.deg === 90);
    own.emit('set-border-transform', { transform: [{ type: 'rotate', deg: 8 }] });
    await fitted;
    const seen = await card(other);
    assert.deepEqual([seen.bio, seen.profileLinks, seen.birthday, seen.avatarShape, seen.animateProfile, seen.borderTransform],
      ['About me', links, '02-15', 'hex', 'disabled', [{ type: 'rotate', deg: 90 }]]);
    assert.equal((await emit(own, 'set-birthday', 'birthday-updated', { hidden: true })).birthdayHidden, true);
    assert.equal((await card(other)).birthday, null);

    const badge = await db.prepare("INSERT INTO badges (name, kind, icon_type, icon) VALUES ('Medal', 'manual', 'emoji', '🏅') RETURNING id").get();
    await db.prepare('INSERT INTO user_badges (user_id, badge_id) VALUES (?, ?)').run(actor.id, badge.id);
    const names = async client => (await card(client)).badges.map(b => [b.name, b.hidden]);
    assert.deepEqual(await names(other), [['Medal', undefined]]);
    const hide = data => own.timeout(10000).emitWithAck('set-badge-hidden', data);
    assert.deepEqual(await hide({ badgeId: badge.id, hidden: true }), { ok: true, hidden: true });
    assert.deepEqual([await names(other), await names(own)], [[], [['Medal', true]]]);
    assert.deepEqual(await hide({ badgeId: badge.id + 1000, hidden: true }), { error: 'Badge not found' });

    // Profile text passes automod.
    const blocked = 'https://not-allowed.example/x';
    const why = await emit(own, 'set-bio', 'error-msg', { bio: `see ${blocked}` });
    assert.match(why, /not-allowed\.example|link/i);
    assert.equal(await emit(own, 'set-profile-links', 'error-msg', { links: [{ label: 'Site', url: blocked }] }), why);
    assert.deepEqual((({ bio, profileLinks }) => [bio, profileLinks])(await card(other)), ['About me', links]);
  });

  await t.test('nicknames are private, trimmed and removable', async () => {
    const owner = await account('Namer'), target = await account('Target');
    const socket = await connect(owner.token);
    const saved = () => db.prepare('SELECT owner_id, target_id, nickname FROM user_nicknames ORDER BY target_id').all();
    socket.emit('set-nicknames-bulk', { nicknames: { [target.id]: '  Pal ', [admin.id]: 'Chief', 0: 'Nobody' } });
    await drain(socket);
    assert.deepEqual(await saved(), [
      { owner_id: owner.id, target_id: admin.id, nickname: 'Chief' }, { owner_id: owner.id, target_id: target.id, nickname: 'Pal' },
    ]);
    socket.emit('set-nickname', { targetId: admin.id, nickname: ' ' });
    socket.emit('set-nickname', { targetId: String(target.id), nickname: 'Buddy' });
    await drain(socket);
    assert.deepEqual(await saved(), [{ owner_id: owner.id, target_id: target.id, nickname: 'Buddy' }]);
  });

  await t.test('preferences keep only valid values and can be cleared', async () => {
    const owner = await account('Chooser'), friend = await account('Chosen');
    const socket = await connect(owner.token), other = await connect(friend.token);
    const dm = await emit(socket, 'start-dm', 'dm-opened', { targetUserId: friend.id });
    const save = async (key, value) => (await emit(socket, 'set-preference', 'preference-saved', { key, value })).value;
    assert.equal(await save('theme', 'ice'), 'ice');
    assert.equal(await save('read_receipts', 'off'), 'off');
    assert.equal(await save('pinned_dms', JSON.stringify(['ffffffff', dm.code, dm.code])), JSON.stringify([dm.code]));
    assert.equal(await save('muted_users', JSON.stringify([friend.id, String(friend.id), owner.id, -1])), JSON.stringify([friend.id]));
    assert.equal(await save('channel_order', '{"cats":["a",5],"ch":{"a":["e0022001","bad"]},"x":1}'), '{"cats":["a"],"ch":{"a":["e0022001"]}}');
    assert.deepEqual(await emit(socket, 'set-preference', 'preference-refused', { key: 'theme', value: 'file:secret.css' }), { key: 'theme', value: 'file:secret.css' });
    const kept = await emit(socket, 'get-preferences', 'preferences');
    const dropped = [['server_mute', 'loud'], ['dm_sort', 'unknown'], ['read_receipts', 'maybe'], ['media_group_layout', 'pile'], ['made_up', 'x'],
      ['timezone', 'x'.repeat(51)], ['muted_users', '{}'], ['pinned_dms', '["ffffffff"]']];
    assert.deepEqual(await heardDuring(socket, 'preference-saved', async () => {
      for (const [key, value] of dropped) socket.emit('set-preference', { key, value });
      await drain(socket);
    }), []);
    assert.deepEqual(await emit(socket, 'get-preferences', 'preferences'), kept);
    assert.deepEqual(await emit(other, 'get-preferences', 'preferences'), {});
    assert.deepEqual(await emit(socket, 'delete-preference', 'preference-deleted', { key: 'pinned_dms' }), { key: 'pinned_dms' });
    socket.emit('delete-preference', { key: 'theme' });
    const { pinned_dms: gone, ...rest } = kept;
    assert.ok(gone);
    assert.deepEqual(await emit(socket, 'get-preferences', 'preferences'), rest);

    const notice = async () => (await emit(socket, 'get-recovery-notice-state', 'recovery-notice-state')).show;
    assert.equal(await notice(), true);
    await save('recovery_notice_seen', 'true');
    assert.equal(await notice(), false);

    for (const [person, score] of [[owner, 5], [friend, 9]]) {
      await db.prepare("INSERT INTO high_scores (user_id, game, score) VALUES (?, 'flappy', ?)").run(person.id, score);
    }
    const board = async () => (await emit(socket, 'get-high-scores', 'high-scores', {})).leaderboard;
    assert.deepEqual(await board(), [{ user_id: friend.id, username: 'Chosen', score: 9 }, { user_id: owner.id, username: 'Chooser', score: 5 }]);
    await emit(other, 'set-preference', 'preference-saved', { key: 'hide_score_badge', value: 'true' });
    assert.deepEqual((await board()).map(row => row.user_id), [owner.id]);
  });

  await t.test('encryption keys are pinned, and a forced change is announced', async () => {
    const owner = await account('Keeper'), friend = await account('Reader'), stranger = await account('Stranger');
    const [desk, laptop, partner, outside] = await Promise.all([owner, owner, friend, stranger].map(person => connect(person.token)));
    await emit(desk, 'start-dm', 'dm-opened', { targetUserId: friend.id });
    const [first, second] = [newKey(), newKey()];
    const publicKey = () => emit(outside, 'get-public-key', 'public-key-result', { userId: String(owner.id) });

    assert.equal(await emit(desk, 'publish-public-key', 'error-msg', { jwk: { ...first, x: 'short' } }), 'Invalid public key format');
    await emit(desk, 'publish-public-key', 'public-key-published', { jwk: { ...first, d: 'private' } });
    assert.deepEqual(await publicKey(), { userId: owner.id, jwk: first });
    assert.deepEqual(await emit(desk, 'publish-public-key', 'public-key-conflict', { jwk: second }), { existing: first });
    assert.deepEqual((await publicKey()).jwk, first);
    const told = packet(partner, 'public-key-result');
    const strayed = await heardDuring(outside, 'public-key-result', async () => {
      const synced = new Promise(resolve => laptop.once('e2e-key-sync', () => resolve(true)));
      await emit(desk, 'publish-public-key', 'public-key-published', { jwk: second, force: true });
      assert.equal(await synced, true);
      assert.deepEqual(await told, { userId: owner.id, jwk: second });
      await drain(outside);
    });
    assert.deepEqual(strayed, []);

    assert.equal(await emit(desk, 'publish-signing-key', 'error-msg', { jwk: first, backup: '' }), 'Invalid signing key backup');
    assert.deepEqual(await emit(desk, 'publish-signing-key', 'signing-key-published', { jwk: first, rid: 'a', backup: 'one' }), { rid: 'a' });
    assert.deepEqual(await emit(desk, 'publish-signing-key', 'signing-key-conflict', { jwk: second, rid: 'b', backup: 'two' }), { existing: first, rid: 'b' });
    const signing = () => emit(outside, 'get-signing-key', 'signing-key-result', { userId: owner.id });
    assert.deepEqual(await signing(), { userId: owner.id, jwk: first, keys: [first] });
    await emit(desk, 'publish-signing-key', 'signing-key-published', { jwk: second, force: true });
    assert.deepEqual(await signing(), { userId: owner.id, jwk: second, keys: [second, first] });

    const own = () => emit(desk, 'get-encrypted-key', 'encrypted-key-result');
    const base = { hasPublicKey: true, publicKey: second, signingKey: second };
    assert.deepEqual(await own(), { ...base, encryptedKey: null, salt: null, signingBackup: 'one', state: 'empty' });
    const passphrase = async () => (await db.prepare('SELECT e2e_passphrase AS n FROM users WHERE id = ?').get(owner.id)).n;
    await emit(desk, 'store-encrypted-key', 'encrypted-key-stored', { encryptedKey: 'locked', salt: 'salt', separatePassphrase: true });
    assert.equal(await passphrase(), 1);
    await emit(desk, 'store-encrypted-key', 'encrypted-key-stored', { encryptedKey: 'locked2', salt: 'salt2' });
    assert.equal(await passphrase(), 1, 'left alone when not sent');
    await emit(desk, 'store-signing-backup', 'signing-backup-stored', { backup: 'three' });
    assert.deepEqual(await own(), { ...base, encryptedKey: 'locked2', salt: 'salt2', signingBackup: 'three', state: 'present' });
    assert.equal(await emit(desk, 'store-encrypted-key', 'error-msg', { encryptedKey: 'x'.repeat(4097), salt: 's' }), 'Encrypted key data too large');
  });

  await t.test('group invites list who asked and for which group', async () => {
    const inviter = await account('Inviter'), guest = await account('Guest');
    const group = await db.prepare("INSERT INTO channels (name, code, is_dm, is_group) VALUES ('Trip', 'e0022009', 1, 1) RETURNING id").get();
    await db.prepare('INSERT INTO channel_members (channel_id, user_id) VALUES (?, ?)').run(group.id, inviter.id);
    await db.prepare('INSERT INTO dm_group_invites (channel_id, user_id, invited_by) VALUES (?, ?, ?)').run(group.id, guest.id, inviter.id);
    const list = async person => (await emit(await connect(person.token), 'get-group-invites', 'group-dm-invites')).invites;
    assert.deepEqual((await list(guest)).map(invite => invite.invitedBy), [{ id: inviter.id, username: 'Inviter' }]);
    assert.deepEqual(await list(inviter), []);
  });
});

onBothServers('profile cards go by View Channel Members', async (t, server) => {
  const { db, account, channelWith } = server;
  // Everyone holds the permission on a new server.
  await db.prepare("DELETE FROM everyone_permissions WHERE permission = 'view_channel_members'").run();
  const [admin, waiting, hidden, writer] = [await account('Boss', { isAdmin: true }), await account('Waiting'), await account('Hidden'), await account('Writer')];
  const { channel, clients: [socket, boss] } = await channelWith([waiting, admin, hidden, writer], 'Lobby', 'e0022010');
  await db.prepare("INSERT INTO messages (channel_id, user_id, content) VALUES (?, ?, 'hello')").run(channel.id, writer.id);
  const card = (client, person) => client.timeout(10000).emitWithAck('get-user-profile', { userId: person.id });

  assert.deepEqual(await card(socket, hidden), { error: 'Member not found' });
  assert.equal((await card(socket, writer)).displayName, 'Writer', 'someone who wrote where they can read');
  assert.equal((await card(socket, waiting)).displayName, 'Waiting', 'themselves');
  assert.equal((await card(boss, hidden)).displayName, 'Hidden', 'staff');
  await db.prepare("INSERT INTO channel_access (channel_id, user_id, permission, allowed) VALUES (?, ?, 'view_channel_members', 1)").run(channel.id, waiting.id);
  assert.equal((await card(socket, hidden)).displayName, 'Hidden', 'given the permission in a channel both are in');
});

onBothServers('the member list, the @ list and new DMs go by View Channel Members', async (t, server) => {
  const { db, account, channelWith } = server;
  await db.prepare("DELETE FROM everyone_permissions WHERE permission = 'view_channel_members'").run();
  const people = [await account('Boss', { isAdmin: true }), await account('Plain'), await account('Other')];
  const [admin, plain, other] = people.map(person => person.id);
  const { channel, clients: [boss, socket] } = await channelWith(people, 'Hall', 'e0022011');
  const shown = async (client, event, answer, key) => {
    const got = packet(client, answer, data => data.channelCode === channel.code);
    client.emit(event, { code: channel.code });
    return (await got)[key].map(person => person.id).sort((a, b) => a - b);
  };
  const listed = client => shown(client, 'enter-channel', 'online-users', 'users');
  const named = client => shown(client, 'get-channel-members', 'channel-members', 'members');

  assert.deepEqual([await listed(socket), await named(socket)], [[plain], [plain]]);
  assert.deepEqual(await listed(boss), [admin, plain, other], 'staff');
  assert.match(String(await emit(socket, 'start-dm', 'error-msg', { targetUserId: other })), /cannot message this person yet/);
  await db.prepare("INSERT INTO channel_access (channel_id, user_id, permission, allowed) VALUES (?, ?, 'view_channel_members', 1)").run(channel.id, plain);
  assert.deepEqual([await listed(socket), await named(socket)], [[admin, plain, other], [admin, plain, other]]);
  assert.ok((await emit(socket, 'start-dm', 'dm-opened', { targetUserId: other })).code);
});
