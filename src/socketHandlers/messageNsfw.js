'use strict';

// Mark a message NSFW, or take the mark off, for SQLite and PostgreSQL. The
// rules live in src/messageNsfw.js.
//
//   set-message-nsfw { messageId, nsfw }  -> { success } or { error }
//   message-nsfw { channelCode, messageId, threadId, nsfw }  to the channel
//
// A moderator marking someone else's message is recorded in the audit log.

const { isInt } = require('./helpers');
const { canReach } = require('./channelAccess');
const { emitRoom } = require('./channelManagement');
const createPermissions = require('./asyncPermissions');
const { nsfwAllowed } = require('../messageNsfw');
const { messageChannel, messageChannelMember } = require('../db/messageManagement');
const { deliverSteps, inOrder } = require('../db/transactionSteps');

module.exports = function register(socket, ctx, on = socket.on.bind(socket)) {
  const { io, db } = ctx;
  const pg = db.kind === 'postgres';

  on('set-message-nsfw', (data, cb) => {
    const reply = typeof cb === 'function' ? cb : () => {};
    if (!data || typeof data !== 'object' || !isInt(data.messageId) || typeof data.nsfw !== 'boolean') return reply({ error: 'Invalid request' });
    const { messageId, nsfw } = data;
    const { user } = socket;
    const refuse = error => () => reply({ error });
    // Changes to one message go out in the order they were saved.
    return inOrder(ctx.nsfwChanges, messageId, () => deliverSteps(db, function* (tx) {
      const perms = pg ? createPermissions(tx) : ctx;
      const channel = yield messageChannel(tx, null, { messageId });
      const open = channel && (channel.is_dm ? yield messageChannelMember(tx, channel.id, user.id) : yield* canReach(tx, user, perms, channel));
      const msg = open && (yield tx.prepare(`SELECT id, user_id, thread_id, nsfw, nsfw_by FROM messages WHERE id = ?${tx.sql.lock('noKeyUpdate')}`).get(messageId));
      if (!msg) return refuse('Message not found');
      const isMod = !channel.is_dm && !!(yield perms.userHasPermission(user.id, 'delete_message', channel.id));
      if (!nsfwAllowed({ msg: { ...msg, is_dm: channel.is_dm }, user, isMod, nsfw })) return refuse('You can\'t change the NSFW mark on this message');
      yield tx.prepare('UPDATE messages SET nsfw = ?, nsfw_by = ? WHERE id = ?').run(nsfw ? 1 : 0, nsfw ? user.id : null, msg.id);
      const audience = pg ? yield ctx.roomAudience(tx, channel) : null;
      return () => {
        emitRoom(io, channel.code, audience, 'message-nsfw', { channelCode: channel.code, messageId: msg.id, threadId: msg.thread_id || null, nsfw });
        reply({ success: true });
        if (msg.user_id === user.id || channel.is_dm) return;
        return ctx.logAudit?.({
          actor: user, action: nsfw ? 'message_nsfw_on' : 'message_nsfw_off',
          target_type: 'channel', target_id: channel.id, target_name: channel.name,
          details: { messageId: msg.id, author: msg.user_id },
        });
      };
    }, err => {
      console.error('set-message-nsfw error:', err.code || err.message);
      reply({ error: 'Could not change the NSFW mark' });
    }));
  });
};
