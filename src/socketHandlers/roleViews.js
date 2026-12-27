'use strict';

const { isInt } = require('./helpers');
const createAsyncPermissions = require('./asyncPermissions');
const { OWNER_RANK } = require('../roleOrder');
const { LIST_OF } = require('../access');
const everyone = require('../everyone');

// One pg client owns the snapshot and takes one query at a time. SQLite
// runs the same reads and replies before another socket event can intervene.
async function readPostgresRows(reads, build) {
  const rows = [];
  for (const read of reads) rows.push(await read());
  return build(...rows);
}

function readRows(db, reads, build) {
  if (db.kind === 'postgres') return readPostgresRows(reads, build);
  return build(...reads.map(read => read()));
}

function roleList(db) {
  return db.prepare('SELECT * FROM roles ORDER BY level DESC, id').all();
}

function rolePermissions(db) {
  return db.prepare('SELECT * FROM role_permissions').all();
}

function attachPermissions(roles, permissions) {
  const byRole = Map.groupBy(permissions, p => p.role_id);
  for (const role of roles) role.permissions = (byRole.get(role.id) || []).map(p => p.permission);
  return roles;
}

function rolesWithPermissions(db) {
  return readRows(db, [() => roleList(db), () => rolePermissions(db)], attachPermissions);
}

function channelMemberRoles(db, code) {
  const channel = () => db.prepare('SELECT id, name FROM channels WHERE code = ?').get(code);
  return readRows(db, [channel], ch => {
    if (!ch) return { error: 'Channel not found' };
    const members = () => db.prepare(`
      SELECT u.id, COALESCE(u.display_name, u.username) AS "displayName", u.username AS "loginName",
             u.avatar, u.avatar_shape, u.is_admin
      FROM users u JOIN channel_members cm ON cm.user_id = u.id
      WHERE cm.channel_id = ? ORDER BY COALESCE(u.display_name, u.username)
    `).all(ch.id);
    const roles = () => db.prepare(`
      SELECT ur.user_id, r.id AS "roleId", r.name, r.level, r.color, r.color2, r.color_shimmer, r.icon,
             CASE WHEN ur.channel_id IS NULL THEN 'server' ELSE 'channel' END AS scope
      FROM channel_members cm JOIN user_roles ur ON ur.user_id = cm.user_id
      JOIN roles r ON r.id = ur.role_id
      WHERE cm.channel_id = ? AND (ur.channel_id IS NULL OR ur.channel_id = cm.channel_id)
      ORDER BY r.level DESC
    `).all(ch.id);
    return readRows(db, [members, roles], (people, assignments) => {
      const byUser = Map.groupBy(assignments, r => r.user_id);
      return {
        channelId: ch.id, channelName: ch.name,
        members: people.map(u => ({
          id: u.id, displayName: u.displayName, loginName: u.loginName, avatar: u.avatar,
          avatarShape: u.avatar_shape || 'circle', isAdmin: !!u.is_admin,
          roles: (byUser.get(u.id) || []).map(({ user_id, ...role }) => role),
        })),
      };
    });
  });
}

