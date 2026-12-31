'use strict';

// Joining a channel by code or invite link, leaving it, inviting someone and
// taking someone out, for SQLite and PostgreSQL.
//
//   join-channel { code } -> channel-joined and channels-list, or a toast for
//     an invite link
//   leave-channel { code } -> { success } or { error }
//   invite-to-channel { channelId, targetUserId } -> a toast to both
//   remove-from-channel { channelId, userId } -> { success } or { error }
//
// The checks and the change are one transaction. Rooms, calls and channel
// lists follow once it is saved.

const membership = require('../db/channelMembership');
const { roomCode } = require('../db/channelSettings');
const { messageChannelMember } = require('../db/messageManagement');
const { deliverSteps, retryingSteps } = require('../db/transactionSteps');
const writeAudit = require('../db/postgres/audit');
const { rotateCode } = require('../channelRotation');
const { memberRemovalSteps, showMemberRemoval } = require('../channelMemberRemoval');
const createPermissions = require('./asyncPermissions');
const { canReach } = require('./channelAccess');
const { emitRoom } = require('./channelManagement');
const { isInt } = require('./helpers');

// One answer for a code that opens nothing and for a channel it may not
// open, so that codes and DMs cannot be probed (#5348).
const UNKNOWN_CODE = 'Invalid channel code. Double-check it';
const isHidden = room => !!room && (!!room.is_private || room.code_visibility === 'private');

// On PostgreSQL: new codes for a channel and its sub-channels that are
// private or have a hidden code, after someone was taken out. Returns
// [rotation, audience] pairs for ctx.moveRoom once the change is saved.
function* rotateHiddenRooms(tx, ctx, channelId) {
  const moves = [];
  const hidden = yield tx.prepare(`SELECT * FROM channels WHERE (id = ? OR parent_channel_id = ?) AND is_dm = 0
    AND (is_private = 1 OR code_visibility = 'private') ORDER BY id`).all(channelId, channelId);
  for (const room of hidden) {
    const audience = yield ctx.roomAudience(tx, room);
    moves.push([yield* rotateCode(tx, room, ctx.generateChannelCode), audience]);
  }
  return moves;
}

