'use strict';

// Blocked names, the admin's screen (rules in src/blockedNames.js), for both backends.
//
//   get-blocked-names                 -> { words, matches } or { error }
//   set-blocked-names { words }       -> { words, matches } or { error }
//
// matches lists the members whose name already has a blocked word in it, so
// the admin can rename or remove them: the list only stops new names.

const { KEY, parseBlockedNames, blockedWordIn, readBlockedNames } = require('../blockedNames');
const { deliverSteps } = require('../db/transactionSteps');

const MATCH_LIMIT = 200;

module.exports = function register(socket, ctx, on = socket.on.bind(socket)) {
  const { db, logAudit } = ctx;
  const pg = db.kind === 'postgres';

  function* matchesFor(tx, words) {
    if (!words.length) return [];
    const out = [];
    const users = tx.prepare('SELECT id, username, display_name FROM users ORDER BY id');
    for (const u of pg ? yield users.all() : users.iterate()) {
      const word = blockedWordIn(u.username, words) || (u.display_name && blockedWordIn(u.display_name, words));
      if (!word) continue;
      out.push({ id: u.id, username: u.username, displayName: u.display_name || u.username, word });
      if (out.length >= MATCH_LIMIT) break;
    }
    return out;
  }

  on('get-blocked-names', (cb) => {
    const reply = typeof cb === 'function' ? cb : () => {};
    if (!socket.user.isAdmin) return reply({ error: 'Only the admin can see blocked names' });
    return deliverSteps(db, function* (tx) {
      const words = yield readBlockedNames(tx);
      const matches = yield* matchesFor(tx, words);
      return () => reply({ words, matches });
    }, err => {
      console.warn('[blocked-names] load failed:', err.message);
      reply({ error: 'Could not load blocked names' });
    });
  });

  on('set-blocked-names', (data, cb) => {
    const reply = typeof cb === 'function' ? cb : () => {};
    if (!socket.user.isAdmin) return reply({ error: 'Only the admin can change blocked names' });
    if (!data || typeof data.words !== 'string' || data.words.length > 20000) return reply({ error: 'Invalid request' });
    return deliverSteps(db, function* (tx) {
      const words = parseBlockedNames(data.words);
      yield tx.prepare('INSERT INTO server_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
        .run(KEY, words.join('\n'));
      const matches = yield* matchesFor(tx, words);
      return () => {
        // The count only: the words themselves stay out of the log.
        const audited = logAudit?.({ actor: socket.user, action: 'blocked_names_update', target_type: 'setting', target_id: null,
          target_name: KEY, details: { count: words.length } });
        const done = () => reply({ words, matches });
        return pg ? audited.then(done) : done();
      };
    }, err => {
      console.warn('[blocked-names] save failed:', err.message);
      reply({ error: 'Could not save blocked names' });
    });
  });
};
