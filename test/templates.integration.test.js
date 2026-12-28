'use strict';

// Server templates on the real server with SQLite and PostgreSQL: who may use
// them, the preview that changes nothing, adding a template to a server and
// replacing its layout with one, what people see at once, what it may not
// hand out, and exporting the result.
//
//   node --test test/templates.integration.test.js

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { onBothServers, packet, emit } = require('./bothServers');

const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63f8ffff3f0005fe02fea7d6a4bf0000000049454e44ae426082', 'hex');
const asset = (kind = 'upload') => ({ kind, type: 'image/png', data: PNG.toString('base64') });
const club = {
  format: 'haven-server-template', version: 1, meta: { name: 'Book Club', description: 'Read along' },
  server: {
    settings: { server_name: 'Book Club', welcome_message: 'Welcome {user}', automod_enabled: 'true', automod_link_mode: 'blocklist' },
    icon: 'icon.png', defaultJoinChannels: ['lobby'], guestChannels: ['lobby'], auditEventsChannel: 'hosts', channelCreatorRole: 'host',
  },
  roles: [
    { ref: 'host', name: 'Host', level: 40, color: '#aa3366', permissions: ['pin_message', 'set_channel_topic'], denied: ['ban_user'] },
    { ref: 'reader', name: 'Reader', level: 2, permissions: ['upload_files'] },
  ],
  channels: [
    { ref: 'lobby', name: 'lobby', category: 'Club', topic: 'Say hi', slowMode: 5, defaultRole: 'reader' },
    { ref: 'reading', name: 'reading-now', category: 'Club', forum: true, forumTags: [{ name: 'Fiction' }] },
    { ref: 'hosts', name: 'hosts', category: 'Club', private: true, roleGate: { mode: 'any', roles: ['host'] } },
    { ref: 'quiet', name: 'quiet', parent: 'lobby', voice: true },
  ],
  roleChannelAccess: [{ role: 'host', channel: 'hosts', grantOnPromote: true, revokeOnDemote: true }],
  roleMenus: [{ channel: 'lobby', title: 'Pick', roles: [{ role: 'reader', emoji: '📖' }, { role: 'host', emoji: '🎩' }] }],
  webhooks: [{ channel: 'lobby', name: 'News', avatar: 'icon.png' }],
  posts: [{ channel: 'lobby', author: 'Club Bot', pinned: true, content: 'Read the list.\n{{asset:icon.png}}' }],
  automodDomains: [{ domain: 'bad.example', mode: 'deny' }],
  emojis: [{ name: 'book', asset: 'icon.png' }], stickers: [{ name: 'shelf', pack: 'Books', asset: 'shelf.png' }],
  assets: { 'icon.png': asset(), 'shelf.png': asset('sticker') },
};

async function setup(server) {
  const { base, db, account } = server;
  const boss = await account('boss', { isAdmin: true });
  async function call(person, method, where, body) {
    const form = body instanceof FormData;
    const res = await fetch(base + '/api/admin/template' + where, {
      method, headers: { ...(person ? { authorization: 'Bearer ' + person.token } : {}), ...(body && !form ? { 'content-type': 'application/json' } : {}) },
      body: body && !form ? JSON.stringify(body) : body,
    });
    return { status: res.status, headers: res.headers, body: await res.json() };
  }
  function file(template) {
    const body = new FormData();
    body.append('template', new Blob([typeof template === 'string' ? template : JSON.stringify(template)], { type: 'application/json' }), 'x.json');
    return body;
  }
  async function offer(template) {
    const sent = await call(boss, 'POST', '/upload', file(template));
    assert.equal(sent.status, 200, JSON.stringify(sent.body));
    return sent.body;
  }
  async function apply(template, options = {}, step = '/apply') {
    const { id } = await offer(template);
    const res = await call(boss, 'POST', step, { id, ...options });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    return res.body;
  }
  const all = (sql, ...args) => db.prepare(sql).all(...args);
  const setting = async key => (await db.prepare('SELECT value FROM server_settings WHERE key = ?').get(key))?.value;
  const channel = name => db.prepare('SELECT * FROM channels WHERE name = ?').get(name);
  const role = name => db.prepare('SELECT * FROM roles WHERE name = ?').get(name);
  const perms = async (roleId, allowed = 1) => (await all('SELECT permission FROM role_permissions WHERE role_id = ? AND allowed = ? ORDER BY permission', roleId, allowed)).map(r => r.permission);
  const TABLES = ['roles', 'role_permissions', 'channels', 'channel_members', 'messages', 'pinned_messages', 'role_menus', 'webhooks', 'custom_emojis', 'stickers', 'automod_domains', 'role_channel_access', 'server_settings'];
  const counts = async () => Object.fromEntries(await Promise.all(TABLES.map(async name => [name, (await db.prepare(`SELECT COUNT(*) AS n FROM ${name}`).get()).n])));
  return { ...server, boss, call, file, offer, apply, all, setting, channel, role, perms, counts };
}

