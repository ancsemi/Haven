'use strict';
// Link previews of channel posts are kept on disk across restarts, and DM
// links never are (#6018).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createLinkPreviewStore, FULL_TTL, EMPTY_TTL, MAX_ENTRIES } = require('../src/linkPreviewStore');

function tmpFile() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'haven-lp-'));
  return path.join(dir, 'link-previews.json');
}

test('a saved preview survives a restart', () => {
  const file = tmpFile();
  const a = createLinkPreviewStore(file);
  a.set('https://example.com/a', { title: 'A', description: null, image: null, siteName: null });
  a.flush();
  const b = createLinkPreviewStore(file);
  assert.deepStrictEqual(b.get('https://example.com/a'), { title: 'A', description: null, image: null, siteName: null });
});

test('previews expire: full ones after a week, empty ones after an hour', () => {
  let t = 1000;
  const s = createLinkPreviewStore(tmpFile(), { now: () => t });
  s.set('https://example.com/full', { title: 'Full' });
  s.set('https://example.com/empty', { title: null, image: null });
  t += EMPTY_TTL;
  assert.strictEqual(s.get('https://example.com/empty'), null);
  assert.ok(s.get('https://example.com/full'));
  t += FULL_TTL;
  assert.strictEqual(s.get('https://example.com/full'), null);
});

test('the store is capped and skips oversized previews', () => {
  const s = createLinkPreviewStore(tmpFile());
  for (let i = 0; i < MAX_ENTRIES + 10; i++) s.set(`https://example.com/${i}`, { title: String(i) });
  assert.strictEqual(s.size, MAX_ENTRIES);
  assert.strictEqual(s.get('https://example.com/0'), null);
  s.set('https://example.com/big', { title: 'x'.repeat(9000) });
  assert.strictEqual(s.get('https://example.com/big'), null);
});

test('an unreadable file starts fresh instead of failing', () => {
  const file = tmpFile();
  fs.writeFileSync(file, '{not json');
  const s = createLinkPreviewStore(file);
  assert.strictEqual(s.get('https://example.com/a'), null);
});

test('only channel links are marked for saving', () => {
  const route = fs.readFileSync(path.join(__dirname, '../src/routes/link-preview.js'), 'utf8');
  assert.match(route, /const shared = req\.query\.shared === '1';/);
  assert.match(route, /if \(shared\) savedPreviews\.set\(url, body\);/);
  const client = fs.readFileSync(path.join(__dirname, '../public/js/modules/app-link-previews.js'), 'utf8');
  assert.match(client, /return !!ch && !ch\.is_dm && !ch\.is_group;/);
  assert.match(client, /link\.closest\('\.dm-pip-panel'\)/);
});
