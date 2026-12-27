'use strict';

const bcrypt = require('bcryptjs');
const OTPAuth = require('otpauth');
const { isString, isInt, VALID_ROLE_PERMS, roleMenuContent } = require('./helpers');
const { seedDefaultRoles, createAdminRole, grantAdminRole } = require('../roleDefaults');
const { everyonePerms, setEveryonePerms } = require('../everyone');
const { placeRole, rankedIds, setRoleOrder, tellRank } = require('../roleOrder');
const createRoleRefresh = require('./roleRefresh');
const { registerRoleViews, rolesWithPermissions } = require('./roleViews');
const { reachableChannel } = require('./channelAccess');
const picks = require('../roleMenuPicks');
const viewAs = require('../viewAs');
const { isUsableEmoji } = require('../builtinEmojis');

module.exports = function register(socket, ctx) {
  const {
    io, db, state, userHasPermission, getUserEffectiveLevel, isOwner, isAdministrator,
    getUserGlobalPermissions, getUserRoles, getUserHighestRole,
    emitOnlineUsers, broadcastChannelLists,
    transferAdminRef, logAudit
  } = ctx;
  const { channelUsers } = state;
  const _audit = (typeof logAudit === 'function') ? logAudit : () => {};

  const SERVER_WIDE_ROLES = 'Roles count in the whole server now. What someone may do in one channel is set in that channel';

  // A role color is a short hex code (#abc or #aabbcc); anything else is
  // stored as no color.
  const safeRoleColor = (c) => (isString(c, 4, 7) && /^#[0-9a-fA-F]{3,6}$/.test(c)) ? c : null;

  // Live refresh for people whose roles changed (roleRefresh.js). Made once
  // in index.js; a handler set up on its own (tests) makes its own.
  const { syncChannels, syncEveryone, pushUserRoleState, refreshRoleHolders, refreshEveryone, refreshAllMembers } = ctx.roleRefresh || createRoleRefresh(ctx);

  // Same, plus a member-list refresh everywhere (role badges/ordering change).
  function refreshUserRoles(userId) {
    pushUserRoleState(userId);
    tellRank(io, userId, viewAs.asThemselves(() => getUserEffectiveLevel(userId)));
    pushUploadCap(userId);
    syncChannels(userId);
    // Only the member lists this person appears in: rebuilding every channel's
    // list on each change let anyone keep the whole server rebuilding.
    const theirs = new Set(db.prepare(
      'SELECT c.code FROM channels c JOIN channel_members cm ON cm.channel_id = c.id WHERE cm.user_id = ?'
    ).all(userId).map(r => r.code));
    for (const [code] of channelUsers) { if (theirs.has(code)) emitOnlineUsers(code); }
  }

  // The client sizes its upload pre-checks from this; a role change can move it.
  function pushUploadCap(userId) {
    for (const [, s] of io.sockets.sockets) {
      if (!s.user || s.user.id !== userId) continue;
      const cap = viewAs.through(s, () => ctx.getUserUploadMb(userId));
      s.emit('server-setting-changed', { key: 'max_upload_mb_effective', value: String(cap) });
    }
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
    } else if (!held && has) {
      db.prepare('DELETE FROM user_roles WHERE user_id = ? AND role_id = ? AND channel_id IS NULL').run(userId, roleId);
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
    if (held && menuRoleRefusal(entry.id, row.created_by)) return;
    if (held && row.created_by === sock.user.id && !sock.user.isOwner) return;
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

  // A role manager acts only on people ranked below them: never the Owner,
  // never a peer or anyone higher, whatever permissions they hold.
  function canActOnUser(targetId) {
    if (socket.user.isOwner) return true;
    return getUserEffectiveLevel(targetId) < getUserEffectiveLevel(socket.user.id);
  }

  // Someone may hand out what they hold themselves, server-wide: a permission
  // held in a single channel does not count.
  function mayHandOut() {
    const mine = new Set(getUserGlobalPermissions(socket.user.id));
    return (perm) => mine.has('*') || mine.has(perm);
  }

  const carriesAdministrator = (roleId) => !!db.prepare(
    "SELECT 1 FROM role_permissions WHERE role_id = ? AND permission = 'administrator' AND allowed = 1").get(roleId);
  const NO_ADMINISTRATOR = 'Administrator can only be on a role you give to people yourself';

  // Whether people come by this role without anyone picking them for it.
  // Administrator never goes on such a role.
  function givesItself(role) {
    if (role.auto_assign || role.level === 0) return true;
    return db.prepare('SELECT data FROM role_menus').all().some(m => {
      try { return (JSON.parse(m.data).roles || []).some(e => e.roleId === role.id); } catch { return false; }
    });
  }

  // Making a role automatic hands it to every new account and member, and
  // takes the automatic flag off whichever role had it. That takes roles they
  // could hand out themselves, the role being replaced included.
  function autoRoleRefusal(roleId) {
    if (roleId && carriesAdministrator(roleId)) return NO_ADMINISTRATOR;
    if (roleId && roleGrantRefusal(roleId)) return 'You can only make a role automatic, or stop it being automatic, if you could give it out yourself';
    const current = db.prepare('SELECT id FROM roles WHERE auto_assign = 1').get();
    if (current && current.id !== roleId && roleGrantRefusal(current.id)) {
      return 'The role new members get now is one you could not give out, so you cannot replace it';
    }
    return null;
  }

  const holdsIn = (userId, line) => !ctx.memberRefusal({ id: userId, isAdmin: false }, line.channel_id)
    && userHasPermission(userId, line.permission, line.channel_id);

  // Why this role is not theirs to give, or null when it is. Being below them
  // is not enough: a lower role can carry permissions they do not have, or
  // put its holders into channels they are not in, and handing it out, or
  // taking it themselves from a role menu, passed those on.
  function roleGrantRefusal(roleId, granterId = socket.user.id) {
    if (isOwner(granterId)) return null;
    const role = db.prepare('SELECT id, name, level FROM roles WHERE id = ?').get(roleId);
    if (!role) return 'Role not found';
    if (role.level >= getUserEffectiveLevel(granterId)) return `${role.name} is not below your highest role`;
    if (isAdministrator(granterId)) return null;
    const mine = new Set(getUserGlobalPermissions(granterId));
    const perms = db.prepare('SELECT permission FROM role_permissions WHERE role_id = ? AND allowed = 1').all(roleId).map(r => r.permission);
    const lacking = perms.filter(p => !mine.has(p));
    if (lacking.length) return `${role.name} carries permissions you do not have (${lacking.join(', ')})`;
    // The same for what it gives in single channels (src/accessLists.js).
    for (const l of db.prepare('SELECT channel_id, permission FROM channel_access WHERE role_id = ? AND allowed = 1').all(roleId)) {
      if (ctx.memberRefusal({ id: granterId, isAdmin: false }, l.channel_id)) return `${role.name} opens channels you are not in`;
      if (!userHasPermission(granterId, l.permission, l.channel_id)) return `${role.name} gives permissions in a channel that you do not have there`;
    }
    return null;
  }
  // Of someone's roles the highest one decides in a channel, so moving a role
  // above another can get its holders past a no. That takes what giving them
  // the permission there would.
  function roleOrderRefusal(before, after) {
    if (isAdministrator(socket.user.id)) return null;
    const clashes = db.prepare(`SELECT y.role_id AS yes, n.role_id AS no, y.channel_id, y.permission FROM channel_access y
      JOIN channel_access n ON n.channel_id = y.channel_id AND n.permission = y.permission AND n.role_id IS NOT NULL AND n.allowed = 0
      WHERE y.role_id IS NOT NULL AND y.allowed = 1`).all();
    // A group is in neither list and stands below every role.
    const above = (order, a, b) => order.includes(a) && (!order.includes(b) || order.indexOf(a) < order.indexOf(b));
    const wins = (order, c) => above(order, c.yes, c.no) || (!order.includes(c.yes) && !order.includes(c.no));
    const opened = clashes.find(c => wins(after, c) && !wins(before, c) && !holdsIn(socket.user.id, c));
    return opened ? 'This would let people do something in a channel that you may not do there yourself' : null;
  }
  // The same for an exception, which comes before every role.
  function exceptionRefusal(userId, permission) {
    if (isAdministrator(socket.user.id)) return null;
    const kept = db.prepare(`SELECT a.channel_id, a.permission FROM channel_access a JOIN user_roles ur ON ur.role_id = a.role_id AND ur.channel_id IS NULL
      WHERE ur.user_id = ? AND a.permission = ? AND a.allowed = 0`).all(userId, permission);
    return kept.some(l => !holdsIn(socket.user.id, l)) ? 'One of their roles may not do this in a channel where you may not either' : null;
  }
  const menuRoleRefusal = (roleId, granterId) => (carriesAdministrator(roleId) ? NO_ADMINISTRATOR : roleGrantRefusal(roleId, granterId));

  // Why someone with Manage Roles may not touch this role, or null.
  function roleEditRefusal(role) {
    if (socket.user.isOwner || role.level < getUserEffectiveLevel(socket.user.id)) return null;
    return 'You can only change roles below your highest role';
  }
  ctx.roleGrantRefusal = (roleId) => roleGrantRefusal(roleId);

  // What a menu stores: its roles, and its pick limit when it has one.
  function menuData(entries, maxPicks) {
    const limit = picks.cleanMaxPicks(maxPicks, entries.length);
    return { roles: entries.map(e => ({ roleId: e.roleId, emoji: e.emoji })), ...(limit ? { maxPicks: limit } : {}) };
  }
  // The role and emoji pairs of a menu, checked for this user: known roles
  // only, no repeats, and nothing they could not hand out. Shared by posting a
  // menu and editing one (#5644).
  function roleMenuEntries(raw) {
    const wanted = Array.isArray(raw) ? raw.slice(0, 20) : [];
    const seen = new Set();
    const entries = [];
    for (const e of wanted) {
      const roleId = isInt(e && e.roleId) ? e.roleId : null;
      // A Unicode emoji, or a named one (Haven's own or the server's custom).
      const emoji = isString(e && e.emoji, 1, 70) && isUsableEmoji(db, e.emoji) ? e.emoji : null;
      if (!roleId || !emoji || seen.has(roleId) || seen.has(emoji)) continue;
      const role = db.prepare('SELECT id, name, level FROM roles WHERE id = ?').get(roleId);
      if (!role) continue;
      const refusal = menuRoleRefusal(roleId, socket.user.id);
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
  // author, or someone in its channel who outranks the author, may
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
      const muted = db.prepare("SELECT 1 FROM mutes WHERE user_id = ? AND expires_at > datetime('now') LIMIT 1").get(socket.user.id);
      if (muted) return 'You are in a timeout';
      if (!userHasPermission(socket.user.id, 'send_messages', ch.id)) return 'This channel is read-only';
      if (refuseYoungAccount(ch.id)) return 'New accounts have to wait before posting';
      if (text && ctx.enforceAutomod && ctx.enforceAutomod(text, { surface: 'message', channelId: ch.id })) return 'That message was blocked';
      return null;
    } catch (err) {
      console.warn('[role-menu] posting check failed, refusing:', err.message);
      return 'Could not post the role menu';
    }
  }

  function canEditRoleMenu(channelId, createdBy) {
    if (socket.user.isOwner || createdBy === socket.user.id) return true;
    if (!socket.user.isAdmin && !db.prepare('SELECT 1 FROM channel_members WHERE channel_id = ? AND user_id = ?').get(channelId, socket.user.id)) return false;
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
    // The same rule as reacting: a role-gated channel's menu is only for
    // people its gate lets in.
    if (ctx.openRefusal(socket.user, row.channel_id)) return cb({ error: 'Not a member of this channel' });
    const entry = readRoleMenu(row).find(r => r.id === roleId);
    if (!entry) return cb({ error: 'That role is not on the menu' });
    const has = !!db.prepare('SELECT 1 FROM user_roles WHERE user_id = ? AND role_id = ? AND channel_id IS NULL').get(socket.user.id, roleId);
    const held = data.held === undefined ? !has : !!data.held;
    if (held && !maySelfAssign(socket.user)) return cb({ error: 'Roles are not available to this account' });
    if (held && menuRoleRefusal(roleId, row.created_by)) return cb({ error: 'This menu can no longer hand out that role' });
    // Nobody hands themselves a role from their own menu, as assign-role
    // refuses changing your own roles.
    if (held && row.created_by === socket.user.id && !socket.user.isOwner) return cb({ error: 'You can\'t take a role from your own menu' });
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

  registerRoleViews(socket, socket.on.bind(socket), db, ctx);

  // The app reads the user-roles event; a bot may pass a callback too and
  // gets the same answer back, or { error }.
  socket.on('get-user-roles', (data, callback) => {
    const cb = typeof callback === 'function' ? callback : () => {};
    if (!data || typeof data !== 'object') return cb({ error: 'Invalid request' });
    const userId = isInt(data.userId) ? data.userId : null;
    if (!userId) return cb({ error: 'Invalid request' });
    const roles = getUserRoles(userId);
    const highestRole = getUserHighestRole(userId);
    // Whether the asker may give and take this person's roles, so the app
    // offers it only then. assign-role and revoke-role check it again.
    const canEdit = (socket.user.isAdmin || userHasPermission(socket.user.id, 'promote_user')) && canActOnUser(userId);
    const payload = { userId, roles, highestRole, canEdit };
    socket.emit('user-roles', payload);
    cb(payload);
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

    // Level 0 is a group people join themselves. Any other role starts at the
    // bottom of the list, or right below the role it copies.
    const isGroup = data.level === 0;
    const myRank = getUserEffectiveLevel(socket.user.id);
    if (!isGroup && myRank < 1) return cb({ error: 'You need a role of your own first, as new roles go below it' });
    const color = safeRoleColor(data.color);
    // Gradient: color is the start, color2 the end. Shimmer only means
    // something when there is a gradient to move.
    const color2 = safeRoleColor(data.color2);
    const shimmer = color2 && data.shimmer ? 1 : 0;
    const autoAssign = data.autoAssign ? 1 : 0;
    // The new role goes below the creator with only permissions they have
    // (checked below), so what remains is the role it replaces.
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

    const mayGive = mayHandOut();
    const perms = isGroup || !Array.isArray(data.permissions) ? []
      : [...new Set(data.permissions)].filter(p => VALID_ROLE_PERMS.includes(p) && mayGive(p));
    if (perms.includes('administrator') && autoAssign) return cb({ error: NO_ADMINISTRATOR });

    try {
      const roleId = db.transaction(() => {
        if (autoAssign) db.prepare('UPDATE roles SET auto_assign = 0').run();
        const id = db.prepare(
          'INSERT INTO roles (name, level, color, color2, color_shimmer, transparent, auto_assign, icon, max_upload_mb) VALUES (?, 0, ?, ?, ?, ?, ?, ?, ?)'
        ).run(name, color, color2, shimmer, transparent, autoAssign, icon, maxUploadMb).lastInsertRowid;
        if (!isGroup) placeRole(db, id, { below: isInt(data.below) ? data.below : null, under: myRank });
        const insertPerm = db.prepare('INSERT OR IGNORE INTO role_permissions (role_id, permission, allowed) VALUES (?, ?, 1)');
        perms.forEach(p => insertPerm.run(id, p));
        return id;
      })();
      if (!isGroup) refreshEveryone();

      cb({ success: true, roleId });
      socket.broadcast.except('bot-sockets').emit('roles-updated');
      _audit({ actor: socket.user, action: 'role_create',
        target_type: 'role', target_id: roleId, target_name: name,
        details: { group: isGroup || undefined, color, color2, shimmer: !!shimmer, autoAssign: !!autoAssign, permissions: perms } });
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

    // Rank holds whatever permissions someone has: only roles strictly below
    // their own highest one. Viewing is unaffected (get-roles has no such gate).
    const rankRefusal = roleEditRefusal(role);
    if (rankRefusal) return cb({ error: rankRefusal });
    if (data.autoAssign !== undefined && !!data.autoAssign !== !!role.auto_assign) {
      const refusal = autoRoleRefusal(roleId);
      if (refusal) return cb({ error: refusal });
    }
    // Level 0 makes a role a group anyone can join, and clears its
    // permissions. That is not for someone who could not hand it out. Any
    // other number turns a group back into a role, at the bottom of the list.
    const toGroup = data.level === 0 && role.level !== 0;
    const fromGroup = isInt(data.level) && data.level > 0 && role.level === 0;
    if (toGroup) {
      const order = rankedIds(db);
      const refusal = roleGrantRefusal(roleId) || roleOrderRefusal(order, order.filter(id => id !== roleId));
      if (refusal) return cb({ error: refusal });
    }
    const myRank = getUserEffectiveLevel(socket.user.id);
    if (fromGroup && myRank < 1) return cb({ error: 'You need a role of your own first, as new roles go below it' });
    if (fromGroup) {
      // Where placeRole puts it: the bottom, above the role everyone gets.
      const order = rankedIds(db), auto = order.indexOf(db.prepare('SELECT id FROM roles WHERE auto_assign = 1').get()?.id);
      const refusal = roleOrderRefusal(order, order.toSpliced(auto < 0 ? order.length : auto, 0, roleId));
      if (refusal) return cb({ error: refusal });
    }
    const isGroup = toGroup || (role.level === 0 && !fromGroup);
    const mayGive = mayHandOut();
    // Adding it is what is refused, here and at the places above that hand a
    // role out by themselves.
    if (!isGroup && Array.isArray(data.permissions) && data.permissions.includes('administrator') && mayGive('administrator')
        && givesItself({ ...role, level: 1, auto_assign: data.autoAssign !== undefined ? data.autoAssign : role.auto_assign })) {
      return cb({ error: NO_ADMINISTRATOR });
    }
    let permissionsChanged = false;

    const updateRoleTx = db.transaction(() => {
      const updates = [];
      const values = [];

      if (isString(data.name, 1, 30)) { updates.push('name = ?'); values.push(data.name.trim()); }
      if (toGroup) updates.push('level = 0');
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
      if (data.maxUploadMb !== undefined && socket.user.isAdmin) {
        const cap = isInt(data.maxUploadMb) && data.maxUploadMb >= 1 && data.maxUploadMb <= 102400 ? data.maxUploadMb : null;
        updates.push('max_upload_mb = ?'); values.push(cap);
      }

      if (updates.length > 0) {
        values.push(roleId);
        db.prepare(`UPDATE roles SET ${updates.join(', ')} WHERE id = ?`).run(...values);
      }
      if (fromGroup) placeRole(db, roleId, { under: myRank });
      if (toGroup) setRoleOrder(db, rankedIds(db));

      if (isGroup) {   // A group carries no permissions.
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
        // permission they don't hold themselves exactly as the role already had
        // it. They can only add or remove perms they actually hold, and never
        // delete the rest as a side effect.
        const currentPerms = db.prepare(
          'SELECT permission FROM role_permissions WHERE role_id = ? AND allowed = 1'
        ).all(roleId).map(r => r.permission);
        const lockedKept = currentPerms.filter(p => !mayGive(p));
        const finalPerms = [...new Set([...lockedKept, ...requested.filter(mayGive)])];
        permissionsChanged = currentPerms.length !== finalPerms.length || currentPerms.some(p => !finalPerms.includes(p));

        db.prepare('DELETE FROM role_permissions WHERE role_id = ?').run(roleId);
        const insertPerm = db.prepare('INSERT INTO role_permissions (role_id, permission, allowed) VALUES (?, ?, 1)');
        finalPerms.forEach(p => insertPerm.run(roleId, p));
      }
    });
    updateRoleTx();

    const freshRoles = rolesWithPermissions(db);
    if (toGroup || fromGroup) refreshEveryone();
    refreshRoleHolders([roleId]);

    socket.broadcast.except('bot-sockets').emit('roles-updated');
    cb({ success: true, roles: freshRoles });
    // The log records what changed, not the whole role.
    const after = db.prepare('SELECT * FROM roles WHERE id = ?').get(roleId);
    const permsAfter = new Set(db.prepare('SELECT permission FROM role_permissions WHERE role_id = ? AND allowed = 1').all(roleId).map(r => r.permission));
    const details = {};
    if (after.name !== role.name) details.name = { from: role.name, to: after.name };
    if (toGroup || fromGroup) details.group = toGroup;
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
    if (after.max_upload_mb !== role.max_upload_mb) details.maxUploadMb = after.max_upload_mb;
    if (Object.keys(details).length) {
      _audit({ actor: socket.user, action: 'role_update',
        target_type: 'role', target_id: roleId, target_name: role.name, details });
    }
  });

  // ── Role order ──────────────────────────────────────────
  // The whole list, highest first. Whoever sends it may only move what is
  // below their own highest role, so everything from the top down to it has
  // to come back exactly where it was.
  socket.on('set-role-order', (data, callback) => {
    const cb = typeof callback === 'function' ? callback : () => {};
    if (!data || typeof data !== 'object' || !Array.isArray(data.roleIds)) return cb({ error: 'Invalid request' });
    if (!socket.user.isAdmin && !userHasPermission(socket.user.id, 'manage_roles')) {
      return cb({ error: 'You lack permission to manage roles' });
    }
    try {
      const before = rankedIds(db);
      const wanted = data.roleIds;
      const known = new Set(before);
      if (wanted.length !== before.length || new Set(wanted).size !== wanted.length || !wanted.every(id => known.has(id))) {
        return cb({ error: 'The roles changed in the meantime. Try again.', stale: true });
      }
      const myRank = getUserEffectiveLevel(socket.user.id);
      const fixed = db.prepare('SELECT COUNT(*) AS n FROM roles WHERE level >= ?').get(Math.max(1, myRank)).n;
      if (before.slice(0, fixed).some((id, i) => wanted[i] !== id)) {
        return cb({ error: 'You can only move roles below your highest role' });
      }
      if (before.every((id, i) => wanted[i] === id)) return cb({ success: true });
      const refusal = roleOrderRefusal(before, wanted);
      if (refusal) return cb({ error: refusal });
      setRoleOrder(db, wanted);
      syncEveryone();
      refreshEveryone();
      socket.broadcast.except('bot-sockets').emit('roles-updated');
      cb({ success: true });
      const nameOf = new Map(db.prepare('SELECT id, name FROM roles').all().map(r => [r.id, r.name]));
      _audit({ actor: socket.user, action: 'role_order', target_type: 'role',
        details: { from: before.map(id => nameOf.get(id)), to: wanted.map(id => nameOf.get(id)) } });
    } catch (err) {
      console.error('set-role-order error:', err);
      cb({ error: 'Failed to move the role' });
    }
  });

  // ── What everyone may do ────────────────────────────────
  // Everyone is below every role, so whoever may change roles and has one of
  // their own may change it, with the permissions they hold themselves.
  socket.on('set-everyone-permissions', (data, callback) => {
    const cb = typeof callback === 'function' ? callback : () => {};
    if (!data || typeof data !== 'object' || !Array.isArray(data.permissions)) return cb({ error: 'Invalid request' });
    if (!socket.user.isAdmin && !userHasPermission(socket.user.id, 'manage_roles')) {
      return cb({ error: 'You lack permission to manage roles' });
    }
    if (getUserEffectiveLevel(socket.user.id) < 1) return cb({ error: 'You need a role of your own first, as you can only change what is below it' });
    if (data.permissions.includes('administrator')) return cb({ error: NO_ADMINISTRATOR });
    try {
      const mayGive = mayHandOut(), before = everyonePerms(db);
      const wanted = data.permissions.filter(p => VALID_ROLE_PERMS.includes(p) && mayGive(p));
      const after = [...new Set([...before.filter(p => !mayGive(p)), ...wanted])];
      const added = after.filter(p => !before.includes(p)), removed = before.filter(p => !after.includes(p));
      if (added.length || removed.length) {
        setEveryonePerms(db, after);
        refreshAllMembers();
        socket.broadcast.except('bot-sockets').emit('roles-updated');
        _audit({ actor: socket.user, action: 'role_update', target_type: 'role', target_name: 'Everyone',
          details: { ...(added.length ? { added } : {}), ...(removed.length ? { removed } : {}) } });
      }
      cb({ success: true, permissions: after });
    } catch (err) {
      console.error('set-everyone-permissions error:', err);
      cb({ error: 'Failed to change what everyone may do' });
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
    const target = db.prepare('SELECT * FROM roles WHERE id = ?').get(roleId);
    if (!target) return cb({ error: 'Role not found' });
    const rankRefusal = roleEditRefusal(target);
    if (rankRefusal) return cb({ error: rankRefusal });
    if (!socket.user.isAdmin) {
      const refusal = roleGrantRefusal(roleId);
      if (refusal) return cb({ error: refusal });
      // Its lines in the channels go with it, and a no there kept people out.
      if (db.prepare('SELECT 1 FROM channel_access WHERE role_id = ? AND allowed = 0').get(roleId)) {
        return cb({ error: 'A channel uses this role to keep people out. Change who can open that channel first, or ask the admin' });
      }
    }

    // Read the holders first: after the delete there is nothing left to ask.
    const heldBy = db.prepare('SELECT DISTINCT user_id FROM user_roles WHERE role_id = ?').all(roleId);
    const deletedRole = db.prepare('SELECT name FROM roles WHERE id = ?').get(roleId);
    const holderNames = db.prepare(`
      SELECT DISTINCT COALESCE(u.display_name, u.username) AS name FROM user_roles ur JOIN users u ON u.id = ur.user_id WHERE ur.role_id = ?
    `).all(roleId).map(r => r.name).slice(0, 50);
    db.prepare('DELETE FROM user_role_perms WHERE role_id = ?').run(roleId);
    db.prepare('DELETE FROM user_roles WHERE role_id = ?').run(roleId);
    db.prepare('DELETE FROM role_permissions WHERE role_id = ?').run(roleId);
    db.prepare('DELETE FROM roles WHERE id = ?').run(roleId);
    setRoleOrder(db, rankedIds(db));
    syncEveryone();
    broadcastChannelLists();
    // Its holders lost what it granted, the channels it showed them included:
    // they get their new set now, and a bot streaming the audit log that lost
    // View Audit Log stops. Everyone above it moved down a place.
    for (const r of heldBy) pushUserRoleState(r.user_id);
    refreshEveryone();
    socket.broadcast.except('bot-sockets').emit('roles-updated');
    cb({ success: true });
    _audit({ actor: socket.user, action: 'role_delete',
      target_type: 'role', target_id: roleId, target_name: deletedRole ? deletedRole.name : null,
      details: { holders: holderNames } });
  });

  // Shared with socketHandlers/permExceptions.js (per-person exceptions).
  ctx.permPanel = { canManagePermPanel, refreshUserRoles, mayHandOut, exceptionRefusal };

  function canManagePermPanel(socket) {
    return !!(socket.user && (socket.user.isAdmin || userHasPermission(socket.user.id, 'manage_roles')));
  }

  // ── Reset roles to default ─────────────────────────────
  socket.on('reset-roles-to-default', (data, callback) => {
    const cb = typeof callback === 'function' ? callback : () => {};
    // Takes every role away, those above whoever asks included.
    if (!socket.user.isOwner) return cb({ error: 'Only the Owner can reset roles' });

    try {
      db.exec('DELETE FROM user_role_perms');
      db.exec('DELETE FROM user_roles');
      db.exec('DELETE FROM role_permissions');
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
      syncEveryone();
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

    // Only the Owner may change their own roles: nobody else is ranked below
    // themselves.
    if (userId === socket.user.id && !socket.user.isOwner) {
      return cb({ error: 'You cannot modify your own roles' });
    }

    const role = db.prepare('SELECT * FROM roles WHERE id = ?').get(roleId);
    if (!role) return cb({ error: 'Role not found' });

    const refusal = roleGrantRefusal(roleId);
    if (refusal) return cb({ error: refusal });

    if (data.channelId) return cb({ error: SERVER_WIDE_ROLES });
    if (!canActOnUser(userId)) {
      return cb({ error: 'You can only change roles for people ranked below you' });
    }

    try {
      db.prepare('DELETE FROM user_roles WHERE user_id = ? AND role_id = ? AND channel_id IS NULL').run(userId, roleId);
      db.prepare(
        'INSERT INTO user_roles (user_id, role_id, channel_id, granted_by) VALUES (?, ?, NULL, ?)'
      ).run(userId, roleId, socket.user.id);

      refreshUserRoles(userId);
      cb({ success: true });
      try {
        const tgt = db.prepare('SELECT COALESCE(display_name, username) AS u FROM users WHERE id = ?').get(userId);
        _audit({ actor: socket.user, action: 'role_assign',
          target_type: 'user', target_id: userId, target_name: tgt ? tgt.u : null,
          details: { roleId, roleName: role.name } });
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

    // Only the Owner may change their own roles: nobody else is ranked below
    // themselves.
    if (userId === socket.user.id && !socket.user.isOwner) {
      return cb({ error: 'You cannot modify your own roles' });
    }

    const role = db.prepare('SELECT * FROM roles WHERE id = ?').get(roleId);
    if (!role) return cb({ error: 'Role not found' });
    const rankRefusal = roleEditRefusal(role);
    if (rankRefusal) return cb({ error: rankRefusal });

    if (data.channelId) return cb({ error: SERVER_WIDE_ROLES });
    if (!canActOnUser(userId)) {
      return cb({ error: 'You can only change roles for people ranked below you' });
    }

    const taken = db.prepare('DELETE FROM user_roles WHERE user_id = ? AND role_id = ? AND channel_id IS NULL').run(userId, roleId);
    if (!taken.changes) return cb({ error: 'They do not have that role' });

    const target = db.prepare('SELECT COALESCE(display_name, username) as username FROM users WHERE id = ?').get(userId);
    cb({ success: true, message: `Revoked role from ${target ? target.username : 'user'}` });

    try {
      const r = db.prepare('SELECT name FROM roles WHERE id = ?').get(roleId);
      _audit({ actor: socket.user, action: 'role_revoke',
        target_type: 'user', target_id: userId, target_name: target ? target.username : null,
        details: { roleId, roleName: r ? r.name : null } });
    } catch (err) {
      // The role is revoked; only its audit entry is missing.
      console.warn('[audit] role_revoke entry failed:', err.message);
    }

    refreshUserRoles(userId);
  });

  // ── Promote user ────────────────────────────────────────
  socket.on('promote-user', (data, callback) => {
    if (!data || typeof data !== 'object') return;
    const cb = typeof callback === 'function' ? callback : () => {};

    const userId = isInt(data.userId) ? data.userId : null;
    const roleId = isInt(data.roleId) ? data.roleId : null;
    if (!userId || !roleId) return cb({ error: 'Invalid parameters' });
    if (userId === socket.user.id) return cb({ error: 'Cannot promote yourself' });

    const hasPromotePerm = socket.user.isAdmin || userHasPermission(socket.user.id, 'promote_user');
    if (!hasPromotePerm) return cb({ error: 'You lack the promote_user permission' });

    const role = db.prepare('SELECT * FROM roles WHERE id = ?').get(roleId);
    if (!role) return cb({ error: 'Role not found' });
    const refusal = roleGrantRefusal(roleId);
    if (refusal) return cb({ error: refusal });

    if (data.channelId) return cb({ error: SERVER_WIDE_ROLES });
    if (!canActOnUser(userId)) {
      return cb({ error: 'You can only change roles for people ranked below you' });
    }
    try {
      db.prepare('DELETE FROM user_roles WHERE user_id = ? AND role_id = ? AND channel_id IS NULL').run(userId, roleId);
      db.prepare(
        'INSERT INTO user_roles (user_id, role_id, channel_id, granted_by) VALUES (?, ?, NULL, ?)'
      ).run(userId, roleId, socket.user.id);

      refreshUserRoles(userId);
      cb({ success: true });
      const tgt = db.prepare('SELECT COALESCE(display_name, username) AS u FROM users WHERE id = ?').get(userId);
      _audit({ actor: socket.user, action: 'role_assign',
        target_type: 'user', target_id: userId, target_name: tgt ? tgt.u : null,
        details: { roleId, roleName: role.name } });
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
        }

        for (const roleId of toAdd) {
          db.prepare(`
            INSERT INTO user_roles
              (user_id, role_id, channel_id, granted_by)
            VALUES (?, ?, NULL, ?)
          `).run(socket.user.id, roleId, socket.user.id);
        }
      });
      txn();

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

  // ── Transfer ownership ──────────────────────────────────
  // The Owner's alone, whatever permissions anyone else holds.
  socket.on('transfer-admin', async (data, callback) => {
    if (!data || typeof data !== 'object') return;
    const cb = typeof callback === 'function' ? callback : () => {};

    if (!socket.user.isOwner) return cb({ error: 'Only the Owner can transfer ownership' });

    if (transferAdminRef.value) return cb({ error: 'A transfer is already in progress' });
    transferAdminRef.value = true;

    try {
      const adminUser = db.prepare(
        'SELECT username, password_hash, oidc_subject, totp_secret, totp_enabled FROM users WHERE id = ?'
      ).get(socket.user.id);
      if (!adminUser) { transferAdminRef.value = false; return cb({ error: 'Your account was not found' }); }

      // An Owner who signed in through OIDC has no Haven password, so asking
      // for one did not merely inconvenience them, it closed the door: on a
      // server where everybody arrives through SSO, it could not be handed to
      // anyone at all. Those accounts confirm with their authenticator code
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
            error: 'Your account signs in through SSO, so there is no Haven password to confirm with. Turn on two-factor authentication in Settings, then transfer ownership.',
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

      const stillOwner = db.prepare('SELECT is_admin FROM users WHERE id = ?').get(socket.user.id);
      if (!stillOwner || !stillOwner.is_admin) { transferAdminRef.value = false; return cb({ error: 'You are no longer the Owner' }); }

      const userId = isInt(data.userId) ? data.userId : null;
      if (!userId) return cb({ error: 'Invalid user' });
      if (userId === socket.user.id) return cb({ error: 'Cannot transfer to yourself' });

      const targetUser = db.prepare('SELECT id, username, is_admin, is_bot, is_guest FROM users WHERE id = ?').get(userId);
      if (!targetUser) return cb({ error: 'User not found' });
      // A bot is run by whoever holds its token, a guest has no password, and
      // someone banned could not sign in to run the server.
      if (targetUser.is_bot) return cb({ error: 'A bot cannot be the Owner' });
      if (targetUser.is_guest) return cb({ error: 'A guest cannot be the Owner' });
      if (db.prepare('SELECT 1 FROM active_bans WHERE user_id = ?').get(userId)) return cb({ error: 'That person is banned' });
      if (targetUser.is_admin) return cb({ error: 'They are already the Owner' });

      try {
        const transferTxn = db.transaction(() => {
          db.prepare('UPDATE users SET is_admin = 1 WHERE id = ?').run(userId);
          db.prepare('UPDATE users SET is_admin = 0 WHERE id = ?').run(socket.user.id);

          // The Owner is deliberately not allowed to leave channels, so that
          // whoever runs the server can see what happens in all of them. That
          // guarantee quietly broke on transfer: the incoming Owner only had
          // whatever channels they had joined as an ordinary member, and there
          // was no way for them to add themselves back to the rest. Join them
          // to every non-DM channel so the new Owner starts with the same
          // visibility the old one had. Hiding a channel from your own sidebar
          // is a per-user view setting and stays available.
          db.prepare('DELETE FROM channel_left WHERE user_id = ?').run(userId);
          db.prepare('INSERT OR IGNORE INTO channel_members (channel_id, user_id) SELECT id, ? FROM channels WHERE is_dm = 0').run(userId);

          // The old Owner goes on with the ordinary roles they hold.
          grantAdminRole(db, userId);
        });
        transferTxn();
        _audit({ actor: socket.user, action: 'admin_transfer',
          target_type: 'user', target_id: userId, target_name: targetUser.username });

        for (const id of [userId, socket.user.id]) refreshUserRoles(id);
        for (const [code] of channelUsers) { emitOnlineUsers(code); }
        cb({ success: true, message: `${targetUser.username} is the Owner now` });
      } catch (err) {
        console.error('Transfer admin error:', err);
        cb({ error: 'Failed to transfer ownership' });
      }
    } finally {
      transferAdminRef.value = false;
    }
  });
};