function permissionPanelUsers(db, base) {
  const order = db.kind === 'postgres' ? 'LOWER(COALESCE(display_name, username))' : '"displayName" COLLATE NOCASE';
  const people = () => db.prepare(`
    SELECT id, username, COALESCE(display_name, username) AS "displayName", avatar, avatar_shape, is_admin, is_bot, is_guest
    FROM users ORDER BY is_admin DESC NULLS LAST, ${order}
  `).all();
  const assignments = () => db.prepare(`
    SELECT ur.user_id, ur.role_id FROM user_roles ur JOIN roles r ON r.id = ur.role_id
    WHERE ur.channel_id IS NULL AND (r.scope = 'server' OR r.scope IS NULL)
  `).all();
  const grants = () => db.prepare(`
    SELECT ur.user_id, rp.permission FROM user_roles ur
    JOIN roles r ON r.id = ur.role_id JOIN role_permissions rp ON rp.role_id = r.id
    WHERE ur.channel_id IS NULL AND rp.allowed = 1
    GROUP BY ur.user_id, rp.permission ORDER BY ur.user_id, MIN(ur.role_id), rp.permission
  `).all();
  const overrides = () => db.prepare(`
    SELECT o.user_id, o.permission, o.allowed
    FROM user_role_perms o WHERE o.channel_id IS NULL ORDER BY o.id
  `).all();
  return readRows(db, [people, assignments, grants, overrides], (users, held, allowed, custom) => {
    const roles = Map.groupBy(held, r => r.user_id);
    const perms = Map.groupBy(allowed, p => p.user_id);
    const changes = Map.groupBy(custom, o => o.user_id);
    return users.map(u => {
      const effective = new Set([...(u.is_guest ? [] : base), ...(perms.get(u.id) || []).map(p => p.permission)]);
      const exceptions = {};
      for (const o of changes.get(u.id) || []) {
        if (o.allowed === 1) effective.add(o.permission);
        else if (o.allowed === 0) effective.delete(o.permission);
        exceptions[o.permission] = !!o.allowed;
      }
      const everything = u.is_admin || (effective.has('administrator') && !u.is_bot && !u.is_guest);
      return {
        id: u.id, username: u.username, displayName: u.displayName, avatar: u.avatar,
        avatarShape: u.avatar_shape || 'circle', isAdmin: !!u.is_admin, isBot: !!u.is_bot, isGuest: !!u.is_guest,
        roleIds: (roles.get(u.id) || []).map(r => r.role_id), permissions: everything ? ['*'] : [...effective], exceptions,
      };
    });
  });
}

function permissionPanel(db) {
  return readRows(db, [() => rolesWithPermissions(db), () => db.prepare(everyone.LIST).all()], (roles, all) => {
    const base = all.map(r => r.permission);
    // The role menu can still show the roles if the people fail to load.
    function usersFailed(err) {
      console.error('get-perm-panel users error:', err);
      return { roles, everyone: base, users: [] };
    }
    try {
      const panel = readRows(db, [() => permissionPanelUsers(db, base)], users => ({ roles, everyone: base, users }));
      return db.kind === 'postgres' ? panel.catch(usersFailed) : panel;
    } catch (err) { return usersFailed(err); }
  });
}

// These subqueries bound each bulk read to the non-DM rooms of the caller
// and the people in them. Room count and server size do not grow bind lists.
const callerRooms = `SELECT c.id FROM channel_members mine JOIN channels c ON c.id = mine.channel_id
  WHERE mine.user_id = ? AND c.is_dm = 0`;
const sharedUsers = `SELECT cm.user_id FROM channel_members cm WHERE cm.channel_id IN (${callerRooms})`;

function assignmentData(db, permissions, caller, callerCanServerWide) {
  const rooms = () => db.prepare(`
    SELECT id, name, code, parent_channel_id AS "parentId", position FROM channels
    WHERE id IN (${callerRooms}) ORDER BY position NULLS FIRST, name
  `).all(caller.id);
  return readRows(db, [
    rooms, () => roleList(db), () => rolePermissions(db),
    () => permissions.getUserEffectiveLevel(caller.id), () => permissions.getUserPermissions(caller.id),
  ], (channels, roles, rolePerms, callerLevel, callerPerms) => {
    const view = {
      users: [], userChannelMap: {}, channels, roles: attachPermissions(roles, rolePerms),
      callerPerms, callerLevel, callerIsAdmin: caller.isAdmin, callerCanServerWide,
    };
    return channels.length ? assignmentMembers(db, caller, view, rolePerms) : view;
  });
}

// Match getUserEffectiveLevel using the assignments already in the view.
// Channel roles also apply in their subchannels, as there.
function assignmentLevels(assignments, isOwner) {
  let server;
  const byChannel = new Map();
  for (const role of assignments) {
    const { level } = role;
    if (role.channel_id != null) byChannel.set(role.channel_id, Math.max(level, byChannel.get(role.channel_id) ?? level));
    else if (role.scope === 'server') server = Math.max(level, server ?? level);
  }
  server = isOwner ? OWNER_RANK : (server ?? 0);
  function inRoom(ch) {
    if (isOwner) return OWNER_RANK;
    return Math.max(server, byChannel.get(ch.id) ?? server, byChannel.get(ch.parentId) ?? server);
  }
  return { server, inRoom };
}

