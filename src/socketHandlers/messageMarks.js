'use strict';

// What people put on a message without changing its text, for both backends:
//
//   pin-message, unpin-message          { messageId }
//   archive-message, unarchive-message  { messageId }   "protect" in the app
//   get-pinned-messages                 { code }
//   add-reaction, remove-reaction       { messageId, emoji }
//
// Pins and protection act in the channel the person has open. A reaction
// finds its channel from the message, since it can come from the small DM
// window while another channel is open.

const createPermissions = require('./asyncPermissions');
const selfDestruct = require('../selfDestruct');
const ferryReactions = require('../ferryReactions');
const { emitRoom } = require('./channelManagement');
const { isString } = require('./helpers');
const { isUsableEmoji } = require('../builtinEmojis');
const { groupHistoryFloor } = require('../groupHistory');
const { roomCode } = require('../db/channelSettings');
const { deliverSteps, inOrder } = require('../db/transactionSteps');
const { getActiveMute, muteNotice } = require('../db/messagePosting');
const { addReaction, removeReaction, listReactions } = require('../db/messageReactions');
const {
  messageChannel, messageChannelMember, messageForAction, messageAuthor,
  findPin, countPins, insertPin, deletePin, clearDestructAt, setProtection, listPins, formatPins,
} = require('../db/messageManagement');

const MAX_PINS = 50;
const UNAVAILABLE = 'This message feature is not available on this server yet';