onBothServers('who may use templates, and what is refused', async (t, server) => {
  const { account, call, file, boss, offer, counts, data } = await setup(server);
  const ann = await account('ann');
  for (const person of [null, ann]) {
    for (const [method, where, body] of [['GET', '/export'], ['POST', '/upload', file(club)], ['POST', '/plan', { id: 'x' }], ['POST', '/apply', { id: 'x' }]]) {
      assert.ok([401, 403].includes((await call(person, method, where, body)).status), `${method} ${where}`);
    }
  }
  assert.equal((await call(boss, 'POST', '/upload', file('{nope'))).status, 400);
  assert.equal((await call(boss, 'POST', '/upload', file({ ...club, channels: [{ ref: 'x', name: '<b>' }] }))).status, 400);
  const { id, summary } = await offer(club);
  assert.deepEqual([summary.channels, summary.roles, summary.posts], [4, 2, 1]);
  assert.equal((await call(await account('second', { isAdmin: true }), 'POST', '/apply', { id })).status, 404, "another admin's upload");

  // The preview says what would change and changes nothing.
  const before = await counts();
  const plan = await call(boss, 'POST', '/plan', { id });
  assert.equal(plan.status, 200, JSON.stringify(plan.body));
  assert.equal(plan.body.dryRun, true);
  assert.deepEqual(plan.body.created.channels, ['lobby', 'reading-now', 'hosts', 'quiet']);
  assert.deepEqual(await counts(), before);
  assert.deepEqual(fs.readdirSync(path.join(data, 'uploads')).filter(name => name.startsWith('icon')), []);
});