function assignmentMembers(db, caller, view, rolePerms) {
  const members = () => db.prepare(`
    SELECT id, username, COALESCE(display_name, username) AS "displayName", avatar, avatar_shape, is_admin
    FROM users WHERE id IN (${sharedUsers}) AND (COALESCE(is_admin, 0) = 0 OR id = ?) AND id != ?
    ORDER BY COALESCE(display_name, username)
  `).all(caller.id, caller.id, caller.isOwner ? -1 : caller.id);
  const memberships = () => db.prepare(`
    SELECT user_id, channel_id FROM channel_members WHERE channel_id IN (${callerRooms}) ORDER BY user_id, channel_id
  `).all(caller.id);
  const assignments = () => db.prepare(`
    SELECT ur.user_id, ur.role_id, ur.channel_id, r.scope, r.name, r.level, r.color, r.color2, r.color_shimmer
    FROM user_roles ur JOIN roles r ON r.id = ur.role_id WHERE ur.user_id IN (${sharedUsers})
    ORDER BY ur.user_id, ur.role_id, COALESCE(ur.channel_id, -1)
  `).all(caller.id);
  const overrides = () => db.prepare(`
    SELECT user_id, role_id, channel_id, permission, allowed FROM user_role_perms
    WHERE user_id IN (${sharedUsers}) ORDER BY id
  `).all(caller.id);
  return readRows(db, [members, memberships, assignments, overrides], (people, memberships, assignments, overrides) => {
    const held = Map.groupBy(assignments, r => r.user_id);
    const joined = Map.groupBy(memberships, m => m.user_id);
    const custom = Map.groupBy(overrides, o => o.user_id);
    const defaults = Map.groupBy(rolePerms.filter(p => p.allowed === 1), p => p.role_id);
    // A single role's defaults come out in (role_id, permission) index order
    // on SQLite. The role list keeps its own display order.
    for (const [roleId, grants] of defaults) defaults.set(roleId, grants.map(p => p.permission).sort());
    const rooms = new Map(view.channels.map(c => [c.id, c]));
    const callerLevels = assignmentLevels(held.get(caller.id) || [], caller.isOwner);
    for (const member of people) {
      const memberRoles = held.get(member.id) || [];
      const memberLevels = assignmentLevels(memberRoles, member.is_admin);
      if (!caller.isOwner && memberLevels.server >= view.callerLevel) continue;
      const shared = (joined.get(member.id) || []).map(m => m.channel_id).filter(id =>
        caller.isOwner || callerLevels.inRoom(rooms.get(id)) > memberLevels.inRoom(rooms.get(id)));
      if (!caller.isOwner && !shared.length) continue;
      // A role given twice in the same place is listed once, as before.
      const once = new Set();
      const distinct = memberRoles.filter(r => { const k = r.role_id + ':' + (r.channel_id ?? ''); return !once.has(k) && once.add(k); });
      const currentRoles = distinct.map(({ user_id, scope, ...role }) => {
        const effective = new Set(defaults.get(role.role_id));
        for (const o of custom.get(member.id) || []) {
          if (o.role_id !== role.role_id || o.channel_id !== role.channel_id) continue;
          if (o.allowed === 1) effective.add(o.permission);
          else if (o.allowed === 0) effective.delete(o.permission);
        }
        return { ...role, effectivePerms: [...effective] };
      });
      view.users.push({
        id: member.id, username: member.username, displayName: member.displayName, avatar: member.avatar || null,
        avatarShape: member.avatar_shape || 'circle', serverLevel: memberLevels.server, currentRoles,
      });
      view.userChannelMap[member.id] = shared;
    }
    return view;
  });
}

// The channels these roles open. Anyone may look that up for a group, which
// people join by themselves.
function roleChannelAccess(db, roleIds, canManage) {
  const marks = roleIds.map(() => '?').join(',');
  const groups = () => canManage || db.prepare(`SELECT id FROM roles WHERE id IN (${marks}) AND level = 0`).all(...roleIds);
  return readRows(db, [groups], valid => {
    if (!canManage && valid.length !== roleIds.length) return { error: 'You cannot view this role' };
    const opens = `FROM channel_access a JOIN channels c ON a.channel_id = ${LIST_OF} WHERE a.permission = 'see_channel' AND a.allowed = 1 AND a.role_id IN (${marks})`;
    const access = () => db.prepare(`SELECT a.role_id, c.id AS channel_id ${opens}`).all(...roleIds);
    const channels = () => db.prepare(`SELECT id, name, parent_channel_id, is_dm, is_private, position FROM channels
      WHERE is_dm = 0 AND id IN (SELECT c.id ${opens}) ORDER BY parent_channel_id IS NOT NULL, position NULLS FIRST, name`).all(...roleIds);
    return readRows(db, [access, channels], (access, channels) => ({ success: true, access, channels }));
  });
}

