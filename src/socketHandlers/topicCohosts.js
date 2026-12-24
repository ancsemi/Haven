'use strict';

// Picking a forum topic's co-hosts (#6042, src/topicCohosts.js):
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
const { MAX_COHOSTS, isCohost, cohostsFor, visibleTo } = require('../topicCohosts');

function tellRoom(io, db, code, topic) {
  const list = cohostsFor(db, [topic.id]).get(topic.id);
  for (const id of io.sockets.adapter.rooms.get(`channel:${code}`) || []) {
    const s = io.sockets.sockets.get(id);
    if (s?.user) s.emit('topic-cohosts', { channelCode: code, messageId: topic.id, cohosts: visibleTo(list, topic.user_id, s.user) });
  }
}

function register(socket, ctx) {
  const { io, db, userHasPermission, roleGateAllows, floodCheck } = ctx;

  // The topic, for someone who can see its forum; null for anyone else.
  function findTopic(data) {
    if (!data || typeof data !== 'object' || !Number.isSafeInteger(data.messageId) || data.messageId <= 0) return null;
    const channel = messageChannel(db, null, { messageId: data.messageId });
    if (!channel || !channel.is_forum || channel.is_dm) return null;
    if (!mayBeHere(channel, socket.user)) return null;
    const topic = topicForMeta(db, channel.id, data.messageId);
    return topic && !topic.thread_id ? { channel, topic } : null;
  }
  function mayBeHere(channel, user) {
    if (user.isAdmin) return true;
    return !!messageChannelMember(db, channel.id, user.id) && !!roleGateAllows(user.id, channel);
  }

  socket.on('set-topic-cohosts', (data, callback) => {
    const cb = typeof callback === 'function' ? callback : () => {};
    if (floodCheck('event')) return cb({ error: 'Slow down, you\'re doing that too fast' });
    const found = findTopic(data);
    if (!found) return cb({ error: 'Not a forum topic' });
    const { channel, topic } = found;
    if (topic.user_id == null || topic.user_id !== socket.user.id) return cb({ error: 'Only the author can choose co-hosts' });
    const refusal = socket.user.isAdmin ? null : topicAuthorRefusal({
      mute: muteNotice(getActiveMute(db, socket.user.id)),
      mayEdit: userHasPermission(socket.user.id, 'edit_own_messages', channel.id),
      archived: topic.is_archived,
    });
    if (refusal) return cb({ error: refusal });
    if (!Array.isArray(data.userIds) || data.userIds.length > MAX_COHOSTS || !data.userIds.every(id => Number.isSafeInteger(id) && id > 0)) {
      return cb({ error: `A post can have up to ${MAX_COHOSTS} co-hosts` });
    }
    const wanted = new Set(data.userIds.filter(id => id !== topic.user_id));
    const now = new Set((cohostsFor(db, [topic.id]).get(topic.id) || []).map(h => h.id));
    const added = [];
    // Only people who can read this forum already; it is not a way in.
    for (const id of wanted) {
      if (now.has(id)) continue;
      const person = db.prepare('SELECT id, is_admin FROM users WHERE id = ?').get(id);
      const banned = db.prepare('SELECT 1 FROM bans WHERE user_id = ?').get(id);
      if (!person || banned || !messageChannelMember(db, channel.id, id) || !(person.is_admin || roleGateAllows(id, channel))) {
        return cb({ error: 'A co-host has to be a member of this channel' });
      }
      added.push(id);
    }
    const removed = [...now].filter(id => !wanted.has(id));
    if (!added.length && !removed.length) return cb({ success: true });
    try {
      db.transaction(() => {
        for (const id of removed) db.prepare('DELETE FROM topic_cohosts WHERE topic_id = ? AND user_id = ?').run(topic.id, id);
        for (const id of added) db.prepare('INSERT INTO topic_cohosts (topic_id, user_id) VALUES (?, ?)').run(topic.id, id);
      })();
    } catch (err) {
      console.error('set-topic-cohosts error:', err);
      return cb({ error: 'Failed to save the co-hosts' });
    }
    tellRoom(io, db, channel.code, topic);
    for (const s of io.sockets.sockets.values()) {
      if (s.user && added.includes(s.user.id)) {
        s.emit('toast', { type: 'info', message: `${socket.user.displayName} made you a co-host of a post in #${channel.name}. You can edit it now` });
      }
    }
    cb({ success: true });
  });

  socket.on('leave-topic-cohosts', (data, callback) => {
    const cb = typeof callback === 'function' ? callback : () => {};
    const found = findTopic(data);
    if (!found || !isCohost(db, found.topic.id, socket.user.id)) return cb({ error: 'You are not a co-host of this post' });
    db.prepare('DELETE FROM topic_cohosts WHERE topic_id = ? AND user_id = ?').run(found.topic.id, socket.user.id);
    tellRoom(io, db, found.channel.code, found.topic);
    cb({ success: true });
  });
}

module.exports = { register, tellRoom };
