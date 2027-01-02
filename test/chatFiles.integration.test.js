'use strict';

// Messages that carry files, on the real server with SQLite and PostgreSQL:
// sending them in channels, threads and encrypted DMs, the channel's text and
// media switches, slow mode, edits, and which files go when a message does.
//
//   node --test test/chatFiles.integration.test.js

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { onBothServers, packet, emit } = require('./bothServers');

const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63f8ffff3f0005fe02fea7d6a4bf0000000049454e44ae426082', 'hex');
const sealed = n => JSON.stringify({ v: 1, iv: 'aXY=', ct: 'Y3Q' + n });

async function setup(server) {
  const { db, base, data, account } = server;
  const { id: uploader } = await db.prepare("INSERT INTO roles (name, level) VALUES ('Uploader', 10) RETURNING id").get();
  for (const perm of ['upload_files', 'edit_own_messages']) {
    await db.prepare('INSERT INTO role_permissions (role_id, permission, allowed) VALUES (?, ?, 1)').run(uploader, perm);
  }
  async function member(name) {
    const person = await account(name);
    await db.prepare('INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)').run(person.id, uploader);
    return person;
  }
  async function upload(person, { route = '/api/upload', scope } = {}) {
    const body = new FormData();
    if (scope) body.append('scope', scope);
    body.append(route === '/api/upload' ? 'image' : 'file', new Blob([PNG], { type: 'image/png' }), 'cat.png');
    const res = await fetch(base + route, { method: 'POST', body, headers: { authorization: 'Bearer ' + person.token } });
    assert.equal(res.status, 200, await res.clone().text());
    return (await res.json()).url;
  }
  const has = (dir, url) => fs.existsSync(path.join(data, 'uploads', dir, path.basename(url)));
  const where = url => (has('', url) ? 'live' : has('deleted-attachments', url) ? 'deleted' : 'gone');
  const send = (socket, code, content, extra = {}) => emit(socket, 'send-message', 'new-message', { code, content, ...extra }).then(sent => sent.message);
  const refused = (socket, code, content, extra = {}) => emit(socket, 'send-message', 'error-msg', { code, content, ...extra });
  const reply = (socket, parentId, content) => socket.timeout(10000).emitWithAck('send-thread-message', { parentId, content });
  const remove = (socket, code, messageId, extra = {}) => {
    const gone = packet(socket, 'message-deleted', heard => heard.messageId === messageId);
    socket.emit('delete-message', { channelCode: code, messageId, ...extra });
    return gone;
  };
  const set = (channel, field, value) => db.prepare(`UPDATE channels SET ${field} = ? WHERE id = ?`).run(value, channel.id);
  const stored = id => db.prepare('SELECT content, e2e_files FROM messages WHERE id = ?').get(id);
  return { ...server, member, upload, where, send, refused, reply, remove, set, stored };
}
const fileLine = url => `[file:cat.png](${url}|67)`;

onBothServers('pictures and files sent in a channel', async (t, server) => {
  const s = await setup(server);
  const { member, upload, send, refused, remove, where, stored, channelWith, base } = s;
  const [ann, ben] = [await member('ann'), await member('ben')];
  const { channel, clients: [a, b] } = await channelWith([ann, ben], 'pictures', 'aaaa0001');
  const pics = [await upload(ann), await upload(ann), await upload(ann, { route: '/api/upload-file' })];
  assert.equal((await fetch(base + pics[0])).status, 200, 'the file can be opened');

  // One picture, then several with text above them, as the app sends each.
  const heard = packet(b, 'new-message');
  const one = await send(a, channel.code, pics[0], { isImage: true });
  assert.equal(one.content, pics[0]);
  assert.deepEqual((await heard).message, one, 'the other member sees it too');
  const text = ['look', pics[1], fileLine(pics[2])].join('\n');
  const group = await send(a, channel.code, text);
  assert.equal((await stored(group.id)).content, text);
  const history = await emit(b, 'get-messages', 'message-history', { code: channel.code });
  assert.deepEqual(history.messages.map(m => m.content), [pics[0], text]);

  // Ten files are the most one message takes, or fewer if the admin says so.
  const lines = n => Array.from({ length: n }, () => pics[0]).join('\n');
  assert.equal(await refused(a, channel.code, lines(11)), 'Too many attachments in one message (max 10)');
  await s.db.prepare("INSERT INTO server_settings (key, value) VALUES ('max_attachments', '2') ON CONFLICT(key) DO UPDATE SET value = excluded.value").run();
  assert.equal(await refused(a, channel.code, lines(3)), 'Too many attachments in one message (max 2)');

  // An edit may change the words and drop a file; it may not make a picture of text.
  const change = (messageId, content, response = 'message-edited') => emit(a, 'edit-message', response, { channelCode: channel.code, messageId, content });
  assert.equal((await change(group.id, ['look again', pics[1]].join('\n'))).content, ['look again', pics[1]].join('\n'));
  const plain = await send(a, channel.code, 'words');
  assert.equal(await change(plain.id, pics[0], 'error-msg'), 'Cannot change a text message into an image');

  // Deleting takes the author's own files, unless something still shows them.
  const again = await send(b, channel.code, pics[1]);
  await remove(a, channel.code, one.id);
  await remove(a, channel.code, group.id);
  assert.deepEqual(pics.map(where), ['deleted', 'live', 'live'], 'the second is still shown, the third had left its message');
  await remove(b, channel.code, again.id);
  assert.equal(where(pics[1]), 'live', "deleting your copy does not take someone else's file");
  assert.equal(await s.db.prepare('SELECT 1 FROM messages WHERE id IN (?, ?, ?)').get(one.id, group.id, again.id), undefined);
});