function registerRoleViews(socket, on, db, permissions) {
  function view(event, read, error) {
    on(event, (data, callback) => {
      function reply(result) {
        if (result === undefined) return;
        if (typeof callback === 'function') callback(result);
        else if (event === 'get-roles') {
          if (typeof data === 'function') data(result);
          else if (result.roles) socket.emit('roles-list', result.roles);
          else socket.emit('error-msg', result.error);
        }
      }
      function failed(err) {
        console.error(event + ' error:', err);
        reply({ error });
      }
      if (db.kind === 'postgres') {
        return db.withTransaction(async tx => {
          await tx.exec('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY');
          const { id } = socket.user, permissions = createAsyncPermissions(tx);
          if (!await tx.prepare('SELECT id FROM users WHERE id = ?').get(id)) return { error: 'User not found' };
          return read(tx, permissions, { id, isOwner: await permissions.isOwner(id), isAdmin: await permissions.isAdministrator(id) }, data);
        }).then(reply, failed);
      }
      let result;
      try { result = read(db, permissions, socket.user, data); }
      catch (err) { return failed(err); }
      reply(result);
    });
  }

  const canManage = (p, user) => user.isAdmin || p.userHasPermission(user.id, 'manage_roles');
  view('get-roles', db => readRows(db, [() => rolesWithPermissions(db)], roles => ({ roles })), 'Failed to load roles');

  // Your own, for when a channel gives you what your roles do not.
  view('get-role-state', (db, p, user) => p.roleState(user.id), 'Failed to load your permissions');

  view('get-channel-member-roles', (db, p, user, data) => {
    if (!data || typeof data !== 'object') return;
    const code = typeof data.code === 'string' ? data.code.trim() : '';
    // Whoever may give roles sees who holds which in the channels they are in.
    const inIt = () => db.prepare(`SELECT 1 FROM channel_members cm JOIN channels c ON c.id = cm.channel_id
      WHERE c.code = ? AND c.is_dm = 0 AND cm.user_id = ?`).get(code, user.id);
    return readRows(db, [() => canManage(p, user), () => p.userHasPermission(user.id, 'promote_user'), inIt], (manages, promotes, member) => {
      if (!manages && !(promotes && member)) return { error: 'You lack permission to see the roles in this channel' };
      if (!/^[a-f0-9]{8}$/i.test(code)) return { error: 'Invalid channel' };
      return channelMemberRoles(db, code);
    });
  }, 'Failed to load channel roles');

  view('get-perm-panel', (db, p, user) => readRows(db, [() => canManage(p, user)], allowed =>
    allowed ? permissionPanel(db) : { error: 'Only admins can manage permissions' }), 'Failed to load permissions');

  view('get-role-assignment-data', (db, p, user, data) => {
    if (!data || typeof data !== 'object') return;
    const promote = () => user.isAdmin || p.userHasPermission(user.id, 'promote_user');
    return readRows(db, [promote, () => canManage(p, user)], (canPromote, manager) => {
      if (!canPromote && !manager) return { error: 'You lack permission to manage roles' };
      return assignmentData(db, p, user, canPromote);
    });
  }, 'Failed to load role assignment data');

  view('get-role-channel-access', (db, p, user, data) => {
    if (!data || typeof data !== 'object') return;
    let ids = [];
    if (isInt(data.roleId)) ids = [data.roleId];
    else if (Array.isArray(data.roleIds)) ids = [...new Set(data.roleIds.filter(isInt))];
    if (!ids.length) return { error: 'Invalid role ID' };
    return readRows(db, [() => canManage(p, user)], allowed => roleChannelAccess(db, ids, allowed));
  }, 'Failed to load role access');
}

module.exports = { registerRoleViews, rolesWithPermissions };
