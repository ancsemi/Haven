'use strict';
// Link previews kept on disk, so a link posted long ago shows its card at
// once instead of being fetched from the other site again after every
// restart (#6018). Only links the client marks as posted in a channel are
// stored: a link from a DM or group chat never reaches the disk, since the
// server cannot read those messages and should not learn their links.
//
// One small JSON file in the data folder. Writes are batched, and go to a
// temporary file first so a crash never leaves half a file.

const fs = require('fs');

const DAY = 24 * 60 * 60 * 1000;
const FULL_TTL = 7 * DAY;           // a preview with something in it
const EMPTY_TTL = 60 * 60 * 1000;   // nothing found: try again within the hour
const MAX_ENTRIES = 5000;
const MAX_URL = 2048;
const MAX_DATA = 8 * 1024;        // per preview, so the file stays small
const WRITE_DELAY = 15 * 1000;

function isEmptyPreview(data) {
  return !data || Object.values(data).every(v => v === null || v === undefined || v === '');
}

function createLinkPreviewStore(file, { now = () => Date.now() } = {}) {
  let entries = null; // url -> { data, ts }
  let timer = null;

  function load() {
    if (entries) return entries;
    entries = new Map();
    let raw;
    try {
      raw = fs.readFileSync(file, 'utf8');
    } catch (err) {
      if (err.code !== 'ENOENT') console.warn('[link-preview] could not read the saved previews:', err.message);
      return entries;
    }
    try {
      const list = JSON.parse(raw);
      const t = now();
      for (const e of Array.isArray(list) ? list : []) {
        if (!e || typeof e.url !== 'string' || !e.data || typeof e.ts !== 'number') continue;
        if (t - e.ts < (isEmptyPreview(e.data) ? EMPTY_TTL : FULL_TTL)) entries.set(e.url, { data: e.data, ts: e.ts });
      }
    } catch (err) {
      console.warn('[link-preview] saved previews were unreadable, starting fresh:', err.message);
    }
    return entries;
  }

  function writeNow() {
    timer = null;
    const list = [...load()].map(([url, e]) => ({ url, data: e.data, ts: e.ts }));
    const tmp = file + '.tmp';
    try {
      fs.writeFileSync(tmp, JSON.stringify(list));
      fs.renameSync(tmp, file);
    } catch (err) {
      console.warn('[link-preview] could not save previews:', err.message);
    }
  }

  function scheduleWrite() {
    if (timer) return;
    timer = setTimeout(writeNow, WRITE_DELAY);
    if (timer.unref) timer.unref();
  }

  return {
    get(url) {
      const e = load().get(url);
      if (!e) return null;
      if (now() - e.ts >= (isEmptyPreview(e.data) ? EMPTY_TTL : FULL_TTL)) {
        entries.delete(url);
        scheduleWrite();
        return null;
      }
      return e.data;
    },
    set(url, data) {
      if (typeof url !== 'string' || url.length > MAX_URL || !data || typeof data !== 'object') return;
      if (JSON.stringify(data).length > MAX_DATA) return;
      const map = load();
      map.delete(url); // re-insert so the newest sits last
      map.set(url, { data, ts: now() });
      while (map.size > MAX_ENTRIES) map.delete(map.keys().next().value);
      scheduleWrite();
    },
    flush() {
      if (timer) { clearTimeout(timer); writeNow(); }
    },
    get size() { return load().size; },
  };
}

module.exports = { createLinkPreviewStore, isEmptyPreview, FULL_TTL, EMPTY_TTL, MAX_ENTRIES };
