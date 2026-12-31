'use strict';

// "Manage members" for a channel that already exists, for SQLite and
// PostgreSQL: the channel's right-click menu lists everyone on the server
// with their roles, who is in the channel is ticked, and ticking or unticking
// people adds or removes them. Ticking everyone is Add all, unticking
// everyone is Remove all.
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
// Who may add: the admin, Invite Users or Manage Server on a public channel,
// and on a private one whoever may invite to it one by one (its creator or a
// moderator there), since it is the same as inviting each of them. Banned
// people are left out, and guests too unless the admin does it.
//
// Who may remove: whoever may add (what you can add you can take out again),
// and anyone with Kick in the channel. Nobody removes themselves here, and
// only the admin removes an admin or a guest. A private channel's creator may
// remove anyone else; everyone else only people ranked below them.
//
// add-all-members takes what the switch at creation takes and stays out of
// private channels. The people added get the channel in their list straight
// away, the people removed lose it, and the member list is drawn again. The
// checks and the change are one transaction; rooms and lists follow once it
// is saved.

const { roomCode, roomForSettings } = require('../db/channelSettings');
const { addMember, publicSubs } = require('../db/channelMembership');
const { deliverSteps, retryingSteps, transactionSteps } = require('../db/transactionSteps');
const writeAudit = require('../db/postgres/audit');
const { memberRemovalSteps, showMemberRemoval } = require('../channelMemberRemoval');
const { seesChannelMembers } = require('../memberView');
const createPermissions = require('./asyncPermissions');
const { canReach } = require('./channelAccess');
const { rotateHiddenRooms } = require('./channelMembership');

const MAX_IDS = 10000;
const idList = (v) => (Array.isArray(v) && v.length <= MAX_IDS && v.every(Number.isInteger) ? [...new Set(v)] : null);

