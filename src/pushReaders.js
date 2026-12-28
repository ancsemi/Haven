'use strict';

// Who may be sent a push for a message in a channel.
//
// A push shows the sender, the channel and the start of the message, on a
// lock screen and through a push service. So it goes only to people who
// could open the channel and read the message there: its members, less the
// banned ones, as a ban leaves the person's memberships and subscriptions.
//
// pushReaders() looks the bans up once per message and returns a test for
// one member's id. If that fails nobody passes: a missed notification is
// better than message text sent to someone who was removed.

function pushReaders(db, channelId) {
  let banned;
  try {
    if (!db.prepare('SELECT 1 FROM channels WHERE id = ?').get(channelId)) return () => false;
    banned = new Set(db.prepare(`
      SELECT b.user_id FROM active_bans b JOIN channel_members cm ON cm.user_id = b.user_id WHERE cm.channel_id = ?
    `).all(channelId).map(r => r.user_id));
  } catch (err) {
    console.warn('[push] could not check who may read the channel, sending no push:', err.message);
    return () => false;
  }
  return (userId) => !banned.has(userId);
}

module.exports = { pushReaders };