onBothServers('adding a template to a server', async (t, server) => {
  const s = await setup(server);
  const { db, boss, account, connect, apply, all, setting, channel, role, perms, data } = s;
  const [ann, ben, guest, banned] = [await account('ann'), await account('ben'), await account('guest'), await account('banned')];
  const { id: mine } = await db.prepare("INSERT INTO roles (name, level) VALUES ('host', 7) RETURNING id").get();
  for (const person of [ben, guest, banned]) await db.prepare('INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)').run(person.id, mine);
  await db.prepare('UPDATE users SET is_guest = 1 WHERE id = ?').run(guest.id);
  await db.prepare('INSERT INTO bans (user_id, banned_by) VALUES (?, ?)').run(banned.id, boss.id);
  await db.prepare("INSERT INTO server_settings (key, value) VALUES ('welcome_message', 'Hello') ON CONFLICT(key) DO UPDATE SET value = 'Hello'").run();
  await db.prepare("DELETE FROM server_settings WHERE key IN ('server_name', 'server_icon', 'automod_enabled', 'automod_link_mode', 'default_join_channels', 'channel_creator_role')").run();
  const [a, b] = [await connect(ann.token), await connect(ben.token)];
  await Promise.all([a, b].map(socket => emit(socket, 'get-channels', 'channels-list')));

  const admin = await connect(boss.token);
  const staff = packet(admin, 'server-setting-changed', change => change.key === 'audit_events_channel');
  const leaked = [];
  a.on('server-setting-changed', change => { if (change.key === 'audit_events_channel') leaked.push(change); });
  const lists = packet(a, 'channels-list', list => list.some(c => c.name === 'lobby'));
  const gated = packet(b, 'channels-list', list => list.some(c => c.name === 'hosts'));
  const named = packet(a, 'server-setting-changed', change => change.key === 'server_name_effective');
  const [policy, roles, library] = [packet(a, 'link-policy'), packet(a, 'roles-updated'), packet(a, 'library-updated')];
  const report = await apply(club);
  assert.deepEqual([report.existing.roles, report.created.roles, report.counts.posts, report.counts.roleMenus, report.created.webhooks.length],
    [['Host'], ['Reader'], 1, 1, 1], JSON.stringify(report));

  // People see it without reloading; the gated channel only with the role.
  // Only admins hear which channel the audit log goes to.
  assert.equal((await staff).value, (await channel('hosts')).code);
  await server.drain(a);
  assert.deepEqual(leaked, []);
  const list = await lists;
  assert.ok(list.some(c => c.name === 'reading-now') && !list.some(c => c.name === 'hosts'));
  await gated;
  assert.equal((await named).value, 'Book Club');
  await Promise.all([policy, roles, library]);

  // The role that was there stays as it is, and so does the setting.
  assert.equal((await role('host')).level, 7);
  assert.equal(await setting('welcome_message'), 'Hello');
  assert.ok(report.existing.settings.includes('welcome_message'));

  const [lobby, hosts, quiet, reading] = [await channel('lobby'), await channel('hosts'), await channel('quiet'), await channel('reading-now')];
  const reader = await role('Reader');
  assert.deepEqual([lobby.topic, lobby.slow_mode_interval, lobby.default_role_id, lobby.created_by, quiet.parent_channel_id, reading.is_forum, hosts.is_private],
    ['Say hi', 5, reader.id, boss.id, lobby.id, 1, 1]);
  assert.match(lobby.code, /^[0-9a-f]{8}$/);
  assert.deepEqual(JSON.parse(hosts.role_gate), { mode: 'any', roles: [mine] });
  assert.deepEqual(await perms(reader.id), ['upload_files']);
  const members = async id => (await all('SELECT user_id FROM channel_members WHERE channel_id = ? ORDER BY user_id', id)).map(r => r.user_id);
  assert.deepEqual(await members(lobby.id), [boss.id, ann.id, ben.id, guest.id, banned.id]);
  assert.deepEqual(await members(hosts.id), [boss.id, ben.id]);
  assert.deepEqual(JSON.parse(await setting('default_join_channels')), [lobby.id]);
  assert.equal(await setting('guest_channels'), String(lobby.id));
  assert.equal(await setting('audit_events_channel'), hosts.code);
  assert.equal(await setting('channel_creator_role'), String(mine));

  const [post, menu] = await all('SELECT id, content, user_id, is_webhook, webhook_username FROM messages WHERE channel_id = ? ORDER BY id', lobby.id);
  const icon = await setting('server_icon');
  assert.deepEqual([post.content, post.user_id, post.is_webhook, post.webhook_username], [`Read the list.\n${icon}`, null, 1, 'Club Bot']);
  assert.ok(fs.existsSync(path.join(data, 'uploads', path.basename(icon))));
  assert.ok(await db.prepare("SELECT 1 FROM media_objects WHERE rel_path = ? AND state = 'live'").get(path.basename(icon)), 'the picture is in the media index');
  assert.equal((await db.prepare('SELECT pinned_by FROM pinned_messages WHERE message_id = ?').get(post.id)).pinned_by, boss.id);
  assert.deepEqual(JSON.parse((await db.prepare('SELECT data FROM role_menus WHERE message_id = ?').get(menu.id)).data).roles, [{ roleId: reader.id, emoji: '📖' }, { roleId: mine, emoji: '🎩' }]);
  assert.equal((await all('SELECT emoji FROM reactions WHERE message_id = ?', menu.id)).length, 2);
  const [hook] = await all('SELECT name, token, avatar_url, created_by FROM webhooks');
  assert.deepEqual([hook.name, hook.avatar_url, hook.created_by, /^[0-9a-f]{64}$/.test(hook.token)], ['News', icon, boss.id, true]);
  assert.deepEqual(await all('SELECT mode, include_subdomains FROM automod_domains WHERE domain = ?', 'bad.example'), [{ mode: 'deny', include_subdomains: 1 }]);
  assert.equal((await all("SELECT 1 AS one FROM custom_emojis WHERE name = 'book'")).length, 1);
  assert.equal((await db.prepare("SELECT pack_name FROM stickers WHERE name = 'shelf'").get()).pack_name, 'Books');
  assert.deepEqual(await all('SELECT grant_on_promote, revoke_on_demote FROM role_channel_access WHERE role_id = ? AND channel_id = ?', mine, hosts.id), [{ grant_on_promote: 1, revoke_on_demote: 1 }]);
  const actions = (await all('SELECT action FROM audit_log')).map(r => r.action);
  for (const action of ['server_template_apply', 'server_setting_update', 'role_create']) assert.ok(actions.includes(action), action);

  // The rules people's apps check links with now know the blocked address.
  assert.ok(JSON.stringify(await policy).includes('bad.example'));

  // A second time there is nothing left to add.
  const again = await apply(club);
  assert.deepEqual([again.created.roles, again.created.channels, again.created.webhooks, again.counts], [[], [], [], { posts: 0, roleMenus: 0, domains: 0, access: 0 }]);
});

