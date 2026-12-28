'use strict';

/**
 * A setting that waits for a Save button is only as good as that button
 * being findable. Every window (modal) keeps the buttons that finish it
 * (Save, Confirm, Done, Cancel) in its closing .modal-actions row, which the
 * stylesheet pins to the window's bottom edge, so they are on screen however
 * tall the window grows. Windows that lay themselves out with a footer of
 * their own are listed below with the rule that pins it.
 *
 *   node --test test/saveButtonsOnScreen.test.js
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const html = fs.readFileSync(path.join(ROOT, 'public/app.html'), 'utf8');
const css = fs.readdirSync(path.join(ROOT, 'public/css'))
  .filter((f) => f.endsWith('.css'))
  .map((f) => fs.readFileSync(path.join(ROOT, 'public/css', f), 'utf8'))
  .join('\n');

// Windows whose finishing buttons live in a footer of their own, and the
// selector of the rule that keeps that footer on screen.
const OWN_FOOTERS = {
  // Settings: the save bar sits below the scrolling settings body.
  'admin-save-bar': '.admin-save-bar',
  // Organize windows: a column whose list scrolls above the buttons.
  'modal-flex-body': '.modal-flex-body',
};

// Buttons that save one thing right where it is edited, rather than
// finishing the window, sit beside their field: the group editor in Edit
// Profile, and every Save inside a Settings page (.settings-body).
const INLINE = new Set(['save-groups-btn']);
const INLINE_AREA = 'settings-body';

// A small tag walker: enough of HTML to know each button's ancestors.
function buttonsWithAncestors(src) {
  const voids = new Set(['input', 'img', 'br', 'hr', 'meta', 'link', 'source', 'col', 'area', 'base', 'wbr', 'track', 'embed', 'param']);
  const stack = [];
  const found = [];
  const re = /<!--[\s\S]*?-->|<(\/?)([a-zA-Z][\w-]*)([^>]*)>/g;
  let m;
  while ((m = re.exec(src))) {
    if (!m[2]) continue;
    const [, close, tagRaw, attrs] = m;
    const tag = tagRaw.toLowerCase();
    if (close) {
      const at = stack.map((e) => e.tag).lastIndexOf(tag);
      if (at !== -1) stack.length = at;
      continue;
    }
    const cls = (/\bclass="([^"]*)"/.exec(attrs) || [])[1] || '';
    const id = (/\bid="([^"]*)"/.exec(attrs) || [])[1] || '';
    const i18n = (/\bdata-i18n="([^"]*)"/.exec(attrs) || [])[1] || '';
    const el = { tag, id, classes: cls.split(/\s+/).filter(Boolean), i18n };
    if (tag === 'button') found.push({ el, ancestors: stack.slice() });
    if (!voids.has(tag) && !/\/\s*$/.test(attrs)) stack.push(el);
  }
  return found;
}

const isFinisher = ({ id, i18n }) =>
  /(^|-)(save|confirm|done)(-|$)/.test(id) || /^modals\.common\.(save|confirm|done)$/.test(i18n);

test('the closing button row of every window is pinned to its bottom edge', () => {
  assert.match(css, /\.modal\s*>\s*\.modal-actions:nth-last-child\(1 of \.modal-actions\)\s*\{[^}]*position:\s*sticky;[^}]*bottom:\s*calc\(-1 \* var\(--modal-pad\)\);/,
    'the stylesheet pins each window\'s last .modal-actions row');
  for (const sel of Object.values(OWN_FOOTERS)) {
    assert.ok(css.includes(sel), `${sel} has a rule`);
  }
});

// The row reaches down over the window's padding, so it would cover whatever
// came after it.
test('nothing comes after the pinned row of a window', () => {
  const late = [];
  for (const at of html.matchAll(/<div class="modal(?: [^"]*)?"[^>]*>/g)) {
    let depth = 0, row = false, after = '';
    for (const m of html.slice(at.index).matchAll(/<!--[\s\S]*?-->|<(\/?)div\b([^>]*)>|<(?!\/)(\w+)[^>]*>/g)) {
      if (m[2] === undefined && !m[3]) continue;
      if (m[1]) { if (--depth === 0) break; continue; }
      if (depth === 1) {
        if (m[2] !== undefined && /class="modal-actions/.test(m[2])) { row = true; after = ''; } else if (row && !after) after = m[0];
      }
      if (m[2] !== undefined) depth++;
    }
    if (after && !/display:\s*none/.test(after)) late.push(after.slice(0, 80));
  }
  assert.deepEqual(late, []);
});

test('every Save, Confirm and Done button in a window sits in its pinned row', () => {
  const problems = [];
  for (const { el, ancestors } of buttonsWithAncestors(html)) {
    if (!isFinisher(el) || INLINE.has(el.id)) continue;
    const modalAt = ancestors.map((a) => a.classes.includes('modal')).lastIndexOf(true);
    if (modalAt === -1) continue; // not in a window
    const inside = ancestors.slice(modalAt + 1);
    if (inside.some((a) => a.classes.includes(INLINE_AREA))) continue;
    const pinnedRow = inside[0] && inside[0].classes.includes('modal-actions');
    const ownFooter = inside.some((a) => a.classes.some((c) => c in OWN_FOOTERS));
    if (!pinnedRow && !ownFooter) {
      problems.push(`${el.id || el.i18n}: inside ${inside.map((a) => a.tag + (a.id ? '#' + a.id : '') + (a.classes[0] ? '.' + a.classes[0] : '')).join(' > ') || 'the window itself'}`);
    }
  }
  assert.deepStrictEqual(problems, [], 'finishing buttons outside a pinned row');
});

// Built in script rather than in app.html, so checked by its markup there.
test('the forum post window keeps Save in the pinned row', () => {
  const js = fs.readFileSync(path.join(ROOT, 'public/js/modules/app-forum.js'), 'utf8');
  assert.match(js, /<\/div>\s*<div class="modal-actions modal-footer">[^\n]*forum-post-go/);
});
