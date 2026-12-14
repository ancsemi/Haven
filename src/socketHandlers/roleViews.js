'use strict';

const { isInt } = require('./helpers');
const { reachableChannel, reachableChannelByCode } = require('./channelAccess');

function registerRoleList(socket, db) {
  // ── Get roles ───────────────────────────────────────────
  socket.on('get-roles', (data, callback) => {
    const roles = db.prepare('SELECT * FROM roles ORDER BY level DESC').all();
    const permissions = db.prepare('SELECT * FROM role_permissions').all();
    const permMap = {};
    permissions.forEach(p => {
      if (!permMap[p.role_id]) permMap[p.role_id] = [];
      permMap[p.role_id].push(p.permission);
    });
    roles.forEach(r => { r.permissions = permMap[r.id] || []; });
    if (typeof callback === 'function') callback({ roles });
    else if (typeof data === 'function') data({ roles });
    else socket.emit('roles-list', roles);
  });
}

function registerChannelMemberRoles(socket, ctx) {
  const { db, userHasPermission } = ctx;

  // ── Get channel member roles ────────────────────────────
  socket.on('get-channel-member-roles', (data, callback) => {
    if (!data || typeof data !== 'object') return;
    const cb = typeof callback === 'function' ? callback : () => {};
    if (!socket.user.isAdmin && !userHasPermission(socket.user.id, 'manage_roles')) {
      return cb({ error: 'Only admins can view channel roles' });
    }

    const code = typeof data.code === 'string' ? data.code.trim() : '';
    if (!code || !/^[a-f0-9]{8}$/i.test(code)) return cb({ error: 'Invalid channel' });

    const channel = socket.user.isAdmin
      ? db.prepare('SELECT id, name FROM channels WHERE code = ? AND is_dm = 0').get(code)
      : reachableChannelByCode(ctx, socket.user, code);
    if (!channel || channel.is_dm) return cb({ error: 'Channel not found' });

    const members = db.prepare(`
      SELECT u.id, COALESCE(u.display_name, u.username) as displayName,
             u.username as loginName, u.avatar, u.avatar_shape, u.is_admin
      FROM users u
      JOIN channel_members cm ON u.id = cm.user_id
      WHERE cm.channel_id = ?
      ORDER BY COALESCE(u.display_name, u.username)
    `).all(channel.id);

    const memberIds = members.map(m => m.id);
    const userRolesMap = {};
    if (memberIds.length > 0) {
      const placeholders = memberIds.map(() => '?').join(',');
      const roleRows = db.prepare(`
        SELECT ur.user_id, r.id as role_id, r.name, r.level, r.color, r.color2, r.color_shimmer, r.icon, ur.channel_id
        FROM user_roles ur
        JOIN roles r ON ur.role_id = r.id
        WHERE ur.user_id IN (${placeholders})
          AND (ur.channel_id IS NULL OR ur.channel_id = ?)
        ORDER BY r.level DESC
      `).all(...memberIds, channel.id);
      roleRows.forEach(row => {
        if (!userRolesMap[row.user_id]) userRolesMap[row.user_id] = [];
        userRolesMap[row.user_id].push({
          roleId: row.role_id, name: row.name, level: row.level,
          color: row.color, color2: row.color2, color_shimmer: row.color_shimmer,
          icon: row.icon, scope: row.channel_id ? 'channel' : 'server'
        });
      });
    }

    const result = members.map(m => ({
      id: m.id, displayName: m.displayName, loginName: m.loginName,
      avatar: m.avatar, avatarShape: m.avatar_shape || 'circle',
      isAdmin: !!m.is_admin, roles: userRolesMap[m.id] || []
    }));

    cb({ channelId: channel.id, channelName: channel.name, members: result });
  });
}