onBothServers("replacing the server's layout", async (t, server) => {
  const s = await setup(server);
  const { db, account, connect, apply, all, setting, channel, role, perms } = s;
  const ann = await account('ann');
  const { id: host } = await db.prepare("INSERT INTO roles (name, level, color) VALUES ('HOST', 7, '#000000') RETURNING id").get();
  await db.prepare("INSERT INTO role_permissions (role_id, permission, allowed) VALUES (?, 'kick_user', 1)").run(host);
  await db.prepare('INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)').run(ann.id, host);
  const { id: lobby } = await db.prepare("INSERT INTO channels (name, code, topic, position, show_welcome) VALUES ('Lobby', 'cccc0001', 'old', 9, 1) RETURNING id").get();
  await db.prepare("INSERT INTO channels (name, code, position) VALUES ('leftover', 'cccc0002', 1)").run();
  await db.prepare("INSERT INTO messages (channel_id, user_id, content) VALUES (?, ?, 'still here')").run(lobby, ann.id);
  await db.prepare("INSERT INTO automod_domains (domain, mode, include_subdomains) VALUES ('bad.example', 'allow', 0)").run();
  await db.prepare("INSERT INTO custom_emojis (name, filename) VALUES ('book', 'old.png')").run();
  const a = await connect(ann.token);
  const mine = packet(a, 'roles-updated', update => update?.permissions?.includes('pin_message'));

  const report = await apply(club, { mode: 'replace' });
  assert.deepEqual([report.updated.roles, report.updated.channels], [['Host'], ['lobby']], JSON.stringify(report));
  assert.ok(report.extra.channels.includes('leftover'));
  const pushed = await mine;
  assert.ok(!pushed.permissions.includes('kick_user'));
  assert.equal(pushed.effectiveLevel, 40);
  const changed = await role('Host');
  assert.deepEqual([changed.id, changed.level, changed.color], [host, 40, '#aa3366']);
  assert.deepEqual([await perms(host), await perms(host, 0)], [['pin_message', 'set_channel_topic'], ['ban_user']]);
  const now = await channel('lobby');
  assert.deepEqual([now.id, now.code, now.topic, now.position], [lobby, 'cccc0001', 'Say hi', 1]);
  assert.ok((await channel('leftover')).position > 4);
  assert.equal((await all("SELECT 1 AS one FROM messages WHERE content = 'still here'")).length, 1);
  assert.equal(await setting('welcome_message'), 'Welcome {user}');
  assert.deepEqual(await all("SELECT mode, include_subdomains FROM automod_domains WHERE domain = 'bad.example'"), [{ mode: 'deny', include_subdomains: 1 }]);
  assert.notEqual((await db.prepare("SELECT filename FROM custom_emojis WHERE name = 'book'").get()).filename, 'old.png');
});

