'use strict';

// A bot in a DM or group chat (GUIDE.md, "Encryption for bots"): the server
// takes nothing from it, or from a person writing to it, that is not end to
// end encrypted. Its embeds and components go inside the encrypted text, and
// clicks, forms and answers go sealed for the one person or bot they are for.
// The server checks only the shape of what is encrypted, so fake envelopes
// stand in for real ones here.
//
//   node --test test/botDmEncryption.test.js

const assert = require('node:assert/strict');
const test = require('node:test');
const { createHarness, wait } = require('./socketServerHarness');
const checks = require('../public/js/bot-parts.js')();

const h = createHarness(3670, 'bot-dm-encryption');
test.before(() => h.start());
test.after(() => h.stop());

const pair = (tag) => JSON.stringify({ v: 2, iv: 'AAAAAAAAAAAAAAAA', ct: Buffer.from(tag).toString('base64') });
const group = (tag) => JSON.stringify({ v: 3, e: 1, prev: null, iv: 'AAAAAAAAAAAAAAAA', ct: Buffer.from(tag).toString('base64'), sig: 'c2ln' });
const half = (s) => s.padEnd(43, 'A');
const jwk = (x) => ({ kty: 'EC', crv: 'P-256', x: half(x), y: half(`y${x}`) });
const row = { type: 1, components: [{ type: 2, label: 'Go', custom_id: 'go' }] };
const refused = (sock) => h.next(sock, 'error-msg');
let adminToken;

test('a sealed message gives the app its parts, checked as a channel\'s', () => {
  const sealed = checks.unseal(JSON.stringify({ haven: 'bot-message', content: 'Menu', embeds: [{ title: 'Hi' }], components: [row] }));
  assert.equal(sealed.content, 'Menu');
  assert.deepEqual(sealed.embeds, [{ title: 'Hi' }]);
  assert.equal(sealed.components[0].components[0].custom_id, 'go');
  assert.equal(checks.unseal('just text'), null);
  assert.equal(checks.unseal('{"other":1}'), null);
  assert.match(checks.unseal(JSON.stringify({ haven: 'bot-message', content: 'x', embeds: 'nope' })).error, /embeds must be an array/);
});

test('a file that was not encrypted is told apart from one that was', () => {
  const { looksEncryptedFile } = require('../src/messageLimits');
  for (const n of [28, 300, 5000, 65536]) assert.equal(looksEncryptedFile(require('crypto').randomBytes(n)), true, `random ${n}`);
  assert.equal(looksEncryptedFile(Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), require('crypto').randomBytes(4000)])), false, 'a PNG');
  assert.equal(looksEncryptedFile(Buffer.from('plain text, nothing hidden here at all\n'.repeat(50))), false, 'text');
  assert.equal(looksEncryptedFile(Buffer.alloc(4000)), false, 'zeros');
  assert.equal(looksEncryptedFile(Buffer.from('short')), false, 'too short to hold a key tag');
});