function registerPermissionPanel(socket, ctx, canManagePermPanel, rolesWithPerms) {
  const { db, getUserGlobalPermissions } = ctx;

  socket.on('get-perm-panel', (data, callback) => {
    const cb = typeof callback === 'function' ? callback : () => {};
    if (!canManagePermPanel(socket)) return cb({ error: 'Only admins can manage permissions' });
    try {
      const roles = rolesWithPerms();
      let users = [];
      try {
        const rows = db.prepare(`
          SELECT id, username, COALESCE(display_name, username) as displayName,
                 avatar, avatar_shape, is_admin
          FROM users
          ORDER BY is_admin DESC, displayName COLLATE NOCASE
        `).all();
        const assignments = db.prepare(`
          SELECT ur.user_id, ur.role_id FROM user_roles ur
          JOIN roles r ON r.id = ur.role_id
          WHERE ur.channel_id IS NULL AND (r.scope = 'server' OR r.scope IS NULL)
        `).all();
        const byUser = {};
        assignments.forEach(a => {
          if (!byUser[a.user_id]) byUser[a.user_id] = [];
          byUser[a.user_id].push(a.role_id);
        });
        // Exceptions made for one person: a server-wide override that says
        // something different from the role it is attached to. The Users
        // tab marks these, so a box that disagrees with the role says why.
        const exceptions = {};
        db.prepare(`
          SELECT urp.user_id, urp.permission, urp.allowed,
                 EXISTS(SELECT 1 FROM role_permissions rp WHERE rp.role_id = urp.role_id
                        AND rp.permission = urp.permission AND rp.allowed = 1) AS role_has
          FROM user_role_perms urp WHERE urp.channel_id IS NULL
        `).all().forEach(o => {
          if (!!o.allowed === !!o.role_has) return;
          if (!exceptions[o.user_id]) exceptions[o.user_id] = {};
          exceptions[o.user_id][o.permission] = !!o.allowed;
        });
        users = rows.map(u => ({
          id: u.id,
          username: u.username,
          displayName: u.displayName,
          avatar: u.avatar,
          avatarShape: u.avatar_shape || 'circle',
          isAdmin: !!u.is_admin,
          roleIds: byUser[u.id] || [],
          permissions: getUserGlobalPermissions(u.id),
          exceptions: exceptions[u.id] || {},
        }));
      } catch (userErr) {
        console.error('get-perm-panel users error:', userErr);
      }
      cb({ roles, users });
    } catch (err) {
      console.error('get-perm-panel error:', err);
      cb({ error: 'Failed to load permissions' });
    }
  });
}

