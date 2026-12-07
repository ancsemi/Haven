'use strict';

// The generic link preview reads a page's own title, description and image.
// Pages are served from a local fixture server, so loopback previews are
// switched on for this server only, and the admin lets every host unfurl.

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { createHarness, wait } = require('./socketServerHarness');

process.env.ALLOW_PRIVATE_PREVIEWS = 'true';
const PORT = 3761;
const h = createHarness(PORT, 'link-preview-page');

const pages = {
  '/apostrophe': ['text/html; charset=utf-8',
    '<html><head><meta property="og:title" content="Don\'t stop"><meta property="og:description" content=\'Say "hi" to everyone\'></head></html>'],
  '/entities': ['text/html; charset=utf-8',
    '<html><head><title>Tom &amp; Jerry &mdash; It&rsquo;s back &#128512;</title><meta name="description" content="Party &#128512; &hellip;"></head></html>'],
  // "価格.com" in Shift_JIS, declared only in the Content-Type header.
  '/shift-jis': ['text/html; charset=shift_jis',
    Buffer.concat([Buffer.from('<html><head><title>'), Buffer.from([0x89, 0xbf, 0x8a, 0x69]), Buffer.from('.com</title></head></html>')])],
  // Declared only in the page itself.
  '/meta-charset': ['text/html',
    Buffer.from('<html><head><meta charset="windows-1252"><meta property="og:title" content="Café menu"></head></html>', 'latin1')],
  '/gallery': ['text/html',
    '<html><head><meta property="og:title" content="Photos"><meta property="og:image" content="/one.png"><meta property="og:image" content="/two.png"><meta property="og:site_name" content="Album"></head></html>'],
  '/video': ['text/html',
    '<html><head><meta property="og:title" content="Clip"><meta property="og:video" content="https://cdn.example/clip.mp4"><meta property="og:video:type" content="video/mp4"></head></html>'],
};

let fixture;
let base;
let token;

test.before(async () => {
  fixture = http.createServer((req, res) => {
    const page = pages[req.url];
    if (!page) { res.writeHead(404); return res.end(); }
    res.writeHead(200, { 'Content-Type': page[0] });
    res.end(page[1]);
  });
  await new Promise((r) => fixture.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${fixture.address().port}`;
  await h.start();
  ({ token } = await h.register('admin'));
  const admin = await h.connect(token);
  admin.emit('update-server-setting', { key: 'automod_preview_allowlist_only', value: 'false' });
  await wait(200);
});

test.after(async () => {
  await h.stop();
  fixture.close();
});

function preview(path) {
  const url = encodeURIComponent(base + path);
  return new Promise((resolve, reject) => {
    http.get({ host: 'localhost', port: PORT, path: `/api/link-preview?url=${url}`, headers: { Authorization: `Bearer ${token}` } }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => (body += c));
      res.on('end', () => resolve(JSON.parse(body)));
    }).on('error', reject);
  });
}

test('a quote inside a meta value does not cut the text short', async () => {
  const data = await preview('/apostrophe');
  assert.equal(data.title, "Don't stop");
  assert.equal(data.description, 'Say "hi" to everyone');
});

test('entities are decoded, in the <title> too, named ones and emoji included', async () => {
  const data = await preview('/entities');
  assert.equal(data.title, 'Tom & Jerry — It’s back \u{1F600}');
  assert.equal(data.description, 'Party \u{1F600} …');
});

test('a page in another encoding is read in that encoding', async () => {
  assert.equal((await preview('/meta-charset')).title, 'Café menu');
  assert.equal((await preview('/shift-jis')).title, '価格.com');
});

test('galleries, videos and the site name still come through', async () => {
  const gallery = await preview('/gallery');
  assert.equal(gallery.siteName, 'Album');
  assert.equal(gallery.image, `${base}/one.png`);
  assert.deepEqual(gallery.images, [`${base}/one.png`, `${base}/two.png`]);

  const clip = await preview('/video');
  assert.equal(clip.video, 'https://cdn.example/clip.mp4');
  assert.equal(clip.videoType, 'video/mp4');
  assert.equal(clip.siteName, '127.0.0.1');
});