onBothServers('a template cannot hand out power', async (t, server) => {
  const { db, apply, role, channel, all, perms } = await setup(server);
  await db.prepare('UPDATE roles SET auto_assign = 0').run();
  const { id: member } = await db.prepare("INSERT INTO roles (name, level, auto_assign) VALUES ('Everyone', 1, 1) RETURNING id").get();
  const report = await apply({
    ...club, server: {}, posts: [], webhooks: [], emojis: [], stickers: [], automodDomains: [], roleChannelAccess: [],
    roles: [
      { ref: 'boss', name: 'Big', level: 60, autoAssign: true, permissions: ['ban_user', 'manage_roles'] },
      { ref: 'all', name: 'Everyone', level: 50, permissions: ['ban_user'] },
      { ref: 'ok', name: 'Fine', level: 1, permissions: ['upload_files'] },
    ],
    channels: [{ ref: 'lobby', name: 'lobby', defaultRole: 'boss' }],
    roleMenus: [{ channel: 'lobby', title: 'Pick', roles: [{ role: 'boss', emoji: '👑' }, { role: 'ok', emoji: '📖' }] }],
  }, { mode: 'replace' });
  const [big, fine] = [await role('Big'), await role('Fine')];
  assert.equal(big.auto_assign, 0);
  assert.equal((await channel('lobby')).default_role_id, null);
  assert.deepEqual([(await role('Everyone')).level, (await role('Everyone')).id, await perms(member)], [1, member, []]);
  const [menu] = await all('SELECT data FROM role_menus');
  assert.deepEqual(JSON.parse(menu.data).roles.map(entry => entry.roleId), [fine.id]);
  assert.equal(report.warnings.length, 4, JSON.stringify(report.warnings));
});

onBothServers('what follows a change of rules or roles', async (t, server) => {
  const { db, account, connect, apply, boss, offer, call, all, channel } = await setup(server);
  const ann = await account('ann');
  const { id: host } = await db.prepare("INSERT INTO roles (name, level) VALUES ('Host', 40) RETURNING id").get();
  await db.prepare("INSERT INTO role_permissions (role_id, permission, allowed) VALUES (?, 'view_all_channels', 1)").run(host);
  await db.prepare('INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)').run(ann.id, host);
  const { id: vault } = await db.prepare("INSERT INTO channels (name, code, is_private) VALUES ('vault', 'cccc0009', 1) RETURNING id").get();
  await db.prepare('INSERT INTO channel_members (channel_id, user_id, auto_all_channels) VALUES (?, ?, 1)').run(vault, ann.id);
  const a = await connect(ann.token);
  const only = parts => ({ ...club, server: {}, roles: [], channels: [], roleChannelAccess: [], roleMenus: [], webhooks: [], posts: [], automodDomains: [], emojis: [], stickers: [], ...parts });

  // New link rules alone, and the AutoMod settings alone, each reach people.
  const rules = packet(a, 'link-policy');
  await apply(only({ automodDomains: [{ domain: 'worse.example', mode: 'deny' }] }));
  assert.ok(JSON.stringify(await rules).includes('worse.example'));
  await db.prepare("DELETE FROM server_settings WHERE key = 'automod_link_mode'").run();
  const settings = packet(a, 'link-policy');
  await apply(only({ server: { settings: { automod_link_mode: 'allowlist' } } }), { mode: 'replace' });
  assert.ok(JSON.stringify(await settings).includes('allowlist'));

  // Losing "see all channels" takes back the channels it opened.
  await apply(only({ roles: club.roles }), { mode: 'replace' });
  assert.deepEqual(await all('SELECT 1 AS one FROM channel_members WHERE channel_id = ? AND user_id = ?', vault, ann.id), []);

  // New channels without putting everyone in them.
  await apply(only({ channels: [{ ref: 'x', name: 'optional' }] }), { joinMembers: false });
  assert.deepEqual((await all('SELECT user_id FROM channel_members WHERE channel_id = ?', (await channel('optional')).id)).map(r => r.user_id), [boss.id]);

  // Two admins at once: the second finds what the first added.
  const { id: mine } = await offer(only({ roles: [{ ref: 'z', name: 'Zed', level: 3 }], channels: [{ ref: 'z', name: 'zed' }] }));
  await Promise.all([1, 2, 3, 4].map(() => call(boss, 'POST', '/apply', { id: mine })));
  assert.equal((await all("SELECT id FROM roles WHERE name = 'Zed'")).length, 1);
  assert.equal((await all("SELECT id FROM channels WHERE name = 'zed'")).length, 1);
});