function registerRoleAssignments(socket, ctx) {
  const { db, userHasPermission, getUserEffectiveLevel, getUserPermissions } = ctx;

  // ── Get role assignment data (three-pane) ───────────────
  socket.on('get-role-assignment-data', (data, callback) => {
    if (!data || typeof data !== 'object') return;
    const cb = typeof callback === 'function' ? callback : () => {};
    if (!socket.user.isAdmin && !userHasPermission(socket.user.id, 'promote_user') && !userHasPermission(socket.user.id, 'manage_roles')) {
      return cb({ error: 'You lack permission to manage roles' });
    }

    try {
      const callerId = socket.user.id;
      const callerIsAdmin = socket.user.isAdmin;
      const callerServerLevel = getUserEffectiveLevel(callerId);
      // assign-role takes a server-wide role from anyone holding Promote
      // Users server-wide, so the window offers it to them too, not only to
      // the owner (the Users tab already did).
      const callerCanServerWide = callerIsAdmin || userHasPermission(callerId, 'promote_user');

      const callerChannels = db.prepare(`
        SELECT c.id, c.name, c.code, c.parent_channel_id, c.position, c.role_gate
        FROM channels c
        JOIN channel_members cm ON c.id = cm.channel_id
        WHERE cm.user_id = ? AND c.is_dm = 0
        ORDER BY c.position, c.name
      `).all(callerId).filter(c => callerIsAdmin || ctx.roleGateAllows(callerId, c));
      const callerChannelIds = new Set(callerChannels.map(c => c.id));

      if (callerChannels.length === 0) {
        const roles = db.prepare('SELECT * FROM roles ORDER BY level DESC').all();
        const permissions = db.prepare('SELECT * FROM role_permissions').all();
        const permMap = {};
        permissions.forEach(p => { if (!permMap[p.role_id]) permMap[p.role_id] = []; permMap[p.role_id].push(p.permission); });
        roles.forEach(r => { r.permissions = permMap[r.id] || []; });
        return cb({ users: [], userChannelMap: {}, channels: [], roles, callerPerms: getUserPermissions(callerId), callerLevel: callerServerLevel, callerIsAdmin, callerCanServerWide });
      }

      const allMembers = db.prepare(`
        SELECT DISTINCT u.id, u.username, COALESCE(u.display_name, u.username) as displayName,
               u.avatar, u.avatar_shape, u.is_admin
        FROM users u
        JOIN channel_members cm ON u.id = cm.user_id
        WHERE cm.channel_id IN (${callerChannels.map(() => '?').join(',')})
          AND u.id != ?
        ORDER BY COALESCE(u.display_name, u.username)
      `).all(...callerChannels.map(c => c.id), callerIsAdmin ? -1 : callerId);

      const users = [];
      const userChannelMap = {};
      for (const m of allMembers) {
        // The admin is listed so they can manage their own roles; nobody
        // else sees themselves or any admin here.
        if (m.is_admin && m.id !== callerId) continue;
        const userServerLevel = getUserEffectiveLevel(m.id);
        if (!callerIsAdmin && userServerLevel >= callerServerLevel) continue;

        const uChans = db.prepare(`
          SELECT cm.channel_id FROM channel_members cm
          WHERE cm.user_id = ? AND cm.channel_id IN (${callerChannels.map(() => '?').join(',')})
        `).all(m.id, ...callerChannels.map(c => c.id));

        const sharedChannels = [];
        for (const uc of uChans) {
          const callerChanLevel = getUserEffectiveLevel(callerId, uc.channel_id);
          const userChanLevel = getUserEffectiveLevel(m.id, uc.channel_id);
          if (callerIsAdmin || callerChanLevel > userChanLevel) {
            sharedChannels.push(uc.channel_id);
          }
        }
        if (sharedChannels.length === 0 && !callerIsAdmin) continue;

        const currentRoles = db.prepare(`
          SELECT ur.role_id, ur.channel_id, r.name, r.level, r.color, r.color2, r.color_shimmer
          FROM user_roles ur
          JOIN roles r ON ur.role_id = r.id
          WHERE ur.user_id = ?
          GROUP BY ur.role_id, COALESCE(ur.channel_id, -1)
        `).all(m.id).filter(cr => callerIsAdmin || cr.channel_id == null || callerChannelIds.has(cr.channel_id));

        // Compute effective permissions per (role, channel) so the RAC can
        // re-display the user's actual saved customisations on reopen
        // instead of always falling back to the role's defaults.
        // Not caught here: showing role defaults in place of this person's
        // saved customisations would overwrite them on save, so a failed read
        // fails the whole request (the catch below logs it and tells the user).
        const userOverrides = db.prepare(
          'SELECT role_id, channel_id, permission, allowed FROM user_role_perms WHERE user_id = ?'
        ).all(m.id);

        for (const cr of currentRoles) {
          const basePerms = db.prepare(
            'SELECT permission FROM role_permissions WHERE role_id = ? AND allowed = 1'
          ).all(cr.role_id).map(r => r.permission);
          const effective = new Set(basePerms);
          for (const ov of userOverrides) {
            if (ov.role_id !== cr.role_id) continue;
            const ovChan = ov.channel_id == null ? null : ov.channel_id;
            const crChan = cr.channel_id == null ? null : cr.channel_id;
            if (ovChan !== crChan) continue;
            if (ov.allowed === 1) effective.add(ov.permission);
            else if (ov.allowed === 0) effective.delete(ov.permission);
          }
          cr.effectivePerms = [...effective];
        }

        users.push({
          id: m.id, username: m.username, displayName: m.displayName,
          avatar: m.avatar || null, avatarShape: m.avatar_shape || 'circle',
          serverLevel: userServerLevel, currentRoles
        });
        userChannelMap[m.id] = sharedChannels;
      }

      const channelsWithHierarchy = callerChannels.map(c => ({
        id: c.id, name: c.name, code: c.code,
        parentId: c.parent_channel_id, position: c.position
      }));

      const roles = db.prepare('SELECT * FROM roles ORDER BY level DESC').all();
      const permissions = db.prepare('SELECT * FROM role_permissions').all();
      const permMap = {};
      permissions.forEach(p => { if (!permMap[p.role_id]) permMap[p.role_id] = []; permMap[p.role_id].push(p.permission); });
      roles.forEach(r => { r.permissions = permMap[r.id] || []; });

      const callerPerms = getUserPermissions(callerId);

      cb({
        users, userChannelMap, channels: channelsWithHierarchy,
        roles, callerPerms, callerLevel: callerServerLevel, callerIsAdmin, callerCanServerWide
      });
    } catch (err) {
      console.error('get-role-assignment-data error:', err);
      cb({ error: 'Failed to load role assignment data' });
    }
  });
}