onBothServers("a moderator's delete takes the author's file, and a protected message keeps its file", async (t, server) => {
  const s = await setup(server);
  const ann = await s.member('ann');
  const host = await s.account('host', { isAdmin: true });
  const { channel, clients: [a, h] } = await s.channelWith([ann, host], 'pictures', 'aaaa0002');
  const [first, second] = [await s.upload(ann), await s.upload(ann)];
  const gone = await s.send(a, channel.code, first);
  await s.remove(h, channel.code, gone.id);
  assert.equal(s.where(first), 'deleted');
  const kept = await s.send(a, channel.code, second);
  await s.db.prepare('UPDATE messages SET is_archived = 1 WHERE id = ?').run(kept.id);
  assert.match(await emit(a, 'delete-message', 'error-msg', { channelCode: channel.code, messageId: kept.id }), /protected/);
  assert.equal(s.where(second), 'live');
});

onBothServers("the channel's text and media switches", async (t, server) => {
  const s = await setup(server);
  const { refused, send, reply, set } = s;
  const ann = await s.member('ann');
  const host = await s.account('host', { isAdmin: true });
  const { channel, clients: [a, h] } = await s.channelWith([ann, host], 'switches', 'aaaa0003');
  const pic = await s.upload(ann);
  const root = await send(h, channel.code, 'root');
  const [noText, noMedia] = ['Text messages are disabled in this channel', 'Media uploads are disabled in this channel'];
  // What each switch leaves open, in the channel and in its threads.
  await set(channel, 'media_enabled', 0);
  assert.equal(await refused(a, channel.code, pic), noMedia);
  assert.equal(await refused(a, channel.code, 'text and\n' + pic), noMedia);
  const warned = packet(a, 'error-msg');
  a.emit('send-thread-message', { parentId: root.id, content: fileLine(pic) });
  assert.equal(await warned, noMedia);
  assert.equal((await send(h, channel.code, pic)).content, pic, 'an admin still may');
  await set(channel, 'media_enabled', 1);
  await set(channel, 'text_enabled', 0);
  assert.equal(await refused(h, channel.code, 'words'), noText);
  assert.equal(await refused(a, channel.code, 'words\n' + pic), noText);
  assert.equal((await send(a, channel.code, pic)).content, pic);
  assert.deepEqual(await reply(a, root.id, pic), { success: true });
  await set(channel, 'media_enabled', 0);
  assert.equal(await refused(h, channel.code, pic), noText);
  // Tags the server removes cannot hide a picture from the switch.
  await set(channel, 'text_enabled', 1);
  assert.equal(await refused(a, channel.code, `<style>x</style>${pic}`), noMedia);
});

onBothServers('files that follow their text do not wait out slow mode', async (t, server) => {
  const s = await setup(server);
  const { refused, send } = s;
  const [ann, ben] = [await s.member('ann'), await s.member('ben')];
  const { channel, clients: [a, b] } = await s.channelWith([ann, ben], 'slow', 'aaaa0004', { slow_mode_interval: 30 });
  const [pic, other] = [await s.upload(ann), await s.upload(ben)];
  await send(a, channel.code, 'with a picture');
  assert.equal((await send(a, channel.code, pic, { bundled: true })).content, pic);
  assert.match(await refused(a, channel.code, pic), /^Slow mode: wait \d+s/, 'on its own it waits');
  assert.match(await refused(a, channel.code, 'words', { bundled: true }), /^Slow mode: wait \d+s/, 'and words cannot claim to be a file');
  // With nothing before it, a file is the message that counts.
  await send(b, channel.code, other, { bundled: true });
  assert.match(await refused(b, channel.code, 'words'), /^Slow mode: wait \d+s/);
});

