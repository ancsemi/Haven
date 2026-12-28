'use strict';

// Embeds, buttons and dropdowns on bot messages (src/botComponents.js):
// what a bot may send, and the whole round trip. A bot posts a message with
// an embed, buttons and a dropdown; a member clicks; the bot's callback hears
// a signed interaction; the bot edits the message to grey the button out.
//
//   node --test test/botComponents.test.js

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const http = require('node:http');
const path = require('node:path');
const test = require('node:test');
const Database = require('better-sqlite3');
const parts = require('../src/botComponents');
const { createHarness, wait } = require('./socketServerHarness');
const joinChannel = require('./joinChannel');

const button = (custom_id, extra = {}) => ({ type: 2, style: 1, label: custom_id, custom_id, ...extra });
const row = (...components) => ({ type: 1, components });
const select = (extra = {}) => ({ type: 3, custom_id: 'pick', options: [{ label: 'Red', value: 'r' }, { label: 'Blue', value: 'b' }, { label: 'Green', value: 'g' }], ...extra });

test('a Discord-shaped payload is kept as sent', () => {
  const body = {
    embeds: [{
      title: 'Build #12', description: '**passed**', url: 'https://ci.example.com/12', color: 0x57F287,
      timestamp: '2026-11-20T10:00:00Z', author: { name: 'CI', icon_url: 'https://ci.example.com/a.png' },
      footer: { text: 'main' }, thumbnail: { url: 'https://ci.example.com/t.png' }, image: { url: '/uploads/shot.png' },
      fields: [{ name: 'Tests', value: '412', inline: true }, { name: 'Time', value: '3m' }],
    }],
    components: [
      row(button('rerun'), { type: 2, style: 5, label: 'Open', url: 'https://ci.example.com/12' }, button('stop', { style: 4, emoji: { name: '🛑' } })),
      row(select({ placeholder: 'Colour', min_values: 1, max_values: 2 })),
    ],
  };
  const out = parts.clean(body);
  assert.equal(out.error, undefined);
  assert.equal(out.embeds[0].title, 'Build #12');
  assert.equal(out.embeds[0].timestamp, '2026-11-20T10:00:00.000Z');
  assert.deepEqual(out.embeds[0].image, { url: '/uploads/shot.png' });
  assert.deepEqual(out.embeds[0].fields[0], { name: 'Tests', value: '412', inline: true });
  assert.equal(out.components[0].components[1].url, 'https://ci.example.com/12');
  assert.equal(out.components[0].components[1].custom_id, undefined, 'a link button has no custom_id');
  assert.deepEqual(out.components[0].components[2].emoji, { name: '🛑' });
  assert.equal(out.components[1].components[0].max_values, 2);
  assert.deepEqual(parts.clean({}), { embeds: null, components: null }, 'left out is not the same as empty');
  const gradient = parts.clean({ embeds: [{ title: 'x', color: 0xFF0000, color2: 0x0000FF }] }).embeds[0];
  assert.deepEqual([gradient.color, gradient.color2], [0xFF0000, 0x0000FF]);
});

