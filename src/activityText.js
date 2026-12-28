'use strict';

// Song, artist and app names shown as someone's activity come from their own
// computer or player, so they are held to the profile text rules like a
// status is. A refused one is left out quietly and never counts as a strike:
// nobody picks the name of a song that happens to come on.

const { isAdministrator } = require('./administrators');
const automod = require('./automod');

function activityTextAllowed(db, userId, texts) {
  try {
    const user = db.prepare('SELECT created_at FROM users WHERE id = ?').get(userId);
    if (!user) return false;
    const text = texts.filter(t => typeof t === 'string' && t.trim()).join('\n');
    const verdict = automod.checkText(text, { userId, isAdmin: isAdministrator(db, userId), createdAt: user.created_at, surface: 'profile' });
    return !verdict || verdict.ok;
  } catch (err) {
    console.warn('[activity] could not check the text, leaving it out:', err.message);
    return false;
  }
}

module.exports = { activityTextAllowed };