function registerRoleChannelAccess(socket, ctx) {
  const { db, userHasPermission } = ctx;

  // ── Role channel access ─────────────────────────────────
  socket.on('get-role-channel-access', (data, callback) => {
    if (!data || typeof data !== 'object') return;
    const cb = typeof callback === 'function' ? callback : () => {};

    // Accept single roleId or multiple roleIds (capped to prevent oversized SQL IN clauses).
    let roleIds;
    if (isInt(data.roleId)) {
      roleIds = [data.roleId];
    } else if (Array.isArray(data.roleIds)) {
      roleIds = [...new Set(data.roleIds.map(id => isInt(id) ? id : null).filter(id => id !== null))].slice(0, 200);
    } else {
      return cb({ error: 'Invalid role ID' });
    }

    if (!roleIds.length) return cb({ error: 'Invalid role ID' });

    const canManageRoles = socket.user.isAdmin || userHasPermission(socket.user.id, 'manage_roles');
    let linkedRoleIds = null;
    // Non-role-managers may only inspect level-0 groups.
    if (!canManageRoles) {
      const placeholders = roleIds.map(() => '?').join(',');
      const validRoles = db.prepare(`SELECT id, link_channel_access FROM roles WHERE id IN (${placeholders}) AND level = 0`).all(...roleIds);

      if (validRoles.length !== roleIds.length) {
        return cb({ error: 'You cannot view this role' });
      }
      linkedRoleIds = new Set(validRoles.filter(r => r.link_channel_access).map(r => r.id));
    }

    const placeholders = roleIds.map(() => '?').join(',');
    let rows = db.prepare(`SELECT role_id, channel_id, grant_on_promote, revoke_on_demote FROM role_channel_access WHERE role_id IN (${placeholders})`).all(...roleIds);
    const rawChannels = db.prepare(`SELECT id, name, parent_channel_id, is_dm, is_private, code_visibility, role_gate, position FROM channels WHERE is_dm = 0 ORDER BY parent_channel_id IS NOT NULL, position, name`).all();
    const byId = new Map(rawChannels.map(c => [c.id, c]));
    const isHiddenOrPrivate = (ch) => {
      const seen = new Set();
      let cur = ch;
      while (cur && !seen.has(cur.id)) {
        seen.add(cur.id);
        if (cur.is_private === 1 || cur.code_visibility === 'private') return true;
        cur = cur.parent_channel_id ? byId.get(cur.parent_channel_id) : null;
      }
      return false;
    };

    let channels = rawChannels;
    if (!socket.user.isAdmin) {
      if (canManageRoles) {
        channels = rawChannels.filter(c => !!reachableChannel(ctx, socket.user, c.id));
        const visibleIds = new Set(channels.map(c => c.id));
        rows = rows.filter(r => visibleIds.has(r.channel_id));
      } else {
        // A regular member asking what a group would give them only sees
        // channels actively granted by linked groups that are reachable or
        // public and permitted by their role gates.
        rows = rows.filter(r => r.grant_on_promote && linkedRoleIds.has(r.role_id));
        const granted = new Set(rows.map(r => r.channel_id));
        channels = rawChannels.filter(c => granted.has(c.id)
          && (!!reachableChannel(ctx, socket.user, c.id) || (!isHiddenOrPrivate(c) && ctx.roleGateAllows(socket.user.id, c))));
        const visibleIds = new Set(channels.map(c => c.id));
        rows = rows.filter(r => visibleIds.has(r.channel_id));
      }
    }
    const cleanChannels = channels.map(({ id, name, parent_channel_id, is_dm, is_private, position }) => ({
      id, name, parent_channel_id, is_dm, is_private, position
    }));
    cb({ success: true, access: rows, channels: cleanChannels });
  });
}

module.exports = { registerRoleList, registerChannelMemberRoles, registerPermissionPanel, registerRoleAssignments, registerRoleChannelAccess };
