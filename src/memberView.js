'use strict';

// Who may see the people in a channel (#5931). "View Channel Members" used
// to cover only the Members window; someone without it still saw everyone
// in the sidebar and in the @mention list, and could open a DM with any of
// them. A server that parks new arrivals in a waiting channel, with a first
// role that lacks the permission, now really keeps the members out of view
// until the person is let in.
//
// That is a switch the admin turns on (Settings > Admin > Members), off by
// default. Servers made before 4.10 have a first role without the
// permission, and applying this to them unasked hid every member from every
// other. With the switch off the permission covers the Members window only,
// as it did before.
//
// Staff see members as before: the admin, and anyone who can already list
// every member (view_all_members) or moderate them (kick, ban).

const { runSync } = require('./db/transactionSteps');

// A yes is remembered per connection for this long. A no is asked again
// every time, so someone who was just given a role sees the members on the
// next update; the people held back are few, so that costs little.
const ALLOWED_TTL_MS = 30 * 1000;
const SETTING = 'member_list_needs_permission';
const STAFF_PERMS = ['view_all_members', 'kick_user', 'ban_user'];

/** May this person start a conversation with that one? Someone who holds
 *  View Channel Members server-wide may, as before. Someone who does not
 *  may only where they were given it: a channel both are in. Fails closed.
 *  Steps for either backend (src/db/transactionSteps.js); `hiding` is the
 *  switch when the caller already knows it. */
function* seesMember(db, permissions, user, targetId, hiding = null) {
  if (!user) return false;
  if (user.id === targetId) return true;
  try {
    const on = hiding ?? ((yield db.prepare('SELECT value FROM server_settings WHERE key = ?').get(SETTING))?.value === 'true');
    if (!on || user.isAdmin) return true;
    for (const permission of ['view_channel_members', ...STAFF_PERMS]) {
      if (yield permissions.userHasPermission(user.id, permission)) return true;
    }
    const shared = yield db.prepare(`
      SELECT c.id, c.role_gate FROM channel_members mine
      JOIN channel_members theirs ON theirs.channel_id = mine.channel_id
      JOIN channels c ON c.id = mine.channel_id
      WHERE mine.user_id = ? AND theirs.user_id = ? AND c.is_dm = 0
    `).all(user.id, targetId);
    for (const ch of shared) {
      if ((yield permissions.roleGateAllows(user.id, ch)) && (yield permissions.userHasPermission(user.id, 'view_channel_members', ch.id))) return true;
    }
  } catch (err) {
    console.warn('[members] could not check whether a member is in view, refusing:', err.message);
  }
  return false;
}

/** May this person open that one's profile card? Whoever they may see, and
 *  anyone they already meet: in a DM together, or through something that
 *  person wrote in a channel this one can read. Fails closed. */
function* opensProfile(db, permissions, user, targetId, hiding = null) {
  if (yield* seesMember(db, permissions, user, targetId, hiding)) return true;
  try {
    const met = yield db.prepare(`
      SELECT c.id, c.role_gate, c.is_dm FROM channel_members mine
      JOIN channels c ON c.id = mine.channel_id
      WHERE mine.user_id = ? AND (
        EXISTS (SELECT 1 FROM messages m WHERE m.user_id = ? AND m.channel_id = c.id)
        OR (c.is_dm = 1 AND EXISTS (SELECT 1 FROM channel_members theirs WHERE theirs.channel_id = c.id AND theirs.user_id = ?)))
    `).all(user.id, targetId, targetId);
    for (const ch of met) {
      if (ch.is_dm || (yield permissions.roleGateAllows(user.id, ch))) return true;
    }
  } catch (err) {
    console.warn('[members] could not check whether a profile may be opened, refusing:', err.message);
  }
  return false;
}

/** May this person see who is in this channel? The admin and staff may,
 *  and with the switch on, others only where they hold View Channel
 *  Members. Fails closed. Steps for either backend; `hiding` as above. */
function* viewsChannelMembers(db, permissions, user, channelId, hiding = null) {
  if (!user) return false;
  try {
    const on = hiding ?? ((yield db.prepare('SELECT value FROM server_settings WHERE key = ?').get(SETTING))?.value === 'true');
    if (!on || user.isAdmin) return true;
    if (yield permissions.userHasPermission(user.id, 'view_channel_members', channelId)) return true;
    for (const permission of STAFF_PERMS) {
      if (yield permissions.userHasPermission(user.id, permission)) return true;
    }
  } catch (err) {
    console.warn('[members] could not check who may see the member list, hiding it:', err.message);
  }
  return false;
}

/** A channel's members for @mention autocomplete and the member list. A ban
 *  leaves channel_members alone on purpose, so an unban puts the person back
 *  in exactly the channels they were in; banned accounts are left out here. */
function mentionableMembers(db, channelId) {
  return db.prepare(`
    SELECT u.id, COALESCE(u.display_name, u.username) AS username, u.username AS "loginName",
           CASE WHEN u.birthday_hidden = 0 THEN substr(u.birthday, 6) END AS birthday FROM users u
    JOIN channel_members cm ON u.id = cm.user_id
    LEFT JOIN bans b ON b.user_id = u.id
    WHERE cm.channel_id = ? AND b.user_id IS NULL
    ORDER BY COALESCE(u.display_name, u.username)
  `).all(channelId);
}

function createMemberView({ db, userHasPermission, roleGateAllows }) {
  // Read once, then kept current by setHiding when the admin flips it.
  let hiding = null;
  function hidingOn() {
    if (hiding === null) {
      try {
        hiding = db.prepare('SELECT value FROM server_settings WHERE key = ?').get(SETTING)?.value === 'true';
      } catch (err) {
        console.warn('[members] could not read the member list switch, treating it as on:', err.message);
        return true;
      }
    }
    return hiding;
  }
  function setHiding(on) { hiding = !!on; }

  /** May this person see who is in this channel? Fails closed. */
  function canViewChannelMembers(user, channelId) {
    return runSync(viewsChannelMembers(db, { userHasPermission }, user, channelId, hidingOn()));
  }

  /** The same answer for a connection's member list updates, which ask on
   *  every presence change. Returns the remembered entry: { allowed, flipped,
   *  sentOwn }. flipped is true when the answer changed since the last ask,
   *  so the caller sends a whole list again. */
  function forSocket(socket, code, channelId, now = Date.now()) {
    const seen = socket.memberView || (socket.memberView = new Map());
    const last = seen.get(code);
    if (last && last.allowed && now - last.at < ALLOWED_TTL_MS) { last.flipped = false; return last; }
    const allowed = canViewChannelMembers(socket.user, channelId);
    const entry = {
      allowed,
      at: now,
      flipped: !!last && last.allowed !== allowed,
      sentOwn: last && last.allowed === allowed ? last.sentOwn : null,
    };
    seen.set(code, entry);
    return entry;
  }

  const permissions = { userHasPermission, roleGateAllows };
  const canSeeMember = (user, targetId) => runSync(seesMember(db, permissions, user, targetId, hidingOn()));

  const canOpenProfile = (user, targetId) => runSync(opensProfile(db, permissions, user, targetId, hidingOn()));

  return { canViewChannelMembers, forSocket, canSeeMember, canOpenProfile, setHiding };
}

module.exports = { createMemberView, opensProfile, viewsChannelMembers, mentionableMembers, ALLOWED_TTL_MS, SETTING };