module.exports = function register(socket, ctx, on = socket.on.bind(socket)) {
  const { io, db } = ctx;
  const pg = db.kind === 'postgres';
  const permissionsFor = tx => (pg ? createPermissions(tx) : ctx);
  const tell = text => socket.emit('error-msg', text);
  const refuse = text => () => tell(text);
  // SQLite says nothing here; the preview answers every refusal.
  const outside = pg ? refuse('Not a member of this channel') : undefined;

  // The channel someone has open is where they last were, not proof they
  // still reach it. Being the admin is no key to other people's DMs.
  function* reaches(tx, perms, channel, { asMember = false } = {}) {
    const user = socket.user;
    if (user.isAdmin && !channel.is_dm && !asMember) return true;
    if (!(yield messageChannelMember(tx, channel.id, user.id))) return false;
    return !!(user.isAdmin || (yield perms.roleGateAllows(user.id, channel)));
  }

  // Who hears of it. PostgreSQL checks who may still see the channel; the
  // person who did it always hears back.
  function* audience(tx, channel) {
    return pg ? [...new Set([...(yield ctx.roomAudience(tx, channel)), socket.id])] : undefined;
  }

  // ctx.messageChanges, shared by every socket on PostgreSQL, keeps live
  // events for one message in the order its changes were saved.
  const change = (messageId, failure, work) => inOrder(ctx.messageChanges, messageId, () => deliverSteps(db, work, err => {
    console.error(failure + ':', err);
    tell(failure);
  }));

  // One pin or protection event. update() makes the change on a locked
  // message. It answers with a refusal to run, or with what to announce:
  // { payload, untimed }, untimed for a message whose timer was stopped.
  function mark(event, { answer, permission, verb, action, pinning = false }, update) {
    on(event, data => {
      if (!Number.isSafeInteger(data?.messageId)) return;
      const { messageId } = data;
      const user = socket.user;
      const code = socket.currentChannel;
      return change(messageId, `Failed to ${verb} message`, function* (tx) {
        const perms = permissionsFor(tx);
        const channel = code ? yield messageChannel(tx, code, { pinning }) : null;
        if (!user.isAdmin && !(yield perms.userHasPermission(user.id, permission, channel ? channel.id : null))) {
          return refuse(`You don't have permission to ${verb} messages`);
        }
        if (!channel) return;
        if (!(yield* reaches(tx, perms, channel))) return outside;
        const message = yield messageForAction(tx, channel.id, messageId);
        if (pg && (channel.is_group || message?.role_menu)) return refuse(UNAVAILABLE);
        const result = yield* update(tx, message, channel);
        if (typeof result === 'function') return result;
        // What happens in a DM is its two people's business.
        const author = channel.is_dm ? null : yield messageAuthor(tx, message.user_id);
        const to = yield* audience(tx, channel);
        return async () => {
          // SQLite must not wait here: everything goes out in this turn.
          if (result.untimed) selfDestruct.forget(message.destruct_at);
          const audited = channel.is_dm ? null : ctx.logAudit?.({
            actor: user, action, target_type: 'message', target_id: messageId,
            target_name: author?.name || null, details: { channel: channel.name },
          });
          if (pg) await audited;
          emitRoom(io, code, to, answer, { channelCode: code, messageId, ...result.payload });
        };
      });
    });
  }

  mark('pin-message', { answer: 'message-pinned', permission: 'pin_message', verb: 'pin', action: 'message_pin', pinning: true },
    function* (tx, message, channel) {
      if (!message) return refuse('Message not found');
      if (pg && message.burn_seconds > 0) return refuse(UNAVAILABLE);
      if (yield findPin(tx, message.id)) return refuse('Message is already pinned');
      if ((yield countPins(tx, channel.id)).cnt >= MAX_PINS) return refuse(`Channel has reached the ${MAX_PINS}-pin limit`);
      yield insertPin(tx, message.id, channel.id, socket.user.id);
      // Pinning keeps a self-destructing message, as it keeps one from
      // auto-cleanup: the timer is dropped.
      if (message.destruct_at) yield clearDestructAt(tx, message.id);
      return { payload: { pinnedBy: socket.user.displayName }, untimed: !!message.destruct_at };
    });

  mark('unpin-message', { answer: 'message-unpinned', permission: 'pin_message', verb: 'unpin', action: 'message_unpin', pinning: true },
    function* (tx, message, channel) {
      const pin = message && (yield findPin(tx, message.id));
      if (!pin || pin.channel_id !== channel.id) return refuse('Message is not pinned');
      yield deletePin(tx, message.id);
      return {};
    });

  mark('archive-message', { answer: 'message-archived', permission: 'archive_messages', verb: 'archive', action: 'message_protect' },
    function* (tx, message) {
      if (!message) return refuse('Message not found');
      if (message.is_archived) return refuse('Message is already archived');
      // A protected message is kept: its self-destruct and burn-after-read
      // timers stop, the same as auto-cleanup and self-purge leave it alone.
      yield setProtection(tx, message.id, true);
      return { payload: { archivedBy: socket.user.displayName }, untimed: !!message.destruct_at };
    });

  mark('unarchive-message', { answer: 'message-unarchived', permission: 'archive_messages', verb: 'unarchive', action: 'message_unprotect' },
    function* (tx, message) {
      if (!message) return refuse('Message not found');
      if (!message.is_archived) return refuse('Message is not archived');
      yield setProtection(tx, message.id, false);
      return {};
    });

  on('get-pinned-messages', data => {
    const code = roomCode(data?.code);
    if (!code) return;
    return deliverSteps(db, function* (tx) {
      const channel = yield messageChannel(tx, code);
      if (!channel) return;
      if (!(yield* reaches(tx, permissionsFor(tx), channel, { asMember: true }))) return outside;
      if (pg && channel.is_group) return refuse(UNAVAILABLE);
      const pins = yield listPins(tx, channel.id, groupHistoryFloor(tx, channel, socket.user.id));
      return () => socket.emit('pinned-messages', { channelCode: code, pins: formatPins(pins) });
    }, err => {
      console.error('Failed to load pinned messages:', err);
      tell('Failed to load pinned messages');
    });
  });

  function react(event, added) {
    on(event, data => {
      if (!Number.isSafeInteger(data?.messageId) || !isString(data.emoji, 1, 70)) return;
      const { messageId, emoji } = data;
      const user = socket.user;
      return change(messageId, 'Failed to change reaction', function* (tx) {
        if (added) {
          const mute = muteNotice(yield getActiveMute(tx, user.id));
          if (mute) return refuse(mute);
          // A Unicode emoji, or :name: for one of Haven's own or the
          // server's custom ones.
          if (!(yield isUsableEmoji(tx, emoji))) return;
        }
        const channel = yield messageChannel(tx, null, { messageId });
        if (!channel) return;
        if (!(yield* reaches(tx, permissionsFor(tx), channel))) return outside;
        if (pg) {
          const message = yield messageForAction(tx, channel.id, messageId);
          if (channel.is_group || message?.role_menu) return refuse(UNAVAILABLE);
          // The preview's history leaves these out.
          if (!message || message.destruct_at || message.burn_seconds > 0) return;
        }
        if (channel.reactions_enabled === 0) return refuse('Reactions are disabled in this channel');
        yield (added ? addReaction : removeReaction)(tx, messageId, user.id, emoji);
        const reactions = pg ? yield listReactions(tx, messageId) : null;
        const to = yield* audience(tx, channel);
        return () => announce(channel, to, { messageId, emoji, added, reactions });
      });
    });
  }

  function announce({ id: channelId, code }, to, { messageId, emoji, added, reactions }) {
    try {
      // On a role menu this gives or takes the role, and may take the
      // reaction back, so SQLite reads the list after it. roles.js adds these
      // to ctx later on, so look them up now.
      ctx.applySelfRoleReaction?.(socket, messageId, emoji, added);
      // On a message Ferry carried, the Discord copy gets the bot's reaction.
      ctx.ferryReactionChanged?.({ messageId, channelId, emoji, added });
      emitRoom(io, code, to, 'reactions-updated', {
        channelCode: code, messageId, reactions: reactions || ferryReactions.listFor(db, messageId),
      });
      ctx.emitRolePickers?.(code, messageId);
      if (added) {
        ctx.fireWebhookEvent?.(channelId, code, 'reaction-added', {
          messageId, emoji, author: { id: socket.user.id, username: socket.user.displayName },
        });
      }
    } catch (err) {
      console.error('Announcing a reaction failed:', err);
    }
  }

  react('add-reaction', true);
  react('remove-reaction', false);
};
