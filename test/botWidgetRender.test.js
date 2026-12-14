'use strict';

// A button, dropdown or radio placed in an embed's text is drawn as the same
// control a row holds, a radio is a row of tabs with one of them picked, and
// an open dropdown is kept on the screen rather than running off the bottom.
//
//   node --test test/botWidgetRender.test.js

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const parts = require('../src/botComponents');

// The module is an object of methods merged onto the app (public/js/app.js),
// so it is taken as one here, with the few app methods it leans on stubbed.
const src = fs.readFileSync(path.join(__dirname, '..', 'public/js/modules/app-bot-components.js'), 'utf8');
const sandbox = { t: (key) => key, window: {}, document: { documentElement: {} } };
vm.runInNewContext(src.replace('export default {', 'globalThis.methods = {'), sandbox);
let hidden = false;
const app = Object.assign({
  _escapeHtml: (s) => String(s ?? '').replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`),
  _emojiGlyphHtml: (name) => `<i>${name}</i>`,
  _botAvatarSrcAttr: (url) => `src="${url}"`,
  _formatContent: (str) => String(str).replace(/`([^`]+)`/g, '<code>$1</code>'),
  _isImageHidden: () => hidden,
}, sandbox.methods);

const widget = (w, text = '{{w}}') => parts.clean({ embeds: [{ description: text, widgets: [w] }] }).embeds[0].widgets[0];
const radio = (extra = {}) => widget({
  type: 'radio', custom_id: 'w',
  options: [{ label: 'Channels', value: 'c', default: true }, { label: 'DMs', value: 'd', emoji: { name: '👥' } }],
  ...extra,
});

test('a button or dropdown in the text is drawn as the one a row holds', () => {
  const button = app._botWidgetHtml(widget({ type: 2, style: 3, label: 'Go', custom_id: 'w' }));
  assert.match(button, /<button type="button" class="bot-btn bot-btn-s3" data-custom-id="w"/);
  const link = app._botWidgetHtml(widget({ type: 2, style: 5, label: 'Open', url: 'https://x.test/', custom_id: 'w' }));
  assert.match(link, /<a class="bot-btn bot-btn-s5" href="https:\/\/x.test\/"/);
  const select = app._botWidgetHtml(widget({ type: 3, custom_id: 'w', options: [{ label: 'Red', value: 'r' }] }));
  assert.match(select, /<details class="bot-select" data-custom-id="w"/);
  // The ones that only show are untouched by any of this.
  assert.match(app._botWidgetHtml(widget({ type: 'progress', custom_id: 'w', value: 5, max: 10 })), /class="bot-progress"/);
});

test('a radio is a row of tabs with the picked one marked', () => {
  const html = app._botRadioHtml(radio());
  assert.match(html, /<span class="bot-radio" role="radiogroup" data-custom-id="w">/);
  assert.equal((html.match(/class="bot-radio-opt"/g) || []).length, 2);
  assert.match(html, /aria-checked="true" data-value="c"/);
  assert.match(html, /aria-checked="false" data-value="d"/);
  assert.match(html, /<i>👥<\/i>/);
  assert.equal(html.includes('disabled'), false);
  assert.match(app._botRadioHtml(radio({ disabled: true })), /class="bot-radio disabled"[\s\S]*data-value="c" disabled/);
  // Nothing a bot writes reaches the page as markup.
  const nasty = app._botRadioHtml(radio({ options: [{ label: '<img src=x>', value: 'a"b' }, { label: 'B', value: 'b' }] }));
  assert.equal(nasty.includes('<img'), false);
  assert.equal(nasty.includes('data-value="a"b"'), false);
});

test('a picture is drawn on the line with the text, at the size the bot asked for', () => {
  const fish = widget({ type: 'image', custom_id: 'w', url: 'https://emoji.test/fish.gif', size: 2, label: 'Fishing' });
  assert.equal(app._botWidgetHtml(fish),
    '<img class="bot-picture" src="https://emoji.test/fish.gif" style="--bot-pic:2em" alt="Fishing" title="Fishing" loading="lazy">');
  assert.match(app._botWidgetHtml(widget({ type: 'image', custom_id: 'w', url: 'https://emoji.test/f.png' })), /--bot-pic:1.4em/);
  // In a DM a bot's own pictures are encrypted uploads, opened where they sit.
  const inDm = widget({ type: 'image', custom_id: 'w', url: '/uploads/fish.gif', label: 'Fishing' });
  assert.match(app._botWidgetHtml(inDm, true), /class="bot-picture e2e-img-pending" data-e2e-src="\/uploads\/fish.gif"/);
  // One the reader hides leaves its label behind, not a click-to-show tag
  // several times its size.
  hidden = true;
  assert.equal(app._botWidgetHtml(fish), 'Fishing');
  hidden = false;
});

test('a table draws its cells like the text around them, and a divider is a rule', () => {
  const made = parts.clean({ embeds: [{ description: '{{t}}', widgets: [
    { type: 'table', custom_id: 't', head: ['Command', 'What it does'], align: ['left', 'right'],
      rows: [['`?sell`', 'sell from your {{pic}} Backpack']] },
    { type: 'image', custom_id: 'pic', url: '/uploads/bag.png', size: 1 },
  ] }] }).embeds[0];
  const widgets = new Map(made.widgets.map((w) => [w.custom_id, w]));
  const html = app._botWidgetHtml(widgets.get('t'), false, widgets);
  assert.match(html, /^<table class="bot-table"><thead><tr><th>Command<\/th><th style="text-align:right">What it does<\/th>/);
  assert.match(html, /<tbody><tr><td>.*<\/td><td style="text-align:right">sell from your <img class="bot-picture"/, 'a cell can hold a widget');
  assert.equal(app._botWidgetHtml({ type: 'divider', custom_id: 'd' }), '<hr class="bot-divider">');
  // A cell cannot draw the table it is in.
  const loop = { type: 'table', custom_id: 't', rows: [['{{t}}']] };
  assert.equal(app._botWidgetHtml(loop, false, new Map([['t', loop]])), '<table class="bot-table"><tbody><tr><td>{{t}}</td></tr></tbody></table>');
});

test('an open dropdown stays on the screen', () => {
  const place = (box, scrollHeight, scrollWidth = 320) => {
    const classes = new Set();
    const menu = { scrollHeight, scrollWidth, style: {} };
    const sel = {
      classList: { toggle: (c, on) => (on ? classes.add(c) : classes.delete(c)) },
      querySelector: (q) => (q === '.bot-select-summary' ? { getBoundingClientRect: () => box } : menu),
    };
    app._placeBotSelect(sel);
    return { up: classes.has('drop-up'), ...menu.style };
  };
  sandbox.window.innerHeight = 600;
  sandbox.document.documentElement.clientWidth = 1200;
  // Near the bottom, where the menu was cut off before: it turns upward.
  assert.deepEqual(place({ top: 530, bottom: 560, left: 100 }, 300), { up: true, maxHeight: '280px', maxWidth: '' });
  // With room below it stays below, and takes no more than the room it has.
  assert.deepEqual(place({ top: 70, bottom: 100, left: 100 }, 300), { up: false, maxHeight: '280px', maxWidth: '' });
  assert.equal(place({ top: 70, bottom: 100, left: 100 }, 120).up, false, 'a short menu fits below');
  sandbox.window.innerHeight = 300;
  // Hard against the right edge, it is narrowed instead of running off it.
  assert.deepEqual(place({ top: 120, bottom: 150, left: 1100 }, 300), { up: false, maxHeight: '138px', maxWidth: '160px' });
  assert.equal(place({ top: 120, bottom: 150, left: 800 }, 300, 500).maxWidth, '388px');
  assert.equal(place({ top: 120, bottom: 150, left: 800 }, 300, 300).maxWidth, '', 'one that fits keeps the width its place gives it');
});