onBothServers('files in threads go with the reply, or with the message they hang from', async (t, server) => {
  const s = await setup(server);
  const { send, reply, remove, where, upload } = s;
  const [ann, ben] = [await s.member('ann'), await s.member('ben')];
  const { channel, clients: [a, b] } = await s.channelWith([ann, ben], 'threads', 'aaaa0005');
  const root = await send(a, channel.code, await upload(ann));
  const [mine, second, third] = [await upload(ann), await upload(ben), await upload(ben)];
  const heard = packet(b, 'new-thread-message');
  assert.deepEqual(await reply(a, root.id, 'see\n' + mine), { success: true });
  const { message: first } = await heard;
  assert.equal(first.content, 'see\n' + mine);
  await reply(b, root.id, second);
  await reply(b, root.id, `${third}\n${mine}`);

  // Only its author, or a moderator, deletes a reply.
  assert.equal(await emit(b, 'delete-message', 'error-msg', { channelCode: channel.code, messageId: first.id }), 'You can only delete your own messages');
  const seen = packet(b, 'message-deleted');
  await remove(a, channel.code, first.id);
  assert.deepEqual(await seen, { channelCode: channel.code, messageId: first.id });
  assert.equal(where(mine), 'live', "Ben's reply still shows it");
  await remove(a, channel.code, root.id);
  assert.equal(Number((await s.db.prepare('SELECT COUNT(*) AS n FROM messages WHERE channel_id = ?').get(channel.id)).n), 0);
  assert.deepEqual([root.content, second, third, mine].map(where), ['deleted', 'deleted', 'deleted', 'live'],
    "each author's own files go; the one Ben only pointed at was Ann's");
});

onBothServers('files in an encrypted DM', async (t, server) => {
  const s = await setup(server);
  const { db, kind, send, remove, where, upload, stored } = s;
  const [ann, ben] = [await s.member('ann'), await s.member('ben')];
  const { channel, clients: [a] } = await s.channelWith([ann, ben], 'DM', 'aaaa0006', { is_dm: 1 });
  const dm = person => upload(person, { route: '/api/upload-file', scope: 'dm' });
  const [one, two, three, bens] = [await dm(ann), await dm(ann), await dm(ann), await dm(ben)];
  const name = url => url.replace('/uploads/', '');

  // The sender names the files, because the server cannot read the message;
  // a file somebody else sent, or no file at all, is left out.
  const first = await send(a, channel.code, sealed(1), { encrypted: true, files: [one, one, bens, '/uploads/../x', 7, two] });
  assert.deepEqual(JSON.parse((await stored(first.id)).e2e_files), [name(one), name(two)]);
  const second = await send(a, channel.code, sealed(2), { encrypted: true, files: [three] });
  const third = await send(a, channel.code, sealed(3), { encrypted: true, files: [bens] });
  assert.equal((await stored(third.id)).e2e_files, null);
  const edited = await emit(a, 'edit-message', 'message-edited', { channelCode: channel.code, messageId: first.id, content: sealed(4) });
  assert.equal(edited.content, sealed(4));

  // The app names them again when it deletes, but only the author's own go.
  await remove(a, channel.code, first.id, { attachments: [one, two, bens] });
  assert.deepEqual([one, two, bens].map(where), ['deleted', 'deleted', 'live']);
  // A message deleted without naming them leaves nothing behind either:
  // SQLite notes the file for its sweep, PostgreSQL moves it at once.
  await remove(a, channel.code, second.id);
  const released = async url => (kind === 'postgres' ? where(url) === 'deleted'
    : !!await db.prepare('SELECT 1 FROM released_uploads WHERE rel_path = ?').get(name(url)));
  assert.ok(await released(three));
  // Deleting the whole conversation takes the files its messages name.
  const last = await dm(ann);
  await send(a, channel.code, sealed(5), { encrypted: true, files: [last] });
  const gone = packet(a, 'channel-deleted');
  a.emit('delete-dm', { code: channel.code, confirmed: true });
  await gone;
  assert.ok(await released(last));
});

onBothServers('a forum topic with pictures', async (t, server) => {
  const s = await setup(server);
  const ann = await s.member('ann');
  const { channel, clients: [a] } = await s.channelWith([ann], 'forum', 'aaaa0007', { is_forum: 1 });
  const pics = [await s.upload(ann), await s.upload(ann)];
  // New Post has no limit of ten.
  const content = ['Holiday', ...Array.from({ length: 12 }, (_, i) => pics[i % 2])].join('\n');
  const topic = await s.send(a, channel.code, content, { title: 'Pictures' });
  assert.equal(topic.content, content);
  assert.equal(topic.title, 'Pictures');
  await s.remove(a, channel.code, topic.id);
  assert.deepEqual(pics.map(s.where), ['deleted', 'deleted']);
});
