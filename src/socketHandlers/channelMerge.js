'use strict';

// "Merge into..." on a channel's menu: the admin folds one channel into
// another, for the duplicates a Ferry import leaves next to channels copied
// by hand (the rules are in src/mergeChannels.js). For SQLite and PostgreSQL.
//
//   merge-channels-preview { fromCode, toCode } -> { counts, repostCount, reposts } or { error }
//   merge-channels { fromCode, toCode, dropReposts } -> { success, moved, duplicates, reposts } or { error }
//
// Only the admin: a merge deletes a channel and changes who can read its
// history, which no channel permission covers. Everyone in the source is sent
// to the merged channel, and everyone in the target reloads it.

const { previewSteps, mergeSteps } = require('../mergeChannels');
const forumUnread = require('../forumUnread');
const { clearChannelRuntimeState } = require('../channelRotation');
const { deliverSteps, retryingSteps, transactionSteps } = require('../db/transactionSteps');
const writeAudit = require('../db/postgres/audit');
const { emitNaming } = require('./channelAccess');
const { emitRoom } = require('./channelManagement');

const CODE = /^[a-f0-9]{8}$/i;
const ONLY_ADMIN = 'Only the admin can merge channels';

module.exports = function register(socket, ctx, on = socket.on.bind(socket)) {
  const { io, db } = ctx;
  const pg = db.kind === 'postgres';

  // change(tx, from, to, data) runs once the person is known to be the admin
  // and both codes name channels; it returns what to do once it is saved.
  function action(event, failure, change, { lock, steps }) {
    on(event, (data, callback) => {
      const cb = typeof callback === 'function' ? callback : () => {};
      const answer = result => () => cb(result);
      if (!socket.user.isAdmin) return cb({ error: ONLY_ADMIN });
      const fromCode = typeof data?.fromCode === 'string' ? data.fromCode.trim() : '';
      const toCode = typeof data?.toCode === 'string' ? data.toCode.trim() : '';
      if (!CODE.test(fromCode) || !CODE.test(toCode)) return cb({ error: 'Invalid channels' });
      function* work(tx) {
        if (pg && !(yield tx.prepare('SELECT is_admin FROM users WHERE id = ?').get(socket.user.id))?.is_admin) {
          return answer({ error: ONLY_ADMIN });
        }
        // A merge holds both rooms, in id order, until it is saved.
        const rooms = yield tx.prepare(`SELECT * FROM channels WHERE code IN (?, ?) ORDER BY id${lock ? tx.sql.lock('update') : ''}`).all(fromCode, toCode);
        const from = rooms.find(r => r.code === fromCode);
        const to = rooms.find(r => r.code === toCode);
        return yield* change(tx, from, to, answer, data);
      }
      return deliverSteps(db, work, err => {
        console.error(`[${event}] failed:`, err);
        cb({ error: failure });
      }, steps);
    });
  }

  action('merge-channels-preview', 'Could not work out the merge', function* (tx, from, to, answer) {
    return answer(yield* previewSteps(tx, from, to));
  }, { steps: transactionSteps });

  action('merge-channels', 'Failed to merge the channels', function* (tx, from, to, answer, data) {
    const result = yield* mergeSteps(tx, { from, to, dropReposts: data.dropReposts });
    if (result.error) return answer({ error: result.error });
    const entry = {
      actor: socket.user, action: 'channel_merge', target_type: 'channel', target_id: to.id, target_name: to.name,
      details: { fromChannel: from.name, fromCode: from.code, ...result },
    };
    // Those in the source who may open the target are told where it went;
    // the rest only that it is gone. On PostgreSQL that is worked out here,
    // from the sockets in the source's room, against the target's members.
    const told = pg ? new Set(yield ctx.roomAudience(tx, { ...to, code: from.code })) : null;
    const reload = pg ? yield ctx.roomAudience(tx, to) : null;
    if (pg) yield writeAudit(tx, entry, { inTransaction: true });
    return () => {
      forumUnread.forget(from.id);
      forumUnread.forget(to.id);
      ctx.botAudioManager?.stopChannel(from.code, 'channel-deleted');
      ctx.broadcastChannelLists();
      const payload = { code: from.code, into: to.code, name: to.name };
      if (pg) {
        for (const id of io.sockets.adapter.rooms.get('channel:' + from.code) || []) {
          io.sockets.sockets.get(id)?.emit('channel-merged', told.has(id) ? payload : { code: from.code });
        }
        ctx.forgetRoom(from.code);
      } else {
        emitNaming(ctx, [`channel:${from.code}`, `voice:${from.code}`], 'channel-merged', payload, to, ['into', 'name']);
        clearChannelRuntimeState(ctx.state, from.code);
        ctx.logAudit?.(entry);
      }
      emitRoom(io, to.code, reload, 'messages-received', { channelCode: to.code, messageIds: [] });
      answer({ success: true, ...result })();
    };
  }, { lock: true, steps: retryingSteps });
};
