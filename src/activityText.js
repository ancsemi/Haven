'use strict';

// Song, artist and app names shown as someone's activity come from their own
// computer or player, so they are held to the profile text rules like a
// status is. A refused one is left out quietly and never counts as a strike:
// nobody picks the name of a song that happens to come on.
//
// Answers true or false, or a promise of it on PostgreSQL.

const automod = require('./automod');
const { onEither } = require('./db/transactionSteps');

const activityTextAllowed = onEither(function* (db, userId, texts) {
  try {
    const user = yield db.prepare('SELECT is_admin, created_at FROM users WHERE id = ?').get(userId);
    if (!user) return false;
    const text = texts.filter(t => typeof t === 'string' && t.trim()).join('\n');
    const about = { userId, isAdmin: !!user.is_admin, createdAt: user.created_at, surface: 'profile' };
    let verdict;
    if (db.kind === 'postgres') {
      const rows = yield db.prepare("SELECT key, value FROM server_settings WHERE key LIKE 'automod_%'").all();
      const domains = yield db.prepare('SELECT domain, mode, include_subdomains FROM automod_domains').all();
      verdict = automod.checkTextWithSettings(text, about, Object.fromEntries(rows.map(row => [row.key, row.value])), domains);
    } else {
      verdict = automod.checkText(text, about);
    }
    return !verdict || verdict.ok;
  } catch (err) {
    console.warn('[activity] could not check the text, leaving it out:', err.message);
    return false;
  }
});

module.exports = { activityTextAllowed };