test('a bot\'s DMs, and DMs to it, are encrypted, parts and clicks and forms too', async () => {
  const admin = await h.register('admin');
  adminToken = admin.token;
  const bob = await h.register('bob');
  const A = await h.connect(admin.token);
  const B = await h.connect(bob.token);
  await wait(300);
  const made = await h.ask(A, 'create-bot', { name: 'helper' });
  const botId = made.bot.id;
  const R = await h.connect(made.token);
  await h.next(R, 'session-info');

  const opened = h.next(B, 'dm-opened');
  B.emit('start-dm', { targetUserId: botId });
  const code = (await opened).code;
  await wait(200);

  // Plain text, a group's envelope, or parts beside the ciphertext are refused,
  // each with what to change.
  let why = refused(R);
  R.emit('send-message', { code, content: 'hello' });
  assert.match(await why, /A bot's DMs must be end to end encrypted/);
  why = refused(R);
  R.emit('send-message', { code, content: group('hello') });
  assert.match(await why, /A bot's DMs must be end to end encrypted/);
  why = refused(R);
  R.emit('send-message', { code, content: pair('Menu'), components: [row] });
  assert.match(await why, /embeds and components go inside the encrypted message/);

  // Sealed, it goes through, marked as the bot's.
  const got = h.next(B, 'new-message', (d) => d.channelCode === code);
  R.emit('send-message', { code, content: pair('Menu') });
  const msg = (await got).message;
  assert.equal(msg.content, pair('Menu'));
  assert.equal(msg.bot, true);
  assert.equal(msg.components, undefined);

  // A person's plain text to a bot is refused too; encrypted, the bot gets it.
  why = refused(B);
  B.emit('send-message', { code, content: 'hi bot' });
  assert.match(await why, /Messages to a bot must be end to end encrypted/);
  const heard = h.next(R, 'new-message', (d) => d.channelCode === code && d.message.user_id === bob.id);
  B.emit('send-message', { code, content: pair('hi bot') });
  assert.ok(await heard);

  // Edits: plain refused, encrypted marked as the bot's, and the parts are
  // changed only by editing the whole message.
  why = refused(R);
  R.emit('edit-message', { channelCode: code, messageId: msg.id, content: 'plain' });
  assert.match(await why, /A bot's DMs must be end to end encrypted/);
  const edited = h.next(B, 'message-edited', (d) => d.messageId === msg.id);
  R.emit('edit-message', { channelCode: code, messageId: msg.id, content: pair('Menu 2') });
  assert.equal((await edited).bot, true);
  assert.match((await h.ask(R, 'edit-bot-parts', { messageId: msg.id, components: [row] })).error, /change them with edit-message/);

  // Clicks: the server cannot check them, so they come sealed for the bot,
  // and only from someone in the DM.
  assert.match((await h.ask(B, 'bot-interaction', { messageId: msg.id, customId: 'go' })).error, /must be encrypted for the bot/);
  assert.ok((await h.ask(A, 'bot-interaction', { messageId: msg.id, sealed: pair('click') })).error, 'not the admin');
  const click = h.next(R, 'bot-interaction');
  assert.deepEqual(await h.ask(B, 'bot-interaction', { messageId: msg.id, sealed: pair('click') }), { ok: true });
  const interaction = (await click).interaction;
  assert.equal(interaction.sealed, pair('click'));
  assert.equal(interaction.custom_id, undefined);
  assert.equal(interaction.user.id, bob.id);

  // A form for that click goes sealed for bob, and his answers sealed back.
  const modal = { interactionId: interaction.id, custom_id: 'f', title: 'Name', components: [{ type: 1, components: [{ type: 4, custom_id: 'n', label: 'Name' }] }] };
  assert.match((await h.ask(R, 'open-bot-modal', modal)).error, /form must be encrypted for the person who clicked/);
  const form = h.next(B, 'bot-modal');
  assert.deepEqual(await h.ask(R, 'open-bot-modal', { interactionId: interaction.id, sealed: pair('form') }), { success: true });
  const shown = await form;
  assert.equal(shown.sealed, pair('form'));
  assert.equal(shown.botId, botId);
  assert.equal(shown.components, undefined);
  assert.equal((await h.ask(B, 'submit-bot-modal', { formId: shown.formId, fields: [{ custom_id: 'n', value: 'Bob' }] })).error, 'Invalid request');
  const answers = h.next(R, 'bot-interaction', (d) => d.interaction.type === 'modal_submit');
  assert.deepEqual(await h.ask(B, 'submit-bot-modal', { formId: shown.formId, sealed: pair('answers') }), { ok: true });
  assert.equal((await answers).interaction.sealed, pair('answers'));

  // Files: one for a DM is refused at upload unless encrypted, and a DM
  // message may name only files the bot uploaded that way.
  const upload = async (bytes, scope) => {
    const form = new FormData();
    if (scope) form.append('scope', scope);
    // A .enc name alone marks an upload as a DM's, so a channel upload gets another.
    form.append('file', new Blob([bytes]), scope ? 'f.enc' : 'f.png');
    const r = await fetch('http://localhost:3670/api/upload-file', { method: 'POST', headers: { Authorization: `Bearer ${made.token}` }, body: form });
    return r.json();
  };
  const png = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), require('crypto').randomBytes(2000)]);
  assert.match((await upload(png, 'dm')).error, /must be encrypted before it is uploaded/);
  const sealedFile = await upload(require('crypto').randomBytes(2000), 'dm');
  assert.ok(sealedFile.url, JSON.stringify(sealedFile));
  const plainFile = await upload(png);
  assert.ok(plainFile.url, 'a channel upload is not checked');
  why = refused(R);
  R.emit('send-message', { code, content: pair(`e2e-img:image/png:${plainFile.url}`), encrypted: true, files: [plainFile.url] });
  assert.match(await why, /must be one it uploaded encrypted/);
  const withFile = h.next(B, 'new-message', (d) => d.channelCode === code && d.message.content === pair('picture'));
  R.emit('send-message', { code, content: pair('picture'), encrypted: true, files: [sealedFile.url] });
  assert.ok(await withFile);

  // An ephemeral message is encrypted for its one person, and its clicks are sealed too.
  why = refused(R);
  R.emit('send-message', { code, content: 'Just you', ephemeral: true, recipientId: bob.id });
  assert.match(await why, /ephemeral message in a DM or group chat must be encrypted/);
  const eph = h.next(B, 'new-message', (d) => d.channelCode === code && d.message.ephemeral);
  R.emit('send-message', { code, content: pair('Just you'), ephemeral: true, recipientId: bob.id });
  const ephId = (await eph).message.id;
  assert.ok(ephId < 0);
  assert.deepEqual(await h.ask(B, 'bot-interaction', { messageId: ephId, sealed: pair('click') }), { ok: true });
});

