'use strict';

// Channels in the audit log (src/auditChannels.js): a code, an id or a stored
// name reads as the channel's name, and as "a private channel" for a reader
// who can't open it. Invite codes are left for hideChannelCodes.

const assert = require('node:assert/strict');
const test = require('node:test');
const Database = require('better-sqlite3');

const { nameChannels } = require('../src/auditChannels');
const { hideChannelCodes } = require('../src/auditStream');
const { runSync } = require('../src/db/transactionSteps');

const db = new Database(':memory:');
db.exec('CREATE TABLE channels (id INTEGER PRIMARY KEY, code TEXT, name TEXT, is_private INTEGER DEFAULT 0, is_dm INTEGER DEFAULT 0, is_group INTEGER DEFAULT 0)');
const add = db.prepare('INSERT INTO channels (id, code, name, is_private, is_dm, is_group) VALUES (?, ?, ?, ?, ?, ?)');
add.run(1, 'aaaa0001', 'general', 0, 0, 0);
add.run(2, 'aaaa0002', 'staff', 1, 0, 0);
add.run(3, 'aaaa0003', 'DM', 0, 1, 0);
add.run(4, 'aaaa0004', 'Band', 0, 1, 1);

const everyone = () => true;
const member = channel => !channel.is_private;
const read = (row, mayOpen = everyone) => runSync(nameChannels(db, [{ id: 1, target_type: null, target_id: null, target_name: null, ...row,
  details: row.details && typeof row.details === 'object' ? JSON.stringify(row.details) : row.details ?? null }], mayOpen))[0];
const details = (row, mayOpen) => JSON.parse(read(row, mayOpen).details);

test('the Events channel setting names the channel, and the one before it', () => {
  const setting = value => ({ action: 'server_setting_update', target_type: 'setting', target_name: 'audit_events_channel',
    details: { key: 'audit_events_channel', from: 'aaaa0001', value } });
  assert.deepEqual(details(setting('aaaa0002')), { key: 'audit_events_channel', from: '#general', value: '#staff' });
  assert.equal(details(setting('aaaa0002'), member).value, 'a private channel');
  assert.equal(details(setting('')).value, 'none');
  assert.equal(details(setting('dead0000')).value, 'a deleted channel');
  assert.equal(details(setting('(hidden)')).value, '(hidden)', 'an entry from before kept no channel');
});

test('settings and invite links with a list of channels name them', () => {
  const setting = (key, value) => details({ action: 'server_setting_update', target_type: 'setting', target_name: key, details: { key, value } }, member).value;
  assert.equal(setting('guest_channels', '1,2'), '#general, a private channel');
  assert.equal(setting('default_join_channels', '[1]'), '#general');
  assert.equal(setting('guest_channels', ''), '');
  assert.equal(setting('guest_channels', '1,2,1...'), '#general, a private channel, ...', 'an id that was cut off is not guessed');
  assert.equal(setting('max_upload_mb', '1'), '1', 'only the settings that hold channels');
  const link = channels => details({ action: 'invite_code_create', target_type: 'invite_code', target_name: 'aaaa0001', details: { label: '', channels } });
  assert.equal(link('[1,2]').channels, '#general, #staff');
  assert.equal(link('[]').channels, 'none');
});

test('an invite link with the code of a channel is still a code', () => {
  const row = read({ action: 'invite_code_create', target_type: 'invite_code', target_name: 'aaaa0001', details: { label: 'x', channels: '[1]' } });
  assert.equal(row.target_name, 'aaaa0001');
  assert.equal(hideChannelCodes(row).target_name, '(code hidden)');
});

test('removals name the channel however it was stored', () => {
  for (const stored of [{ channelCode: 'aaaa0002' }, { channel: 'aaaa0002' }, { channel: 'staff', channelId: 2 }, { channelId: 2 }]) {
    const row = { action: 'user_kick', target_type: 'user', target_id: 9, target_name: 'eli', details: { ...stored, reason: 'spam' } };
    assert.deepEqual(details(row), { channel: '#staff', reason: 'spam' }, JSON.stringify(stored));
    assert.deepEqual(details(row, member), { channel: 'a private channel', reason: 'spam' }, JSON.stringify(stored));
  }
  const gone = channel => details({ action: 'user_kick', details: channel }).channel;
  assert.equal(gone({ channelCode: 'dead0000' }), 'a deleted channel');
  assert.equal(gone({ channel: 'dead0000' }), 'a deleted channel');
  assert.equal(gone({ channel: 'old room', channelId: 77 }), '#old room', 'its name was kept');
  assert.equal(details({ action: 'user_mute', details: { channelCode: 'aaaa0003' } }).channel, 'a direct message');
  assert.equal(details({ action: 'user_mute', details: { channelCode: 'aaaa0004' } }).channel, 'a group chat');
  assert.deepEqual(details({ action: 'user_mute', details: { channelCode: null } }), {});
});

