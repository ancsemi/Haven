// Resizable windows give their extra room to the lists inside them.
//
// Many lists in Haven's windows have a fixed height cap (max-height with a
// scrollbar), so making a window bigger, or maximizing it, used to leave
// the list the same size with empty space below. This works for every
// window at once instead of per window: when a window changes size, any
// scrolling list in it that is cut off by its cap takes the free space.
// Lists are found from the stylesheets themselves (any rule that sets
// max-height), so a list added later is covered without touching this file.
//
// RESIZABLE_WINDOWS must name every element that can be resized. A test
// (test/windowFill.test.js) fails when a stylesheet makes something
// resizable that is not listed here.

export const RESIZABLE_WINDOWS = [
  '.modal',
  '.pins-pip-panel',
  '.dm-pip-panel',
  '.thread-panel.pip',
  '.mod-float',
  '.role-assign-center-box',
  '.music-pip-overlay',
  '.sb-pip-overlay',
];
const WINDOWS = RESIZABLE_WINDOWS.join(', ');
// Text boxes keep their own size; dropdowns float over the window.
const SKIP = 'textarea, input, select, [contenteditable="true"], [contenteditable=""]';

export default {

_setupWindowFill() {
  if (this._windowFill || typeof ResizeObserver !== 'function') return;
  const observed = new WeakSet();
  const pending = new Set();
  let frame = 0;
  const run = () => {
    frame = 0;
    const wins = [...pending];
    pending.clear();
    for (const win of wins) this._fillWindow(win);
  };
  const queue = (win) => {
    pending.add(win);
    if (!frame) frame = requestAnimationFrame(run);
  };
  // Size changes come from the resize grip, the maximize button, the page
  // being resized, or a window's own drag code; the observer hears them all.
  const resized = new ResizeObserver(entries => { for (const e of entries) queue(e.target); });
  // A window is watched from the first time it is touched, which costs
  // nothing for windows that are never used.
  const watch = (target) => {
    const win = target instanceof Element ? target.closest(WINDOWS) : null;
    if (!win || observed.has(win)) return;
    observed.add(win);
    resized.observe(win);
  };
  document.addEventListener('pointerdown', (e) => watch(e.target), true);
  this._windowFill = { queue, watch };
},

// Every rule that caps an element's height, as one selector. Read again
// when stylesheets are added (a theme or plugin).
_windowFillSelector() {
  const sheets = document.styleSheets;
  if (this._fillSel && this._fillSel.count === sheets.length) return this._fillSel.text;
  const found = new Set(['[style*="max-height"]']);
  const walk = (rules) => {
    for (const rule of rules) {
      if (rule.styleSheet) { walk(this._readRules(rule.styleSheet)); continue; }
      if (rule.cssRules && !rule.selectorText) { walk(rule.cssRules); continue; }
      const cap = rule.style && rule.style.maxHeight;
      if (rule.selectorText && cap && cap !== 'none') {
        for (const part of rule.selectorText.split(',')) found.add(part.trim());
      }
    }
  };
  for (const sheet of sheets) walk(this._readRules(sheet));
  const valid = [...found].filter(sel => {
    try { document.querySelector(sel); return true; } catch { return false; } // pseudo-elements and the like match no element
  });
  this._fillSel = { count: sheets.length, text: valid.join(', ') };
  return this._fillSel.text;
},

_readRules(sheet) {
  try {
    return sheet.cssRules || [];
  } catch {
    return []; // a stylesheet from another site cannot be read, and holds none of Haven's windows
  }
},

// The scrolling lists in a window that a height cap is cutting off.
_windowFillAreas(win) {
  const sel = this._windowFillSelector();
  if (!sel) return [];
  const areas = [...win.querySelectorAll(sel)].filter(el => {
    if (el.matches(SKIP) || !el.getClientRects().length) return false;
    const cs = getComputedStyle(el);
    return (cs.overflowY === 'auto' || cs.overflowY === 'scroll') && cs.position !== 'absolute' && cs.position !== 'fixed';
  });
  // A list inside another list grows with it.
  return areas.filter(el => !areas.some(other => other !== el && other.contains(el)));
},

_fillWindow(win) {
  if (!win.isConnected) return;
  // Back to the stylesheet's caps first, so the free space is measured from
  // the window's natural layout (it may have got smaller).
  for (const el of win.querySelectorAll('[data-window-fill]')) {
    el.style.maxHeight = el.dataset.windowFill === '-' ? '' : el.dataset.windowFill;
    el.removeAttribute('data-window-fill');
  }
  if (!win.getClientRects().length) return;
  // A drag resizes every frame; the lists found stay good for a second.
  const now = performance.now();
  if (!win._fillAreas || now - win._fillAreas.at > 1000) win._fillAreas = { at: now, list: this._windowFillAreas(win) };
  const areas = win._fillAreas.list.filter(el => el.isConnected && el.getClientRects().length);
  if (!areas.length) return;

  const cs = getComputedStyle(win);
  const box = win.getBoundingClientRect();
  const top = box.top + win.clientTop;
  const innerBottom = top + win.clientHeight - parseFloat(cs.paddingBottom || 0);
  let contentBottom = top + parseFloat(cs.paddingTop || 0);
  for (const child of win.children) {
    const ccs = getComputedStyle(child);
    if (ccs.display === 'none' || ccs.position === 'absolute' || ccs.position === 'fixed') continue;
    contentBottom = Math.max(contentBottom, child.getBoundingClientRect().bottom + parseFloat(ccs.marginBottom || 0));
  }
  let free = Math.floor(innerBottom - (contentBottom + win.scrollTop)) - 1;
  if (free < 4) return;

  // Share the room among the lists that are cut off, none past what it holds.
  const cut = areas.filter(el => el.scrollHeight > el.clientHeight + 1)
    .map(el => {
      // max-height counts the box the element's box-sizing says it does.
      const ecs = getComputedStyle(el);
      const now = ecs.boxSizing === 'border-box' ? el.getBoundingClientRect().height
        : el.clientHeight - parseFloat(ecs.paddingTop || 0) - parseFloat(ecs.paddingBottom || 0);
      return { el, now, wants: el.scrollHeight - el.clientHeight, add: 0 };
    });
  let open = cut;
  while (open.length && free >= open.length) {
    const share = Math.floor(free / open.length);
    for (const g of open) {
      const add = Math.min(share, g.wants - g.add);
      g.add += add;
      free -= add;
    }
    open = open.filter(g => g.add < g.wants);
  }
  for (const g of cut) {
    if (g.add < 1) continue;
    g.el.dataset.windowFill = g.el.style.maxHeight || '-';
    g.el.style.maxHeight = `${Math.floor(g.now + g.add)}px`;
  }
},

};
