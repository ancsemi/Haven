'use strict';

// "Manage members" for a channel that already exists: the channel's
// right-click menu lists everyone on the server with their roles, who is in
// the channel is ticked, and ticking or unticking people adds or removes
// them. Ticking everyone is Add all, unticking everyone is Remove all.
//
//   get-channel-add-members { code } -> { channel, users, roles, canAdd } or { error }
//   update-channel-members { code, add, remove } -> { success, added, removed } or { error }
//   add-channel-members { code, userIds } -> { success, added } or { error }
//   add-all-members { code } -> { success, added } or { error }
//   get-member-channels { userId } gives { channels } or { error }
//     one person's side of the same rules, for a bot's page in Settings:
//     the channels they are in, and those you may add them to or take
//     them out of. Changes go through update-channel-members.
//
// Who may add and who may remove is in channelAccess.js (memberRules). Banned
// people are left out, and guests too unless the admin does it. Nobody
// removes themselves here, only the admin removes a guest, and everyone but
// the Owner removes only people ranked below them.
//
// add-all-members takes what the switch at creation takes and stays out of
// private channels: it brings back whoever may see the channel and is not in
// it. The people added get the channel in their list straight away, the
// people removed lose it, and the member list is drawn again.

const { reachableChannelByCode, closedChannel, memberRules, stillInside } = require('./channelAccess');
const accessLists = require('../accessLists');
const { removeChannelMember } = require('../channelMemberRemoval');

const MAX_IDS = 10000;
const idList = (v) => (Array.isArray(v) && v.length <= MAX_IDS && v.every(Number.isInteger) ? [...new Set(v)] : null);

