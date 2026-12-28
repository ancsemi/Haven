'use strict';

// Picking a forum topic's co-hosts (#6042, src/topicCohosts.js), for both
// backends:
//
//   set-topic-cohosts   { messageId, userIds: [...] }  the whole list, by the author
//   leave-topic-cohosts { messageId }                  a co-host steps down
//
// The channel hears 'topic-cohosts' { channelCode, messageId, cohosts }, each
// person with the names they may see.

const { topicAuthorRefusal } = require('../forumTopics');
const { getActiveMute, muteNotice } = require('../db/messagePosting');
const { messageChannel, messageChannelMember } = require('../db/messageManagement');
const { topicForMeta } = require('../db/forums');
const { deliverSteps } = require('../db/transactionSteps');
const { MAX_COHOSTS, isCohost, cohostsFor, visibleTo } = require('../topicCohosts');
const { canReach } = require('./channelAccess');
const createPermissions = require('./asyncPermissions');

// Steps that read a topic's co-hosts and who has its forum open, and return
// what tells them. PostgreSQL calls that once the change is committed.
function* cohostNews({ io, roomAudience }, tx, channel, topic) {
  const list = (yield* cohostsFor(tx, [topic.id])).get(topic.id);
  const audience = tx.kind === 'postgres' ? yield roomAudience(tx, channel) : io.sockets.adapter.rooms.get(`channel:${channel.code}`) || [];
  return () => {
    for (const id of audience) {
      const s = io.sockets.sockets.get(id);
      if (s?.user) s.emit('topic-cohosts', { channelCode: channel.code, messageId: topic.id, cohosts: visibleTo(list, topic.user_id, s.user) });
    }
  };
}

module.exports = function register(socket, ctx, on = socket.on.bind(socket)) {
  const { io, db } = ctx;

  // The topic, for someone who can see its forum; nothing for anyone else.
  function* findTopic(tx, perms, data) {
    if (!data || typeof data !== 'object' || !Number.isSafeInteger(data.messageId) || data.messageId <= 0) return null;
    // Channel, then membership, then the topic, the order the other message
    // writes lock in.
    const channel = yield messageChannel(tx, null, { messageId: data.messageId });
    if (!channel || !channel.is_forum || channel.is_dm || !(yield* canReach(tx, socket.user, perms, channel))) return null;
    const topic = yield topicForMeta(tx, channel.id, data.messageId);
    return topic && !topic.thread_id ? { channel, topic } : null;
  }

  // work returns { error }, or what to do once the change is saved.
  function answer(event, work) {
    on(event, (data, callback) => {
      const cb = typeof callback === 'function' ? callback : () => { /* nobody is waiting for the answer */ };
      // PostgreSQL counts every event against one limit before it gets here.
      if (ctx.floodCheck?.('event')) return cb({ error: 'Slow down, you\'re doing that too fast' });
      return deliverSteps(db, function* (tx) {
        const perms = tx.kind === 'postgres' ? createPermissions(tx) : ctx;
        const result = yield* work(tx, perms, data);
        return () => {
          if (result.error) return cb(result);
          result.tell?.();
          cb({ success: true });
        };
      }, err => {
        console.error(event + ' error:', err);
        cb({ error: 'Failed to save the co-hosts' });
      });
    });
  }

  answer('set-topic-cohosts', function* (tx, perms, data) {
    const { user } = socket;
    const found = yield* findTopic(tx, perms, data);
    if (!found) return { error: 'Not a forum topic' };
    const { channel, topic } = found;
    if (topic.user_id == null || topic.user_id !== user.id) return { error: 'Only the author can choose co-hosts' };
    const refusal = user.isAdmin ? null : topicAuthorRefusal({
      mute: muteNotice(yield getActiveMute(tx, user.id)),
      mayEdit: yield perms.userHasPermission(user.id, 'edit_own_messages', channel.id),
      archived: topic.is_archived,
    });
    if (refusal) return { error: refusal };
    if (!Array.isArray(data.userIds) || data.userIds.length > MAX_COHOSTS || !data.userIds.every(id => Number.isSafeInteger(id) && id > 0)) {
      return { error: `A post can have up to ${MAX_COHOSTS} co-hosts` };
    }
    const wanted = new Set(data.userIds.filter(id => id !== topic.user_id));
    const now = new Set(((yield* cohostsFor(tx, [topic.id])).get(topic.id) || []).map(h => h.id));
    const added = [...wanted].filter(id => !now.has(id));
    const removed = [...now].filter(id => !wanted.has(id));
    // Only people who can read this forum already; it is not a way in.
    for (const id of added) {
      const person = yield tx.prepare('SELECT id, is_admin FROM users WHERE id = ?').get(id);
      const banned = yield tx.prepare('SELECT 1 FROM bans WHERE user_id = ?').get(id);
      if (!person || banned || !(yield messageChannelMember(tx, channel.id, id)) || !(person.is_admin || (yield perms.roleGateAllows(id, channel)))) {
        return { error: 'A co-host has to be a member of this channel' };
      }
    }
    if (!added.length && !removed.length) return {};
    for (const id of removed) yield tx.prepare('DELETE FROM topic_cohosts WHERE topic_id = ? AND user_id = ?').run(topic.id, id);
    for (const id of added) yield tx.prepare('INSERT INTO topic_cohosts (topic_id, user_id) VALUES (?, ?)').run(topic.id, id);
    const tellRoom = yield* cohostNews(ctx, tx, channel, topic);
    return { tell() {
      tellRoom();
      for (const s of io.sockets.sockets.values()) {
        if (s.user && added.includes(s.user.id)) {
          s.emit('toast', { type: 'info', message: `${user.displayName} made you a co-host of a post in #${channel.name}. You can edit it now` });
        }
      }
    } };
  });

  answer('leave-topic-cohosts', function* (tx, perms, data) {
    const found = yield* findTopic(tx, perms, data);
    if (!found || !(yield isCohost(tx, found.topic.id, socket.user.id))) return { error: 'You are not a co-host of this post' };
    yield tx.prepare('DELETE FROM topic_cohosts WHERE topic_id = ? AND user_id = ?').run(found.topic.id, socket.user.id);
    return { tell: yield* cohostNews(ctx, tx, found.channel, found.topic) };
  });
};

module.exports.cohostNews = cohostNews;
