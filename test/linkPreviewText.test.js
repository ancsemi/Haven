'use strict';

// The text of a link preview card (src/linkPreviewText.js): quotes inside a
// meta value, entities, and pages that are not UTF-8.

const assert = require('node:assert/strict');
const test = require('node:test');

const { decodeHtmlEntities, decodePage, metaValues, pageTitle } = require('../src/linkPreviewText');

test('a quote inside a meta value does not cut the text short', () => {
  const html = `<meta property="og:title" content="Don't stop"><meta content='Say "hi" to everyone' name="description">`;
  assert.deepEqual(metaValues(html, 'og:title'), ["Don't stop"]);
  assert.deepEqual(metaValues(html, 'description'), ['Say "hi" to everyone']);
});

test('every value comes back in page order, whichever attribute is first', () => {
  const html = '<meta property="og:image" content="/one.png">\n<meta content="/two.png" property="og:image"><meta property="og:image"\n content="/three.png">';
  assert.deepEqual(metaValues(html, 'og:image'), ['/one.png', '/two.png', '/three.png']);
  assert.deepEqual(metaValues(html, 'og:video'), []);
  assert.deepEqual(metaValues('<meta property="og:imagex" content="/no.png">', 'og:image'), []);
});

test('entities are decoded once, named ones and emoji included, in the title too', () => {
  assert.equal(pageTitle('<title>Tom &amp; Jerry &mdash; It&rsquo;s back &#128512;</title>'), 'Tom & Jerry \u2014 It\u2019s back \u{1F600}');
  assert.equal(decodeHtmlEntities('Party &#x1F600; &hellip;'), 'Party \u{1F600} \u2026');
  assert.equal(decodeHtmlEntities('&amp;lt; &eacute; &unknownthing; &#0; &#xD800;'), '&lt; \u00e9 &unknownthing; \ufffd \ufffd');
  assert.equal(decodeHtmlEntities('https://a.example/i.png?a=1&amp;b=2'), 'https://a.example/i.png?a=1&b=2');
  assert.equal(pageTitle('<p>no title</p>'), null);
});

test('a page is read in the encoding it declares', () => {
  const sjis = Buffer.concat([Buffer.from('<title>'), Buffer.from([0x89, 0xbf, 0x8a, 0x69]), Buffer.from('.com</title>')]);
  assert.equal(pageTitle(decodePage(sjis, 'text/html; charset=shift_jis')), '\u4fa1\u683c.com');
  const latin = Buffer.from('<html><head><meta charset="windows-1252"><title>Caf\u00e9 menu</title>', 'latin1');
  assert.equal(pageTitle(decodePage(latin, 'text/html')), 'Caf\u00e9 menu');
  assert.equal(pageTitle(decodePage(Buffer.from('<title>Caf\u00e9</title>'), 'text/html')), 'Caf\u00e9');
  assert.equal(pageTitle(decodePage(Buffer.from('<title>plain</title>'), 'text/html; charset=not-a-charset')), 'plain');
});
