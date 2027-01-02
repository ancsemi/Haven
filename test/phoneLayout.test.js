'use strict';
// On a phone held upright the message buttons squeezed the text box down to a
// few characters, and Servers, Join and Create squeezed the channel list down
// to a sliver that nothing could scroll. These tests read the stylesheets and
// work out which declarations win for one selector at a given screen size. They
// do not see rules written with a different selector, and measure nothing.
const assert = require('node:assert/strict');
const test = require('node:test');
const { readCoreCss } = require('./coreCss');

const PHONES = [[320, 568], [375, 640], [390, 844], [480, 800]];
const css = readCoreCss().replace(/\/\*[\s\S]*?\*\//g, '');

// Size queries only. Anything else (hover, pointer, motion) counts as no match.
function mediaMatches(query, width, height) {
  return query.split(',').some((part) => part.trim().split(/\s+and\s+/).every((cond) => {
    const m = cond.trim().match(/^\((min|max)-(width|height):\s*(\d+)px\)$/);
    if (!m) return false;
    const size = m[2] === 'width' ? width : height;
    return m[1] === 'min' ? size >= Number(m[3]) : size <= Number(m[3]);
  }));
}

// The declarations that apply to exactly this selector at this screen size.
// One selector has one specificity, so the last one in the file wins.
function styleAt(selector, [width, height]) {
  const open = [];
  const style = {};
  let found = 0;
  for (const m of css.matchAll(/([^{};]*)\{|([^{};]+)(?=[;}])|\}/g)) {
    if (m[0] === '}') { open.pop(); continue; }
    if (m[1] !== undefined) { open.push(m[1].trim().replace(/\s+/g, ' ')); continue; }
    const rule = open.at(-1) || '';
    if (!rule.split(',').some((s) => s.trim() === selector)) continue;
    if (!open.slice(0, -1).every((at) => at.startsWith('@media ') && mediaMatches(at.slice(7), width, height))) continue;
    const colon = m[2].indexOf(':');
    if (colon === -1) continue;
    style[m[2].slice(0, colon).trim()] = m[2].slice(colon + 1).trim();
    found++;
  }
  assert.ok(found, `no rule found for ${selector}`);
  return style;
}

test('on a phone the message buttons have a row of their own under the text box', () => {
  for (const size of PHONES) {
    const at = `at ${size.join('x')}`;
    const buttons = styleAt('.input-actions-box', size);
    assert.equal(styleAt('.message-input-area', size)['flex-wrap'], 'wrap', `the message area can use a second row ${at}`);
    assert.match(buttons.flex || '', / 100%$/, `the buttons take a full row instead of squeezing the text box ${at}`);
    assert.ok(Number(buttons.order) > Number(styleAt('.message-input-area .btn-send', size).order), `the buttons come after the text box and Send ${at}`);
    assert.equal(styleAt('.message-input-area.media-only .input-actions-box', size).order, '0', `with no text box, Send stays beside the buttons ${at}`);
  }
  assert.equal(styleAt('.input-actions-box', [1280, 800]).flex, undefined, 'wider screens keep the buttons beside the text box');
});

test('on a phone the GIF and formatting windows open above the message area, however tall it is', () => {
  for (const size of PHONES) assert.equal(styleAt('.gif-picker', size).bottom, '100%', `at ${size.join('x')}`);
});

test('on a phone the emoji window and the jump button clear the taller message area', () => {
  for (const size of PHONES) {
    const at = `at ${size.join('x')}`;
    assert.equal(styleAt('.emoji-picker', size).bottom, '5.75rem', `emoji and stickers ${at}`);
    assert.equal(styleAt('.jump-to-bottom', size).bottom, 'calc(120px + 2.25rem)', `jump to the newest message ${at}`);
  }
  assert.equal(styleAt('.jump-to-bottom', [1280, 800]).bottom, '120px', 'wider screens keep the button where it was');
});

test('with the iOS keyboard open those windows give back the height of the button row', () => {
  for (const size of PHONES) {
    const at = `at ${size.join('x')}`;
    for (const picker of ['.emoji-picker', '.gif-picker']) {
      assert.equal(styleAt(`.ios-keyboard-open ${picker}`, size)['max-height'], 'calc(40vh - 2.25rem)', `${picker} stays below the top of the screen ${at}`);
    }
    assert.equal(styleAt('.ios-keyboard-open .gif-picker:not(.gif-picker-floating)', size).bottom, 'min(100%, 5.25rem)', `long text does not push the GIF window off the top ${at}`);
  }
});

test('on phones, small tablets and short windows the side panel scrolls as one', () => {
  for (const size of [...PHONES, [768, 1024], [844, 390], [1280, 540]]) {
    const at = `at ${size.join('x')}`;
    const panel = styleAt('.sidebar-mod-container', size);
    assert.equal(panel.overflow, 'auto', `the side panel scrolls ${at}`);
    assert.equal(panel.display, 'block', `its sections keep their full height ${at}`);
    for (const mode of ['separate', 'combined']) {
      assert.equal(styleAt(`[data-channel-scroll="${mode}"] .sidebar-split`, size).display, 'block', `channels and DMs grow to their content, ${mode} scrolling, ${at}`);
    }
  }
});

test('on a desktop the side panel stays put and the Channel Scrolling setting decides', () => {
  const size = [1280, 800];
  assert.equal(styleAt('.sidebar-mod-container', size).display, 'flex');
  assert.equal(styleAt('.sidebar-mod-container', size).overflow, undefined);
  assert.equal(styleAt('[data-channel-scroll="separate"] .sidebar-split', size).display, 'flex');
  assert.equal(styleAt('[data-channel-scroll="combined"] .sidebar-split', size).overflow, 'auto');
});
