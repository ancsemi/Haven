'use strict';

// Every role that applies to a person, for both databases, as steps
// (transactionSteps.js). Used by permissions.js and asyncPermissions.js.

const COLUMNS = `r.id, r.name, COALESCE(ur.custom_level, r.level) as level,
             r.color, r.color2, r.color_shimmer, r.icon, r.transparent, r.scope, ur.channel_id`;

// Server-wide roles plus the ones held in `channelIds` (a channel and the
// parent it inherits from), highest level first.
//
// Deduped by role id for display: someone who holds the same role in several
// channels, or in one and server-wide, has it listed once at its highest
// level. Permission checks walk every assignment on their own instead.
// (Without this, hover cards rendered "Channel Mod Channel Mod".)
function* memberRoles(db, userId, channelIds = []) {
  const byId = new Map();
  const consider = (r) => {
    const existing = byId.get(r.id);
    if (!existing || (r.level || 0) > (existing.level || 0)) byId.set(r.id, r);
  };
  const held = db.prepare(`
      SELECT ${COLUMNS}
      FROM roles r JOIN user_roles ur ON r.id = ur.role_id
      WHERE ur.user_id = ? AND ur.channel_id IS NULL
    `);
  (yield held.all(userId)).forEach(consider);
  if (channelIds.length) {
    const inChannels = db.prepare(`
      SELECT ${COLUMNS}
      FROM roles r JOIN user_roles ur ON r.id = ur.role_id
      WHERE ur.user_id = ? AND ur.channel_id IN (${channelIds.map(() => '?').join(',')})
    `);
    (yield inChannels.all(userId, ...channelIds)).forEach(consider);
  }

  const out = Array.from(byId.values());
  // These rows ride on every member list entry, so a role without a
  // gradient leaves the gradient fields out instead of sending empty ones.
  for (const r of out) {
    if (!r.color2) { delete r.color2; delete r.color_shimmer; }
  }
  return out.sort((a, b) => (b.level || 0) - (a.level || 0));
}

module.exports = { memberRoles };