test('what Discord refuses is refused, with a reason', () => {
  const bad = (body, re) => assert.match(parts.clean(body).error || '', re);
  bad({ embeds: {} }, /embeds must be an array/);
  bad({ embeds: Array(11).fill({ title: 'x' }) }, /up to 10/);
  bad({ embeds: [{ title: 'x'.repeat(257) }] }, /title is longer than 256/);
  bad({ embeds: [{ color: 0x1000000, title: 'x' }] }, /color/);
  bad({ embeds: [{ color: 5 }] }, /is empty/);
  bad({ embeds: [{ color: 5, color2: 6 }] }, /is empty/);
  bad({ embeds: [{ title: 'x', color2: 6 }] }, /needs a color to start from/);
  bad({ embeds: [{ title: 'x', color: 5, color2: '#fff' }] }, /color2 must be a whole number/);
  bad({ embeds: [{ title: 'x', url: 'javascript:alert(1)' }] }, /http or https/);
  bad({ embeds: [{ title: 'x', image: { url: 'http://plain.example.com/a.png' } }] }, /https link or a \/uploads\//);
  bad({ embeds: [{ fields: [{ name: 'only a name' }] }] }, /needs a name and a value/);
  bad({ embeds: [{ description: 'x'.repeat(4000) }, { description: 'x'.repeat(2500) }] }, /more than 6000/);
  bad({ components: Array(6).fill(row(button('a'))) }, /up to 5 action rows/);
  bad({ components: [button('loose')] }, /must be an action row/);
  bad({ components: [row(...'abcdef'.split('').map(c => button(c)))] }, /more than 5 buttons/);
  bad({ components: [row(button('a'), button('a'))] }, /used twice/);
  bad({ components: [row(select(), button('a'))] }, /cannot hold anything else/);
  bad({ components: [row({ type: 2, style: 5, label: 'x' })] }, /needs a url/);
  bad({ components: [row({ type: 2, style: 1, custom_id: 'x' })] }, /label or an emoji/);
  bad({ components: [row({ type: 2, style: 6, custom_id: 'x', label: 'x' })] }, /style must be 1 to 5/);
  bad({ components: [row(select({ options: [] }))] }, /at least one option/);
  bad({ components: [row(select({ max_values: 4 }))] }, /max_values/);
  bad({ components: [row({ type: 8, custom_id: 'ch' })] }, /unsupported type/);
});

test('a pick must come from the list, as many as it allows', () => {
  const s = parts.clean({ components: [row(select({ min_values: 1, max_values: 2 }))] }).components[0].components[0];
  assert.deepEqual(parts.checkValues(s, ['r', 'b']), { values: ['r', 'b'] });
  assert.ok(parts.checkValues(s, ['x']).error);
  assert.ok(parts.checkValues(s, []).error);
  assert.ok(parts.checkValues(s, ['r', 'b', 'g']).error);
  assert.ok(parts.checkValues(s, 'r').error);
  assert.deepEqual(parts.checkValues({ type: 2 }, ['ignored']), { values: [] });
});

test('widgets sit in the text and are checked', () => {
  const out = parts.clean({ embeds: [{ title: 'Draw in {{draw}}', description: 'Volume {{vol}} Sound {{snd}}', fields: [{ name: 'Energy', value: '{{en}}' }], widgets: [
    { type: 'slider', custom_id: 'vol', min: 0, max: 100, step: 5, value: 40 },
    { type: 'toggle', custom_id: 'snd', checked: true },
    { type: 'countdown', custom_id: 'draw', ends_at: '2026-12-01T12:00:00Z' },
    { type: 'progress', custom_id: 'en', value: 7, max: 10, color: 1, color2: 2 },
  ] }] });
  assert.equal(out.error, undefined);
  assert.equal(out.embeds[0].widgets[2].ends_at, '2026-12-01T12:00:00.000Z');
  const slider = parts.findControl(out.embeds, 'vol');
  assert.deepEqual(parts.checkValues(slider, 45), { value: 45 });
  for (const v of [43, 105, '45', null]) assert.ok(parts.checkValues(slider, v).error, String(v));
  const toggle = parts.findControl(out.embeds, 'snd');
  assert.equal(toggle.checked, true);
  assert.deepEqual(parts.checkValues(toggle, false), { value: false });
  for (const v of ['true', 1, undefined]) assert.ok(parts.checkValues(toggle, v).error, String(v));
  assert.equal(parts.findControl(out.embeds, 'en'), null, 'a progress bar is not set by anyone');
  const bad = (w, re, d = 'x {{a}}') => assert.match(parts.clean({ embeds: [{ description: d, widgets: [w] }] }).error || '', re);
  bad({ type: 'slider', custom_id: 'a', min: 5, max: 5 }, /max must be more than min/);
  bad({ type: 'slider', custom_id: 'a', step: 2, value: 3 }, /on a step/);
  bad({ type: 'countdown', custom_id: 'a', ends_at: 'soon' }, /ISO 8601/);
  bad({ type: 'progress', custom_id: 'a', value: 11, max: 10 }, /from 0 to max/);
  bad({ type: 'progress', custom_id: 'b' }, /not placed/);
  bad({ type: 'switch', custom_id: 'a' }, /type must be/);
  bad({ type: 'progress', custom_id: 'a b' }, /letters, numbers/, 'x {{a b}}');
});

const radio = (extra = {}) => ({ type: 'radio', custom_id: 'tab', options: [{ label: 'Channels', value: 'c', default: true }, { label: 'DMs', value: 'd' }], ...extra });

test('a button, dropdown or radio can sit in the text too, and a radio in a row', () => {
  const out = parts.clean({ embeds: [{ description: 'Press {{go}}, {{pick}} a colour, on {{tab}}', widgets: [
    { type: 2, style: 3, label: 'Go', custom_id: 'go' }, select(), radio(),
  ] }] });
  assert.equal(out.error, undefined);
  const [go, pick, tab] = out.embeds[0].widgets;
  assert.deepEqual([go.type, go.style], [2, 3], 'a button in the text is kept as a button');
  assert.deepEqual(parts.checkValues(parts.findControl(out.embeds, 'go')), { values: [] });
  assert.equal(pick.type, 3);
  assert.deepEqual(parts.checkValues(parts.findControl(out.embeds, 'pick'), ['r']), { values: ['r'] });
  // A radio answers like a dropdown that takes exactly one value.
  assert.deepEqual([tab.type, tab.min_values, tab.max_values], ['radio', 1, 1]);
  assert.deepEqual(parts.checkValues(tab, ['d']), { values: ['d'] });
  for (const v of [['c', 'd'], [], ['x'], 'c']) assert.ok(parts.checkValues(tab, v).error, JSON.stringify(v));

  // A link button has no custom_id in a row, but in the text it needs one to
  // say where it goes.
  const link = parts.clean({ embeds: [{ description: '{{o}}', widgets: [{ type: 2, style: 5, label: 'Open', url: 'https://x.test/', custom_id: 'o' }] }] });
  assert.equal(link.embeds[0].widgets[0].custom_id, 'o');

  const inRow = parts.clean({ components: [row(radio())] });
  assert.equal(inRow.error, undefined);
  assert.equal(parts.findComponent(inRow.components, 'tab').options.length, 2);
  assert.equal(inRow.components[0].components[0].options[0].description, undefined, 'a tab has no second line');

  const bad = (body, re) => assert.match(parts.clean(body).error || '', re);
  bad({ components: [row(radio({ options: [{ label: 'A', value: 'a' }] }))] }, /at least two options/);
  bad({ components: [row(radio(), button('x'))] }, /holds a radio/);
  bad({ components: [row({ type: 9, custom_id: 'x' })] }, /2 \(button\), 3 \(dropdown\) or "radio"/);
  bad({ embeds: [{ description: '{{tab}}', widgets: [radio({ options: [{ label: 'A', value: 'a', default: true }, { label: 'B', value: 'b', default: true }] })] }] }, /only one option/);
  bad({ embeds: [{ description: '{{go}}', widgets: [{ type: 2, custom_id: 'go' }] }] }, /needs a label or an emoji/);
  bad({ embeds: [{ description: 'no token', widgets: [{ type: 2, label: 'Go', custom_id: 'go' }] }] }, /not placed/);
  // One set of ids for the message: the widget takes "go", so the button cannot.
  bad({ embeds: [{ description: '{{go}}', widgets: [{ type: 2, label: 'Go', custom_id: 'go' }] }], components: [row(button('go'))] }, /used twice/);
});

test('a picture sits in the text at emoji size, and its address is checked like any other', () => {
  const pic = (extra = {}) => parts.clean({ embeds: [{ description: 'Caught a {{fish}}', widgets: [
    { type: 'image', custom_id: 'fish', url: 'https://emoji.example.com/fish.gif', ...extra },
  ] }] });
  assert.deepEqual(pic({ label: 'Fishing' }).embeds[0].widgets[0], {
    type: 'image', custom_id: 'fish', url: 'https://emoji.example.com/fish.gif', size: 1.4, label: 'Fishing',
  }, 'the default is exactly what a custom emoji measures');
  for (const size of [1, 1.75, 3]) assert.equal(pic({ size }).embeds[0].widgets[0].size, size);
  for (const size of [0.9, 3.1, 0, -2]) assert.match(pic({ size }).error || '', /size must be from 1 to 3 em/, String(size));
  assert.match(pic({ size: '2' }).error || '', /must be a number of em/);
  assert.match(pic({ url: 'http://emoji.example.com/fish.gif' }).error || '', /https link or a \/uploads\//);
  assert.equal(pic({ url: '/uploads/fish.gif' }).embeds[0].widgets[0].url, '/uploads/fish.gif');
  assert.match(parts.clean({ embeds: [{ description: '{{f}}', widgets: [{ type: 'image', custom_id: 'f' }] }] }).error || '', /url is required/);
  assert.match(parts.clean({ embeds: [{ description: 'no token', widgets: [{ type: 'image', custom_id: 'f', url: '/uploads/a.png' }] }] }).error || '', /not placed/);
  // It only shows, so a click can never name it.
  assert.equal(parts.findControl(pic().embeds, 'fish'), null);
});

test('a table and a divider take a line of their own, and cells are text like any other', () => {
  const made = parts.clean({ embeds: [{ description: 'Commands\n{{rule}}\n{{cmds}}', widgets: [
    { type: 'divider', custom_id: 'rule' },
    { type: 'table', custom_id: 'cmds', head: ['', 'Command', 'What it does'], align: ['center', 'left', 'left'],
      rows: [['{{icon}}', '?sell', 'sell from your Backpack'], ['', '?value']] },
    { type: 'image', custom_id: 'icon', url: '/uploads/coin.png' },
  ] }] });
  assert.equal(made.error, undefined);
  const [rule, table] = made.embeds[0].widgets;
  assert.deepEqual(rule, { type: 'divider', custom_id: 'rule' });
  assert.deepEqual(table.rows[1], ['', '?value', ''], 'a short row is filled out');
  assert.deepEqual(table.align, ['center', 'left', 'left']);
  // A widget can be placed in a cell, and a cell is read by AutoMod.
  assert.equal(parts.findControl(made.embeds, 'cmds'), null, 'neither is clicked');
  for (const word of ['?sell', 'sell from your Backpack', 'Command']) {
    assert.ok(parts.plainText({ embeds: made.embeds }).includes(word), word);
  }

  const bad = (w, re, d = '{{w}}') => assert.match(parts.clean({ embeds: [{ description: d, widgets: [w] }] }).error || '', re);
  bad({ type: 'table', custom_id: 'w', rows: [] }, /needs at least one row/);
  bad({ type: 'table', custom_id: 'w', rows: 'x' }, /needs at least one row/);
  bad({ type: 'table', custom_id: 'w', rows: [['a', 'b', 'c', 'd', 'e']] }, /more than 4 cells/);
  bad({ type: 'table', custom_id: 'w', rows: Array(26).fill(['a']) }, /more than 25 rows/);
  bad({ type: 'table', custom_id: 'w', rows: [['a']], align: ['middle'] }, /"left", "center" or "right"/);
  bad({ type: 'table', custom_id: 'w', rows: [['a']], head: 'x' }, /must be an array of cells/);
  // Cells count toward what an embed may hold, or a table would be a way
  // round the 6000 characters.
  bad({ type: 'table', custom_id: 'w', rows: Array(7).fill(['x'.repeat(1000)]) }, /more than 6000 characters/);
});

const box = (custom_id, extra = {}) => ({ type: 4, custom_id, label: custom_id, ...extra });

const form = (...boxes) => ({ custom_id: 'f', title: 'Form', components: boxes.map(b => row(b)) });

test('a form keeps Discord\'s shape, its boxes held to the message limit', () => {
  const m = parts.cleanModal(form(box('name', { max_length: 4000 }), box('idea', { style: 2, min_length: 10, required: false, value: 'one\ntwo' })), 2000);
  assert.equal(m.error, undefined);
  assert.equal(m.components[0].components[0].max_length, 2000, 'lowered to the server limit');
  assert.equal(m.components[0].components[0].required, true);
  assert.equal(m.components[1].components[0].value, 'one\ntwo');
  const bad = (raw, re) => assert.match(parts.cleanModal(raw, 2000).error || '', re);
  bad({ ...form(box('a')), title: '' }, /title is required/);
  bad({ ...form(box('a')), title: 'x'.repeat(46) }, /longer than 45/);
  bad(form(), /1 to 5 action rows/);
  bad(form(...'abcdef'.split('').map(c => box(c))), /1 to 5 action rows/);
  bad(form(box('a'), box('a')), /used twice/);
  bad(form(button('b')), /text input \(type 4\)/);
  bad({ ...form(), components: [row(box('a'), box('b'))] }, /one text input/);
  bad(form(box('a', { style: 3 })), /style must be 1/);
  bad(form(box('a', { label: '' })), /label is required/);
  bad(form(box('a', { min_length: 5, max_length: 4 })), /max_length/);
  bad(form(box('a', { value: 'one\ntwo' })), /one line/);
  bad(form(box('a', { value: 'x\u202Ey' })), /invisible/);
});

test('what someone types is checked against the form', () => {
  const m = parts.cleanModal(form(box('name', { max_length: 40 }), box('idea', { style: 2, min_length: 5, required: false })), 2000);
  const send = (name, idea) => parts.checkModalSubmit(m, [{ custom_id: 'name', value: name }, { custom_id: 'idea', value: idea }]);
  // Any language, with the joiners Persian needs, and whole emoji.
  for (const ok of ['Alice', 'Zoë', 'Привет', '你好', 'می\u200Cخواهم', 'Tiếng Việt', '👨\u200D👩\u200D👧 🏴\u{E0067}\u{E0062}\u{E0073}\u{E0063}\u{E0074}\u{E007F} 1\uFE0F⃣']) {
    assert.deepEqual(send(ok, ''), { fields: [{ custom_id: 'name', value: ok }, { custom_id: 'idea', value: '' }] }, ok);
  }
  assert.equal(send('a', 'one\r\ntwo\tthree').fields[1].value, 'one\ntwo\tthree');
  // Nothing that hides or reorders text.
  for (const sneaky of ['invoice\u202Efdp.exe', 'a\u200Bb', 'x\u2066y', 'tag\u{E0041}', 'blank\u3164', 'nul\u0000', 'x\u{F8FF}', 'Ź̂̃̄̅']) {
    assert.ok(send(sneaky, '').error, JSON.stringify(sneaky));
  }
  assert.match(send('a\nb', '').error, /one line/);
  assert.match(send('', '').error, /required/);
  assert.match(send('a', 'abc').error, /at least 5/);
  assert.match(send('x'.repeat(41), '').error, /up to 40/);
  // Only the form's own boxes, once each.
  assert.equal(parts.checkModalSubmit(m, [{ custom_id: 'name', value: 'a' }, { custom_id: 'other', value: 'x' }]).error, 'Invalid request');
  assert.equal(parts.checkModalSubmit(m, [{ custom_id: 'name', value: 'a' }, { custom_id: 'name', value: 'b' }]).error, 'Invalid request');
  assert.equal(parts.checkModalSubmit(m, 'a').error, 'Invalid request');
});

const h = createHarness(3647, 'bot-components');
let hook;
let hookReply = 'ok';
const heard = [];
test.before(async () => {
  hook = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => { heard.push({ headers: req.headers, body }); res.end(hookReply); });
  });
  await new Promise((r) => hook.listen(0, '127.0.0.1', r));
  process.env.HAVEN_ALLOW_PRIVATE_CALLBACKS = 'true';
  await h.start();
});
test.after(async () => {
  await h.stop();
  await new Promise((r) => hook.close(r));
});

