'use strict';

// Whether a user can reach a channel, for handlers that are handed a channel
// id or code by the client. The admin reaches every channel except a DM they
// are not part of; anyone else needs a membership row and the channel's role
// gate. Returns the channel row, or null. Any error denies.

const { messageChannelMember } = require('../db/messageManagement');

function reachable(ctx, user, ch) {
  if (!ch) return null;
  const member = !!ctx.db.prepare('SELECT 1 FROM channel_members WHERE channel_id = ? AND user_id = ?').get(ch.id, user.id);
  if (ch.is_dm) return member ? ch : null;
  if (user.isAdmin) return ch;
  if (!member) return null;
  return ctx.roleGateAllows(user.id, ch) ? ch : null;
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

// Whether a channel is invite-only: private or with a hidden code, itself or
// through its parent. With `gated`, one that asks for a role counts too, and
// so does a DM. An unknown channel, or an error, counts as closed.
function closedChannel(db, channelId, { gated = false } = {}) {
  try {
    const row = db.prepare(`
      SELECT c.is_private, c.code_visibility, c.role_gate, c.is_dm,
             p.is_private AS parent_private, p.code_visibility AS parent_visibility, p.role_gate AS parent_gate
      FROM channels c LEFT JOIN channels p ON p.id = c.parent_channel_id WHERE c.id = ?
    `).get(channelId);
    if (!row || row.is_private || row.code_visibility === 'private' || row.parent_private || row.parent_visibility === 'private') return true;
    return gated && !!(row.is_dm || row.role_gate || row.parent_gate);
  } catch (err) {
    console.warn('[channel-access] privacy check failed, treating it as private:', err.message);
    return true;
  }
}

// The same question as steps (db/transactionSteps.js), for a server channel
// the caller has already read. DMs are the caller's to rule out.
function* canReach(tx, user, perms, room) {
  return user.isAdmin || (!!(yield messageChannelMember(tx, room.id, user.id)) && (yield perms.roleGateAllows(user.id, room)));
}

module.exports = { canReach, reachableChannel, reachableChannelByCode, closedChannel };