test('a private channel is not named to someone who cannot open it', () => {
  const named = { action: 'channel_permissions', target_type: 'channel', target_id: 2, target_name: 'staff', target_display: 'staff', details: { allowed: ['x'] } };
  assert.deepEqual([read(named).target_name, read(named).target_display], ['staff', '#staff']);
  assert.deepEqual([read(named, member).target_name, read(named, member).target_display], ['a private channel', 'a private channel']);
  assert.equal(details({ action: 'voice_kick', details: { channel: 'staff' } }, member).channel, 'a private channel');
  assert.equal(details({ action: 'messages_move', details: { fromChannel: 'staff' } }, member).fromChannel, 'a private channel');
  assert.equal(details({ action: 'channel_create', details: { parent: 'staff' } }, member).parent, 'a private channel');
  const renamed = { action: 'channel_rename', target_type: 'channel', target_id: 2, target_name: 'staff', details: { code: 'aaaa0002', oldName: 'mods', newName: 'staff' } };
  assert.deepEqual(details(renamed), { oldName: 'mods', newName: 'staff' });
  assert.deepEqual(details(renamed, member), {});
});

test('a name shared with an open channel stays', () => {
  add.run(5, 'aaaa0005', 'art', 1, 0, 0);
  add.run(6, 'aaaa0006', 'art', 0, 0, 0);
  assert.equal(details({ action: 'message_pin', details: { channel: 'art' } }, member).channel, '#art');
  assert.equal(details({ action: 'message_pin', details: { channel: 'art', channelId: 5 } }, member).channel, 'a private channel');
});

test('older entries that kept a code or a pairing id as the channel', () => {
  const gate = { action: 'channel_role_gate', target_type: 'channel', target_id: 1, target_name: 'aaaa0001', target_display: 'aaaa0001', details: { roleGate: null } };
  assert.deepEqual([read(gate).target_name, read(gate).target_display], ['general', '#general']);
  assert.equal(read({ ...gate, target_id: 77 }).target_display, 'a deleted channel');
  assert.equal(read({ action: 'ferry_link_create', target_type: 'channel', target_id: 1 }).target_display, '#general');
  assert.equal(read({ action: 'ferry_link_update', target_type: 'channel', target_id: 1 }).target_name, null, 'that id is the pairing, not a channel');
});

test('deleted channels, groups and conversations', () => {
  const removed = { action: 'channel_delete', target_type: 'channel', target_id: 77, target_name: 'old', details: { code: 'dead0000', parent_channel_id: 1, sub_channels: [{ code: 'dead0001', name: 'sub' }] } };
  assert.equal(read(removed).target_display, '#old');
  assert.deepEqual(details(removed), { parent: '#general', sub_channels: ['#sub'] });
  const child = { action: 'channel_delete', target_type: 'channel', target_id: 78, target_name: 'sub', details: { code: 'dead0001', parent_channel_id: 77, deleted_with_parent: 'old' } };
  assert.deepEqual(details(child), { deleted_with_parent: '#old' });
  assert.equal(read({ action: 'channel_delete', target_type: 'channel', target_id: 79, target_name: 'Band', target_display: 'Band', details: { group: true, code: 'dead0002' } }).target_display, 'Band');
  assert.equal(read({ action: 'dm_delete', target_type: 'channel', target_id: 80, target_name: 'ana, ben', target_display: 'ana, ben' }).target_display, 'ana, ben');
});

test('everything else is left as it is', () => {
  const rows = [{ id: 1, action: 'user_warn', target_type: 'user', target_id: 1, target_name: 'eli', details: '{"reason":"aaaa0001"}' },
    { id: 2, action: 'user_note', target_type: 'user', details: 'cut off {"a"' }, { id: 3, action: 'roles_reset', details: null }];
  assert.deepEqual(runSync(nameChannels(db, rows, everyone)), rows);
  const mixed = runSync(nameChannels(db, [...rows, { id: 4, action: 'voice_kick', details: '{"channel":"general"}' }], everyone));
  assert.deepEqual(mixed.slice(0, 3), rows);
});
