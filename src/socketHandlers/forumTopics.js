'use strict';

// Editing a forum topic, for both backends:
//
//   set-topic-meta { messageId, title, tags, closed?, nsfw? }
//
// The author, or anyone who may delete messages in the forum (what
// moderators hold), may retitle, retag, close or mark a topic NSFW. An author
// cannot reopen a topic a moderator closed. A co-host (src/topicCohosts.js)
// may retitle and retag.

const { pickTopicTags, topicTitle, topicAuthorRefusal, closedByModerator } = require('../forumTopics');
const { nsfwAllowed } = require('../messageNsfw');
const { deliverSteps } = require('../db/transactionSteps');
const { getActiveMute, muteNotice } = require('../db/messagePosting');
const { messageChannel, messageChannelMember, messageAuthor } = require('../db/messageManagement');
const { topicForMeta, setTopicMeta } = require('../db/forums');
const { isCohost, creditCohost } = require('../topicCohosts');
const createPermissions = require('./asyncPermissions');
const { cohostNews } = require('./topicCohosts');

module.exports = function register(socket, ctx, on = socket.on.bind(socket)) {
  const { io, db } = ctx;
  const refuse = text => () => socket.emit('error-msg', text);

  on('set-topic-meta', data => {
    if (!data || typeof data !== 'object' || !Number.isSafeInteger(data.messageId) || data.messageId <= 0) return;
    const user = socket.user;
    return deliverSteps(db, function* (tx) {
      const perms = db.kind === 'postgres' ? createPermissions(tx) : ctx;
      // Channel, then membership, then the topic, the order the other message
      // writes lock in. Someone outside the forum learns nothing about it.
      const channel = yield messageChannel(tx, null, { messageId: data.messageId });
      if (!channel || !channel.is_forum || channel.is_dm) return refuse('Not a forum topic');
      if (!user.isAdmin && (!(yield messageChannelMember(tx, channel.id, user.id)) || !(yield perms.roleGateAllows(user.id, channel)))) {
        return refuse('Not a forum topic');
      }
      const topic = yield topicForMeta(tx, channel.id, data.messageId);
      if (!topic || topic.thread_id) return refuse('Not a forum topic');
      const mine = topic.user_id === user.id;
      const isMod = !!user.isAdmin || !!(yield perms.userHasPermission(user.id, 'delete_message', channel.id));
      const cohost = !mine && !isMod && !!(yield isCohost(tx, topic.id, user.id));
      if (!mine && !isMod && !cohost) return refuse('You don\'t have permission to edit this topic');
      const closing = typeof data.closed === 'boolean' && data.closed !== !!topic.closed;
      if (cohost && closing) {
        return refuse('Only the author or a moderator can close or reopen this topic');
      }
      // The author changing their own topic is held to what edit-message asks.
      if (!isMod) {
        const refusal = topicAuthorRefusal({
          mute: muteNotice(yield getActiveMute(tx, user.id)),
          mayEdit: yield perms.userHasPermission(user.id, 'edit_own_messages', channel.id),
          archived: topic.is_archived,
        });
        if (refusal) return refuse(refusal);
        if (closing && closedByModerator(topic)) return refuse('A moderator closed this topic, so only a moderator can reopen it');
      }
      const nsfw = typeof data.nsfw === 'boolean' && data.nsfw !== !!topic.nsfw ? (data.nsfw ? 1 : 0) : null;
      if (nsfw !== null && !nsfwAllowed({ msg: topic, user, isMod, nsfw: data.nsfw })) {
        return refuse('You can\'t change the NSFW mark on this message');
      }
      // A title is shown like message text, so it gets the same cleaning and
      // the same automod check.
      const title = topicTitle(data.title);
      const blocked = title && (yield ctx.postingChecks(socket).text(tx, perms, title, { surface: 'edit', channelId: channel.id }));
      if (blocked) return blocked;

      // Closed (#5624) and NSFW (#5633) change only when the editor sent
      // them, so an older client that edits the title leaves them alone.
      const tags = pickTopicTags(topic.forum_tags, data.tags);
      const closed = closing ? (data.closed ? 1 : 0) : null;
      const row = yield setTopicMeta(tx, topic.id, { title, tags: tags.length ? JSON.stringify(tags) : null, closed, closedBy: closed ? user.id : null,
        nsfw, nsfwBy: nsfw ? user.id : null });
      const changed = title !== (topic.title || null) || JSON.stringify(tags) !== (topic.tags || '[]');
      if (cohost && changed) yield creditCohost(tx, topic.id, user.id);
      const tellCohosts = cohost && changed ? yield* cohostNews(ctx, tx, channel, topic) : null;
      const author = !mine && topic.user_id != null ? yield messageAuthor(tx, topic.user_id) : null;
      return () => {
        const update = { title, tags, closed: !!row.closed };
        // Sent only when set, as in history.
        const locked = closedByModerator({ ...row, user_id: topic.user_id }) ? { closedByMod: true } : {};
        io.to(`channel:${channel.code}`).emit('topic-updated', { channelCode: channel.code, messageId: topic.id, ...update, ...locked, nsfw: !!row.nsfw });
        tellCohosts?.();
        if (!mine) {
          return ctx.logAudit?.({ actor: user, action: 'topic_edit', target_type: 'message', target_id: topic.id,
            target_name: author?.name || null, details: { channel: channel.name, ...update } });
        }
      };
    }, err => {
      console.error('set-topic-meta error:', err);
      socket.emit('error-msg', 'Failed to update the topic');
    });
  });
};
