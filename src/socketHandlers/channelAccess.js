'use strict';

// Whether a user can reach a channel, for handlers that are handed a channel
// id or code by the client (openRefusal in src/access.js). Returns the channel
// row, or null. Any error denies.

function reachable(ctx, user, ch) {
  return ch && !ctx.openRefusal(user, ch.id) ? ch : null;
}

// The same question as steps (db/transactionSteps.js), for a channel the
// caller has already read.
function* canReach(user, perms, room) {
  return !(yield perms.openRefusal(user, room.id));
}

function reachableChannel(ctx, user, channelId) {
  if (!Number.isInteger(channelId) || channelId <= 0) return null;
  try {
    return reachable(ctx, user, ctx.db.prepare('SELECT * FROM channels WHERE id = ?').get(channelId));
  } catch (err) {
    console.warn('[channel-access] check failed, denying:', err.message);
    return null;
  }
}

function reachableChannelByCode(ctx, user, code) {
  if (typeof code !== 'string' || !/^[a-f0-9]{8}$/i.test(code)) return null;
  try {
    return reachable(ctx, user, ctx.db.prepare('SELECT * FROM channels WHERE code = ?').get(code));
  } catch (err) {
    console.warn('[channel-access] check failed, denying:', err.message);
    return null;
  }
}

// Whether a channel is only for some instead of for everyone. A DM, an
// unknown channel or an error counts as that.
function closedChannel(db, channelId) {
  try {
    const row = db.prepare('SELECT is_dm, is_private FROM channels WHERE id = ?').get(channelId);
    return !row || !!row.is_dm || !!row.is_private;
  } catch (err) {
    console.warn('[channel-access] privacy check failed, treating it as private:', err.message);
    return true;
  }
}

// Who decides who is in a channel: whoever has Manage Access there. Kick
// takes people out, and also lets them into one that is only for some. In an
// open channel whoever manages its settings or the server lets people in, and
// the server's managers take them out. Not Invite Users: that is for links,
// which people choose to open, and may be every member's. Taking someone out
// also takes ranking above them.
function memberRules(ctx, user, channel) {
  if (user.isAdmin) return { canAdd: true, canRemove: true };
  if (ctx.openRefusal(user, channel.id)) return { canAdd: false, canRemove: false };
  const can = (perm) => !!ctx.userHasPermission(user.id, perm, channel.id);
  if (can('manage_access')) return { canAdd: true, canRemove: true };
  const kick = can('kick_user');
  if (closedChannel(ctx.db, channel.id)) return { canAdd: kick, canRemove: kick };
  const server = can('manage_server');
  return { canAdd: server || can('manage_channel_settings'), canRemove: server || kick };
}

// The sub-channels that people who were just taken out of a channel are still
// in, because they have permissions of their own. Their names, as far as this
// user can open them, for a warning.
function stillInside(ctx, user, channelId, userIds) {
  if (!userIds.length) return [];
  return ctx.db.prepare(`SELECT id, name FROM channels c WHERE parent_channel_id = ? AND access_synced = 0
    AND EXISTS (SELECT 1 FROM channel_members m WHERE m.channel_id = c.id AND m.user_id IN (${userIds.map(() => '?')}))`)
    .all(channelId, ...userIds).filter(c => reachableChannel(ctx, user, c.id)).map(c => c.name);
}

module.exports = { canReach, reachableChannel, reachableChannelByCode, closedChannel, memberRules, stillInside };