module.exports = function register(socket, ctx) {
  const { io, db, getUserEffectiveLevel, broadcastChannelLists, emitOnlineUsers, logAudit } = ctx;
  const audit = typeof logAudit === 'function' ? logAudit : () => {};

  socket.on('add-all-members', (data, callback) => {
    const cb = typeof callback === 'function' ? callback : () => {};
    const code = data && typeof data.code === 'string' ? data.code.trim() : '';
    if (!/^[a-f0-9]{8}$/i.test(code)) return cb({ error: 'Invalid channel' });
    const channel = socket.user.isAdmin
      ? db.prepare('SELECT * FROM channels WHERE code = ?').get(code)
      : reachableChannelByCode(ctx, socket.user, code);
    if (!channel || channel.is_dm) return cb({ error: 'Channel not found' });
    if (!memberRules(ctx, socket.user, channel).canAdd) return cb({ error: "You don't have permission to add members" });
    if (closedChannel(db, channel.id)) return cb({ error: 'A private channel stays invite-only' });

    let added = 0;
    try {
      added = accessLists.letBackIn(db, channel.id).filter(c => c.joined && c.channelId === channel.id).length;
      // A guest only uses the channels the admin opened to guests.
      if (socket.user.isAdmin) {
        added += db.prepare(`INSERT OR IGNORE INTO channel_members (channel_id, user_id)
          SELECT ?, id FROM users WHERE is_guest = 1 AND id NOT IN (SELECT user_id FROM active_bans)`).run(channel.id).changes;
      }
    } catch (err) {
      console.error('[add-all-members] failed:', err.message);
      return cb({ error: 'Could not add everyone' });
    }

    if (added) {
      broadcastChannelLists();
      emitOnlineUsers(channel.code);
      audit({ actor: socket.user, action: 'channel_add_all_members', target_type: 'channel',
        target_id: channel.id, target_name: channel.name, details: { added } });
    }
    cb({ success: true, added });
  });

  // The channel and what this person may do to its member list, or null when
  // they may do nothing there (or cannot reach it).
  function access(code) {
    if (typeof code !== 'string' || !/^[a-f0-9]{8}$/i.test(code)) return null;
    const channel = socket.user.isAdmin
      ? db.prepare('SELECT * FROM channels WHERE code = ?').get(code)
      : reachableChannelByCode(ctx, socket.user, code);
    if (!channel || channel.is_dm) return null;
    const { canAdd, canRemove } = memberRules(ctx, socket.user, channel);
    return canAdd || canRemove ? { channel, canAdd, canRemove } : null;
  }

  // The channel, if this person may add people to it, else null.
  function channelToAddTo(code) {
    const a = access(code);
    return a && a.canAdd ? a.channel : null;
  }

  // Whether this person may take that member out. target: { id, is_admin, is_guest }.
  function removable(a, target, myLevel) {
    if (!a.canRemove || target.id === socket.user.id) return false;
    if (target.is_admin || (target.is_guest && !socket.user.isAdmin)) return false;
    return socket.user.isOwner || getUserEffectiveLevel(target.id) < myLevel;
  }

  function addMembers(channel, ids) {
    const addedIds = [];
    const lookup = db.prepare(`SELECT u.id, u.is_guest, (b.id IS NOT NULL) AS banned
      FROM users u LEFT JOIN active_bans b ON b.user_id = u.id WHERE u.id = ?`);
    const member = db.prepare('SELECT 1 FROM channel_members WHERE channel_id = ? AND user_id = ?');
    db.transaction(() => {
      for (const id of ids) {
        const u = lookup.get(id);
        if (!u || u.banned || (u.is_guest && !socket.user.isAdmin)) continue;
        if (member.get(channel.id, id)) continue;
        accessLists.addPerson(db, channel.id, id);
        addedIds.push(id);
      }
    })();
    return addedIds;
  }

  function announceAdded(channel, addedIds) {
    const added = new Set(addedIds);
    for (const [, s] of io.sockets.sockets) {
      if (s.user && added.has(s.user.id)) s.emit('toast', { message: `${socket.user.displayName || socket.user.username} added you to #${channel.name}`, type: 'info' });
    }
    audit({ actor: socket.user, action: 'channel_add_members', target_type: 'channel',
      target_id: channel.id, target_name: channel.name, details: { added: addedIds.length } });
  }

  socket.on('get-channel-add-members', (data, callback) => {
    const cb = typeof callback === 'function' ? callback : () => {};
    let a;
    try { a = access(data && data.code); } catch (err) {
      console.warn('[manage-members] check failed, denying:', err.message);
      return cb({ error: 'Could not load members' });
    }
    if (!a) return cb({ error: "You don't have permission to manage members here" });
    const channel = a.channel;
    try {
      const members = new Set(db.prepare('SELECT user_id FROM channel_members WHERE channel_id = ?').all(channel.id).map(r => r.user_id));
      // A role hidden on profile cards keeps who holds it hidden here too.
      const shown = db.prepare('SELECT id, name, color, level, COALESCE(show_on_profile, 1) AS shown FROM roles ORDER BY level DESC, name').all()
        .filter(r => socket.user.isAdmin || r.shown !== 0);
      const shownIds = new Set(shown.map(r => r.id));
      const roleIds = new Map();
      for (const r of db.prepare('SELECT user_id, role_id FROM user_roles WHERE channel_id IS NULL').all()) {
        if (!shownIds.has(r.role_id)) continue;
        if (!roleIds.has(r.user_id)) roleIds.set(r.user_id, []);
        roleIds.get(r.user_id).push(r.role_id);
      }
      const myLevel = getUserEffectiveLevel(socket.user.id);
      const users = db.prepare(`
        SELECT id, username, display_name, is_guest, is_admin FROM users
        WHERE id NOT IN (SELECT user_id FROM active_bans) ORDER BY LOWER(COALESCE(display_name, username))
      `).all()
        // A guest only uses the channels the admin opened to guests.
        .filter(u => socket.user.isAdmin || !u.is_guest)
        // Someone who may only remove sees the people in the channel, not
        // every account on the server.
        .filter(u => a.canAdd || members.has(u.id))
        .map(u => {
          const inChannel = members.has(u.id);
          return { id: u.id, username: u.username, displayName: u.display_name || u.username,
            roles: roleIds.get(u.id) || [], inChannel, removable: inChannel && removable(a, u, myLevel) };
        });
      const held = new Set([].concat(...roleIds.values()));
      const roles = shown.filter(r => held.has(r.id)).map(r => ({ id: r.id, name: r.name, color: r.color }));
      cb({ channel: { code: channel.code, name: channel.name }, users, roles, canAdd: a.canAdd });
    } catch (err) {
      console.error('[manage-members] load failed:', err.message);
      cb({ error: 'Could not load members' });
    }
  });

  socket.on('get-member-channels', (data, callback) => {
    const cb = typeof callback === 'function' ? callback : () => {};
    const userId = data && Number.isInteger(data.userId) ? data.userId : null;
    const target = userId && db.prepare('SELECT id, is_admin, is_guest FROM users WHERE id = ?').get(userId);
    if (!target) return cb({ error: 'User not found' });
    try {
      const inIds = new Set(db.prepare('SELECT channel_id FROM channel_members WHERE user_id = ?').all(userId).map(r => r.channel_id));
      const channels = [];
      for (const ch of db.prepare('SELECT id, code, name, parent_channel_id FROM channels WHERE is_dm = 0 ORDER BY position, name').all()) {
        const a = access(ch.code);
        const inChannel = inIds.has(ch.id);
        const myLevel = getUserEffectiveLevel(socket.user.id);
        const canAdd = !!a && a.canAdd && !inChannel;
        const canRemove = !!a && inChannel && removable(a, target, myLevel);
        // Channels they are in are listed when this person can see them,
        // and may see who is in them.
        const seesIn = inChannel && ctx.memberView.canViewChannelMembers(socket.user, ch.id)
          && (a || reachableChannelByCode(ctx, socket.user, ch.code) || socket.user.isAdmin);
        if (canAdd || canRemove || seesIn) {
          channels.push({ code: ch.code, name: ch.name, sub: !!ch.parent_channel_id, inChannel, canAdd, canRemove });
        }
      }
      cb({ channels });
    } catch (err) {
      console.error('[member-channels] failed:', err.message);
      cb({ error: 'Could not load channels' });
    }
  });

  socket.on('add-channel-members', (data, callback) => {
    const cb = typeof callback === 'function' ? callback : () => {};
    const ids = data ? idList(data.userIds) : null;
    if (!ids || !ids.length) return cb({ error: 'Invalid request' });
    let channel;
    try { channel = channelToAddTo(data.code); } catch (err) {
      console.warn('[add-members] check failed, denying:', err.message);
      return cb({ error: 'Could not add members' });
    }
    if (!channel) return cb({ error: "You don't have permission to add members here" });

    let addedIds;
    try { addedIds = addMembers(channel, ids); } catch (err) {
      console.error('[add-members] failed:', err.message);
      return cb({ error: 'Could not add members' });
    }
    if (addedIds.length) {
      broadcastChannelLists();
      emitOnlineUsers(channel.code);
      announceAdded(channel, addedIds);
    }
    cb({ success: true, added: addedIds.length });
  });

  socket.on('update-channel-members', (data, callback) => {
    const cb = typeof callback === 'function' ? callback : () => {};
    const add = data ? idList(data.add || []) : null;
    const remove = data ? idList(data.remove || []) : null;
    if (!add || !remove || (!add.length && !remove.length)) return cb({ error: 'Invalid request' });
    let a;
    try { a = access(data.code); } catch (err) {
      console.warn('[manage-members] check failed, denying:', err.message);
      return cb({ error: 'Could not update members' });
    }
    if (!a || (add.length && !a.canAdd) || (remove.length && !a.canRemove)) {
      return cb({ error: "You don't have permission to manage members here" });
    }
    const channel = a.channel;

    let addedIds = [];
    const removedIds = [];
    try {
      if (add.length) addedIds = addMembers(channel, add);
      if (remove.length) {
        const myLevel = getUserEffectiveLevel(socket.user.id);
        const member = db.prepare(`SELECT u.id, u.is_admin, u.is_guest FROM users u
          JOIN channel_members cm ON cm.user_id = u.id AND cm.channel_id = ? WHERE u.id = ?`);
        for (const id of remove) {
          const target = member.get(channel.id, id);
          if (!target || !removable(a, target, myLevel)) continue;
          removeChannelMember(ctx, channel, id, { quiet: true });
          removedIds.push(id);
        }
      }
    } catch (err) {
      console.error('[manage-members] failed:', err.message);
      return cb({ error: 'Could not update members' });
    }

    if (addedIds.length) announceAdded(channel, addedIds);
    if (removedIds.length) {
      audit({ actor: socket.user, action: 'channel_remove_members', target_type: 'channel',
        target_id: channel.id, target_name: channel.name, details: { removed: removedIds.length } });
    }
    if (addedIds.length || removedIds.length) {
      broadcastChannelLists();
      emitOnlineUsers(channel.code);
    }
    cb({ success: true, added: addedIds.length, removed: removedIds.length, stillIn: stillInside(ctx, socket.user, channel.id, removedIds) });
  });
};
