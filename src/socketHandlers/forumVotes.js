'use strict';

// Votes on forum topics (#5742) and on each picture of a blog post (#5784),
// for both backends. Queries live in src/db/forums.js.
//
//   set-forum-votes { code, mode: 'off' | 'likes' | 'both' }   Channel Functions
//   vote-topic      { messageId, value: 1 | -1 | 0 }           0 takes a vote back
//   vote-piece      { messageId, value: 1 | -1 | 0 }           one picture of a blog post
//
// A piece is the topic or one of its author's additions, so a picture's
// votes are ordinary forum_votes rows keyed by its message, with the same
// rules as topic votes. Everyone viewing the forum gets the new counts live
// ('topic-votes'). Who voted which way is not broadcast; only the voter's own
// devices learn their vote ('topic-vote-mine').

const { MODES, MODE_NAMES } = require('../forumVotes');
const { deliverSteps, inOrder } = require('../db/transactionSteps');
const { getActiveMute } = require('../db/messagePosting');
const { messageChannelMember } = require('../db/messageManagement');
const { roomCode, roomForSettings, updateRoomSettings } = require('../db/channelSettings');
const { voteTotals, saveVote, clearVote, voteTarget, messagePlace, isBlogPart } = require('../db/forums');
const createPermissions = require('./asyncPermissions');

// Why this person may not cast `value` on a message in this forum, or null
// when they may. Topic votes and picture votes share it, so both follow the
// same rules. An error while checking access refuses the vote.
function* voteRefusal(tx, perms, user, row, value) {
  let allowed = false;
  try {
    // Only people who can see the forum may vote in it.
    const member = yield messageChannelMember(tx, row.channel_id, user.id);
    const banned = yield tx.prepare('SELECT 1 FROM bans WHERE user_id = ?').get(user.id);
    allowed = !!member && !banned &&
      (user.isAdmin || (yield perms.roleGateAllows(user.id, { id: row.channel_id, role_gate: row.role_gate })));
  } catch (err) {
    console.warn('[forum-votes] access check failed, refusing the vote:', err.code || err.message);
    allowed = false;
  }
  if (!allowed) return 'Not a member of this channel';

  const mode = row.forum_votes || 0;
  if (mode === MODES.off) return 'Votes are turned off in this forum';
  if (value === -1 && mode !== MODES.both) return 'Dislikes are turned off in this forum';

  // A muted member cannot vote, the same as reacting.
  if (yield getActiveMute(tx, user.id)) return 'You are in a timeout';
  return null;
}

function* topicTarget(tx, messageId) {
  const topic = yield voteTarget(tx, messageId);
  return !topic || topic.thread_id || !topic.is_forum || topic.is_dm ? null : topic;
}

// A piece of a blog post: the topic itself, or one of its author's additions
// in the topic's thread, in a forum with blog mode on.
function* pieceTarget(tx, messageId) {
  const m = yield voteTarget(tx, messageId);
  if (!m || !m.is_forum || m.is_dm || Number(m.forum_blog) !== 1) return null;
  if (m.thread_id) {
    const topic = yield messagePlace(tx, m.thread_id);
    if (!topic || topic.thread_id || topic.channel_id !== m.channel_id) return null;
    if (!(yield isBlogPart(tx, m.id))) return null;
  }
  return m;
}

// ctx.voteChanges, shared by every socket on PostgreSQL, keeps one message's
// counts in commit order, so a later one never reaches viewers first.
module.exports = function register(socket, ctx, on = socket.on.bind(socket)) {
  const { io, db, broadcastChannelLists } = ctx;
  const pg = db.kind === 'postgres';
  const permissionsFor = tx => (pg ? createPermissions(tx) : ctx);

  on('set-forum-votes', (data, callback) => {
    const cb = typeof callback === 'function' ? callback : () => {};
    if (!data || typeof data !== 'object') return cb({ error: 'Invalid request' });
    const code = roomCode(data.code);
    if (!code) return cb({ error: 'Invalid channel' });
    if (!Object.hasOwn(MODES, data.mode)) return cb({ error: 'Invalid setting' });
    const mode = MODES[data.mode];
    const user = socket.user;
    return deliverSteps(db, function* (tx) {
      const channel = yield roomForSettings(tx, code, 'id, role_gate');
      if (!channel) return () => cb({ error: 'Channel not found' });
      // Changed only from inside the channel, through its gate, as the other
      // channel settings are.
      const perms = permissionsFor(tx);
      if (!user.isAdmin && (!(yield messageChannelMember(tx, channel.id, user.id)) ||
          !(yield perms.roleGateAllows(user.id, channel)) ||
          !(yield perms.userHasPermission(user.id, 'manage_channel_settings', channel.id)))) {
        return () => cb({ error: 'You don\'t have permission to change this channel\'s settings' });
      }
      yield updateRoomSettings(tx, channel.id, { forum_votes: mode });
      return () => {
        broadcastChannelLists();
        io.to(`channel:${code}`).emit('forum-votes-mode', { code, mode: MODE_NAMES[mode] });
        cb({ success: true, mode: MODE_NAMES[mode] });
      };
    }, err => {
      console.error('set-forum-votes error:', err);
      cb({ error: 'Failed to save the setting' });
    });
  });

  function vote(event, findTarget, notFound) {
    on(event, (data, callback) => {
      const cb = typeof callback === 'function' ? callback : () => {};
      if (!data || typeof data !== 'object') return cb({ error: 'Invalid request' });
      const { messageId, value } = data;
      if (!Number.isInteger(messageId) || messageId <= 0 || ![1, -1, 0].includes(value)) return cb({ error: 'Invalid vote' });
      const user = socket.user;

      return inOrder(ctx.voteChanges, messageId, () => deliverSteps(db, function* (tx) {
        const target = yield* findTarget(tx, messageId);
        if (!target) return () => cb({ error: notFound });
        const refusal = yield* voteRefusal(tx, permissionsFor(tx), user, target, value);
        if (refusal) return () => cb({ error: refusal });
        if (value === 0) yield clearVote(tx, messageId, user.id);
        else yield saveVote(tx, messageId, user.id, value);
        const { likes, dislikes } = yield voteTotals(tx, messageId);
        return () => {
          io.to(`channel:${target.code}`).emit('topic-votes', { channelCode: target.code, messageId, likes, dislikes });
          for (const s of io.sockets.sockets.values()) {
            if (s !== socket && s.user && s.user.id === user.id) {
              s.emit('topic-vote-mine', { channelCode: target.code, messageId, value });
            }
          }
          cb({ success: true, messageId, mine: value, likes, dislikes });
        };
      }, err => {
        console.error(`${event} error:`, err);
        cb({ error: 'Failed to save the vote' });
      }));
    });
  }
  vote('vote-topic', topicTarget, 'That is not a forum topic');
  vote('vote-piece', pieceTarget, 'That is not a picture in a blog post');
};