test('in a group chat a bot sends with the group\'s key, and ephemerals as a DM', async () => {
  const carol = await h.register('carol');
  const dave = await h.register('dave');
  const admin = await h.connect(adminToken);
  const C = await h.connect(carol.token);
  const D = await h.connect(dave.token);
  const made = await h.ask(admin, 'create-bot', { name: 'grouper' });
  const R = await h.connect(made.token);
  await h.next(R, 'session-info');
  for (const [sock, tag] of [[C, 'c'], [D, 'd'], [R, 'r']]) {
    sock.emit('publish-public-key', { jwk: jwk(tag) });
    sock.emit('publish-signing-key', { jwk: jwk(`s${tag}`) });
  }
  await wait(500);

  const opened = h.next(C, 'group-dm-opened');
  C.emit('start-group-dm', { userIds: [made.bot.id, dave.id], name: 'With a bot' });
  const code = (await opened).code;
  const joined = h.next(R, 'group-dm-opened');
  R.emit('accept-group-dm', { code });
  assert.ok(await joined);

  let why = refused(R);
  R.emit('send-message', { code, content: pair('hello') });
  assert.match(await why, /group chat must be encrypted with the group's key/);
  const got = h.next(C, 'new-message', (d) => d.channelCode === code);
  R.emit('send-message', { code, content: group('hello') });
  assert.ok(await got);

  why = refused(R);
  R.emit('send-message', { code, content: group('Just you'), ephemeral: true, recipientId: carol.id });
  assert.match(await why, /ephemeral message in a DM or group chat must be encrypted/);
  const eph = h.next(C, 'new-message', (d) => d.channelCode === code && d.message.ephemeral);
  R.emit('send-message', { code, content: pair('Just you'), ephemeral: true, recipientId: carol.id });
  const ephMsg = (await eph).message;
  // Its edits stay encrypted for that one person as well.
  const edited = h.next(C, 'message-edited', (d) => d.messageId === ephMsg.id);
  R.emit('edit-message', { channelCode: code, messageId: ephMsg.id, content: pair('Still you') });
  assert.equal((await edited).content, pair('Still you'));
});