module.exports = function registerChannelMembership(socket, ctx, on = socket.on.bind(socket)) {
  const { io, db } = ctx;
  const pg = db.kind === 'postgres';
  const say = text => () => socket.emit('error-msg', text);
  const socketsOf = userId => [...io.sockets.sockets.values()].filter(s => s.user?.id === userId && s.connected);

  // Every app someone has open gets the channel and its rooms, not only the
  // one they used (#5782). The list leaves out channels whose role gate the
  // person does not pass, and with them their live feed.
  const refreshLists = ctx.refreshLists || (userId => {
    const mine = socketsOf(userId);
    if (!mine.length) return;
    const list = ctx.getEnrichedChannels(userId, mine[0].user.isAdmin, room => { for (const s of mine) s.join(room); });
    for (const s of mine) s.emit('channels-list', list);
  });

  // change(tx, actor, perms, data, reply) returns what to do once it is
  // saved. With `acknowledge` the answer goes to the callback.
  function action(event, failure, change, { acknowledge = false } = {}) {
    on(event, (data, callback) => {
      const reply = result => { if (typeof callback === 'function') callback(result); };
      function* work(tx) {
        let actor = socket.user;
        if (pg) {
          const row = yield tx.prepare(`SELECT is_admin, is_guest FROM users u WHERE u.id = ? AND NOT EXISTS
            (SELECT 1 FROM bans b WHERE b.user_id = u.id)`).get(actor.id);
          if (!row) return;
          actor = { ...actor, isAdmin: !!row.is_admin, isGuest: !!row.is_guest };
        }
        return yield* change(tx, actor, pg ? createPermissions(tx) : ctx, data, reply);
      }
      return deliverSteps(db, work, err => {
        console.error(event + ' error:', err);
        if (acknowledge) reply({ error: failure });
        else socket.emit('error-msg', failure);
      }, retryingSteps);
    });
  }

  action('join-channel', 'Could not join the channel', function* (tx, actor, perms, data) {
    if (!data || typeof data !== 'object') return;
    // (#5381) Guests keep to the channels the admin opened to them.
    if (actor.isGuest) return say('Guests cannot join channels by code');
    const code = typeof data.code === 'string' ? data.code.trim() : '';
    if (!code) return say('Invalid channel code');

    // A link's code can be any word, so it is looked up before the format check.
    const invite = yield membership.inviteByCode(tx, code);
    if (invite) {
      const refusal = yield* membership.inviteRefusal(tx, invite, actor.id);
      if (refusal) return say(refusal);
    }
    const vanity = !invite && (yield membership.setting(tx, 'vanity_code'))?.value === code;
    if (!invite && !vanity && !/^[a-f0-9]{8}$/i.test(code)) return say('Invalid channel code format');
    if (invite || vanity || (yield membership.setting(tx, 'server_code'))?.value === code) {
      const count = yield* membership.joinPublicChannels(tx, actor.id, invite);
      if (invite) yield* membership.recordInviteUse(tx, invite.id, actor.id);
      const joined = `joined ${count} channel${count !== 1 ? 's' : ''}`;
      return () => {
        const sent = refreshLists(actor.id);
        if (invite || vanity) socket.emit('toast', { message: `Invite accepted: ${joined}`, type: 'success' });
        else socket.emit('error-msg', `Server code accepted: ${joined}`);
        return sent;
      };
    }

    const channel = yield membership.channelByCode(tx, code);
    if (!channel || channel.is_dm) return say(UNKNOWN_CODE);
    const isNew = !(yield messageChannelMember(tx, channel.id, actor.id));
    if (isNew && !actor.isAdmin) {
      // A code is no key to a private channel, which takes being added, nor
      // to a sub-channel, which comes with its parent (#5408). Someone
      // already inside may enter the code again to refresh.
      if (channel.parent_channel_id) {
        if (isHidden(channel) || !(yield messageChannelMember(tx, channel.parent_channel_id, actor.id))) return say(UNKNOWN_CODE);
      } else if (channel.is_private && channel.created_by !== actor.id) {
        return say(UNKNOWN_CODE);
      }
    }

    if (isNew) {
      yield membership.addMember(tx, channel.id, actor.id);
      yield* membership.grantAutoRoles(tx, actor.id);
      yield* membership.grantDefaultRole(tx, channel.id, actor.id);
    }
    if (!channel.parent_channel_id) {
      for (const sub of yield membership.publicSubs(tx, channel.id)) {
        yield membership.addMember(tx, sub.id, actor.id);
        yield* membership.grantDefaultRole(tx, sub.id, actor.id);
      }
    }

    let turnCode = false;
    if (isNew && channel.code_mode === 'dynamic' && channel.code_rotation_type === 'joins') {
      const count = (channel.code_rotation_counter || 0) + 1;
      turnCode = count >= (channel.code_rotation_interval || 5);
      if (!turnCode) yield tx.prepare('UPDATE channels SET code_rotation_counter = ? WHERE id = ?').run(count, channel.id);
    }
    const hears = actor.isAdmin || (yield perms.roleGateAllows(actor.id, channel));
    const seesCode = !isHidden(channel) || actor.isAdmin || channel.created_by === actor.id
      || (yield perms.userHasPermission(actor.id, 'kick_user', channel.id));
    const audience = pg ? yield ctx.roomAudience(tx, channel) : null;
    const rotation = pg && turnCode ? yield* rotateCode(tx, channel, ctx.generateChannelCode) : null;

    return () => {
      let active = channel.code;
      if (rotation) {
        ctx.moveRoom(rotation, audience);
        active = rotation.newCode;
      } else if (turnCode) {
        try {
          active = ctx.rotateChannelCode(channel.id, channel.code);
        } catch (err) {
          console.warn(`[ChannelRotation] Join-triggered rotation failed for channel ${channel.id}:`, err.message);
        }
      }
      if (hears) socket.join('channel:' + active);
      if (isNew) {
        const user = { id: actor.id, username: actor.displayName };
        emitRoom(io, active, audience && (hears ? [...audience, socket.id] : audience), 'user-joined', { channelCode: active, user });
        ctx.fireWebhookEvent?.(channel.id, active, 'member-joined', { user });
      }
      socket.emit('channel-joined', {
        id: channel.id, name: channel.name, code: active, display_code: seesCode ? active : '••••••••',
        created_by: channel.created_by, topic: channel.topic || '', is_dm: channel.is_dm || 0,
      });
      return refreshLists(actor.id);
    };
  });

  action('leave-channel', 'Could not leave the channel', function* (tx, actor, perms, data, reply) {
    if (!data || typeof data !== 'object') return;
    const refuse = error => () => reply({ error });
    const code = roomCode(data.code);
    if (!code) return refuse('Invalid code');
    const channel = yield membership.channelByCode(tx, code);
    if (!channel) return refuse('Channel not found');
    if (actor.isAdmin) return refuse('Admins cannot leave channels');
    if (channel.is_dm) return refuse('Use Delete DM instead');

    const codes = yield* membership.leave(tx, channel, actor.id);
    return () => {
      // Every tab and device leaves, sub-channels included, not just this one.
      const wasHere = pg || !!ctx.state.channelUsers.get(code)?.has(actor.id);
      ctx.liveAccess?.cutOff(actor.id, codes, 'You left this channel');
      if (wasHere) ctx.emitOnlineUsers(code);
      const sent = refreshLists(actor.id);
      reply({ success: true });
      return sent;
    };
  }, { acknowledge: true });

  action('invite-to-channel', 'Could not invite to the channel', function* (tx, actor, perms, data) {
    if (!data || typeof data !== 'object') return;
    const targetId = isInt(data.targetUserId) ? data.targetUserId : null;
    const channelId = isInt(data.channelId) ? data.channelId : null;
    if (!targetId || !channelId) return say('Invalid invite data');
    if (targetId === actor.id) return;
    if (!actor.isAdmin && !(yield messageChannelMember(tx, channelId, actor.id))) return say('You are not a member of that channel');
    const channel = yield membership.channelById(tx, channelId);
    if (!channel) return say('Channel not found');
    if (!actor.isAdmin) {
      // A sub-channel is reached through its parent, so one under a private
      // parent is as private as the parent.
      const parent = channel.parent_channel_id
        ? yield tx.prepare('SELECT created_by, is_private, code_visibility FROM channels WHERE id = ?').get(channel.parent_channel_id)
        : null;
      const isCreator = channel.created_by === actor.id || parent?.created_by === actor.id;
      if ((isHidden(channel) || isHidden(parent)) && !isCreator && !(yield perms.userHasPermission(actor.id, 'kick_user', channelId))) {
        return say('Only the channel creator or moderators can invite people to private channels');
      }
    }
    const target = yield tx.prepare(`SELECT id, username, is_guest FROM users u
      WHERE id = ? AND NOT EXISTS (SELECT 1 FROM bans b WHERE b.user_id = u.id)`).get(targetId);
    if (!target) return say('User not found');
    // A guest sees only the channels the admin opened to guests (join-channel
    // refuses them a code too), so an invite is no way past that list.
    if (target.is_guest && !actor.isAdmin) return say('Guests can only use the channels the admin opened to them');
    if (!(yield membership.addMember(tx, channelId, targetId)).changes) return say(`${target.username} is already in #${channel.name}`);
    if (!channel.parent_channel_id) {
      for (const sub of yield membership.publicSubs(tx, channelId)) yield membership.addMember(tx, sub.id, targetId);
    }
    yield* membership.grantAutoRoles(tx, targetId);
    return () => {
      const sent = refreshLists(targetId);
      for (const s of socketsOf(targetId)) s.emit('toast', { message: `${actor.username} invited you to #${channel.name}`, type: 'info' });
      socket.emit('toast', { message: `Invited ${target.username} to #${channel.name}`, type: 'success' });
      return sent;
    };
  });

  action('remove-from-channel', 'Could not remove them from the channel', function* (tx, actor, perms, data, reply) {
    const refuse = error => () => reply({ error });
    const targetId = isInt(data?.userId) ? data.userId : null;
    const channelId = isInt(data?.channelId) ? data.channelId : null;
    if (!targetId || !channelId) return refuse('Invalid data');
    if (targetId === actor.id) return refuse("You can't remove yourself");
    // Only from a channel the remover can reach themselves, and the same
    // answer for one that does not exist, so ids cannot be walked for names.
    const channel = yield membership.channelById(tx, channelId);
    if (!channel || !(yield* canReach(tx, actor, perms, channel))) return refuse('Channel not found');
    if (!actor.isAdmin) {
      if (!(yield perms.userHasPermission(actor.id, 'kick_user', channelId))) {
        return refuse("You don't have permission to remove users from channels");
      }
      const level = yield perms.getUserEffectiveLevel(actor.id, channelId);
      if ((yield perms.getUserEffectiveLevel(targetId, channelId)) >= level) return refuse("You can't remove a user with equal or higher rank");
    }
    const target = yield tx.prepare('SELECT username, COALESCE(display_name, username) AS name FROM users WHERE id = ?').get(targetId);
    if (!target) return refuse('User not found');
    if (!(yield messageChannelMember(tx, channelId, targetId))) return refuse(`${target.username} is not in #${channel.name}`);

    const subs = yield* memberRemovalSteps(tx, channel, targetId);
    const entry = { actor, action: 'channel_member_remove', target_type: 'user', target_id: targetId, target_name: target.name,
      details: { channel: channel.name } };
    // The removed person still knows a private channel's code, so it changes.
    let moves = [];
    if (pg) {
      moves = yield* rotateHiddenRooms(tx, ctx, channelId);
      yield writeAudit(tx, entry, { inTransaction: true });
    }
    return () => {
      // Out of the rooms first: whoever is left there hears the new code.
      showMemberRemoval({ ...ctx, refreshLists }, channel, subs, targetId, { quiet: true });
      let code = channel.code;
      if (pg) {
        for (const [rotation, audience] of moves) ctx.moveRoom(rotation, audience);
        code = moves.find(([rotation]) => rotation.channelId === channelId)?.[0].newCode || code;
      } else {
        ctx.rotatePrivateCodesAfterRemoval?.(channelId);
        code = db.prepare('SELECT code FROM channels WHERE id = ?').get(channelId).code;
      }
      ctx.emitOnlineUsers(code);
      reply({ success: true });
      if (!pg) ctx.logAudit?.(entry);
      socket.emit('error-msg', `Removed ${target.username} from #${channel.name}`);
    };
  }, { acknowledge: true });
};

module.exports.rotateHiddenRooms = rotateHiddenRooms;
