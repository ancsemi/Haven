'use strict';

const bcrypt = require('bcryptjs');
const OTPAuth = require('otpauth');
const { isString, isInt, VALID_ROLE_PERMS, roleMenuContent } = require('./helpers');
const { seedDefaultRoles, createAdminRole, grantAdminRole } = require('../roleDefaults');
const createRoleRefresh = require('./roleRefresh');
const { reachableChannel } = require('./channelAccess');
const picks = require('../roleMenuPicks');
const { isUsableEmoji } = require('../builtinEmojis');

module.exports = function register(socket, ctx) {
  const {
    io, db, state, userHasPermission, getUserEffectiveLevel,
    getUserPermissions, getUserGlobalPermissions, getUserRoles, getUserHighestRole,
    emitOnlineUsers, broadcastChannelLists, getEnrichedChannels,
    transferAdminRef, HAVEN_VERSION, logAudit
  } = ctx;
  const { channelUsers } = state;
  const _audit = (typeof logAudit === 'function') ? logAudit : () => {};

  // A role color is a short hex code (#abc or #aabbcc); anything else is
  // stored as no color.
  const reachableNonDm = (channelId) => {
    const ch = reachableChannel(ctx, socket.user, channelId);
    return !!ch && !ch.is_dm;
  };

  const safeRoleColor = (c) => (isString(c, 4, 7) && /^#[0-9a-fA-F]{3,6}$/.test(c)) ? c : null;

  // ── Helper: apply role-linked channel access ────────────
  function applyRoleChannelAccess(roleId, userId, direction) {
    const role = db.prepare('SELECT link_channel_access FROM roles WHERE id = ?').get(roleId);
    if (!role || !role.link_channel_access) return;

    const col = direction === 'grant' ? 'grant_on_promote' : 'revoke_on_demote';
    // Never a DM, whatever an older version let someone store.
    const channelRows = db.prepare(
      `SELECT rca.channel_id FROM role_channel_access rca JOIN channels c ON c.id = rca.channel_id WHERE rca.role_id = ? AND rca.${col} = 1 AND c.is_dm = 0`
    ).all(roleId);

    if (direction === 'grant') {
      const ins = db.prepare('INSERT OR IGNORE INTO channel_members (channel_id, user_id) VALUES (?, ?)');
      channelRows.forEach(r => ins.run(r.channel_id, userId));
    } else {
      const del = db.prepare('DELETE FROM channel_members WHERE channel_id = ? AND user_id = ?');
      const codeOf = db.prepare('SELECT code FROM channels WHERE id = ?');
      const lost = [];
      channelRows.forEach(r => {
        if (del.run(r.channel_id, userId).changes) lost.push(codeOf.get(r.channel_id)?.code);
      });
      // Out of the rooms and calls too, or the live feed carries on.
      const holder = db.prepare('SELECT is_admin FROM users WHERE id = ?').get(userId);
      if (!(holder && holder.is_admin)) ctx.liveAccess?.cutOff(userId, lost, 'You no longer have access to this channel');
    }

    for (const [, s] of io.sockets.sockets) {
      if (s.user && s.user.id === userId) {
        s.emit('channels-list', getEnrichedChannels(userId, s.user.isAdmin, (room) => s.join(room)));
      }
    }
  }

  // Expose on ctx so other modules can use it if needed
  ctx.applyRoleChannelAccess = applyRoleChannelAccess;

  // Live refresh for people whose roles changed (roleRefresh.js). Made once
  // in index.js; a handler set up on its own (tests) makes its own.
  const { roleGrantsSeeAll, pushChannelList, syncSeeAllMemberships, pushUserRoleState, refreshRoleHolders } = ctx.roleRefresh || createRoleRefresh(ctx);

  // Same, plus a member-list refresh everywhere (role badges/ordering change).
  function refreshUserRoles(userId) {
    pushUserRoleState(userId);
    pushUploadCap(userId);
    syncRoleGateRooms(userId);
    // Only the member lists this person appears in: rebuilding every channel's
    // list on each change let anyone keep the whole server rebuilding.
    const theirs = new Set(db.prepare(
      'SELECT c.code FROM channels c JOIN channel_members cm ON cm.channel_id = c.id WHERE cm.user_id = ?'
    ).all(userId).map(r => r.code));
    for (const [code] of channelUsers) { if (theirs.has(code)) emitOnlineUsers(code); }
  }

  // The client sizes its upload pre-checks from this; a role change can move it.
  function pushUploadCap(userId) {
    const cap = ctx.getUserUploadMb(userId);
    for (const [, s] of io.sockets.sockets) {
      if (s.user && s.user.id === userId) s.emit('server-setting-changed', { key: 'max_upload_mb_effective', value: String(cap) });
    }
  }

  // Role-gated channels: a role change can open or close them for this user.
  // Holding the required roles is membership (#5649), so the rows follow the
  // roles; then leave the rooms they lost and push a fresh list either way.
  function syncRoleGateRooms(userId) {
    const gated = db.prepare('SELECT id, code, role_gate FROM channels WHERE role_gate IS NOT NULL').all();
    if (!gated.length) return;
    const row = db.prepare('SELECT is_admin FROM users WHERE id = ?').get(userId);
    if (row && row.is_admin) return;
    try { ctx.syncRoleGateMemberships({ userId }); } catch (err) { console.error('role gate membership sync failed:', err.message); }
    const lost = gated.filter(ch => !ctx.roleGateAllows(userId, ch)).map(ch => ch.code);
    ctx.liveAccess?.cutOff(userId, lost, 'This channel needs a role you do not hold');
    pushChannelList(userId);
  }

  // ── Self-assign roles (role menus) ──────────────────────
  // A role menu is a message that lists roles with an emoji each. Reacting
  // with the emoji, or clicking the button under the message, gives the
  // reader the role; taking the reaction back, or clicking again, drops it.
  function readRoleMenu(row) {
    try {
      const data = JSON.parse(row.data || '{}');
      const entries = Array.isArray(data.roles) ? data.roles : [];
      if (!entries.length) return [];
      const ph = entries.map(() => '?').join(',');
      const roles = db.prepare(`SELECT id, name, color, color2, color_shimmer, icon, level FROM roles WHERE id IN (${ph})`).all(...entries.map(e => e.roleId));
      return entries.map(e => {
        const r = roles.find(x => x.id === e.roleId);
        return r ? { id: r.id, name: r.name, color: r.color, color2: r.color2, color_shimmer: r.color_shimmer, icon: r.icon, emoji: e.emoji } : null;
      }).filter(Boolean);
    } catch { return []; }
  }
  // Who picked each role, for the button tooltip: the first 20 names and a
  // count. A role hidden on profile cards (#5822) keeps its holders hidden
  // here too, since everyone in the channel sees this list.
  const PICKERS_FROM = 'FROM reactions x JOIN user_roles ur ON ur.user_id = x.user_id AND ur.role_id = ? AND ur.channel_id IS NULL JOIN users u ON u.id = x.user_id WHERE x.message_id = ? AND x.emoji = ?';
  const rolePickers = (row) => {
    const roles = readRoleMenu(row);
    if (!roles.length) return {};
    const hidden = new Set(db.prepare(`SELECT id FROM roles WHERE show_on_profile = 0 AND id IN (${roles.map(() => '?').join(',')})`).all(...roles.map(r => r.id)).map(r => r.id));
    const names = db.prepare(`SELECT COALESCE(u.display_name, u.username) AS name ${PICKERS_FROM} ORDER BY x.id LIMIT 20`);
    const count = db.prepare(`SELECT COUNT(*) AS n ${PICKERS_FROM}`);
    return Object.fromEntries(roles.filter(r => !hidden.has(r.id)).map(r => {
      const args = [r.id, row.message_id, r.emoji];
      return [r.id, { names: names.all(...args).map(x => x.name), total: count.get(...args).n }];
    }));
  };
  ctx.emitRolePickers = (code, messageId) => {
    const row = db.prepare('SELECT * FROM role_menus WHERE message_id = ?').get(messageId);
    if (row) io.to(`channel:${code}`).emit('role-menu-pickers', { channelCode: code, messageId, pickers: rolePickers(row) });
  };
  ctx.buildRoleMenu = (row, viewerId) => {
    const roles = readRoleMenu(row);
    if (!roles.length) return null;
    const held = db.prepare('SELECT role_id FROM user_roles WHERE user_id = ? AND channel_id IS NULL').all(viewerId).map(r => r.role_id);
    const maxPicks = picks.maxPicksOf(row);
    return { title: row.title || '', roles, held: roles.filter(r => held.includes(r.id)).map(r => r.id), pickers: rolePickers(row), ...(maxPicks ? { maxPicks } : {}) };
  };

  // Taking a role from a menu with a pick limit (#5800, src/roleMenuPicks.js):
  // drops what the limit says goes, chips included, or returns the refusal.
  function applyPickLimit(user, row, roleId) {
    const maxPicks = picks.maxPicksOf(row);
    if (!maxPicks) return null;
    const entries = readRoleMenu(row);
    const mine = new Set(db.prepare('SELECT role_id FROM user_roles WHERE user_id = ? AND channel_id IS NULL').all(user.id).map(r => r.role_id));
    const plan = picks.planPick({ held: entries.filter(e => mine.has(e.id)).map(e => e.id), roleId, maxPicks });
    if (plan.error) return plan.error;
    for (const dropId of plan.drop) {
      if (!setSelfRole(user.id, dropId, false, row.created_by)) continue;
      const entry = entries.find(e => e.id === dropId);
      if (entry) db.prepare('DELETE FROM reactions WHERE message_id = ? AND user_id = ? AND emoji = ?').run(row.message_id, user.id, entry.emoji);
      notifySelfRole(user.id, row.message_id, dropId, false);
      auditSelfRole(user, dropId, false, row.message_id);
    }
    return null;
  }
  // A role can open channels. A guest sees only the channels the admin chose
  // for guests, and a bot only what it was given.
  const maySelfAssign = (user) => !user.isGuest && !user.botAccount;
  function setSelfRole(userId, roleId, held, grantedBy) {
    const has = db.prepare('SELECT 1 FROM user_roles WHERE user_id = ? AND role_id = ? AND channel_id IS NULL').get(userId, roleId);
    if (held && !has) {
      db.prepare('INSERT INTO user_roles (user_id, role_id, channel_id, granted_by) VALUES (?, ?, NULL, ?)').run(userId, roleId, grantedBy);
      applyRoleChannelAccess(roleId, userId, 'grant');
      if (roleGrantsSeeAll(roleId)) pushChannelList(userId);
    } else if (!held && has) {
      applyRoleChannelAccess(roleId, userId, 'revoke');
      db.prepare('DELETE FROM user_roles WHERE user_id = ? AND role_id = ? AND channel_id IS NULL').run(userId, roleId);
      db.prepare('DELETE FROM user_role_perms WHERE user_id = ? AND role_id = ? AND channel_id IS NULL AND allowed = 1').run(userId, roleId);
      syncSeeAllMemberships(userId);
    } else return false;
    refreshUserRoles(userId);
    return true;
  }
  function notifySelfRole(target, messageId, roleId, held) {
    for (const [, s] of io.sockets.sockets) {
      if (s.user && s.user.id === target) s.emit('self-role-updated', { messageId, roleId, held });
    }
  }
  ctx.applySelfRoleReaction = (sock, messageId, emoji, held) => {
    const row = db.prepare('SELECT * FROM role_menus WHERE message_id = ?').get(messageId);
    if (!row) return;
    const entry = readRoleMenu(row).find(r => r.emoji === emoji);
    if (!entry) return;
    // Taking a role needs the poster to still be able to give it. Letting go
    // of one is always allowed.
    if (held && roleGrantRefusal(entry.id, row.created_by)) return;
    if (held && row.created_by === sock.user.id && !sock.user.isAdmin) return;
    if (held && !maySelfAssign(sock.user)) return;
    if (held) {
      const refusal = applyPickLimit(sock.user, row, entry.id);
      if (refusal) {
        // The reaction just added stays only if it gives the role.
        db.prepare('DELETE FROM reactions WHERE message_id = ? AND user_id = ? AND emoji = ?').run(messageId, sock.user.id, emoji);
        const ch = db.prepare('SELECT code FROM channels WHERE id = ?').get(row.channel_id);
        if (ch) io.to(`channel:${ch.code}`).emit('reactions-updated', { channelCode: ch.code, messageId, reactions: messageReactions(messageId) });
        sock.emit('error-msg', refusal);
        return;
      }
    }
    if (setSelfRole(sock.user.id, entry.id, held, row.created_by)) {
      notifySelfRole(sock.user.id, messageId, entry.id, held);
      auditSelfRole(sock.user, entry.id, held, messageId);
    }
  };
  function auditSelfRole(user, roleId, held, messageId) {
    const r = db.prepare('SELECT name FROM roles WHERE id = ?').get(roleId);
    _audit({ actor: user, action: held ? 'role_self_take' : 'role_self_drop',
      target_type: 'user', target_id: user.id, target_name: user.displayName || user.username,
      details: { roleId, roleName: r ? r.name : null, messageId } });
  }

  // The role/emoji pairs of a menu, checked for this user: known roles only,
  // no repeats, and nothing at or above the poster's own level. Shared by
  // posting a menu and editing one (#5644).
  // A role manager acts only on people ranked below them: never an admin
  // (getUserEffectiveLevel reports 100 for one), never a peer or anyone
  // higher. The interface hid those people; the server did not check, so a
  // Mod could strip or reshape another Mod's or a higher staffer's roles.
  function canActOnUser(targetId, channelId = null) {
    if (socket.user.isAdmin) return true;
    return getUserEffectiveLevel(targetId, channelId) < getUserEffectiveLevel(socket.user.id, channelId);
  }

  // What makes a role safe to hand out for someone who is not the admin, or
  // null when it is. Below their level is not enough: a lower role can carry
  // permissions they do not have (an admin may have given it Manage Server)
  // or put its holders into channels they are not in, and handing it out, or
  // taking it themselves from a role menu, passed those on.
  const ADMIN_ONLY_PERMS = ['transfer_admin', 'manage_roles', 'manage_server', 'delete_channel', 'view_all_channels'];
  // Making a role automatic hands it to every new account and member, and
  // takes the automatic flag off whichever role had it. Someone other than the
  // admin may do that, and undo it, only with roles they could hand out
  // themselves, the role being replaced included.
  function autoRoleRefusal(roleId) {
    if (socket.user.isAdmin) return null;
    if (roleId && roleGrantRefusal(roleId)) return 'You can only make a role automatic, or stop it being automatic, if you could give it out yourself';
    const current = db.prepare('SELECT id FROM roles WHERE auto_assign = 1').get();
    if (current && current.id !== roleId && roleGrantRefusal(current.id)) {
      return 'The current automatic role is one you could not give out, so only the admin can replace it';
    }
    return null;
  }

  function roleGrantRefusal(roleId, granterId = socket.user.id) {
    const granter = db.prepare('SELECT is_admin FROM users WHERE id = ?').get(granterId);
    if (granter && granter.is_admin) return null;
    const role = db.prepare('SELECT id, name, level FROM roles WHERE id = ?').get(roleId);
    if (!role) return 'Role not found';
    const level = getUserEffectiveLevel(granterId);
    if (role.level >= level) return `${role.name} is not below your level (${level})`;
    const mine = new Set(getUserGlobalPermissions(granterId));
    const perms = db.prepare('SELECT permission FROM role_permissions WHERE role_id = ? AND allowed = 1').all(roleId).map(r => r.permission);
    const lacking = perms.filter(p => ADMIN_ONLY_PERMS.includes(p) || !(mine.has('*') || mine.has(p)));
    if (lacking.length) return `${role.name} carries permissions you do not have (${lacking.join(', ')})`;
    const outside = db.prepare(`
      SELECT 1 FROM role_channel_access rca
      WHERE rca.role_id = ? AND rca.channel_id NOT IN (SELECT channel_id FROM channel_members WHERE user_id = ?)
      LIMIT 1
    `).get(roleId, granterId);
    if (outside) return `${role.name} opens channels you are not in`;
    // Holding a role also makes you a member of every channel gated on it.
    for (const ch of db.prepare('SELECT id, role_gate FROM channels WHERE role_gate IS NOT NULL AND is_dm = 0').all()) {
      const gate = ctx.parseRoleGate(ch.role_gate);
      if (!gate || !gate.roles.includes(roleId)) continue;
      const inIt = db.prepare('SELECT 1 FROM channel_members WHERE channel_id = ? AND user_id = ?').get(ch.id, granterId);
      if (!inIt || !ctx.roleGateAllows(granterId, ch)) return `${role.name} opens channels you are not in`;
    }
    return null;
  }
  ctx.roleGrantRefusal = (roleId) => roleGrantRefusal(roleId);
  // Turning on a role's channel link puts every holder into its channels, so
  // someone other than the admin may only do it when they can reach each of
  // them. Any error refuses.
  function linkRefusal(roleId) {
    if (socket.user.isAdmin) return null;
    try {
      const rows = db.prepare('SELECT channel_id FROM role_channel_access WHERE role_id = ? AND grant_on_promote = 1').all(roleId);
      for (const r of rows) {
        const ch = reachableChannel(ctx, socket.user, r.channel_id);
        if (!ch || ch.is_dm) return 'This role opens channels you are not in';
      }
      return null;
    } catch (err) {
      console.warn('[roles] link check failed, refusing:', err.message);
      return 'Could not check this role\'s channels';
    }
  }
  // The highest level anyone holds a role at, per-person custom levels
  // included. Editing or deleting the role changes things for that person.
  function roleTopHolderLevel(roleId) {
    const row = db.prepare(`
      SELECT MAX(COALESCE(ur.custom_level, r.level)) AS top
      FROM user_roles ur JOIN roles r ON r.id = ur.role_id WHERE ur.role_id = ?
    `).get(roleId);
    return row && row.top != null ? row.top : -1;
  }

  // What a menu stores: its roles, and its pick limit when it has one.
  function menuData(entries, maxPicks) {
    const limit = picks.cleanMaxPicks(maxPicks, entries.length);
    return { roles: entries.map(e => ({ roleId: e.roleId, emoji: e.emoji })), ...(limit ? { maxPicks: limit } : {}) };
  }
  function roleMenuEntries(raw) {
    const wanted = Array.isArray(raw) ? raw.slice(0, 20) : [];
    const myLevel = socket.user.isAdmin ? 100 : getUserEffectiveLevel(socket.user.id);
    const seen = new Set();
    const entries = [];
    for (const e of wanted) {
      const roleId = isInt(e && e.roleId) ? e.roleId : null;
      // A Unicode emoji, or a named one (Haven's own or the server's custom).
      const emoji = isString(e && e.emoji, 1, 70) && isUsableEmoji(db, e.emoji) ? e.emoji : null;
      if (!roleId || !emoji || seen.has(roleId) || seen.has(emoji)) continue;
      const role = db.prepare('SELECT id, name, level FROM roles WHERE id = ?').get(roleId);
      if (!role) continue;
      if (!socket.user.isAdmin && role.level >= myLevel) return { error: `${role.name} is not below your level (${myLevel})` };
      const refusal = roleGrantRefusal(roleId);
      if (refusal) return { error: refusal };
      seen.add(roleId); seen.add(emoji);
      entries.push({ roleId, emoji, name: role.name });
    }
    if (!entries.length) return { error: 'Pick at least one role with an emoji' };
    return { entries };
  }
  function canManageRoleMenus() {
    return socket.user.isAdmin || userHasPermission(socket.user.id, 'manage_roles') || userHasPermission(socket.user.id, 'promote_user');
  }
  // A posted menu is a message that keeps its author's name, so only its
  // author, an admin, or someone in its channel who outranks the author may
  // read it back for editing or change it.
  // A role menu is a message, so posting or rewriting one takes what posting
  // does: reaching the channel, no timeout, the read-only rule, the wait for
  // new accounts and the link policy. Returns an error string, or null.
  // Any error refuses.
  const { refuseYoungAccount } = require('./postingWait')(socket, ctx);
  function menuPostRefusal(channelId, text) {
    try {
      const ch = reachableChannel(ctx, socket.user, channelId);
      if (!ch || ch.is_dm) return 'Not a member of this channel';
      if (!socket.user.isAdmin) {
        const muted = db.prepare("SELECT 1 FROM mutes WHERE user_id = ? AND expires_at > datetime('now') LIMIT 1").get(socket.user.id);
        if (muted) return 'You are in a timeout';
        if (ch.read_only === 1 && !userHasPermission(socket.user.id, 'read_only_override', ch.id)) return 'This channel is read-only';
      }
      if (refuseYoungAccount(ch.id)) return 'New accounts have to wait before posting';
      if (text && ctx.enforceAutomod && ctx.enforceAutomod(text, { surface: 'message', channelId: ch.id })) return 'That message was blocked';
      return null;
    } catch (err) {
      console.warn('[role-menu] posting check failed, refusing:', err.message);
      return 'Could not post the role menu';
    }
  }

  function canEditRoleMenu(channelId, createdBy) {
    if (socket.user.isAdmin || createdBy === socket.user.id) return true;
    if (!db.prepare('SELECT 1 FROM channel_members WHERE channel_id = ? AND user_id = ?').get(channelId, socket.user.id)) return false;
    return getUserEffectiveLevel(socket.user.id) > getUserEffectiveLevel(createdBy || 0);
  }
  function messageReactions(messageId) {
    return db.prepare(`
      SELECT r.emoji, r.user_id, COALESCE(u.display_name, u.username) as username FROM reactions r
      JOIN users u ON r.user_id = u.id WHERE r.message_id = ? ORDER BY r.id
    `).all(messageId);
  }

  // What a posted menu holds, for the editor to start from (#5644).
  socket.on('get-role-menu', (data, callback) => {
    const cb = typeof callback === 'function' ? callback : () => {};
    if (!data || typeof data !== 'object' || !isInt(data.messageId)) return cb({ error: 'Invalid request' });
    if (!canManageRoleMenus()) return cb({ error: 'You lack permission to hand out roles' });
    const row = db.prepare(`
      SELECT rm.message_id, rm.title, rm.data, rm.channel_id, rm.created_by, m.content, c.code
      FROM role_menus rm JOIN messages m ON m.id = rm.message_id JOIN channels c ON c.id = rm.channel_id
      WHERE rm.message_id = ?
    `).get(data.messageId);
    if (!row || !canEditRoleMenu(row.channel_id, row.created_by)) return cb({ error: 'That role menu is gone' });
    let roles = [];
    try { roles = JSON.parse(row.data || '{}').roles || []; } catch { /* malformed row: start empty */ }
    cb({
      messageId: row.message_id, channelCode: row.code, title: row.title || '', content: row.content || '',
      roles: roles.filter(r => r && isInt(r.roleId)).map(r => ({ roleId: r.roleId, emoji: String(r.emoji || '') })),
      maxPicks: picks.maxPicksOf(row),
    });
  });

  // Change the roles, emojis and text of a menu that is already posted. The
  // message is edited in place, so the buttons and chips people already see
  // update where they are (#5644).
  socket.on('update-role-menu', (data, callback) => {
    const cb = typeof callback === 'function' ? callback : () => {};
    if (!data || typeof data !== 'object' || !isInt(data.messageId)) return cb({ error: 'Invalid request' });
    if (!canManageRoleMenus()) return cb({ error: 'You lack permission to hand out roles' });
    const row = db.prepare('SELECT rm.*, c.code FROM role_menus rm JOIN channels c ON c.id = rm.channel_id WHERE rm.message_id = ?').get(data.messageId);
    if (!row || !canEditRoleMenu(row.channel_id, row.created_by)) return cb({ error: 'That role menu is gone' });
    const parsed = roleMenuEntries(data.roles);
    if (parsed.error) return cb({ error: parsed.error });
    const { sanitizeText } = require('./helpers');
    const maxChars = parseInt(db.prepare("SELECT value FROM server_settings WHERE key = 'max_message_chars'").get()?.value, 10) || 2000;
    const custom = isString(data.content, 1, maxChars) ? sanitizeText(data.content.trim()) : '';
    const content = custom || roleMenuContent(row.title, parsed.entries);
    const editRefusal = menuPostRefusal(row.channel_id, content);
    if (editRefusal) return cb({ error: editRefusal });
    if (db.prepare('SELECT is_archived FROM messages WHERE id = ?').get(row.message_id)?.is_archived) {
      return cb({ error: 'This message is protected. Unprotect it first.' });
    }
    const before = readRoleMenu(row).map(r => r.emoji);
    const after = parsed.entries.map(e => e.emoji);
    try {
      db.transaction(() => {
        db.prepare('UPDATE role_menus SET data = ? WHERE message_id = ?')
          .run(JSON.stringify(menuData(parsed.entries, data.maxPicks)), row.message_id);
        db.prepare("UPDATE messages SET content = ?, edited_at = datetime('now') WHERE id = ?").run(content, row.message_id);
        // A chip for an emoji that left the menu was only ever a role toggle,
        // so it goes; a new emoji gets a seed chip so there is one to click.
        const del = db.prepare('DELETE FROM reactions WHERE message_id = ? AND emoji = ?');
        before.filter(e => !after.includes(e)).forEach(e => del.run(row.message_id, e));
        const seed = db.prepare('INSERT OR IGNORE INTO reactions (message_id, user_id, emoji) VALUES (?, ?, ?)');
        parsed.entries.forEach(e => seed.run(row.message_id, socket.user.id, e.emoji));
      })();
    } catch (err) {
      console.error('update-role-menu error:', err);
      return cb({ error: 'Failed to update the role menu' });
    }
    const fresh = db.prepare('SELECT * FROM role_menus WHERE message_id = ?').get(row.message_id);
    io.to(`channel:${row.code}`).emit('message-edited', { channelCode: row.code, messageId: row.message_id, content, editedAt: new Date().toISOString() });
    io.to(`channel:${row.code}`).emit('reactions-updated', { channelCode: row.code, messageId: row.message_id, reactions: messageReactions(row.message_id) });
    for (const [, s] of io.sockets.sockets) {
      if (!s.user || !s.rooms.has(`channel:${row.code}`)) continue;
      s.emit('role-menu-updated', { channelCode: row.code, messageId: row.message_id, roleMenu: ctx.buildRoleMenu(fresh, s.user.id) });
    }
    cb({ success: true });
    _audit({ actor: socket.user, action: 'role_menu_update',
      target_type: 'channel', target_id: row.channel_id, target_name: row.code,
      details: { messageId: row.message_id, roles: parsed.entries.map(e => ({ roleId: e.roleId, emoji: e.emoji })) } });
  });

  socket.on('create-role-menu', (data, callback) => {
    const cb = typeof callback === 'function' ? callback : () => {};
    if (!data || typeof data !== 'object') return cb({ error: 'Invalid request' });
    if (!canManageRoleMenus()) {
      return cb({ error: 'You lack permission to hand out roles' });
    }
    const code = typeof data.code === 'string' ? data.code.trim() : '';
    if (!/^[a-f0-9]{8}$/i.test(code)) return cb({ error: 'Invalid channel' });
    const channel = db.prepare('SELECT id, name, code FROM channels WHERE code = ? AND is_dm = 0').get(code);
    if (!channel) return cb({ error: 'Channel not found' });
    const { sanitizeText } = require('./helpers');
    const title = isString(data.title, 0, 120) ? sanitizeText(data.title.trim()) : '';
    const parsed = roleMenuEntries(data.roles);
    if (parsed.error) return cb({ error: parsed.error });
    const entries = parsed.entries;
    const content = roleMenuContent(title, entries);
    const postRefusal = menuPostRefusal(channel.id, content);
    if (postRefusal) return cb({ error: postRefusal });
    try {
      const result = db.prepare('INSERT INTO messages (channel_id, user_id, content) VALUES (?, ?, ?)').run(channel.id, socket.user.id, content);
      const messageId = result.lastInsertRowid;
      db.prepare('INSERT INTO role_menus (message_id, channel_id, created_by, title, data) VALUES (?, ?, ?, ?, ?)')
        .run(messageId, channel.id, socket.user.id, title, JSON.stringify(menuData(entries, data.maxPicks)));
      // Seed one reaction per emoji so the chips are there to click; the
      // poster's own click does not hand them the role (see applySelfRoleReaction
      // needing a real socket event for that).
      const seed = db.prepare('INSERT OR IGNORE INTO reactions (message_id, user_id, emoji) VALUES (?, ?, ?)');
      entries.forEach(e => seed.run(messageId, socket.user.id, e.emoji));
      const reactions = db.prepare(`
        SELECT r.emoji, r.user_id, COALESCE(u.display_name, u.username) as username FROM reactions r
        JOIN users u ON r.user_id = u.id WHERE r.message_id = ? ORDER BY r.id
      `).all(messageId);
      const row = db.prepare('SELECT * FROM role_menus WHERE message_id = ?').get(messageId);
      const base = {
        id: messageId, content, created_at: new Date().toISOString(),
        username: socket.user.displayName, user_id: socket.user.id,
        avatar: socket.user.avatar || null, avatar_shape: socket.user.avatar_shape || 'circle',
        border: socket.user.border || null, borderTransform: socket.user.borderTransform || null,
        animateProfile: socket.user.animate_profile || 'trigger',
        reply_to: null, replyContext: null, reactions, edited_at: null, thread: null
      };
      // Every reader gets their own "held" list, so this goes out per socket.
      for (const [, s] of io.sockets.sockets) {
        if (!s.user || !s.rooms.has(`channel:${code}`)) continue;
        s.emit('new-message', { channelCode: code, message: { ...base, roleMenu: ctx.buildRoleMenu(row, s.user.id) } });
      }
      cb({ success: true, messageId });
      _audit({ actor: socket.user, action: 'role_menu_create',
        target_type: 'channel', target_id: channel.id, target_name: channel.name,
        details: { messageId, roles: entries.map(e => ({ roleId: e.roleId, emoji: e.emoji })) } });
    } catch (err) {
      console.error('create-role-menu error:', err);
      cb({ error: 'Failed to post the role menu' });
    }
  });

  socket.on('toggle-self-role', (data, callback) => {
    const cb = typeof callback === 'function' ? callback : () => {};
    if (!data || typeof data !== 'object') return cb({ error: 'Invalid request' });
    const messageId = isInt(data.messageId) ? data.messageId : null;
    const roleId = isInt(data.roleId) ? data.roleId : null;
    if (!messageId || !roleId) return cb({ error: 'Invalid request' });
    const row = db.prepare('SELECT * FROM role_menus WHERE message_id = ?').get(messageId);
    if (!row) return cb({ error: 'That role menu is gone' });
    const member = db.prepare('SELECT 1 FROM channel_members WHERE channel_id = ? AND user_id = ?').get(row.channel_id, socket.user.id);
    if (!member && !socket.user.isAdmin) return cb({ error: 'Not a member of this channel' });
    // The same rule as reacting: a role-gated channel's menu is only for
    // people its gate lets in.
    if (!socket.user.isAdmin && !ctx.roleGateAllows(socket.user.id, db.prepare('SELECT id, role_gate FROM channels WHERE id = ?').get(row.channel_id))) {
      return cb({ error: 'Not a member of this channel' });
    }
    const entry = readRoleMenu(row).find(r => r.id === roleId);
    if (!entry) return cb({ error: 'That role is not on the menu' });
    const has = !!db.prepare('SELECT 1 FROM user_roles WHERE user_id = ? AND role_id = ? AND channel_id IS NULL').get(socket.user.id, roleId);
    const held = data.held === undefined ? !has : !!data.held;
    if (held && !maySelfAssign(socket.user)) return cb({ error: 'Roles are not available to this account' });
    if (held && roleGrantRefusal(roleId, row.created_by)) return cb({ error: 'This menu can no longer hand out that role' });
    // Nobody hands themselves a role from their own menu, as assign-role
    // refuses changing your own roles.
    if (held && row.created_by === socket.user.id && !socket.user.isAdmin) return cb({ error: 'You can\'t take a role from your own menu' });
    if (held && !has) {
      const refusal = applyPickLimit(socket.user, row, roleId);
      if (refusal) return cb({ error: refusal });
    }
    if (setSelfRole(socket.user.id, roleId, held, row.created_by)) auditSelfRole(socket.user, roleId, held, messageId);
    // Mirror the state onto the reaction chip so both paths agree.
    if (held) db.prepare('INSERT OR IGNORE INTO reactions (message_id, user_id, emoji) VALUES (?, ?, ?)').run(messageId, socket.user.id, entry.emoji);
    else db.prepare('DELETE FROM reactions WHERE message_id = ? AND user_id = ? AND emoji = ?').run(messageId, socket.user.id, entry.emoji);
    const reactions = db.prepare(`
      SELECT r.emoji, r.user_id, COALESCE(u.display_name, u.username) as username FROM reactions r
      JOIN users u ON r.user_id = u.id WHERE r.message_id = ? ORDER BY r.id
    `).all(messageId);
    const ch = db.prepare('SELECT code FROM channels WHERE id = ?').get(row.channel_id);
    if (ch) io.to(`channel:${ch.code}`).emit('reactions-updated', { channelCode: ch.code, messageId, reactions });
    if (ch) ctx.emitRolePickers(ch.code, messageId);
    notifySelfRole(socket.user.id, messageId, roleId, held);
    cb({ success: true, held });
  });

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

  // The app reads the user-roles event; a bot may pass a callback too and
  // gets the same answer back, or { error }.
  socket.on('get-user-roles', (data, callback) => {
    const cb = typeof callback === 'function' ? callback : () => {};
    if (!data || typeof data !== 'object') return cb({ error: 'Invalid request' });
    const userId = isInt(data.userId) ? data.userId : null;
    if (!userId) return cb({ error: 'Invalid request' });
    // Channel-scoped roles only for channels the asker can reach: a row names
    // the channel, and someone's role in a channel you cannot see is not yours
    // to learn.
    const roles = getUserRoles(userId).filter(r => r.channel_id == null || userId === socket.user.id
      || reachableNonDm(r.channel_id));
    const highestRole = getUserHighestRole(userId);
    const payload = { userId, roles, highestRole };
    socket.emit('user-roles', payload);
    cb(payload);
  });

  // ── Get channel member roles ────────────────────────────
  socket.on('get-channel-member-roles', (data, callback) => {
    if (!data || typeof data !== 'object') return;
    const cb = typeof callback === 'function' ? callback : () => {};
    if (!socket.user.isAdmin && !userHasPermission(socket.user.id, 'manage_roles')) {
      return cb({ error: 'Only admins can view channel roles' });
    }

    const code = typeof data.code === 'string' ? data.code.trim() : '';
    if (!code || !/^[a-f0-9]{8}$/i.test(code)) return cb({ error: 'Invalid channel' });

    const channel = db.prepare('SELECT id, name FROM channels WHERE code = ?').get(code);
    if (!channel) return cb({ error: 'Channel not found' });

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

  // ── Create role ─────────────────────────────────────────
  socket.on('create-role', (data, callback) => {
    if (!data || typeof data !== 'object') return;
    const cb = typeof callback === 'function' ? callback : () => {};
    if (!socket.user.isAdmin && !userHasPermission(socket.user.id, 'manage_roles')) {
      return cb({ error: 'Only admins can create roles' });
    }

    const name = isString(data.name, 1, 30) ? data.name.trim() : '';
    if (!name) return cb({ error: 'Role name required (1-30 chars)' });

    const level = isInt(data.level) && data.level >= 0 && data.level <= 99 ? data.level : 25;
    const scope = data.scope === 'channel' ? 'channel' : 'server';
    const color = safeRoleColor(data.color);
    // Gradient: color is the start, color2 the end. Shimmer only means
    // something when there is a gradient to move.
    const color2 = safeRoleColor(data.color2);
    const shimmer = color2 && data.shimmer ? 1 : 0;
    const autoAssign = data.autoAssign ? 1 : 0;
    // The new role is held below the creator's level with only permissions
    // they have (checked below), so what remains is the role it replaces.
    if (autoAssign) {
      const refusal = autoRoleRefusal(null);
      if (refusal) return cb({ error: refusal });
    }
    const transparent = data.transparent ? 1 : 0;
    const icon = isString(data.icon, 1, 512) && /^\/uploads\//i.test(data.icon) ? data.icon : null;
    // How much a role may upload is the admin's to set: a role manager could
    // otherwise raise the limit for a role and hand it out (or, on a group,
    // let everyone take it).
    const maxUploadMb = socket.user.isAdmin && isInt(data.maxUploadMb) && data.maxUploadMb >= 1 && data.maxUploadMb <= 102400 ? data.maxUploadMb : null;

    // A non-admin cannot create a role at or above their own level (they'd be
    // unable to assign it anyway, and it must not sit at/over their rank).
    if (!socket.user.isAdmin) {
      const myLevel = getUserEffectiveLevel(socket.user.id);
      if (level >= myLevel) {
        return cb({ error: `You can only create roles below your level (${myLevel})` });
      }
    }

    try {
      if (autoAssign) {
        db.prepare('UPDATE roles SET auto_assign = 0').run();
      }
      const result = db.prepare(
        'INSERT INTO roles (name, level, scope, color, color2, color_shimmer, transparent, auto_assign, icon, max_upload_mb) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
      ).run(name, level, scope, color, color2, shimmer, transparent, autoAssign, icon, maxUploadMb);

      const perms = level > 0 && Array.isArray(data.permissions) ? data.permissions : [];
      const adminOnlyPerms = ['transfer_admin', 'manage_roles', 'manage_server', 'delete_channel', 'view_all_channels'];
      const insertPerm = db.prepare('INSERT OR IGNORE INTO role_permissions (role_id, permission, allowed) VALUES (?, ?, 1)');
      perms.forEach(p => {
        if (!VALID_ROLE_PERMS.includes(p)) return;
        if (!socket.user.isAdmin && (adminOnlyPerms.includes(p) || !userHasPermission(socket.user.id, p))) return;
        insertPerm.run(result.lastInsertRowid, p);
      });

      cb({ success: true, roleId: result.lastInsertRowid });
      const granted = db.prepare('SELECT permission FROM role_permissions WHERE role_id = ? AND allowed = 1').all(result.lastInsertRowid).map(r => r.permission);
      _audit({ actor: socket.user, action: 'role_create',
        target_type: 'role', target_id: result.lastInsertRowid, target_name: name,
        details: { level, scope, color, color2, shimmer: !!shimmer, autoAssign: !!autoAssign, permissions: granted } });
    } catch (err) {
      console.error('Create role error:', err);
      cb({ error: 'Failed to create role' });
    }
  });

  // ── Update role ─────────────────────────────────────────
  socket.on('update-role', (data, callback) => {
    if (!data || typeof data !== 'object') return;
    const cb = typeof callback === 'function' ? callback : () => {};
    if (!socket.user.isAdmin && !userHasPermission(socket.user.id, 'manage_roles')) {
      return cb({ error: 'Only admins can edit roles' });
    }

    const roleId = isInt(data.roleId) ? data.roleId : null;
    if (!roleId) return;

    const role = db.prepare('SELECT * FROM roles WHERE id = ?').get(roleId);
    if (!role) return cb({ error: 'Role not found' });
    const permsBefore = db.prepare('SELECT permission FROM role_permissions WHERE role_id = ? AND allowed = 1').all(roleId).map(r => r.permission);
    const autoBefore = db.prepare('SELECT name FROM roles WHERE auto_assign = 1 AND id != ?').get(roleId);

    // Role hierarchy: a non-admin may only edit roles strictly below their own
    // level, and may never raise a role to or above their level. This is the
    // real guard behind the behaviour that used to happen by accident: editing
    // a peer or higher role would nuke its permissions and lock the caller out,
    // while the level change itself still went through. Viewing is unaffected
    // (get-roles has no such gate). Mirrors assign-role / promote-user.
    if (!socket.user.isAdmin) {
      const myLevel = getUserEffectiveLevel(socket.user.id);
      if (role.level >= myLevel) {
        return cb({ error: `You can only edit roles below your level (${myLevel})` });
      }
      if (isInt(data.level) && data.level >= myLevel) {
        return cb({ error: `A role's level must stay below your own (${myLevel})` });
      }
      if (roleTopHolderLevel(roleId) >= myLevel) {
        return cb({ error: `Someone holds this role at or above your level (${myLevel})` });
      }
      // Level 0 makes a role a group anyone can join, and clears its
      // permissions. Neither is for someone who could not hand it out.
      if (data.autoAssign !== undefined && !!data.autoAssign !== !!role.auto_assign) {
        const refusal = autoRoleRefusal(roleId);
        if (refusal) return cb({ error: refusal });
      }
      if (data.linkChannelAccess && !role.link_channel_access) {
        const refusal = linkRefusal(roleId);
        if (refusal) return cb({ error: refusal });
      }
      if (isInt(data.level) && data.level === 0 && role.level !== 0) {
        const refusal = roleGrantRefusal(roleId);
        if (refusal) return cb({ error: refusal });
      }
    }
    const newLevel = isInt(data.level) && data.level >= 0 && data.level <= 99 ? data.level : role.level;
    let permissionsChanged = false;

    const updateRoleTx = db.transaction(() => {
      const updates = [];
      const values = [];

      if (isString(data.name, 1, 30)) { updates.push('name = ?'); values.push(data.name.trim()); }
      if (isInt(data.level) && data.level >= 0 && data.level <= 99) { updates.push('level = ?'); values.push(data.level); }
      if (data.color !== undefined) {
        updates.push('color = ?'); values.push(safeRoleColor(data.color));
      }
      // Clearing the end color turns the gradient off, and its shimmer with it.
      const color2 = data.color2 !== undefined ? safeRoleColor(data.color2) : undefined;
      if (color2 !== undefined) {
        updates.push('color2 = ?'); values.push(color2);
      }
      if (color2 === null) {
        updates.push('color_shimmer = 0');
      } else if (data.shimmer !== undefined) {
        updates.push('color_shimmer = ?'); values.push(data.shimmer ? 1 : 0);
      }
      if (data.transparent !== undefined) {
        updates.push('transparent = ?'); values.push(data.transparent ? 1 : 0);
      }
      if (data.mentionable !== undefined) {
        updates.push('mentionable = ?'); values.push(data.mentionable ? 1 : 0);
      }
      if (data.showOnProfile !== undefined) {
        updates.push('show_on_profile = ?'); values.push(data.showOnProfile ? 1 : 0);
      }
      if (data.icon !== undefined) {
        const safeIcon = (isString(data.icon, 1, 512) && /^\/uploads\//i.test(data.icon)) ? data.icon : null;
        updates.push('icon = ?'); values.push(safeIcon);
      }
      if (data.autoAssign !== undefined) {
        if (data.autoAssign) {
          db.prepare('UPDATE roles SET auto_assign = 0').run();
        }
        updates.push('auto_assign = ?'); values.push(data.autoAssign ? 1 : 0);
      }
      if (data.linkChannelAccess !== undefined) {
        updates.push('link_channel_access = ?'); values.push(data.linkChannelAccess ? 1 : 0);
      }
      if (data.maxUploadMb !== undefined && socket.user.isAdmin) {
        const cap = isInt(data.maxUploadMb) && data.maxUploadMb >= 1 && data.maxUploadMb <= 102400 ? data.maxUploadMb : null;
        updates.push('max_upload_mb = ?'); values.push(cap);
      }

      if (updates.length > 0) {
        values.push(roleId);
        db.prepare(`UPDATE roles SET ${updates.join(', ')} WHERE id = ?`).run(...values);
      }

      if (newLevel === 0) {   // Remove all permissions if the new level is 0.
        const result = db.prepare('DELETE FROM role_permissions WHERE role_id = ?').run(roleId);
        permissionsChanged = result.changes > 0;
      }
      else if (Array.isArray(data.permissions)) {
        const requested = data.permissions.filter(p => VALID_ROLE_PERMS.includes(p));

        // Resolve the final permission set BEFORE deleting anything. The old
        // code deleted the role's permissions first and then re-checked each
        // requested perm with userHasPermission(caller), inside the same
        // transaction, so the delete was already visible. When a non-admin
        // edited the very role that granted their own permissions, that source
        // was gone at check time, so every perm they "no longer had" was
        // silently dropped, wiping it for every other member of the role too.
        // We now snapshot the caller's rights up front and preserve any
        // permission they don't personally control (admin-only perms, or perms
        // they lack) exactly as the role already had them. A non-admin can
        // only add or remove perms they actually hold, and never deletes the
        // rest as a side effect.
        const currentPerms = db.prepare(
          'SELECT permission FROM role_permissions WHERE role_id = ? AND allowed = 1'
        ).all(roleId).map(r => r.permission);
        let finalPerms;
        if (socket.user.isAdmin) {
          finalPerms = requested;
        } else {
          const adminOnlyPerms = ['transfer_admin', 'manage_roles', 'manage_server', 'delete_channel', 'view_all_channels'];
          // Server-wide permissions only: one held in a single channel does not
          // entitle the editor to put it on a role.
          const callerPerms = new Set(getUserGlobalPermissions(socket.user.id));
          const controllable = (p) => !adminOnlyPerms.includes(p) && (callerPerms.has('*') || callerPerms.has(p));
          const lockedKept = currentPerms.filter(p => !controllable(p));
          const controlledChosen = requested.filter(p => controllable(p));
          finalPerms = [...new Set([...lockedKept, ...controlledChosen])];
        }
        permissionsChanged = currentPerms.length !== finalPerms.length || currentPerms.some(p => !finalPerms.includes(p));

        db.prepare('DELETE FROM role_permissions WHERE role_id = ?').run(roleId);
        const insertPerm = db.prepare('INSERT INTO role_permissions (role_id, permission, allowed) VALUES (?, ?, 1)');
        finalPerms.forEach(p => insertPerm.run(roleId, p));
      }
    });
    updateRoleTx();

    const freshRoles = db.prepare('SELECT * FROM roles ORDER BY level DESC').all();
    const perms = db.prepare('SELECT * FROM role_permissions').all();
    const pm = {};
    perms.forEach(p => { if (!pm[p.role_id]) pm[p.role_id] = []; pm[p.role_id].push(p.permission); });
    freshRoles.forEach(r => { r.permissions = pm[r.id] || []; });

    refreshRoleHolders([roleId]);


    socket.broadcast.except('bot-sockets').emit('roles-updated');
    cb({ success: true, roles: freshRoles });
    // The log records what changed, not the whole role.
    const after = db.prepare('SELECT * FROM roles WHERE id = ?').get(roleId);
    const permsAfter = new Set(db.prepare('SELECT permission FROM role_permissions WHERE role_id = ? AND allowed = 1').all(roleId).map(r => r.permission));
    const details = {};
    if (after.name !== role.name) details.name = { from: role.name, to: after.name };
    if (after.level !== role.level) details.level = { from: role.level, to: after.level };
    const added = [...permsAfter].filter(p => !permsBefore.includes(p));
    const removed = permsBefore.filter(p => !permsAfter.has(p));
    if (added.length) details.added = added;
    if (removed.length) details.removed = removed;
    if (!!after.auto_assign !== !!role.auto_assign) {
      // Only one role is handed to new members, so turning it on here took
      // it from the role that had it.
      details.autoAssign = !!after.auto_assign;
      if (after.auto_assign && autoBefore) details.autoAssignTakenFrom = autoBefore.name;
    }
    if (after.color !== role.color || after.color2 !== role.color2) details.color = after.color2 ? `${after.color} → ${after.color2}` : after.color;
    if (!!after.transparent !== !!role.transparent) details.transparent = !!after.transparent;
    if (!!after.mentionable !== !!role.mentionable) details.mentionable = !!after.mentionable;
    if (!!after.show_on_profile !== !!role.show_on_profile) details.showOnProfile = !!after.show_on_profile;
    if (after.icon !== role.icon) details.icon = after.icon ? 'changed' : 'removed';
    if (after.link_channel_access !== role.link_channel_access) details.linkChannelAccess = !!after.link_channel_access;
    if (after.max_upload_mb !== role.max_upload_mb) details.maxUploadMb = after.max_upload_mb;
    if (Object.keys(details).length) {
      _audit({ actor: socket.user, action: 'role_update',
        target_type: 'role', target_id: roleId, target_name: role.name, details });
    }
  });

  // ── Delete role ─────────────────────────────────────────
  socket.on('delete-role', (data, callback) => {
    if (!data || typeof data !== 'object') return;
    const cb = typeof callback === 'function' ? callback : () => {};
    if (!socket.user.isAdmin && !userHasPermission(socket.user.id, 'manage_roles')) {
      return cb({ error: 'Only admins can delete roles' });
    }

    const roleId = isInt(data.roleId) ? data.roleId : null;
    if (!roleId) return;
    if (!socket.user.isAdmin) {
      // Same line as editing: a role at or above your level is not yours to
      // delete (deleting one demotes everyone who holds it).
      const target = db.prepare('SELECT level FROM roles WHERE id = ?').get(roleId);
      const myLevel = getUserEffectiveLevel(socket.user.id);
      if (!target || target.level >= myLevel) return cb({ error: `You can only delete roles below your level (${myLevel})` });
      if (roleTopHolderLevel(roleId) >= myLevel) return cb({ error: `Someone holds this role at or above your level (${myLevel})` });
      const refusal = roleGrantRefusal(roleId);
      if (refusal) return cb({ error: refusal });
      // Taking the last role off a channel's requirement opens the channel.
      const gated = db.prepare('SELECT role_gate FROM channels WHERE role_gate IS NOT NULL').all()
        .some(ch => ctx.parseRoleGate(ch.role_gate)?.roles.includes(roleId));
      if (gated) return cb({ error: 'A channel requires this role. Change who can open that channel first, or ask the admin' });
    }

    // Read the holders first: after the delete there is nothing left to ask.
    const heldBy = db.prepare('SELECT DISTINCT user_id FROM user_roles WHERE role_id = ?').all(roleId);
    const deletedRole = db.prepare('SELECT name FROM roles WHERE id = ?').get(roleId);
    const holderNames = db.prepare(`
      SELECT DISTINCT COALESCE(u.display_name, u.username) AS name FROM user_roles ur JOIN users u ON u.id = ur.user_id WHERE ur.role_id = ?
    `).all(roleId).map(r => r.name).slice(0, 50);
    const deletedSeeAll = roleGrantsSeeAll(roleId);
    db.prepare('DELETE FROM user_roles WHERE role_id = ?').run(roleId);
    db.prepare('DELETE FROM role_permissions WHERE role_id = ?').run(roleId);
    db.prepare('DELETE FROM role_channel_access WHERE role_id = ?').run(roleId);
    db.prepare('DELETE FROM roles WHERE id = ?').run(roleId);
    // A gate that named this role must stop asking for it.
    for (const ch of db.prepare('SELECT id, role_gate FROM channels WHERE role_gate IS NOT NULL').all()) {
      const gate = ctx.parseRoleGate(ch.role_gate);
      if (!gate || !gate.roles.includes(roleId)) continue;
      const rest = gate.roles.filter(r => r !== roleId);
      db.prepare('UPDATE channels SET role_gate = ? WHERE id = ?').run(rest.length ? JSON.stringify({ mode: gate.mode, roles: rest }) : null, ch.id);
    }
    // Gates changed, so who is a member through them may have too (#5649).
    try { ctx.syncRoleGateMemberships(); } catch (err) { console.error('role gate membership sync failed:', err.message); }
    broadcastChannelLists();
    if (deletedSeeAll) for (const r of heldBy) syncSeeAllMemberships(r.user_id);
    // Its holders lost what it granted: they get their new set now, and a
    // bot streaming the audit log that lost View Audit Log stops.
    for (const r of heldBy) pushUserRoleState(r.user_id);
    for (const [code] of channelUsers) { emitOnlineUsers(code); }
    cb({ success: true });
    _audit({ actor: socket.user, action: 'role_delete',
      target_type: 'role', target_id: roleId, target_name: deletedRole ? deletedRole.name : null,
      details: { holders: holderNames } });
  });

  // Shared with socketHandlers/permExceptions.js (per-person exceptions).
  ctx.permPanel = { canManagePermPanel, primaryServerRole, refreshUserRoles };

  function canManagePermPanel(socket) {
    return !!(socket.user && (socket.user.isAdmin || userHasPermission(socket.user.id, 'manage_roles')));
  }

  // Every role with permissions, server-wide and channel roles alike: the
  // grid used to leave channel roles out, so a role someone held (Channel
  // Mod, given in a channel) was nowhere to be found in it. Level 0 groups
  // carry no permissions and stay out.
  function rolesWithPerms() {
    const roles = db.prepare(`
      SELECT * FROM roles
      WHERE level > 0
      ORDER BY level DESC
    `).all();
    const permissions = db.prepare('SELECT * FROM role_permissions').all();
    const permMap = {};
    permissions.forEach(p => {
      if (!permMap[p.role_id]) permMap[p.role_id] = [];
      permMap[p.role_id].push(p.permission);
    });
    roles.forEach(r => { r.permissions = permMap[r.id] || []; });
    return roles;
  }

  function primaryServerRole(userId) {
    return db.prepare(`
      SELECT r.* FROM user_roles ur
      JOIN roles r ON r.id = ur.role_id
      WHERE ur.user_id = ? AND ur.channel_id IS NULL AND r.scope = 'server' AND r.level > 0
      ORDER BY COALESCE(ur.custom_level, r.level) DESC
      LIMIT 1
    `).get(userId);
  }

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

  socket.on('set-user-server-perms', (data, callback) => {
    const cb = typeof callback === 'function' ? callback : () => {};
    if (!canManagePermPanel(socket)) return cb({ error: 'Only admins can manage permissions' });
    if (!data || typeof data !== 'object') return cb({ error: 'Invalid request' });
    const userId = isInt(data.userId) ? data.userId : null;
    if (!userId || !Array.isArray(data.permissions)) return cb({ error: 'Missing user or permissions' });
    if (userId === socket.user.id) return cb({ error: 'You cannot change your own permissions here' });
    const target = db.prepare('SELECT id, is_admin FROM users WHERE id = ?').get(userId);
    if (!target) return cb({ error: 'User not found' });
    if (target.is_admin) return cb({ error: 'The host already has every permission' });

    let role = primaryServerRole(userId);
    if (!role) {
      const auto = db.prepare("SELECT * FROM roles WHERE auto_assign = 1 AND scope = 'server' LIMIT 1").get();
      if (!auto) return cb({ error: 'This user has no role to attach permissions to' });
      db.prepare(
        'INSERT OR IGNORE INTO user_roles (user_id, role_id, channel_id, granted_by) VALUES (?, ?, NULL, ?)'
      ).run(userId, auto.id, socket.user.id);
      role = auto;
    }
    if (!socket.user.isAdmin) {
      const myLevel = getUserEffectiveLevel(socket.user.id);
      if (role.level >= myLevel) return cb({ error: `You can only edit people below your level (${myLevel})` });
      if (getUserEffectiveLevel(userId) >= myLevel) return cb({ error: `You can only edit people below your level (${myLevel})` });
    }

    const rolePerms = db.prepare(
      'SELECT permission FROM role_permissions WHERE role_id = ? AND allowed = 1'
    ).all(role.id).map(r => r.permission);
    // What this role currently gives the person, overrides included, so a
    // permission the editor did not send (one the grid does not show, or one
    // the editor may not touch) keeps its current state instead of being
    // switched off as a side effect.
    const overrides = db.prepare(
      'SELECT permission, allowed FROM user_role_perms WHERE user_id = ? AND role_id = ? AND channel_id IS NULL'
    ).all(userId, role.id);
    const current = new Set(rolePerms);
    for (const o of overrides) { if (o.allowed) current.add(o.permission); else current.delete(o.permission); }

    const adminOnlyPerms = ['transfer_admin', 'manage_roles', 'manage_server', 'delete_channel', 'view_all_channels'];
    const callerPermsSet = socket.user.isAdmin ? null : new Set(getUserGlobalPermissions(socket.user.id));
    const canTouch = (p) => socket.user.isAdmin || (!adminOnlyPerms.includes(p) && (callerPermsSet.has('*') || callerPermsSet.has(p)));
    const requested = data.permissions.filter(p => typeof p === 'string' && VALID_ROLE_PERMS.includes(p) && canTouch(p));
    const known = Array.isArray(data.known)
      ? data.known.filter(p => typeof p === 'string' && VALID_ROLE_PERMS.includes(p) && canTouch(p))
      : requested;
    // Same idea as assign-role: inherit every permission the editor is not
    // authorised to change, plus any the grid never showed.
    for (const p of current) {
      if (!known.includes(p) && !requested.includes(p)) requested.push(p);
    }
    const added = requested.filter(p => !rolePerms.includes(p));
    const removed = rolePerms.filter(p => !requested.includes(p));

    try {
      db.prepare('DELETE FROM user_role_perms WHERE user_id = ? AND role_id = ? AND channel_id IS NULL').run(userId, role.id);
      const insert = db.prepare(
        'INSERT INTO user_role_perms (user_id, role_id, channel_id, permission, allowed) VALUES (?, ?, NULL, ?, ?)'
      );
      for (const p of added) insert.run(userId, role.id, p, 1);
      for (const p of removed) insert.run(userId, role.id, p, 0);
      refreshUserRoles(userId);
      cb({ success: true, permissions: getUserGlobalPermissions(userId), roleIds: [role.id] });
      try {
        const tgt = db.prepare('SELECT COALESCE(display_name, username) AS u FROM users WHERE id = ?').get(userId);
        const granted = [...requested].filter(p => !current.has(p));
        const denied = [...current].filter(p => !requested.includes(p));
        _audit({ actor: socket.user, action: 'user_perms_update',
          target_type: 'user', target_id: userId, target_name: tgt ? tgt.u : null,
          details: { roleId: role.id, roleName: role.name, granted, denied } });
      } catch (err) {
        // The change is saved and answered; only its audit entry is missing.
        console.warn('[audit] user_perms_update entry failed:', err.message);
      }
    } catch (err) {
      console.error('set-user-server-perms error:', err);
      cb({ error: 'Failed to update permissions' });
    }
  });

  // ── Reset roles to default ─────────────────────────────
  socket.on('reset-roles-to-default', (data, callback) => {
    const cb = typeof callback === 'function' ? callback : () => {};
    if (!socket.user.isAdmin) return cb({ error: 'Only admins can reset roles' });

    try {
      db.exec('DELETE FROM user_role_perms');
      db.exec('DELETE FROM user_roles');
      db.exec('DELETE FROM role_permissions');
      db.exec('DELETE FROM role_channel_access');
      db.exec('DELETE FROM roles');

      seedDefaultRoles(db);
      // The Admin role is part of the defaults a new server starts with, so a
      // reset makes it again and gives it to the admin, rather than leaving
      // admin_role_id pointing at the role that was just deleted.
      const adminRoleId = createAdminRole(db);
      db.prepare("INSERT OR REPLACE INTO server_settings (key, value) VALUES ('admin_role_id', ?)").run(String(adminRoleId));
      const currentAdmin = db.prepare('SELECT id FROM users WHERE is_admin = 1 LIMIT 1').get();
      if (currentAdmin) grantAdminRole(db, currentAdmin.id);

      const autoRoles = db.prepare('SELECT id FROM roles WHERE auto_assign = 1 AND scope = ?').all('server');
      for (const ar of autoRoles) {
        db.prepare(`
          INSERT OR IGNORE INTO user_roles (user_id, role_id, channel_id, granted_by)
          SELECT u.id, ?, NULL, NULL FROM users u
        `).run(ar.id);
      }

      for (const [code] of channelUsers) { emitOnlineUsers(code); }
      // Every role was just torn down and rebuilt, so every connected user's
      // permission set changed. Push each one their own recomputed state;
      // the payload-less broadcast below only nudges open role managers.
      const seen = new Set();
      for (const [, s] of io.sockets.sockets) {
        if (s.user && !s.user.isBot && !seen.has(s.user.id)) { seen.add(s.user.id); pushUserRoleState(s.user.id); }
      }
      // Bots streaming the audit log, online or not, are checked too.
      for (const { id } of db.prepare('SELECT id FROM users WHERE is_bot = 1 AND bot_audit_stream = 1').all()) {
        if (!seen.has(id)) pushUserRoleState(id);
      }
      io.except('bot-sockets').emit('roles-updated');
      cb({ success: true });
      _audit({ actor: socket.user, action: 'roles_reset' });
    } catch (err) {
      cb({ error: 'Failed to reset roles: ' + err.message });
    }
  });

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
        SELECT c.id, c.name, c.code, c.parent_channel_id, c.position
        FROM channels c
        JOIN channel_members cm ON c.id = cm.channel_id
        WHERE cm.user_id = ? AND c.is_dm = 0
        ORDER BY c.position, c.name
      `).all(callerId);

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
        `).all(m.id);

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

  // ── Assign role ─────────────────────────────────────────
  socket.on('assign-role', (data, callback) => {
    const cb = typeof callback === 'function' ? callback : () => {};
    if (!data || typeof data !== 'object') return cb({ error: 'Invalid request' });
    if (!socket.user.isAdmin && !userHasPermission(socket.user.id, 'promote_user')) {
      return cb({ error: 'You lack permission to assign roles' });
    }

    const userId = isInt(data.userId) ? data.userId : null;
    const roleId = isInt(data.roleId) ? data.roleId : null;
    if (!userId || !roleId) return cb({ error: 'Missing userId or roleId' });

    // Only the admin may change their own roles. Their powers come from
    // is_admin, not roles, so this can't raise them; for anyone else it could.
    if (userId === socket.user.id && !socket.user.isAdmin) {
      return cb({ error: 'You cannot modify your own roles' });
    }

    const role = db.prepare('SELECT * FROM roles WHERE id = ?').get(roleId);
    if (!role) return cb({ error: 'Role not found' });

    if (!socket.user.isAdmin) {
      const myLevel = getUserEffectiveLevel(socket.user.id);
      if (role.level >= myLevel) {
        return cb({ error: `You can only assign roles below your level (${myLevel})` });
      }
      const refusal = roleGrantRefusal(roleId);
      if (refusal) return cb({ error: refusal });
    }

    const channelId = isInt(data.channelId) ? data.channelId : null;
    // A channel-scoped change only in a channel the caller can reach, never a
    // DM, with one answer for every refusal so ids cannot be walked.
    if (channelId !== null && !reachableNonDm(channelId)) return cb({ error: 'Channel not found' });
    if (!canActOnUser(userId, channelId)) {
      return cb({ error: 'You can only change roles for people ranked below you' });
    }

    let assignLevel = role.level;
    if (data.customLevel !== undefined && data.customLevel !== null) {
      const cl = parseInt(data.customLevel);
      if (!isNaN(cl) && cl >= 1 && cl <= 99) {
        if (!socket.user.isAdmin) {
          const myLevel = getUserEffectiveLevel(socket.user.id);
          if (cl >= myLevel) {
            return cb({ error: `Custom level must be below your level (${myLevel})` });
          }
        }
        assignLevel = cl;
      }
    }

    try {
      // The RAC supports multiple roles per scope; only replace the row for
      // *this* (user, role, channel) tuple instead of wiping every role at
      // the scope (which made it impossible to hold more than one role per
      // channel/server-wide and silently revoked sibling roles when the
      // admin saved an edit to one of them).
      if (channelId) {
        db.prepare('DELETE FROM user_roles WHERE user_id = ? AND role_id = ? AND channel_id = ?').run(userId, roleId, channelId);
      } else {
        db.prepare('DELETE FROM user_roles WHERE user_id = ? AND role_id = ? AND channel_id IS NULL').run(userId, roleId);
      }
      db.prepare(
        'INSERT INTO user_roles (user_id, role_id, channel_id, granted_by, custom_level) VALUES (?, ?, ?, ?, ?)'
      ).run(userId, roleId, channelId, socket.user.id, assignLevel !== role.level ? assignLevel : null);

      if (data.customPerms && Array.isArray(data.customPerms)) {
        if (channelId) {
          db.prepare('DELETE FROM user_role_perms WHERE user_id = ? AND role_id = ? AND channel_id = ?').run(userId, roleId, channelId);
        } else {
          db.prepare('DELETE FROM user_role_perms WHERE user_id = ? AND role_id = ? AND channel_id IS NULL').run(userId, roleId);
        }
        const rolePerms = db.prepare('SELECT permission FROM role_permissions WHERE role_id = ? AND allowed = 1').all(roleId).map(r => r.permission);
        // Sanitize: drop unknown perms, drop admin-only perms unless caller
        // is admin, and drop any perm the caller doesn't currently hold.
        // This prevents a non-admin promoter from escalating perms via a
        // crafted customPerms payload.
        const adminOnlyPerms = ['transfer_admin', 'manage_roles', 'manage_server', 'delete_channel', 'view_all_channels'];
        // Server-wide permissions only: one held in a single channel is not
        // the caller's to hand out across the server.
        const callerPermsSet = socket.user.isAdmin ? null : new Set(getUserGlobalPermissions(socket.user.id));
        const customPerms = data.customPerms.filter(p => {
          if (typeof p !== 'string') return false;
          if (!VALID_ROLE_PERMS.includes(p)) return false;
          if (socket.user.isAdmin) return true;
          if (adminOnlyPerms.includes(p)) return false;
          return callerPermsSet.has('*') || callerPermsSet.has(p);
        });
        // Inherit any previously-held overrides we are not authorised to touch
        // (e.g. an admin-only perm previously granted by an admin) so a
        // non-admin promoter can't strip them.
        if (!socket.user.isAdmin) {
          const existingHeld = rolePerms.filter(p => adminOnlyPerms.includes(p) || !callerPermsSet.has(p));
          for (const p of existingHeld) {
            if (!customPerms.includes(p)) customPerms.push(p);
          }
        }
        const added = customPerms.filter(p => !rolePerms.includes(p));
        const removed = rolePerms.filter(p => !customPerms.includes(p));
        if (added.length > 0 || removed.length > 0) {
          const insertStmt = db.prepare('INSERT INTO user_role_perms (user_id, role_id, channel_id, permission, allowed) VALUES (?, ?, ?, ?, ?)');
          for (const p of added) insertStmt.run(userId, roleId, channelId, p, 1);
          for (const p of removed) insertStmt.run(userId, roleId, channelId, p, 0);
        }
      }

      applyRoleChannelAccess(roleId, userId, 'grant');
      if (roleGrantsSeeAll(roleId)) pushChannelList(userId);
      refreshUserRoles(userId);
      cb({ success: true });
      try {
        const tgt = db.prepare('SELECT COALESCE(display_name, username) AS u FROM users WHERE id = ?').get(userId);
        _audit({ actor: socket.user, action: 'role_assign',
          target_type: 'user', target_id: userId, target_name: tgt ? tgt.u : null,
          details: { roleId, roleName: role.name, channelId, customLevel: assignLevel !== role.level ? assignLevel : null } });
      } catch (err) {
        // The role is assigned and answered; only its audit entry is missing.
        console.warn('[audit] role_assign entry failed:', err.message);
      }
    } catch (err) {
      console.error('Assign role error:', err);
      cb({ error: 'Failed to assign role' });
    }
  });

  // ── Revoke role ─────────────────────────────────────────
  socket.on('revoke-role', (data, callback) => {
    const cb = typeof callback === 'function' ? callback : () => {};
    if (!data || typeof data !== 'object') return cb({ error: 'Invalid request' });
    if (!socket.user.isAdmin && !userHasPermission(socket.user.id, 'promote_user')) {
      return cb({ error: 'You lack permission to revoke roles' });
    }

    const userId = isInt(data.userId) ? data.userId : null;
    const roleId = isInt(data.roleId) ? data.roleId : null;
    if (!userId || !roleId) return cb({ error: 'Missing userId or roleId' });

    // Only the admin may change their own roles. Their powers come from
    // is_admin, not roles, so this can't raise them; for anyone else it could.
    if (userId === socket.user.id && !socket.user.isAdmin) {
      return cb({ error: 'You cannot modify your own roles' });
    }

    if (!socket.user.isAdmin) {
      const role = db.prepare('SELECT * FROM roles WHERE id = ?').get(roleId);
      if (role) {
        const myLevel = getUserEffectiveLevel(socket.user.id);
        if (role.level >= myLevel) {
          return cb({ error: `You can only revoke roles below your level (${myLevel})` });
        }
      }
    }

    const channelId = isInt(data.channelId) ? data.channelId : null;
    // A channel-scoped change only in a channel the caller can reach, never a
    // DM, with one answer for every refusal so ids cannot be walked.
    if (channelId !== null && !reachableNonDm(channelId)) return cb({ error: 'Channel not found' });
    if (!canActOnUser(userId, channelId)) {
      return cb({ error: 'You can only change roles for people ranked below you' });
    }

    // Only a role they hold: revoking takes its channels away with it.
    const holds = db.prepare(`SELECT 1 FROM user_roles WHERE user_id = ? AND role_id = ? AND ${channelId ? 'channel_id = ?' : 'channel_id IS NULL'}`)
      .get(...[userId, roleId, channelId].filter(v => v !== null));
    if (!holds) return cb({ error: 'They do not have that role' });
    applyRoleChannelAccess(roleId, userId, 'revoke');

    // The per-person overrides that came with the role go with it; left
    // behind, they kept granting (or denying) its permissions without it.
    if (channelId) {
      db.prepare('DELETE FROM user_roles WHERE user_id = ? AND role_id = ? AND channel_id = ?').run(userId, roleId, channelId);
      db.prepare('DELETE FROM user_role_perms WHERE user_id = ? AND role_id = ? AND channel_id = ?').run(userId, roleId, channelId);
    } else {
      db.prepare('DELETE FROM user_roles WHERE user_id = ? AND role_id = ? AND channel_id IS NULL').run(userId, roleId);
      db.prepare('DELETE FROM user_role_perms WHERE user_id = ? AND role_id = ? AND channel_id IS NULL').run(userId, roleId);
    }

    const target = db.prepare('SELECT COALESCE(display_name, username) as username FROM users WHERE id = ?').get(userId);
    cb({ success: true, message: `Revoked role from ${target ? target.username : 'user'}` });

    try {
      const r = db.prepare('SELECT name FROM roles WHERE id = ?').get(roleId);
      _audit({ actor: socket.user, action: 'role_revoke',
        target_type: 'user', target_id: userId, target_name: target ? target.username : null,
        details: { roleId, roleName: r ? r.name : null, channelId } });
    } catch (err) {
      // The role is revoked; only its audit entry is missing.
      console.warn('[audit] role_revoke entry failed:', err.message);
    }

    refreshUserRoles(userId);
    syncSeeAllMemberships(userId);
  });

  // ── Role channel access ─────────────────────────────────
  socket.on('get-role-channel-access', (data, callback) => {
    if (!data || typeof data !== 'object') return;
    const cb = typeof callback === 'function' ? callback : () => {};

    // Accept single roleId or multiple roleIds.
    let roleIds;
    if (isInt(data.roleId)) {
      roleIds = [data.roleId];
    } else if (Array.isArray(data.roleIds)) {
      roleIds = [...new Set(data.roleIds.map(id => isInt(id) ? id : null).filter(id => id !== null))];
    } else {
      return cb({ error: 'Invalid role ID' });
    }

    if (!roleIds.length) return cb({ error: 'Invalid role ID' });

    const canManageRoles = socket.user.isAdmin || userHasPermission(socket.user.id, 'manage_roles');
    // Non-role-managers may only inspect level-0 groups.
    if (!canManageRoles) {
      const placeholders = roleIds.map(() => '?').join(',');
      const validRoles = db.prepare(`SELECT id FROM roles WHERE id IN (${placeholders}) AND level = 0`).all(...roleIds);

      if (validRoles.length !== roleIds.length) {
        return cb({ error: 'You cannot view this role' });
      }
    }

    const placeholders = roleIds.map(() => '?').join(',');
    let rows = db.prepare(`SELECT role_id, channel_id, grant_on_promote, revoke_on_demote FROM role_channel_access WHERE role_id IN (${placeholders})`).all(...roleIds);
    let channels = db.prepare(`SELECT id, name, parent_channel_id, is_dm, is_private, position FROM channels WHERE is_dm = 0 ORDER BY parent_channel_id IS NOT NULL, position, name`).all();
    // A regular member asking what a group would give them only needs the
    // channels that group grants. The full channel table would hand them the
    // name of every private channel on the server, which the channel list
    // itself deliberately keeps from non-members.
    if (!canManageRoles) {
      rows = rows.filter(r => r.grant_on_promote);
      const granted = new Set(rows.map(r => r.channel_id));
      channels = channels.filter(c => granted.has(c.id));
    }
    cb({ success: true, access: rows, channels });
  });

  socket.on('update-role-channel-access', (data, callback) => {
    if (!data || typeof data !== 'object') return;
    const cb = typeof callback === 'function' ? callback : () => {};
    if (!socket.user.isAdmin && !userHasPermission(socket.user.id, 'manage_roles')) {
      return cb({ error: 'Only admins can edit role channel access' });
    }

    const roleId = isInt(data.roleId) ? data.roleId : null;
    if (!roleId) return cb({ error: 'Invalid role ID' });
    if (!Array.isArray(data.access)) return cb({ error: 'Invalid access data' });
    // Channel access decides which channels a role's holders are put in, so
    // it follows the role hierarchy, never names a DM, and for anyone but an
    // admin only names channels the editor is in themselves. Otherwise it was
    // a way into private channels, and into other people's DMs.
    if (!socket.user.isAdmin) {
      const target = db.prepare('SELECT level FROM roles WHERE id = ?').get(roleId);
      const myLevel = getUserEffectiveLevel(socket.user.id);
      if (!target || target.level >= myLevel) return cb({ error: `You can only edit roles below your level (${myLevel})` });
      if (roleTopHolderLevel(roleId) >= myLevel) return cb({ error: `Someone holds this role at or above your level (${myLevel})` });
    }
    const accessChannelOk = (chId) => {
      const ch = db.prepare('SELECT id, is_dm FROM channels WHERE id = ?').get(chId);
      if (!ch || ch.is_dm) return false;
      return !!reachableChannel(ctx, socket.user, chId);
    };

    try {
      const txn = db.transaction(() => {
        db.prepare('DELETE FROM role_channel_access WHERE role_id = ?').run(roleId);
        const ins = db.prepare('INSERT INTO role_channel_access (role_id, channel_id, grant_on_promote, revoke_on_demote) VALUES (?, ?, ?, ?)');
        data.access.slice(0, 500).forEach(a => {
          const chId = isInt(a.channelId) ? a.channelId : null;
          if (!chId || !accessChannelOk(chId)) return;
          const grant = a.grant ? 1 : 0;
          const revoke = a.revoke ? 1 : 0;
          if (grant || revoke) ins.run(roleId, chId, grant, revoke);
        });
        if (data.linkEnabled !== undefined) {
          // Checked against the rows just written, inside the transaction, so
          // a refusal leaves everything as it was.
          if (data.linkEnabled && !socket.user.isAdmin) {
            const refusal = linkRefusal(roleId);
            if (refusal) throw Object.assign(new Error(refusal), { refusal });
          }
          db.prepare('UPDATE roles SET link_channel_access = ? WHERE id = ?').run(data.linkEnabled ? 1 : 0, roleId);
        }
      });
      try {
        txn();
      } catch (err) {
        if (err.refusal) return cb({ error: err.refusal });
        throw err;
      }
      cb({ success: true });
      const access = db.prepare(`
        SELECT c.name, rca.grant_on_promote AS g, rca.revoke_on_demote AS r
        FROM role_channel_access rca JOIN channels c ON c.id = rca.channel_id WHERE rca.role_id = ?
      `).all(roleId);
      const roleRow = db.prepare('SELECT name, link_channel_access FROM roles WHERE id = ?').get(roleId);
      _audit({ actor: socket.user, action: 'role_channel_access',
        target_type: 'role', target_id: roleId, target_name: roleRow ? roleRow.name : null,
        details: {
          grants: access.filter(a => a.g).map(a => a.name),
          revokes: access.filter(a => a.r).map(a => a.name),
          linked: roleRow ? !!roleRow.link_channel_access : undefined,
        } });
    } catch (err) {
      console.error('Update role channel access error:', err);
      cb({ error: 'Failed to update channel access' });
    }
  });

  socket.on('reapply-role-access', (data, callback) => {
    if (!data || typeof data !== 'object') return;
    const cb = typeof callback === 'function' ? callback : () => {};
    if (!socket.user.isAdmin && !userHasPermission(socket.user.id, 'manage_roles')) {
      return cb({ error: 'Only admins can reapply access' });
    }

    const roleId = isInt(data.roleId) ? data.roleId : null;
    if (!roleId) return cb({ error: 'Invalid role ID' });

    const role = db.prepare('SELECT * FROM roles WHERE id = ?').get(roleId);
    if (!role) return cb({ error: 'Role not found' });
    if (!role.link_channel_access) return cb({ error: 'Channel access linking is not enabled for this role' });
    if (!socket.user.isAdmin) {
      const myLevel = getUserEffectiveLevel(socket.user.id);
      if (role.level >= myLevel) return cb({ error: `You can only edit roles below your level (${myLevel})` });
      if (roleTopHolderLevel(roleId) >= myLevel) return cb({ error: `Someone holds this role at or above your level (${myLevel})` });
    }

    const roleUsers = db.prepare('SELECT DISTINCT user_id FROM user_roles WHERE role_id = ?').all(roleId);
    // Never into a DM, whatever an older version stored.
    const grantChannels = db.prepare('SELECT rca.channel_id FROM role_channel_access rca JOIN channels c ON c.id = rca.channel_id WHERE rca.role_id = ? AND rca.grant_on_promote = 1 AND c.is_dm = 0').all(roleId);
    const ins = db.prepare('INSERT OR IGNORE INTO channel_members (channel_id, user_id) VALUES (?, ?)');

    const txn = db.transaction(() => {
      roleUsers.forEach(u => {
        grantChannels.forEach(c => ins.run(c.channel_id, u.user_id));
      });
    });
    txn();

    broadcastChannelLists();
    cb({ success: true, affected: roleUsers.length });
    _audit({ actor: socket.user, action: 'role_access_reapply',
      target_type: 'role', target_id: roleId, target_name: role.name,
      details: { members: roleUsers.length, channels: grantChannels.length } });
  });

  // ── Promote user ────────────────────────────────────────
  socket.on('promote-user', (data, callback) => {
    if (!data || typeof data !== 'object') return;
    const cb = typeof callback === 'function' ? callback : () => {};

    const userId = isInt(data.userId) ? data.userId : null;
    const roleId = isInt(data.roleId) ? data.roleId : null;
    if (!userId || !roleId) return cb({ error: 'Invalid parameters' });
    if (userId === socket.user.id) return cb({ error: 'Cannot promote yourself' });

    const myLevel = getUserEffectiveLevel(socket.user.id);
    const hasPromotePerm = socket.user.isAdmin || userHasPermission(socket.user.id, 'promote_user');
    if (!hasPromotePerm) return cb({ error: 'You lack the promote_user permission' });

    const role = db.prepare('SELECT * FROM roles WHERE id = ?').get(roleId);
    if (!role) return cb({ error: 'Role not found' });
    if (role.level >= myLevel) {
      return cb({ error: `You can only assign roles below your level (${myLevel})` });
    }
    if (!socket.user.isAdmin) {
      const refusal = roleGrantRefusal(roleId);
      if (refusal) return cb({ error: refusal });
    }

    const channelId = isInt(data.channelId) ? data.channelId : null;
    // A channel-scoped change only in a channel the caller can reach, never a
    // DM, with one answer for every refusal so ids cannot be walked.
    if (channelId !== null && !reachableNonDm(channelId)) return cb({ error: 'Channel not found' });
    if (!canActOnUser(userId, channelId)) {
      return cb({ error: 'You can only change roles for people ranked below you' });
    }
    try {
      if (channelId) {
        db.prepare('DELETE FROM user_roles WHERE user_id = ? AND role_id = ? AND channel_id = ?').run(userId, roleId, channelId);
      } else {
        db.prepare('DELETE FROM user_roles WHERE user_id = ? AND role_id = ? AND channel_id IS NULL').run(userId, roleId);
      }
      db.prepare(
        'INSERT INTO user_roles (user_id, role_id, channel_id, granted_by) VALUES (?, ?, ?, ?)'
      ).run(userId, roleId, channelId, socket.user.id);

      refreshUserRoles(userId);
      cb({ success: true });
      const tgt = db.prepare('SELECT COALESCE(display_name, username) AS u FROM users WHERE id = ?').get(userId);
      _audit({ actor: socket.user, action: 'role_assign',
        target_type: 'user', target_id: userId, target_name: tgt ? tgt.u : null,
        details: { roleId, roleName: role.name, channelId } });
    } catch (err) {
      console.error('Promote user error:', err);
      cb({ error: 'Failed to promote user' });
    }
  });

  // ── Update own Groups ─────────────────────────────────────
  socket.on('update-groups', (data, callback) => {
    const cb = typeof callback === 'function' ? callback : () => {};
    if (!data || typeof data !== 'object') return cb({ error: 'Invalid request' });
    if (!Array.isArray(data.groupIds)) return cb({ error: 'Invalid group data' });
    // A group can open channels and carry an upload limit. A guest sees only
    // the channels the admin chose for guests, and a bot only what it was
    // given, so neither picks groups for itself.
    if (!maySelfAssign(socket.user)) return cb({ error: 'Groups are not available to this account' });

    const groupIds = [...new Set(data.groupIds.map(id => isInt(id) ? id : null).filter(id => id !== null))];
    try {
      // Only level-0 roles may be self-selected.
      const groups = groupIds.length
        ? db.prepare(`
            SELECT *
            FROM roles
            WHERE id IN (${groupIds.map(() => '?').join(',')})
              AND level = 0
          `).all(...groupIds)
        : [];

      // Reject any IDs that weren't valid level-0 groups.
      if (groups.length !== groupIds.length) return cb({ error: 'Invalid group selection' });

      const currentGroups = db.prepare(`
        SELECT role_id
        FROM user_roles
        WHERE user_id = ?
          AND channel_id IS NULL
          AND role_id IN (
            SELECT id FROM roles WHERE level = 0
          )
      `).all(socket.user.id);

      const currentGroupIds = new Set(currentGroups.map(r => r.role_id));
      const selectedGroupIds = new Set(groupIds);

      const toAdd = groupIds.filter(id => !currentGroupIds.has(id));
      const toRemove = [...currentGroupIds].filter(id => !selectedGroupIds.has(id));
      const groupsNow = () => db.prepare(`
        SELECT r.* FROM roles r JOIN user_roles ur ON ur.role_id = r.id
        WHERE ur.user_id = ? AND ur.channel_id IS NULL AND r.level = 0
        ORDER BY r.name COLLATE NOCASE
      `).all(socket.user.id);
      // Nothing changed, so nothing to refresh for anyone.
      if (!toAdd.length && !toRemove.length) return cb({ success: true, groups: groupsNow() });

      const txn = db.transaction(() => {
        for (const roleId of toRemove) {
          db.prepare(`
            DELETE FROM user_roles
            WHERE user_id = ?
              AND role_id = ?
              AND channel_id IS NULL
          `).run(socket.user.id, roleId);
          db.prepare('DELETE FROM user_role_perms WHERE user_id = ? AND role_id = ? AND channel_id IS NULL AND allowed = 1').run(socket.user.id, roleId);
        }

        for (const roleId of toAdd) {
          db.prepare(`
            INSERT INTO user_roles
              (user_id, role_id, channel_id, granted_by, custom_level)
            VALUES (?, ?, NULL, ?, NULL)
          `).run(socket.user.id, roleId, socket.user.id);
        }
      });
      txn();

      // Apply linked channel access after the role changes have committed.
      for (const roleId of toRemove) {
        applyRoleChannelAccess(roleId, socket.user.id, 'revoke');
      }
      for (const roleId of toAdd) {
        applyRoleChannelAccess(roleId, socket.user.id, 'grant');
      }
      refreshUserRoles(socket.user.id);

      const updatedGroups = db.prepare(`
        SELECT r.*
        FROM roles r
        JOIN user_roles ur ON ur.role_id = r.id
        WHERE ur.user_id = ?
          AND ur.channel_id IS NULL
          AND r.level = 0
        ORDER BY r.name COLLATE NOCASE
      `).all(socket.user.id);

      cb({
        success: true,
        groups: updatedGroups
      });
    } catch (err) {
      console.error('Update groups error:', err);
      cb({ error: 'Failed to update groups' });
    }
  });

  // ── Transfer admin ──────────────────────────────────────
  socket.on('transfer-admin', async (data, callback) => {
    if (!data || typeof data !== 'object') return;
    const cb = typeof callback === 'function' ? callback : () => {};

    if (!socket.user.isAdmin) return cb({ error: 'Only admins can transfer admin' });

    if (transferAdminRef.value) return cb({ error: 'A transfer is already in progress' });
    transferAdminRef.value = true;

    try {
      const adminUser = db.prepare(
        'SELECT username, password_hash, oidc_subject, totp_secret, totp_enabled FROM users WHERE id = ?'
      ).get(socket.user.id);
      if (!adminUser) { transferAdminRef.value = false; return cb({ error: 'Admin user not found' }); }

      // An admin who signed in through OIDC has no Haven password, so asking
      // for one did not merely inconvenience them, it closed the door: on a
      // server where everybody arrives through SSO, admin could not be handed
      // to anyone at all. Those accounts confirm with their authenticator code
      // instead. Two-factor has to be switched on for that, and deliberately
      // so, because the whole point of the prompt is a second factor and
      // "you are already signed in" is not one. Anything holding a real bcrypt
      // hash, which is every local account, still takes the password path.
      // (#5539)
      const ssoOnly = !!adminUser.oidc_subject &&
        !(typeof adminUser.password_hash === 'string' && adminUser.password_hash.startsWith('$2'));

      if (ssoOnly) {
        if (!adminUser.totp_secret || !adminUser.totp_enabled) {
          transferAdminRef.value = false;
          return cb({
            error: 'Your account signs in through SSO, so there is no Haven password to confirm with. Turn on two-factor authentication in Settings, then transfer admin.',
            code: 'mfa_required'
          });
        }
        const code = typeof data.totpCode === 'string' ? data.totpCode.replace(/[\s-]/g, '') : '';
        if (!code) { transferAdminRef.value = false; return cb({ error: 'Authenticator code is required for this action' }); }
        let validCode;
        try {
          const totp = new OTPAuth.TOTP({
            issuer: 'Haven',
            label: adminUser.username,
            algorithm: 'SHA1',
            digits: 6,
            period: 30,
            secret: OTPAuth.Secret.fromBase32(adminUser.totp_secret)
          });
          const auth = require('../auth');
          if (auth.totpLimited(adminUser.id)) { transferAdminRef.value = false; return cb({ error: 'Too many wrong codes. Wait a few minutes and try again.' }); }
          validCode = auth.acceptTotpCode(adminUser.id, totp, code);
          if (!validCode) auth.noteTotpFail(adminUser.id);
        } catch (err) {
          console.error('Transfer admin code verification error:', err);
          transferAdminRef.value = false;
          return cb({ error: 'Code verification failed' });
        }
        if (!validCode) { transferAdminRef.value = false; return cb({ error: 'Incorrect code' }); }
      } else {
        const password = typeof data.password === 'string' ? data.password : '';
        if (!password) { transferAdminRef.value = false; return cb({ error: 'Password is required for this action' }); }
        try {
          const validPw = await bcrypt.compare(password, adminUser.password_hash);
          if (!validPw) { transferAdminRef.value = false; return cb({ error: 'Incorrect password' }); }
        } catch (err) {
          console.error('Password verification error:', err);
          transferAdminRef.value = false;
          return cb({ error: 'Password verification failed' });
        }
      }

      const stillAdmin = db.prepare('SELECT is_admin FROM users WHERE id = ?').get(socket.user.id);
      if (!stillAdmin || !stillAdmin.is_admin) { transferAdminRef.value = false; return cb({ error: 'You are no longer an admin' }); }

      const userId = isInt(data.userId) ? data.userId : null;
      if (!userId) return cb({ error: 'Invalid user' });
      if (userId === socket.user.id) return cb({ error: 'Cannot transfer to yourself' });

      const targetUser = db.prepare('SELECT id, username, is_admin, is_bot FROM users WHERE id = ?').get(userId);
      if (!targetUser) return cb({ error: 'User not found' });
      // A bot is run by whoever holds its token, so it never becomes the admin.
      if (targetUser.is_bot) return cb({ error: 'A bot cannot be made the admin' });
      if (targetUser.is_admin) return cb({ error: 'User is already an admin' });

      try {
        const transferTxn = db.transaction(() => {
          db.prepare('UPDATE users SET is_admin = 1 WHERE id = ?').run(userId);
          db.prepare('UPDATE users SET is_admin = 0 WHERE id = ?').run(socket.user.id);

          // Admins are deliberately not allowed to leave channels, so that
          // whoever runs the server can see what happens in all of them. That
          // guarantee quietly broke on transfer: the incoming admin only had
          // whatever channels they had joined as an ordinary member, and there
          // was no way for them to add themselves back to the rest. Join them
          // to every non-DM channel so the new admin starts with the same
          // visibility the old one had. Hiding a channel from your own sidebar
          // is a per-user view setting and stays available.
          db.prepare(`
            INSERT OR IGNORE INTO channel_members (channel_id, user_id)
            SELECT id, ? FROM channels WHERE is_dm = 0
          `).run(userId);

          let formerAdminRole = db.prepare("SELECT id FROM roles WHERE name = 'Former Admin' AND level = 99").get();
          if (!formerAdminRole) {
            const r = db.prepare("INSERT INTO roles (name, level, scope, color) VALUES ('Former Admin', 99, 'server', '#e74c3c')").run();
            formerAdminRole = { id: r.lastInsertRowid };
            const allPerms = [...VALID_ROLE_PERMS];
            const insertPerm = db.prepare('INSERT OR IGNORE INTO role_permissions (role_id, permission, allowed) VALUES (?, ?, 1)');
            allPerms.forEach(p => insertPerm.run(formerAdminRole.id, p));
          }
          // A former admin is not a current one: their server roles, an Admin
          // role among them, give way to Former Admin alone. It already holds
          // every role permission, so nothing they could do is lost.
          db.prepare('DELETE FROM user_roles WHERE user_id = ? AND channel_id IS NULL').run(socket.user.id);
          db.prepare('DELETE FROM user_role_perms WHERE user_id = ? AND channel_id IS NULL').run(socket.user.id);
          db.prepare('INSERT INTO user_roles (user_id, role_id, channel_id, granted_by) VALUES (?, ?, NULL, ?)').run(
            socket.user.id, formerAdminRole.id, socket.user.id
          );
          grantAdminRole(db, userId);
        });
        transferTxn();
        _audit({ actor: socket.user, action: 'admin_transfer',
          target_type: 'user', target_id: userId, target_name: targetUser.username });

        for (const [, s] of io.sockets.sockets) {
          if (s.user && s.user.id === userId) {
            s.user.isAdmin = true;
            // The admin-only live updates (secrets among them) follow the role.
            s.join('admins');
            s.user.roles = getUserRoles(userId);
            s.user.effectiveLevel = 100;
            s.emit('session-info', {
              id: s.user.id, username: s.user.username, isAdmin: true,
              displayName: s.user.displayName, avatar: s.user.avatar || null,
              avatarShape: s.user.avatar_shape || 'circle',
              version: HAVEN_VERSION, roles: s.user.roles,
              effectiveLevel: 100, permissions: ['*'],
              status: s.user.status || 'online',
              statusText: s.user.statusText || ''
            });
          }
          if (s.user && s.user.id === socket.user.id) {
            s.user.isAdmin = false;
            s.leave('admins');
            s.user.roles = getUserRoles(socket.user.id);
            s.user.effectiveLevel = getUserEffectiveLevel(socket.user.id);
            s.emit('session-info', {
              id: s.user.id, username: s.user.username, isAdmin: false,
              displayName: s.user.displayName, avatar: s.user.avatar || null,
              avatarShape: s.user.avatar_shape || 'circle',
              version: HAVEN_VERSION, roles: s.user.roles,
              effectiveLevel: s.user.effectiveLevel,
              permissions: getUserPermissions(socket.user.id),
              globalPermissions: getUserGlobalPermissions(socket.user.id),
              status: s.user.status || 'online',
              statusText: s.user.statusText || ''
            });
          }
        }
        for (const [code] of channelUsers) { emitOnlineUsers(code); }
        cb({ success: true, message: `Admin transferred to ${targetUser.username}` });
      } catch (err) {
        console.error('Transfer admin error:', err);
        cb({ error: 'Failed to transfer admin' });
      }
    } finally {
      transferAdminRef.value = false;
    }
  });
};
