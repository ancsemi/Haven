'use strict';

/**
 * A CSS animation that loops forever makes the browser redraw the window at
 * the monitor's refresh rate for as long as it runs. Two slow theme effects
 * measured 6% of a large graphics card on an empty page this way, and far
 * more in a busy server. Looping decoration steps about ten times a second
 * instead (steps() inside its keyframes), which the browser only redraws
 * when the value changes.
 *
 * Loops that only show for a moment (a spinner while something loads, a
 * button waiting for a key press) may stay smooth; they are listed below.
 *
 *   node --test test/loopingAnimationsStep.test.js
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const CSS_DIR = path.join(__dirname, '..', 'public', 'css');

// Shown only while something is happening, then gone.
const BRIEF = new Set([
  'syncSpin', 'wizard-spin', 'search-spin', 'restore-indeterminate', 'e2eImgPulse',
  'hotkey-pulse', 'shortcut-pulse', 'call-ring-pulse', 'voice-rec-pulse', 'donorsPulse',
  // Scrolling text has to move smoothly to be readable. It is paused while
  // Haven is in the background (style-roles-layout-polls.css).
  'pa-marquee-scroll',
]);

function readCss() {
  return fs.readdirSync(CSS_DIR).filter(f => f.endsWith('.css'))
    .map(f => ({ file: f, text: fs.readFileSync(path.join(CSS_DIR, f), 'utf8') }));
}

function keyframeBodies(sheets) {
  const out = new Map();
  for (const { text } of sheets) {
    const re = /@keyframes\s+([\w-]+)\s*\{/g;
    let m;
    while ((m = re.exec(text))) {
      let i = re.lastIndex, depth = 1;
      while (depth && i < text.length) {
        if (text[i] === '{') depth++;
        else if (text[i] === '}') depth--;
        i++;
      }
      const list = out.get(m[1]) || [];
      list.push(text.slice(re.lastIndex, i - 1));
      out.set(m[1], list);
    }
  }
  return out;
}

test('every animation that loops forever steps instead of redrawing every frame', () => {
  const sheets = readCss();
  const bodies = keyframeBodies(sheets);
  const looping = new Set();
  for (const { text } of sheets) {
    for (const m of text.matchAll(/animation\s*:([^;}]*\binfinite\b[^;}]*)/g)) {
      for (const part of m[1].split(',')) {
        if (!/\binfinite\b/.test(part)) continue;
        const name = part.trim().split(/\s+/).find(w => bodies.has(w));
        if (name) looping.add(name);
      }
    }
  }
  assert.ok(looping.size > 10, 'found the looping animations');
  const smooth = [...looping].filter(n => !BRIEF.has(n) && bodies.get(n).some(b => !/steps\(/.test(b)));
  assert.deepEqual(smooth, [], 'add steps() to these keyframes, or list them as brief if they only show for a moment');
});
