'use strict';

// One-time, part of accessConversion.js: roles that only worked inside one
// channel, and channels that took several roles at once. Channels decide what
// someone may do in them now, for whole roles, so both become ordinary roles:
//
//   Mod, held only in #memes   "Mod (memes)", which may do there what Mod could
//   needs both VIP and Artist  "VIP + Artist", held by whoever has both
//
// They hold nothing for the whole server, and start right above the role
// everyone gets, so whoever has one ranks above members without any role.
// Someone who gets both VIP and Artist later has to be given the new role too.
//
// A channel's maker was often given a role in it by itself. Alone with it they
// get lines of their own instead, as makers do in a new channel.
const { runSync } = require('./db/transactionSteps');
const { roomOf, setLine } = require('./accessLists');
const { CHANNEL_ONLY, READ_ONLY } = require('./permissionRules');
const { addRole, rankedIds, setRoleOrder } = require('./roleOrder');

const LOOK = ['color', 'color2', 'color_shimmer', 'transparent', 'icon', 'mentionable', 'show_on_profile'];

// "Mod (memes)", or "Mod (memes +2)" for several channels, as far as it fits.
function roleName(role, rooms) {
  const more = rooms.length > 1 ? ` +${rooms.length - 1}` : '';
  const space = Math.max(8, 30 - role.length - more.length - 3);
  const room = rooms[0].length > space ? `${[...rooms[0]].slice(0, space - 1).join('').trim()}…` : rooms[0];
  return `${role} (${room}${more})`;
}

const holders = (db, roleId, people) => {
  const add = db.prepare('INSERT INTO user_roles (user_id, role_id, channel_id, granted_by) VALUES (?, ?, NULL, ?)');
  for (const p of people) add.run(p.user_id, roleId, p.granted_by ?? null);
};

/** The role that stands for holding all of these, made the first time a channel asks for it. */
function joinRoles(db, roleIds, held, made) {
  const ids = [...roleIds].sort((a, b) => a - b), key = ids.join('+');
  if (!made.has(key)) {
    const names = roleIds.map(id => db.prepare('SELECT name FROM roles WHERE id = ?').get(id)?.name);
    if (names.includes(undefined)) return null;   // one is gone, so nobody could have them all
    const role = addRole(db, names.join(' + '));
    const people = [...held].filter(([, rows]) => ids.every(id => rows.some(r => r.role_id === id && r.channel_id === null))).map(([user_id]) => ({ user_id }));
    holders(db, role.id, people);
    made.set(key, { ...role, people: people.length });
  }
  return made.get(key);
}

/**
 * Gives { made: [{ name, people }], gone: [names] }. held is who had which role
 * in which channel, channelRoles the ones made for channels only. rolePerms, everyone and gateOf answer as it was before.
 */
function splitChannelRoles(db, { rooms, held, channelRoles, admins, rolePerms, everyone, gateOf }) {
  const roomById = new Map(rooms.map(r => [r.id, r]));
  const roles = new Map(db.prepare('SELECT * FROM roles').all().map(r => [r.id, r]));
  const synced = new Set(db.prepare('SELECT id FROM channels WHERE access_synced = 1').all().map(r => r.id));

  // The same role with the same people in several channels stays one role.
  const groups = new Map();
  for (const rows of Map.groupBy(held.filter(h => roomById.has(h.channel_id)), h => `${h.role_id}:${h.channel_id}`).values()) {
    const { role_id: roleId, channel_id: channelId } = rows[0], maker = roomById.get(channelId).created_by;
    if (!rows.some(r => !admins.has(r.user_id) && r.user_id !== maker)) continue;
    const key = `${roleId}:${rows.map(r => r.user_id).sort((a, b) => a - b)}`;
    if (!groups.has(key)) groups.set(key, { role: roles.get(roleId), people: rows, rooms: [] });
    groups.get(key).rooms.push(roomById.get(channelId));
  }

  const everyoneMay = (channelId, perm) => {
    const said = db.prepare('SELECT allowed FROM channel_access WHERE channel_id = ? AND role_id IS NULL AND user_id IS NULL AND permission = ?')
      .get(roomOf(db, channelId).list_id, perm);
    return said ? !!said.allowed : CHANNEL_ONLY.includes(perm) || everyone.has(perm);
  };
  const made = [], split = new Set();
  for (const { role, people, rooms: where } of [...groups.values()].sort((a, b) => b.role.level - a.role.level || a.role.id - b.role.id)) {
    const perms = rolePerms(role.id), lines = [];
    // It counted in the sub-channels as well.
    const inside = new Set(where.map(r => r.id));
    const targets = rooms.filter(r => synced.has(r.id) ? inside.has(r.id) && !inside.has(r.parent_channel_id) : inside.has(r.id) || inside.has(r.parent_channel_id));
    for (const room of targets) {
      const wants = [...perms.channel, ...(perms.writes ? READ_ONLY : []), ...(inside.has(room.id) && gateOf(room)?.roles.includes(role.id) ? ['see_channel'] : [])];
      lines.push(...wants.filter(perm => !everyoneMay(room.id, perm)).map(perm => [room.id, perm]));
    }
    // Uploads counted everywhere, whichever channel the role was held in.
    const uploads = perms.uploads && !everyone.has('upload_files');
    if (lines.length || uploads) {
      const added = addRole(db, roleName(role.name, where.map(r => r.name)), Object.fromEntries(LOOK.map(c => [c, role[c]])));
      holders(db, added.id, people);
      lines.forEach(([channelId, perm]) => runSync(setLine(db, channelId, { roleId: added.id }, perm, true)));
      if (uploads) db.prepare("INSERT INTO role_permissions (role_id, permission, allowed) VALUES (?, 'upload_files', 1)").run(added.id);
      made.push({ name: added.name, people: people.length });
      split.add(role.id);
    }
  }
  return { made, gone: retire(db, channelRoles, split) };
}

// A role for single channels gave nothing when held anywhere else. Where a
// channel, a badge or a role menu names it, it stays and holds nothing.
// Otherwise it goes once others stand in for it.
function retire(db, channelRoles, split) {
  const badges = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'badges'").get() ? ' UNION SELECT role_id FROM badges WHERE role_id IS NOT NULL' : '';
  const named = new Set([
    ...db.prepare(`SELECT role_id FROM channel_access WHERE role_id IS NOT NULL${badges}`).all().map(r => r.role_id),
    ...db.prepare('SELECT data FROM role_menus').all().flatMap(({ data }) => {
      try { return (JSON.parse(data).roles || []).map(r => r.roleId); } catch { return []; }   // a broken menu names none
    }),
  ]);
  const gone = [];
  for (const { id, name } of channelRoles) {
    if (named.has(id)) db.prepare('DELETE FROM role_permissions WHERE role_id = ?').run(id);
    else if (split.has(id)) { db.prepare('DELETE FROM roles WHERE id = ?').run(id); gone.push(name); }
  }
  if (gone.length) setRoleOrder(db, rankedIds(db));
  return gone;
}

module.exports = { joinRoles, splitChannelRoles };
