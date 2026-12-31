'use strict';

const assert = require('node:assert/strict');
const { onBothServers, emit, packet } = require('./bothServers');

onBothServers('media cache and AutoMod actions', async (t, { db, account, connect, drain }) => {
  const owner = await account('Owner', { isAdmin: true }), manager = await account('Manager');
  const member = await account('Member'), banned = await account('Banned');
  const role = await db.prepare("INSERT INTO roles (name, level) VALUES ('Managers', 20) RETURNING id").get();
  await db.prepare("INSERT INTO role_permissions (role_id, permission, allowed) VALUES (?, 'manage_server', 1)").run(role.id);
  await db.prepare('INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)').run(manager.id, role.id);
  await db.prepare('DELETE FROM automod_domains').run();
  for (const [key, value] of [['automod_enabled', 'true'], ['automod_link_mode', 'blocklist']]) {
    await db.prepare('INSERT INTO server_settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value').run(key, value);
  }
  const [admin, staff, visitor] = await Promise.all([owner, manager, member].map(person => connect(person.token)));
  // These actions use error-msg for confirmations as well as refusals.
  const notice = (client, event, data) => emit(client, event, 'error-msg', data);
  const audits = action => db.prepare('SELECT actor_id, target_name, target_id, details FROM audit_log WHERE action = ? ORDER BY id').all(action);
  const host = 'draw.example';
  const lists = [], policies = [];
  staff.on('automod-domain-list', rows => lists.push(rows));
  visitor.on('link-policy', policy => policies.push(policy));

  await t.test('only the admin can clear the media cache', async () => {
    const stats = [];
    admin.on('media-cache-stats', data => stats.push(data));
    assert.equal(await notice(staff, 'clear-media-cache'), 'Only admins can clear the media cache');
    assert.equal(await notice(admin, 'clear-media-cache'), 'Media cache cleared');
    await drain(admin);
    assert.deepEqual(stats, [{ items: 0, bytes: 0 }]);
    const former = await account('FormerAdmin', { isAdmin: true });
    const stale = await connect(former.token);
    await db.prepare('UPDATE users SET is_admin = 0 WHERE id = ?').run(former.id);
    assert.equal(await notice(stale, 'clear-media-cache'), 'Only admins can clear the media cache');
    assert.deepEqual((await audits('media_cache_clear')).map(row => row.actor_id), [owner.id]);
  });

  await t.test('invalid and forbidden changes do not publish a policy or create audit entries', async () => {
    for (const event of ['add-automod-domain', 'remove-automod-domain']) {
      assert.equal(await notice(visitor, event, { domain: host }), 'Only admins can manage the link policy');
    }
    assert.equal(await notice(staff, 'add-automod-domain', { domain: 'localhost' }), 'That does not look like a domain');
    assert.equal(await notice(staff, 'add-automod-domain', { domain: ' ' }), 'Enter a domain');
    assert.deepEqual(await audits('automod_domain_add'), []);
    assert.deepEqual(await audits('automod_domain_remove'), []);
    assert.deepEqual(lists, []);
    assert.deepEqual(policies, []);
  });

  await t.test('a manager can add, replace and remove one canonical domain with live updates', async () => {
    const update = async (event, data, message) => {
      const policy = packet(visitor, 'link-policy');
      assert.equal(await notice(staff, event, data), message);
      await drain(staff);
      return policy;
    };
    const added = await update('add-automod-domain',
      { domain: 'https://WWW.Draw.Example./art', mode: 'deny', note: ' first ' }, 'Blocked draw.example and its subdomains');
    assert.deepEqual(added.deny, [{ domain: host, includeSubdomains: true }]);
    assert.equal(lists[0][0].note, 'first');
    const changed = await update('add-automod-domain',
      { domain: host, includeSubdomains: false, note: 'x'.repeat(220) }, 'Allowed draw.example');
    assert.deepEqual(changed.deny, []);
    assert.deepEqual(changed.allow, [{ domain: host, includeSubdomains: false }]);
    assert.equal(lists[1].length, 1);
    assert.equal(lists[1][0].added_by_name, 'Manager');
    assert.equal(lists[1][0].note.length, 200);
    assert.deepEqual(await emit(visitor, 'get-automod-domains', 'automod-domain-list'), []);
    assert.deepEqual((await audits('automod_domain_add')).map(row => [row.actor_id, row.target_name, JSON.parse(row.details).mode]),
      [[manager.id, host, 'deny'], [manager.id, host, 'allow']]);

    // Force the delete to fail after a valid request. No refresh or audit may escape.
    await db.exec('CREATE TABLE keep_domain (domain TEXT REFERENCES automod_domains(domain))');
    await db.prepare('INSERT INTO keep_domain (domain) VALUES (?)').run(host);
    try {
      assert.equal(await notice(staff, 'remove-automod-domain', { domain: host }), 'Failed to remove that domain');
      await drain(visitor);
      assert.equal(policies.length, 2);
      assert.equal(lists.length, 2);
      assert.deepEqual(await audits('automod_domain_remove'), []);
      assert.equal((await db.prepare('SELECT domain FROM automod_domains').get()).domain, host);
    } finally {
      await db.exec('DROP TABLE keep_domain');
    }

    const removed = await update('remove-automod-domain', { domain: 'WWW.Draw.Example.' }, 'Removed draw.example');
    assert.deepEqual(removed.allow, []);
    assert.deepEqual(lists[2], []);
    assert.deepEqual(await emit(staff, 'remove-automod-domain', 'automod-domain-list', { domain: host }), []);
    assert.deepEqual((await audits('automod_domain_remove')).map(row => row.target_name), [host]);
  });

  await t.test('clearing strikes is scoped to one account, preserves bans and checks current grants', async () => {
    await db.prepare('INSERT INTO bans (user_id, banned_by) VALUES (?, ?)').run(banned.id, owner.id);
    const add = db.prepare("INSERT INTO automod_infractions (user_id, rule) VALUES (?, 'link')");
    for (const id of [member.id, banned.id, banned.id]) await add.run(id);
    const clear = userId => notice(staff, 'clear-automod-strikes', { userId });
    assert.equal(await clear(banned.id), 'Cleared 2 automod strikes');
    assert.equal(await clear(banned.id), 'Cleared 0 automod strikes');
    assert.equal((await db.prepare('SELECT user_id FROM bans WHERE user_id = ?').get(banned.id)).user_id, banned.id);
    await db.prepare('DELETE FROM user_roles WHERE user_id = ?').run(manager.id);
    assert.equal(await clear(member.id), 'Only admins can clear strikes');
    assert.equal(await notice(staff, 'add-automod-domain', { domain: host }), 'Only admins can manage the link policy');
    assert.deepEqual(await db.prepare('SELECT user_id FROM automod_infractions').all(), [{ user_id: member.id }]);
    assert.deepEqual((await audits('automod_strikes_clear')).map(row => [row.target_id, JSON.parse(row.details).cleared]),
      [[banned.id, 2], [banned.id, 0]]);
  });
});
