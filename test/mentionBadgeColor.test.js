'use strict';

// Unread counts come in two colors: the unread one for new messages, the
// mention one for a mention, a reply or a DM, which also carries an @ so the
// two can be told apart without relying on color.
//
//   node --test test/mentionBadgeColor.test.js

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const read = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');

class El {
  constructor(tag, dataset = {}) { this.tag = tag; this.dataset = dataset; this.children = []; this.className = ''; this.style = {}; this.textContent = ''; this.title = ''; this.parent = null; }
  // Enough of a selector to cover the sidebar's own: one class, optionally
  // with one :not() class after it.
  hit(sel) {
    const m = /^(?::scope > )?\.([\w-]+)(?::not\(\.([\w-]+)\))?$/.exec(sel);
    if (!m) return false;
    const classes = this.className.split(' ');
    return classes.includes(m[1]) && !(m[2] && classes.includes(m[2]));
  }
  get classList() {
    const names = () => new Set(this.className.split(' ').filter(Boolean));
    const write = (set) => { this.className = [...set].join(' '); };
    return {
      add: (...add) => { const set = names(); add.forEach(c => set.add(c)); write(set); },
      toggle: (c, on) => { const set = names(); if (on) set.add(c); else set.delete(c); write(set); },
      contains: (c) => names().has(c),
    };
  }
  querySelector(sel) { return this.children.find(c => c.hit(sel)) || null; }
  appendChild(c) { c.parent = this; this.children.push(c); return c; }
  remove() { this.parent && (this.parent.children = this.parent.children.filter(c => c !== this)); }
}

function load(counts, channels, collapsedCategory = null) {
  const store = {};
  if (collapsedCategory) store[`haven_cat_collapsed_${collapsedCategory}`] = 'true';
  const lists = { cats: [], items: [] };
  const context = vm.createContext({
    module: { exports: {} }, console, t: (k) => k, JSON, Set, Object, Array, Number, Math, String,
    localStorage: { getItem: (k) => (k in store ? store[k] : null), setItem: (k, v) => { store[k] = v; } },
    document: {
      visibilityState: 'visible',
      createElement: (tag) => new El(tag),
      getElementById: () => null,
      querySelector: (sel) => { const m = /data-code="([^"]+)"/.exec(sel); return m ? lists.items.find(e => e.dataset.code === m[1]) || null : null; },
      querySelectorAll: (sel) => (sel.includes('category-label') ? lists.cats : []),
    },
    window: {},
  });
  const app = { unreadCounts: counts, channels, user: { id: 1 }, currentChannel: 'gen' };
  for (const file of ['app-server-mute.js', 'app-channel-unread.js', 'app-mentions.js']) {
    vm.runInContext(read(`public/js/modules/${file}`).replace(/^export default/m, 'module.exports ='), context);
    Object.assign(app, context.module.exports);
  }
  app._mentionsPersist = () => {};
  app._updateDmSectionBadge = () => {};
  app._updateTabTitle = () => {};
  app._updateDesktopBadge = () => {};
  return { app, lists };
}

const chan = (id, code, extra = {}) => ({ id, code, name: code, category: 'Community', ...extra });
const row = (lists, code) => { const el = new El('div', { code }); lists.items.push(el); return el; };
const badge = (el) => el.querySelector('.channel-badge');

test('a channel with nothing but new messages keeps the unread color', () => {
  const { app, lists } = load({ gen: 4 }, [chan(1, 'gen')]);
  const el = row(lists, 'gen');
  app._updateBadge('gen');
  assert.equal(badge(el).className, 'channel-badge');
  assert.equal(badge(el).textContent, '4');
});

test('a channel holding an unseen mention takes the mention color and an @', () => {
  const { app, lists } = load({ gen: 4 }, [chan(1, 'gen')]);
  const el = row(lists, 'gen');
  app._unseenMentions = [{ c: 'gen', id: 9 }];
  app._updateBadge('gen');
  assert.ok(badge(el).className.includes('mention-badge'), badge(el).className);
  assert.equal(badge(el).textContent, '@4');
});

test('a DM is for you by definition: the mention color, no @', () => {
  const { app, lists } = load({ dm01: 2 }, [chan(1, 'dm01', { is_dm: 1 })]);
  const el = row(lists, 'dm01');
  app._updateBadge('dm01');
  assert.ok(badge(el).className.includes('mention-badge'), badge(el).className);
  assert.equal(badge(el).textContent, '2');
});

test('reading the channel puts its badge back to the unread color', () => {
  const { app, lists } = load({ gen: 4 }, [chan(1, 'gen')]);
  const el = row(lists, 'gen');
  app._unseenMentions = [{ c: 'gen', id: 9 }];
  app._updateBadge('gen');
  assert.ok(badge(el).className.includes('mention-badge'));
  app._mentionsSeenInChannel('gen', 9);
  app._updateBadge('gen');
  assert.ok(!badge(el).className.includes('mention-badge'), badge(el).className);
});

test('a collapsed category carries the mention color of what is folded into it', () => {
  const { app, lists } = load({ gen: 1, help: 2 }, [chan(1, 'gen'), chan(2, 'help')], 'Community');
  lists.cats.push(new El('div', { category: 'Community' }));
  app._updateNestedIndicators();
  let bubble = lists.cats[0].querySelector('.channel-badge-bubble');
  assert.equal(bubble.textContent, 3);
  assert.ok(!bubble.className.includes('mention-badge'), bubble.className);

  app._unseenMentions = [{ c: 'help', id: 9 }];
  app._updateNestedIndicators();
  bubble = lists.cats[0].querySelector('.channel-badge-bubble');
  assert.ok(bubble.className.includes('mention-badge'), bubble.className);
});
