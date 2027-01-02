'use strict';

// Deleted and edited messages kept for moderators (src/messageLogStore.js):
// what a delete and an edit keep, the windows the sweep enforces, the
// preserve mark, wiping one member, and what a reader may list.

const assert = require('node:assert/strict');
const test = require('node:test');
const { SqliteDatabase: Database } = require('../src/db/sqlite');

const store = require('../src/messageLogStore');

const DAY = 86400000;

function setup() {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE users (id INTEGER PRIMARY KEY, username TEXT, display_name TEXT, avatar TEXT, avatar_shape TEXT);
    CREATE TABLE messages (id INTEGER PRIMARY KEY, channel_id INTEGER, user_id INTEGER, content TEXT);
    CREATE TABLE media_objects (rel_path TEXT PRIMARY KEY, bytes INTEGER, content_type TEXT, state TEXT, deleted_at DATETIME);
    CREATE TABLE server_settings (key TEXT PRIMARY KEY, value TEXT);
    INSERT INTO users (id, username, display_name) VALUES (3, 'bob', 'Bob'), (9, 'mod', 'The Mod');
  `);
  store.ensureTables(db);
  const set = (key, days) => db.prepare('INSERT OR REPLACE INTO server_settings VALUES (?, ?)').run(key, String(days));
  set(store.KEY, 7);
  const lobby = { id: 1, name: 'lobby' };
  const row = (id, content, extra = {}) => ({ id, user_id: 3, username: 'bob', content, created_at: '2030-01-01 10:00:00', ...extra });
  // Moves a log entry's times back, as if it happened `days` ago.
  const age = (days) => {
    const at = new Date(Date.now() - days * DAY).toISOString().replace('T', ' ').replace(/\.\d+Z$/, '');
    db.prepare('UPDATE message_log SET deleted_at = ? WHERE deleted_at IS NOT NULL').run(at);
    db.prepare('UPDATE message_log_versions SET replaced_at = ?').run(at);
  };
  return { db, set, lobby, row, age };
}

test('a delete keeps the text, files, who and how; a member deleting their own reads as theirs', () => {
  const { db, lobby, row } = setup();
  store.recordDeletes(db, lobby, [row(10, 'look [file:cat.png](/uploads/a/cat.png|1 KB)')], { id: 9, username: 'mod' }, 'moderator');
  store.recordDeletes(db, lobby, [row(11, 'mine')], { id: 3, username: 'bob' }, 'bulk');
  const { entries } = store.list(db);
  const byMsg = Object.fromEntries(entries.map(e => [e.messageId, e]));
  assert.equal(byMsg[10].deleted.how, 'moderator');
  assert.equal(byMsg[10].deleted.by.display, 'The Mod');
  assert.equal(byMsg[10].deleted.content, 'look [file:cat.png](/uploads/a/cat.png|1 KB)');
  assert.deepEqual(byMsg[10].files.map(f => [f.path, f.name]), [['a/cat.png', 'cat.png']]);
  assert.equal(byMsg[11].deleted.how, 'self');
  assert.equal(byMsg[10].author.display, 'Bob');
});

test('nothing is kept while the window is 0, and the first delete stays', () => {
  const { db, set, lobby, row } = setup();
  set(store.KEY, 0);
  store.recordDeletes(db, lobby, [row(10, 'gone')], null, 'self_destruct');
  store.recordEdit(db, lobby, row(11, 'not kept either'));
  assert.equal(store.list(db).entries.length, 0);
  set(store.KEY, 7);
  store.recordDeletes(db, lobby, [row(12, 'what they said')], { id: 9, username: 'mod' }, 'scrub');
  store.recordDeletes(db, lobby, [row(12, 'User banned.')], { id: 9, username: 'mod' }, 'moderator');
  const [entry] = store.list(db).entries;
  assert.equal(entry.deleted.content, 'what they said');
  assert.equal(entry.deleted.how, 'scrub');
});

test('every edit keeps the text it replaced', () => {
  const { db, lobby, row } = setup();
  db.prepare("INSERT INTO messages (id, channel_id, user_id, content) VALUES (20, 1, 3, 'third')").run();
  store.recordEdit(db, lobby, row(20, 'first'));
  store.recordEdit(db, lobby, row(20, 'second', { edited_at: '2030-01-01 11:00:00' }));
  const [entry] = store.list(db, { kind: 'edited' }).entries;
  assert.deepEqual(entry.versions.map(v => v.content), ['first', 'second']);
  assert.equal(entry.current, 'third');
  assert.equal(store.list(db, { kind: 'deleted' }).entries.length, 0);
});

test('the sweep drops what is past its window, keeps what is preserved, and 0 clears the rest', () => {
  const { db, set, lobby, row, age } = setup();
  store.recordDeletes(db, lobby, [row(10, 'old')], { id: 9, username: 'mod' }, 'moderator');
  store.recordDeletes(db, lobby, [row(11, 'kept')], { id: 9, username: 'mod' }, 'moderator');
  store.recordEdit(db, lobby, row(12, 'edited away'));
  const kept = store.list(db).entries.find(e => e.messageId === 11).id;
  assert.equal(store.setPreserved(db, kept, { id: 9, username: 'mod' }, true), 1);
  assert.equal(store.preservedCount(db, 3), 1);

  age(5);
  store.sweep(db);
  assert.deepEqual(store.list(db).entries.map(e => e.messageId).sort(), [10, 11, 12], 'all within the 7 day window');

  age(8);
  store.sweep(db);
  assert.deepEqual(store.list(db).entries.map(e => e.messageId), [11], 'deletes and edits past it go');

  set(store.KEY, 0);
  store.sweep(db);
  assert.deepEqual(store.list(db).entries.map(e => e.messageId), [11], 'preserved outlives logging off');

  assert.equal(store.setPreserved(db, kept, null, false), 1);
  store.sweep(db);
  assert.equal(store.list(db).entries.length, 0);
});

test('preserved files are never purged, and wiping a member takes everything of theirs', () => {
  const { db, lobby, row } = setup();
  store.recordDeletes(db, lobby, [row(10, '/uploads/a/one.png'), row(11, '/uploads/a/two.png')], { id: 9, username: 'mod' }, 'moderator');
  store.recordDeletes(db, lobby, [row(12, 'not bob', { user_id: 9, username: 'mod' })], { id: 9, username: 'mod' }, 'moderator');
  const one = store.list(db).entries.find(e => e.messageId === 10).id;
  store.setPreserved(db, one, { id: 9, username: 'mod' }, true);
  assert.deepEqual(db.prepare(store.PRESERVED_FILES_SQL).all().map(r => r.rel_path), ['a/one.png']);

  const { removed, released } = store.wipeMember(db, 3);
  assert.equal(removed, 2);
  assert.deepEqual(released.sort(), ['a/one.png', 'a/two.png']);
  assert.deepEqual(store.unlisted(db, released).sort(), ['a/one.png', 'a/two.png']);
  assert.deepEqual(store.list(db).entries.map(e => e.messageId), [12]);
});

test('one entry can be deleted, preserved or not, and a file another entry lists stays listed', () => {
  const { db, lobby, row } = setup();
  store.recordDeletes(db, lobby, [row(10, '/uploads/a/one.png /uploads/a/both.png'), row(11, '/uploads/a/both.png')], { id: 9, username: 'mod' }, 'moderator');
  const one = store.list(db).entries.find(e => e.messageId === 10).id;
  store.setPreserved(db, one, { id: 9, username: 'mod' }, true);

  const gone = store.removeEntry(db, one);
  assert.equal(gone.row.message_id, 10);
  assert.deepEqual(gone.released.sort(), ['a/both.png', 'a/one.png']);
  assert.deepEqual(store.unlisted(db, gone.released), ['a/one.png']);
  assert.deepEqual(store.list(db).entries.map(e => e.messageId), [11]);
  assert.equal(store.removeEntry(db, one), null);
});

test('a reader sees only the channels given, filters by member or message, and pages go back in time', () => {
  const { db, row } = setup();
  for (let i = 0; i < 5; i++) store.recordDeletes(db, { id: 1, name: 'lobby' }, [row(30 + i, `m${i}`)], { id: 9, username: 'mod' }, 'moderator');
  store.recordDeletes(db, { id: 2, name: 'staff' }, [row(40, 'staff only')], { id: 3, username: 'bob' }, 'moderator');
  assert.deepEqual(store.list(db, { channelIds: [2] }).entries.map(e => e.messageId), [40]);
  assert.equal(store.list(db, { channelIds: [] }).entries.length, 0);
  assert.equal(store.list(db, { userId: 9 }).entries.length, 5, 'the mod deleted five');
  assert.deepEqual(store.list(db, { messageIds: [31, 40, 999] }).entries.map(e => e.messageId).sort(), [31, 40]);
  const first = store.list(db, { limit: 4 });
  assert.equal(first.hasMore, true);
  const rest = store.list(db, { limit: 4, before: first.entries.at(-1).cursor });
  assert.equal(first.entries.length + rest.entries.length, 6);
  assert.equal(new Set([...first.entries, ...rest.entries].map(e => e.id)).size, 6);
});
