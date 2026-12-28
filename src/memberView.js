'use strict';

// Who may see the people in a channel (#5931): View Channel Members, for the
// Members window, the list beside a channel, the @ list, new DMs and profile
// cards. A server that parks new arrivals in a waiting channel takes it from
// Everyone and gives it to the role that lets them in.
//
// Staff see members without it: the admin, and anyone who can already list
// every member (view_all_members), decide who is in the channels
// (manage_access) or ban people.

const { runSync } = require('./db/transactionSteps');
const viewAs = require('./viewAs');

// A yes is remembered per connection until someone's permissions change, and
// for this long at most. A no is asked again every time.
const ALLOWED_TTL_MS = 30 * 1000;
const STAFF_PERMS = ['view_all_members', 'manage_access', 'ban_user'];

// Steps for either backend (src/db/transactionSteps.js), as are the next two.
// channelId: null for whom they see anywhere.
function* mayView(permissions, user, channelId = null) {
  if (user.isAdmin || (yield permissions.userHasPermission(user.id, 'view_channel_members', channelId))) return true;
  for (const permission of STAFF_PERMS) if (yield permissions.userHasPermission(user.id, permission)) return true;
  return false;
}

/** May this person see who is in this channel? Fails closed. */
function* seesMembers(permissions, user, channelId) {
  if (!user) return false;
  try {
    return yield* mayView(permissions, user, channelId);
  } catch (err) {
    console.warn('[members] could not check who may see the member list, hiding it:', err.message);
    return false;
  }
}

/** May this person start a conversation with that one? Someone who holds
 *  View Channel Members server-wide may. Someone who does not may only where
 *  they were given it: a channel both are in. Fails closed. */
function* seesMember(db, permissions, user, targetId) {
  if (!user) return false;
  if (user.id === targetId) return true;
  try {
    if (yield* mayView(permissions, user)) return true;
    const shared = yield db.prepare(`
      SELECT c.id FROM channel_members mine
      JOIN channel_members theirs ON theirs.channel_id = mine.channel_id
      JOIN channels c ON c.id = mine.channel_id
      WHERE mine.user_id = ? AND theirs.user_id = ? AND c.is_dm = 0
    `).all(user.id, targetId);
    for (const ch of shared) {
      if (yield permissions.userHasPermission(user.id, 'view_channel_members', ch.id)) return true;
    }
  } catch (err) {
    console.warn('[members] could not check whether a member is in view, refusing:', err.message);
  }
  return false;
}

/** May this person open that one's profile card? Whoever they may see, and
 *  anyone they already meet: in a DM together, or through something that
 *  person wrote in a channel this one can read. Fails closed. */
function* opensProfile(db, permissions, user, targetId) {
  if (yield* seesMember(db, permissions, user, targetId)) return true;
  try {
    return !!(yield db.prepare(`
      SELECT 1 AS yes FROM channel_members mine
      JOIN channels c ON c.id = mine.channel_id
      WHERE mine.user_id = ? AND (
        EXISTS (SELECT 1 FROM messages m WHERE m.user_id = ? AND m.channel_id = c.id)
        OR (c.is_dm = 1 AND EXISTS (SELECT 1 FROM channel_members theirs WHERE theirs.channel_id = c.id AND theirs.user_id = ?)))
      LIMIT 1
    `).get(user.id, targetId, targetId));
  } catch (err) {
    console.warn('[members] could not check whether a profile may be opened, refusing:', err.message);
  }
  return false;
}

function createMemberView({ db, userHasPermission }) {
  const permissions = { userHasPermission };
  let changes = 0;
  /** Someone's permissions changed, so nothing remembered counts any more. */
  const permissionsChanged = () => { changes++; };

  const canViewChannelMembers = (user, channelId) => runSync(seesMembers(permissions, user, channelId));

  /** The same answer for a connection's member list updates, which ask on
   *  every presence change. Returns the remembered entry: { allowed, flipped,
   *  sentOwn }. flipped is true when the answer changed since the last ask,
   *  so the caller sends whole lists again. */
  function forSocket(socket, code, channelId, now = Date.now()) {
    const seen = socket.memberView || (socket.memberView = new Map());
    const last = seen.get(code);
    if (last && last.allowed && last.changes === changes && now - last.at < ALLOWED_TTL_MS) { last.flipped = false; return last; }
    const allowed = viewAs.through(socket, () => canViewChannelMembers(socket.user, channelId));
    const entry = {
      allowed,
      changes,
      at: now,
      flipped: !!last && last.allowed !== allowed,
      sentOwn: last && last.allowed === allowed ? last.sentOwn : null,
    };
    seen.set(code, entry);
    return entry;
  }

  const canSeeMember = (user, targetId) => runSync(seesMember(db, permissions, user, targetId));
  const canOpenProfile = (user, targetId) => runSync(opensProfile(db, permissions, user, targetId));

  return { canViewChannelMembers, forSocket, canSeeMember, canOpenProfile, permissionsChanged };
}

module.exports = { createMemberView, seesMembers, seesMember, opensProfile, ALLOWED_TTL_MS };
