// ── Permission system helpers (factory, closes over db) ──
const nameColor = require('../nameColor');
const access = require('../access');

module.exports = function createPermissions(db) {
  // Who may do what is decided in src/access.js. Here is what shows roles.
  const rules = access.sync(db);

  // The role that styles the user: the highest one that is not transparent.
  // Its colors are those of the role the person picked for their name, when
  // they picked one (src/nameColor.js).
  function getUserHighestRole(userId) {
    const roles = getUserAllRoles(userId);
    return nameColor.withNameColor(db, userId, roles.find(r => !r.transparent) || null, roles);
  }

  // Every role someone holds, highest first: { id, name, level, color, icon }.
  // For member tooltips and chat hovers.
  function getUserAllRoles(userId) {
    const out = db.prepare(`
      SELECT r.id, r.name, r.level, r.color, r.color2, r.color_shimmer, r.icon, r.transparent, r.scope, ur.channel_id
      FROM roles r JOIN user_roles ur ON r.id = ur.role_id
      WHERE ur.user_id = ? AND ur.channel_id IS NULL ORDER BY r.level DESC
    `).all(userId);
    // These rows ride on every member list entry, so a role without a
    // gradient leaves the gradient fields out instead of sending empty ones.
    for (const r of out) {
      if (!r.color2) { delete r.color2; delete r.color_shimmer; }
    }
    return out;
  }

  return { ...rules, getUserHighestRole, getUserAllRoles };
};