module.exports = function register(socket, ctx, on = socket.on.bind(socket)) {
  const { io, db } = ctx;
  const pg = db.kind === 'postgres';

  // change(tx, actor, perms, data, answer) returns what to do once it is
  // saved; answer(result) is such a function that only replies.
  function action(event, failure, change, steps = retryingSteps) {
    on(event, (data, callback) => {
      const cb = typeof callback === 'function' ? callback : () => {};
      const answer = result => () => cb(result);
      function* work(tx) {
        let actor = socket.user;
        if (pg) {
          const row = yield tx.prepare(`SELECT is_admin, is_guest FROM users u WHERE u.id = ? AND NOT EXISTS
            (SELECT 1 FROM bans b WHERE b.user_id = u.id)`).get(actor.id);
          if (!row) return answer({ error: failure });
          actor = { ...actor, isAdmin: !!row.is_admin, isGuest: !!row.is_guest };
        }
        return yield* change(tx, actor, pg ? createPermissions(tx) : ctx, data || {}, answer);
      }
      return deliverSteps(db, work, err => {
        console.error(`[${event}] failed:`, err.message);
        cb({ error: failure });
      }, steps);
    });
  }

  const audit = (tx, entry) => (pg ? writeAudit(tx, entry, { inTransaction: true }) : undefined);
  const auditLater = entry => { if (!pg) ctx.logAudit?.(entry); };

  // Whether a channel is closed to codes: private, or with a hidden code,
  // itself or through its parent.
  function* privacy(tx, channel) {
    const parent = channel.parent_channel_id
      ? yield tx.prepare('SELECT created_by, is_private, code_visibility FROM channels WHERE id = ?').get(channel.parent_channel_id)
      : null;
    const isPrivate = !!channel.is_private || channel.code_visibility === 'private'
      || !!(parent && (parent.is_private || parent.code_visibility === 'private'));
    return { parent, isPrivate };
  }

  // What this person may do to a channel's member list, or null when they
  // may do nothing there (or cannot reach it).
  function* accessTo(tx, actor, perms, channel) {
    if (!channel || channel.is_dm) return null;
    if (actor.isAdmin) return { channel, canAdd: true, canRemove: true, creator: true };
    if (!(yield* canReach(tx, actor, perms, channel))) return null;
    const { parent, isPrivate } = yield* privacy(tx, channel);
    const creator = isPrivate && (channel.created_by === actor.id || !!(parent && parent.created_by === actor.id));
    const kick = !!(yield perms.userHasPermission(actor.id, 'kick_user', channel.id));
    const canAdd = isPrivate
      ? creator || kick
      : !!((yield perms.userHasPermission(actor.id, 'invite_users')) || (yield perms.userHasPermission(actor.id, 'manage_server')));
    const canRemove = canAdd || kick;
    return canAdd || canRemove ? { channel, canAdd, canRemove, creator } : null;
  }

  // The channel a change names, held until the change is saved.
  function* access(tx, actor, perms, code, { lock = true } = {}) {
    if (!roomCode(code)) return null;
    const channel = lock ? yield roomForSettings(tx, code)
      : yield tx.prepare('SELECT * FROM channels WHERE code = ? AND is_dm = 0').get(code);
    return yield* accessTo(tx, actor, perms, channel);
  }

  // Whether this person may take that member out. target: { id, is_admin, is_guest }.
  function* removable(perms, actor, a, target, myLevel) {
    if (!a.canRemove || target.id === actor.id) return false;
    if (actor.isAdmin) return true;
    if (target.is_admin || target.is_guest) return false;
    if (a.creator) return true;
    return (yield perms.getUserEffectiveLevel(target.id, a.channel.id)) < myLevel;
  }
  const levelOf = (perms, actor, channel) => (actor.isAdmin ? Infinity : perms.getUserEffectiveLevel(actor.id, channel.id));

  // A top-level channel brings its public sub-channels along, as an invite
  // does. One with a hidden code is not public: people are added to it by name.
  function* addMembers(tx, actor, channel, ids) {
    const addedIds = [];
    const lookup = tx.prepare(`SELECT u.id, u.is_guest, EXISTS (SELECT 1 FROM bans b WHERE b.user_id = u.id) AS banned
      FROM users u WHERE u.id = ?`);
    const subs = channel.parent_channel_id ? [] : yield publicSubs(tx, channel.id);
    for (const id of ids) {
      const u = yield lookup.get(id);
      if (!u || u.banned || (u.is_guest && !actor.isAdmin)) continue;
      if (!(yield addMember(tx, channel.id, id)).changes) continue;
      for (const sub of subs) yield addMember(tx, sub.id, id);
      addedIds.push(id);
    }
    return addedIds;
  }

  function* noteAdded(tx, actor, channel, addedIds) {
    const entry = { actor, action: 'channel_add_members', target_type: 'channel',
      target_id: channel.id, target_name: channel.name, details: { added: addedIds.length } };
    yield audit(tx, entry);
    return () => {
      const added = new Set(addedIds);
      for (const s of io.sockets.sockets.values()) {
        if (s.user && added.has(s.user.id)) s.emit('toast', { message: `${actor.displayName || actor.username} added you to #${channel.name}`, type: 'info' });
      }
      auditLater(entry);
    };
  }

  action('add-all-members', 'Could not add everyone', function* (tx, actor, perms, data, answer) {
    const code = typeof data.code === 'string' ? data.code.trim() : '';
    if (!roomCode(code)) return answer({ error: 'Invalid channel' });
    const allowed = actor.isAdmin || (yield perms.userHasPermission(actor.id, 'invite_users'))
      || (yield perms.userHasPermission(actor.id, 'manage_server'));
    if (!allowed) return answer({ error: "You don't have permission to add members" });
    const channel = yield roomForSettings(tx, code);
    if (!channel || (!actor.isAdmin && !(yield* canReach(tx, actor, perms, channel)))) return answer({ error: 'Channel not found' });
    if (channel.is_private) return answer({ error: 'A private channel stays invite-only' });
    // A hidden-code channel, or a sub-channel under a private or hidden-code
    // one, is private to everyone but the admin, as invite-to-channel has it.
    if (!actor.isAdmin && (yield* privacy(tx, channel)).isPrivate) return answer({ error: 'A private channel stays invite-only' });

    // A guest only uses the channels the admin opened to guests.
    const added = (yield tx.prepare(`INSERT INTO channel_members (channel_id, user_id)
      SELECT ?, u.id FROM users u WHERE NOT EXISTS (SELECT 1 FROM bans b WHERE b.user_id = u.id) AND (? = 1 OR COALESCE(u.is_guest, 0) = 0)
      ON CONFLICT DO NOTHING RETURNING user_id`).all(channel.id, actor.isAdmin ? 1 : 0)).length;
    if (!added) return answer({ success: true, added });
    const entry = { actor, action: 'channel_add_all_members', target_type: 'channel',
      target_id: channel.id, target_name: channel.name, details: { added } };
    yield audit(tx, entry);
    return () => {
      ctx.broadcastChannelLists();
      ctx.emitOnlineUsers(channel.code);
      auditLater(entry);
      return answer({ success: true, added })();
    };
  });

  action('get-channel-add-members', 'Could not load members', function* (tx, actor, perms, data, answer) {
    const a = yield* access(tx, actor, perms, data.code, { lock: false });
    if (!a) return answer({ error: "You don't have permission to manage members here" });
    const channel = a.channel;
    const members = new Set((yield tx.prepare('SELECT user_id FROM channel_members WHERE channel_id = ?').all(channel.id)).map(r => r.user_id));
    // A role hidden on profile cards keeps who holds it hidden here too.
    const shown = (yield tx.prepare('SELECT id, name, color, level, COALESCE(show_on_profile, 1) AS shown FROM roles ORDER BY level DESC, name').all())
      .filter(r => actor.isAdmin || r.shown !== 0);
    const shownIds = new Set(shown.map(r => r.id));
    const roleIds = new Map();
    for (const r of yield tx.prepare('SELECT user_id, role_id FROM user_roles WHERE channel_id IS NULL ORDER BY user_id, role_id').all()) {
      if (!shownIds.has(r.role_id)) continue;
      if (!roleIds.has(r.user_id)) roleIds.set(r.user_id, []);
      roleIds.get(r.user_id).push(r.role_id);
    }
    const myLevel = yield levelOf(perms, actor, channel);
    const users = [];
    for (const u of yield tx.prepare(`SELECT id, username, display_name, is_guest, is_admin FROM users u
      WHERE NOT EXISTS (SELECT 1 FROM bans b WHERE b.user_id = u.id) ORDER BY LOWER(COALESCE(display_name, username)), id`).all()) {
      // A guest only uses the channels the admin opened to guests.
      if (u.is_guest && !actor.isAdmin) continue;
      const inChannel = members.has(u.id);
      // Someone who may only remove sees the people in the channel, not
      // every account on the server.
      if (!a.canAdd && !inChannel) continue;
      users.push({ id: u.id, username: u.username, displayName: u.display_name || u.username,
        roles: roleIds.get(u.id) || [], inChannel, removable: inChannel && (yield* removable(perms, actor, a, u, myLevel)) });
    }
    const held = new Set([].concat(...roleIds.values()));
    const roles = shown.filter(r => held.has(r.id)).map(r => ({ id: r.id, name: r.name, color: r.color }));
    return answer({ channel: { code: channel.code, name: channel.name }, users, roles, canAdd: a.canAdd });
  }, transactionSteps);

  action('get-member-channels', 'Could not load channels', function* (tx, actor, perms, data, answer) {
    const userId = Number.isInteger(data.userId) ? data.userId : null;
    const target = userId && (yield tx.prepare('SELECT id, is_admin, is_guest FROM users WHERE id = ?').get(userId));
    if (!target) return answer({ error: 'User not found' });
    const inIds = new Set((yield tx.prepare('SELECT channel_id FROM channel_members WHERE user_id = ?').all(userId)).map(r => r.channel_id));
    const channels = [];
    for (const ch of yield tx.prepare('SELECT * FROM channels WHERE is_dm = 0 ORDER BY position, name, id').all()) {
      const a = yield* accessTo(tx, actor, perms, ch);
      const inChannel = inIds.has(ch.id);
      const myLevel = a ? yield levelOf(perms, actor, ch) : Infinity;
      const canAdd = !!a && a.canAdd && !inChannel;
      const canRemove = !!a && inChannel && (yield* removable(perms, actor, a, target, myLevel));
      // Channels they are in are listed when this person can see them, and
      // may see who is in them.
      const seesIn = inChannel && (a || actor.isAdmin || (yield* canReach(tx, actor, perms, ch)))
        && (yield* seesChannelMembers(tx, perms, actor, ch.id));
      if (canAdd || canRemove || seesIn) {
        channels.push({ code: ch.code, name: ch.name, sub: !!ch.parent_channel_id, inChannel, canAdd, canRemove });
      }
    }
    return answer({ channels });
  }, transactionSteps);

  // Saved: the people added get the channel in their lists, the member list
  // is drawn again (at the new code, if it changed), and the person who
  // asked hears back.
  function afterChange(channel, { addedIds = [], removals = [], moves = [], announce, entry }, result) {
    return () => {
      announce?.();
      for (const [subs, id] of removals) showMemberRemoval(ctx, channel, subs, id, { quiet: true });
      let code = channel.code;
      if (pg) {
        for (const [rotation, audience] of moves) ctx.moveRoom(rotation, audience);
        code = moves.find(([rotation]) => rotation.channelId === channel.id)?.[0].newCode || code;
      } else if (removals.length) {
        ctx.rotatePrivateCodesAfterRemoval?.(channel.id);
        code = db.prepare('SELECT code FROM channels WHERE id = ?').get(channel.id)?.code || code;
      }
      if (entry) auditLater(entry);
      if (addedIds.length || removals.length) {
        ctx.broadcastChannelLists();
        ctx.emitOnlineUsers(code);
      }
      return result();
    };
  }

  action('add-channel-members', 'Could not add members', function* (tx, actor, perms, data, answer) {
    const ids = idList(data.userIds);
    if (!ids || !ids.length) return answer({ error: 'Invalid request' });
    const a = yield* access(tx, actor, perms, data.code);
    if (!a || !a.canAdd) return answer({ error: "You don't have permission to add members here" });
    const addedIds = yield* addMembers(tx, actor, a.channel, ids);
    const announce = addedIds.length ? yield* noteAdded(tx, actor, a.channel, addedIds) : null;
    return afterChange(a.channel, { addedIds, announce }, answer({ success: true, added: addedIds.length }));
  });

  action('update-channel-members', 'Could not update members', function* (tx, actor, perms, data, answer) {
    const add = idList(data.add || []);
    const remove = idList(data.remove || []);
    if (!add || !remove || (!add.length && !remove.length)) return answer({ error: 'Invalid request' });
    const a = yield* access(tx, actor, perms, data.code);
    if (!a || (add.length && !a.canAdd) || (remove.length && !a.canRemove)) {
      return answer({ error: "You don't have permission to manage members here" });
    }
    const channel = a.channel;
    const addedIds = add.length ? yield* addMembers(tx, actor, channel, add) : [];
    const removals = [];
    if (remove.length) {
      const myLevel = yield levelOf(perms, actor, channel);
      const member = tx.prepare(`SELECT u.id, u.is_admin, u.is_guest FROM users u
        JOIN channel_members cm ON cm.user_id = u.id AND cm.channel_id = ? WHERE u.id = ?`);
      for (const id of remove) {
        const target = yield member.get(channel.id, id);
        if (!target || !(yield* removable(perms, actor, a, target, myLevel))) continue;
        removals.push([yield* memberRemovalSteps(tx, channel, id), id]);
      }
    }
    const announce = addedIds.length ? yield* noteAdded(tx, actor, channel, addedIds) : null;
    let entry = null;
    let moves = [];
    if (removals.length) {
      entry = { actor, action: 'channel_remove_members', target_type: 'channel',
        target_id: channel.id, target_name: channel.name, details: { removed: removals.length } };
      yield audit(tx, entry);
      // The people taken out still know a private channel's code, so it changes.
      if (pg) moves = yield* rotateHiddenRooms(tx, ctx, channel.id);
    }
    return afterChange(channel, { addedIds, removals, moves, announce, entry },
      answer({ success: true, added: addedIds.length, removed: removals.length }));
  });
};
