'use strict';

const access = require('./access');
const viewAs = require('./viewAs');

/**
 * One-time: a channel's code used to be a way in. Now it only names the
 * channel, and people come in by invite link. Every code that worked becomes
 * an ordinary invite link that opens the same channel, so what was already
 * shared keeps working until someone switches it off. The server code and the
 * custom link become invite links too.
 *
 * `old_code` marks them. An old code never stood in for the registration
 * token, so these links don't either (src/auth.js, src/db/postgres/register.js).
 * Not converted: codes of private channels and sub-channels, which let nobody
 * in, and codes set to change by themselves, which were meant to stop working.
 */
function convertChannelCodes(db) {
  if (db.prepare("SELECT 1 FROM server_settings WHERE key = 'channel_codes_converted'").get()) return 0;
  return db.transaction(() => {
    // A hidden code kept a channel to the people in it, as Private does.
    db.prepare("UPDATE channels SET is_private = 1 WHERE is_dm = 0 AND code_visibility = 'private'").run();
    let made = db.prepare(`
      INSERT OR IGNORE INTO invite_codes (code, label, channels, expires_at, old_code)
      SELECT code, substr('#' || name, 1, 60), '[' || id || ']', datetime(expires_at), 1 FROM channels
      WHERE is_dm = 0 AND is_private = 0 AND parent_channel_id IS NULL AND COALESCE(code_mode, 'static') != 'dynamic'
    `).run().changes;
    // No channel list: these open the channels new members get.
    made += db.prepare(`
      INSERT OR IGNORE INTO invite_codes (code, label, channels, old_code)
      SELECT value, CASE key WHEN 'server_code' THEN 'Server code' ELSE 'Custom link' END, '', 1
      FROM server_settings WHERE key IN ('server_code', 'vanity_code') AND value != ''
    `).run().changes;
    db.prepare("DELETE FROM server_settings WHERE key IN ('server_code', 'vanity_code')").run();
    db.prepare("INSERT INTO server_settings (key, value) VALUES ('channel_codes_converted', '1')").run();
    return made;
  })();
}

/**
 * The channels an invite link opens, as a Set, or null for every open one. A
 * stored list is final, an empty one included (#5583). Links from before
 * 4.4.2 and old server codes hold no list: they open the default channels
 * for new members.
 */
function channelIdsOf(stored, defaultChannels) {
  const ids = (text) => {
    try {
      const list = JSON.parse(text || 'null');
      return Array.isArray(list) ? list.map(n => parseInt(n, 10)).filter(Number.isFinite) : null;
    } catch { return null; /* a malformed list counts as none */ }
  };
  const own = ids(stored);
  if (own) return new Set(own);
  const defaults = ids(defaultChannels);
  return defaults && defaults.length ? new Set(defaults) : null;
}
// A link works as long as whoever made it may invite people. It waits while
// they are banned or lack the permission, and works again after that. Links
// without a maker (old channel codes) are the server's own.
function* makerInvites(db, userId) {
  if (!userId) return true;
  if (yield db.prepare('SELECT 1 AS yes FROM active_bans WHERE user_id = ?').get(userId)) return false;
  // Their own answer, also in a window that is viewing as a role.
  const { userHasPermission } = access.rules(db);
  for (const perm of ['invite_users', 'manage_server']) {
    const steps = userHasPermission(userId, perm);
    let step = viewAs.asThemselves(() => steps.next());
    while (!step.done) {
      const value = yield step.value;
      step = viewAs.asThemselves(() => steps.next(value));
    }
    if (step.value) return true;
  }
  return false;
}
const WAITING = 'This invite link does not work right now. Ask for a new one.';

const defaultChannels = (db) => db.prepare("SELECT value FROM server_settings WHERE key = 'default_join_channels'").get();
const inviteChannelIds = (db, stored) => channelIdsOf(stored, defaultChannels(db)?.value);

module.exports = { convertChannelCodes, inviteChannelIds, channelIdsOf, defaultChannels, makerInvites, WAITING };