test('a click reaches the bot, signed, and the bot can change the message', async () => {
  const admin = await h.register('admin');
  const bob = await h.register('bob');
  const A = await h.connect(admin.token);
  const B = await h.connect(bob.token);
  await wait(300);
  const list = h.next(A, 'channels-list', (c) => Array.isArray(c) && c.some((x) => x.name === 'bots'));
  A.emit('create-channel', { name: 'bots' });
  const code = (await list).find((c) => c.name === 'bots').code;
  joinChannel(A, B, code);
  await wait(300);
  B.emit('enter-channel', { code });
  await wait(200);

  const token = crypto.randomBytes(32).toString('hex');
  const secret = 'shh';
  const db = new Database(path.join(h.dataDir, 'haven.db'), { fileMustExist: true });
  try {
    const chId = db.prepare('SELECT id FROM channels WHERE code = ?').get(code).id;
    db.prepare('INSERT INTO webhooks (channel_id, name, token, created_by, callback_url, callback_secret) VALUES (?, ?, ?, ?, ?, ?)')
      .run(chId, 'Poll Bot', token, admin.id, `http://127.0.0.1:${hook.address().port}/hook`, secret);
  } finally { db.close(); }
  const api = (p, method, body) => fetch(`http://localhost:3647/api/webhooks/${token}${p}`, {
    method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });

  // An embed alone is a whole message: no text needed.
  const arrives = h.next(B, 'new-message', (d) => d.channelCode === code && d.message.is_webhook);
  const posted = await api('', 'POST', {
    embeds: [{ title: 'Lunch?', color: 0x5865F2 }],
    components: [row(button('yes', { style: 3 }), button('no', { style: 4 })), row(select()), row(radio())],
  });
  assert.equal(posted.status, 200);
  const { message_id: mid } = await posted.json();
  const live = await arrives;
  assert.equal(live.message.content, '');
  assert.equal(live.message.embeds[0].title, 'Lunch?');
  assert.equal(live.message.components.length, 3);

  // History carries them too.
  const hist = h.next(B, 'message-history', (d) => d && d.channelCode === code);
  B.emit('get-messages', { code });
  const loaded = (await hist).messages.find((m) => m.id === mid);
  assert.equal(loaded.embeds[0].color, 0x5865F2);
  assert.equal(loaded.components[0].components[0].custom_id, 'yes');

  // A click goes to the bot, signed with its secret.
  assert.deepEqual(await h.ask(B, 'bot-interaction', { messageId: mid, customId: 'yes' }), { ok: true });
  const click = heard.at(-1);
  assert.equal(click.headers['x-haven-event'], 'interaction');
  assert.equal(click.headers['x-haven-signature'], 'sha256=' + crypto.createHmac('sha256', secret).update(click.body).digest('hex'));
  const payload = JSON.parse(click.body);
  assert.equal(payload.channelId, code);
  assert.equal(payload.interaction.custom_id, 'yes');
  assert.equal(payload.interaction.message_id, mid);
  assert.equal(payload.interaction.component_type, 2);
  assert.equal(payload.interaction.user.id, bob.id);

  assert.deepEqual(await h.ask(B, 'bot-interaction', { messageId: mid, customId: 'pick', values: ['b'] }), { ok: true });
  assert.deepEqual(JSON.parse(heard.at(-1).body).interaction.values, ['b']);

  // A radio reaches the bot as its one value, so a bot that reads a dropdown
  // reads it with no new code.
  assert.deepEqual(await h.ask(B, 'bot-interaction', { messageId: mid, customId: 'tab', values: ['d'] }), { ok: true });
  const tab = JSON.parse(heard.at(-1).body).interaction;
  assert.deepEqual([tab.component_type, tab.values], ['radio', ['d']]);

  // Nothing the message does not offer gets through.
  const count = heard.length;
  assert.ok((await h.ask(B, 'bot-interaction', { messageId: mid, customId: 'nope' })).error);
  assert.ok((await h.ask(B, 'bot-interaction', { messageId: mid, customId: 'pick', values: ['purple'] })).error);
  assert.equal(heard.length, count, 'the bot was not bothered');

  // The bot answers a pick with a form. Only Bob gets it, and what he types
  // goes back to the bot once.
  hookReply = JSON.stringify({ type: 9, data: { custom_id: 'lunch-form', title: 'Where to?', components: [row(box('place', { max_length: 4000 }))] } });
  const opened = h.next(B, 'bot-modal');
  assert.deepEqual(await h.ask(B, 'bot-interaction', { messageId: mid, customId: 'pick', values: ['r'] }), { ok: true });
  hookReply = 'ok';
  const shown = await opened;
  assert.equal(shown.title, 'Where to?');
  assert.equal(shown.components[0].components[0].max_length, 2000);
  const fill = (sock, value) => h.ask(sock, 'submit-bot-modal', { formId: shown.formId, fields: [{ custom_id: 'place', value }] });
  assert.ok((await fill(A, 'x')).error, 'only the person who clicked');
  assert.match((await fill(B, 'caf\u202Eé')).error, /invisible/);
  assert.deepEqual(await fill(B, 'Café Zoë'), { ok: true });
  const submitted = JSON.parse(heard.at(-1).body).interaction;
  assert.equal(submitted.type, 'modal_submit');
  assert.equal(submitted.custom_id, 'lunch-form');
  assert.equal(submitted.message_id, mid);
  assert.deepEqual(submitted.fields, [{ custom_id: 'place', value: 'Café Zoë' }]);
  assert.equal(submitted.user.id, bob.id);
  assert.ok((await fill(B, 'again')).error, 'a form is sent once');

  // A form the bot got wrong is refused, with the reason.
  hookReply = JSON.stringify({ type: 9, data: { custom_id: 'x', title: '', components: [row(box('a'))] } });
  assert.match((await h.ask(B, 'bot-interaction', { messageId: mid, customId: 'pick', values: ['r'] })).error, /title is required/);
  hookReply = 'ok';

  // The bot greys the button out; text stays as it was.
  const swapped = h.next(B, 'message-bot-parts', (d) => d.messageId === mid);
  const edited = await api(`/messages/${mid}`, 'PATCH', { components: [row(button('yes', { disabled: true }))] });
  assert.equal(edited.status, 200);
  const update = await swapped;
  assert.equal(update.components[0].components[0].disabled, true);
  assert.equal(update.embeds[0].title, 'Lunch?', 'embeds left out stay');
  assert.ok((await h.ask(B, 'bot-interaction', { messageId: mid, customId: 'yes' })).error, 'a greyed-out button does nothing');

  // A bad payload is refused with the reason.
  const refused = await api('', 'POST', { components: [row(button('a'), button('a'))] });
  assert.equal(refused.status, 400);
  assert.match((await refused.json()).error, /used twice/);

  // An ephemeral message's buttons work for the one person it was sent to,
  // and nobody else sees it or its changes. It goes to Carol, whose clicks
  // are not already near the limit like Bob's.
  const carol = await h.register('carol');
  const C = await h.connect(carol.token);
  joinChannel(A, C, code);
  await wait(300);
  const seen = [];
  const spy = (d) => seen.push(d);
  const events = ['new-message', 'message-bot-parts', 'message-edited'];
  for (const s of [A, B]) for (const ev of events) s.on(ev, spy);
  const privately = h.next(C, 'new-message', (d) => d.channelCode === code && d.message.ephemeral);
  const eph = await api('', 'POST', { content: 'Only you', ephemeral: true, recipient_id: carol.id, components: [row(button('mine'))] });
  assert.equal(eph.status, 200);
  const { message_id: eid } = await eph.json();
  assert.ok(eid < 0, 'never stored, so its id is negative');
  assert.equal((await privately).message.components[0].components[0].custom_id, 'mine');
  assert.equal((await h.ask(A, 'bot-interaction', { messageId: eid, customId: 'mine' })).error, 'Message not found', 'only the person it was sent to');
  assert.deepEqual(await h.ask(C, 'bot-interaction', { messageId: eid, customId: 'mine' }), { ok: true });
  assert.equal(JSON.parse(heard.at(-1).body).interaction.message_id, eid);
  const greyed = h.next(C, 'message-bot-parts', (d) => d.messageId === eid);
  assert.equal((await api(`/messages/${eid}`, 'PATCH', { components: [row(button('mine', { disabled: true }))] })).status, 200);
  assert.equal((await greyed).components[0].components[0].disabled, true);
  assert.ok((await h.ask(C, 'bot-interaction', { messageId: eid, customId: 'mine' })).error, 'a greyed-out button does nothing');
  const retold = h.next(C, 'message-edited', (d) => d.messageId === eid);
  assert.equal((await api(`/messages/${eid}`, 'PATCH', { content: 'Changed' })).status, 200);
  assert.equal((await retold).content, 'Changed');
  for (const s of [A, B]) for (const ev of events) s.off(ev, spy);
  assert.ok(!seen.some((d) => d.message?.id === eid || d.messageId === eid));
});