onBothServers('a template that fails leaves nothing behind', async (t, server) => {
  const { db, kind, offer, call, boss, counts, data } = await setup(server);
  await db.exec(kind === 'postgres'
    ? "ALTER TABLE webhooks ADD CONSTRAINT no_news CHECK (name <> 'News')"
    : "CREATE TRIGGER no_news BEFORE INSERT ON webhooks WHEN NEW.name = 'News' BEGIN SELECT RAISE(ABORT, 'no news'); END");
  const before = await counts();
  const { id } = await offer(club);
  const failed = await call(boss, 'POST', '/apply', { id });
  assert.deepEqual([failed.status, failed.body.error], [500, 'Applying the template failed; nothing was changed']);
  assert.deepEqual(await counts(), before);
  assert.deepEqual(fs.readdirSync(path.join(data, 'uploads')).filter(name => name.startsWith('icon')), []);
  assert.deepEqual(await db.prepare("SELECT 1 AS one FROM media_objects WHERE rel_path LIKE 'icon%' AND state = 'live'").all(), []);
});

onBothServers('exporting a server as a template', async (t, server) => {
  const { boss, account, call, apply, db, data } = await setup(server);
  await apply(club, { mode: 'replace' });
  const { id: dm } = await db.prepare("INSERT INTO channels (name, code, is_dm) VALUES ('hush-hush', 'cccc0003', 1) RETURNING id").get();
  await db.prepare("INSERT INTO messages (channel_id, user_id, content) VALUES (?, ?, 'SECRET')").run(dm, (await account('ann')).id);
  const res = await call(boss, 'GET', '/export?name=My%20club');
  assert.equal(res.status, 200, JSON.stringify(res.body).slice(0, 300));
  assert.match(res.headers.get('content-disposition'), /my-club\.haven-template\.json/);
  const made = res.body;
  assert.equal(made.format, 'haven-server-template');
  assert.equal(made.meta.name, 'My club');
  const named = (list, name) => list.find(entry => entry.name === name);
  const [lobby, hosts, reading, quiet] = ['lobby', 'hosts', 'reading-now', 'quiet'].map(name => named(made.channels, name));
  const [host, reader] = ['Host', 'Reader'].map(name => named(made.roles, name));
  assert.deepEqual([lobby.topic, lobby.slowMode, lobby.category, lobby.defaultRole, quiet.parent, reading.forum, reading.forumTags],
    ['Say hi', 5, 'Club', reader.ref, lobby.ref, true, [{ name: 'Fiction' }]]);
  assert.deepEqual(hosts.roleGate, { mode: 'any', roles: [host.ref] });
  assert.deepEqual([host.level, host.color, host.permissions, host.denied], [40, '#aa3366', ['pin_message', 'set_channel_topic'], ['ban_user']]);
  assert.deepEqual([made.server.settings.server_name, made.server.auditEventsChannel, made.server.channelCreatorRole, made.server.guestChannels], ['Book Club', hosts.ref, host.ref, [lobby.ref]]);
  assert.deepEqual(made.roleMenus[0].roles, [{ role: reader.ref, emoji: '📖' }]);
  assert.deepEqual([made.webhooks[0].name, made.posts[0].author, made.posts[0].pinned], ['News', 'Club Bot', true]);
  assert.match(made.posts[0].content, /^Read the list\.\n\{\{asset:/);
  assert.ok(named(made.emojis, 'book') && named(made.stickers, 'shelf') && made.automodDomains.some(d => d.domain === 'bad.example'));
  assert.equal(made.assets[made.server.icon].sha256, crypto.createHash('sha256').update(Buffer.from(made.assets[made.server.icon].data, 'base64')).digest('hex'));
  const text = JSON.stringify(made);
  const { token } = await db.prepare('SELECT token FROM webhooks').get();
  for (const secret of ['SECRET', 'hush-hush', token, boss.token]) assert.ok(!text.includes(secret));
  assert.ok(fs.existsSync(path.join(data, 'uploads')));
  assert.equal((await call(boss, 'GET', '/export?posts=none&assets=0')).body.posts.length, 0);
});
