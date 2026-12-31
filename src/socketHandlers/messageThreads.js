'use strict';

// Threads under a message, for both backends:
//
//   get-channel-threads   { code }        -> channel-threads
//   get-thread-messages   { parentId }    -> thread-messages
//   send-thread-message   { parentId, content, replyTo?, silent?, asComment? }
//                         -> { success } or { error }
//
// The thread panel can outlive a channel switch, so a thread is found from
// its parent message, not from the channel the person has open. Threads are
// not in DMs. What a bot account sends along with a reply is SQLite only for
// now, as are push and the Discord bridge.

const createPermissions = require('./asyncPermissions');
const createBotPosting = require('./botPosting');
const ferryReactions = require('../ferryReactions');
const threadNotify = require('../threadNotify');
const mediaGroup = require('../mediaGroup');
const messageFiles = require('../messageFiles');
const botComponents = require('../botComponents');
const forumBlog = require('../forumBlog');
const { isBlogPart } = require('../db/forums');
const { topicThreadFields } = require('./forumLists');
const { pingSafeSteps } = require('./polls');
const { isInt, sanitizeText, toReplyContext, utcStamp } = require('./helpers');
const { messageChannel, messageChannelMember } = require('../db/messageManagement');
const { reactionsForMessages, reactionsByMessage } = require('../db/messageReactions');
const {
  threadParent, threadMessages, threadReplyContexts, insertThreadReply,
  threadSummaries, channelThreads, formatChannelThreads, formatThreadParent, formatThreadMessage,
} = require('../db/messageThreads');
const { advanceThreadRead } = require('../db/readPositions');
const { getActiveMute, muteNotice } = require('../db/messagePosting');
const { botIdSteps } = require('../botAccounts');
const { takeSilent } = require('../silentMessages');
const { run, deliverSteps, inOrder } = require('../db/transactionSteps');

const UNAVAILABLE = 'This message feature is not available on this server yet';
// A reply to nothing that can take one: told to the sender's app only.
const NOT_SENT = 'Could not send thread reply';
const GROUPS_UNAVAILABLE = 'This channel type is not available on this server yet';

module.exports = function register(socket, ctx, on = socket.on.bind(socket)) {
  const { io, db } = ctx;
  const pg = db.kind === 'postgres';
  const permissionsFor = tx => (pg ? createPermissions(tx) : ctx);
  const bots = createBotPosting(socket, io);
  const tell = text => socket.emit('error-msg', text);
  const steps = work => run(db, work());
  // On PostgreSQL the queries scope a thread to its channel and leave out
  // self-destructing and burn messages (src/db/messageThreads.js).
  const scope = channel => (pg ? channel.id : undefined);
  // One thread's history and live events in the order they were saved, on
  // PostgreSQL; SQLite does each in one turn. Webhook replies share it.
  const inThread = (parentId, change) => inOrder(ctx.threadChanges, parentId, change);

  // Membership and the role gate; the admin reaches any channel but a DM.
  // Returns why not, or null.
  function* outside(tx, perms, channel) {
    const user = socket.user;
    const member = !!(yield messageChannelMember(tx, channel.id, user.id));
    if (!member && (!user.isAdmin || channel.is_dm)) return 'Not a member of this channel';
    if (!user.isAdmin && !(yield perms.roleGateAllows(user.id, channel))) return 'This channel needs a role you do not hold';
    return null;
  }

  // Sockets in the channel's room that may hear about it. On SQLite being in
  // the room is enough; on PostgreSQL a subscription can outlive access.
  function* audience(tx, perms, channel) {
    if (!pg) return null;
    return new Set((yield ctx.channelMembers(tx, channel, perms)).map(member => member.id));
  }
  function toRoom(code, memberIds, event, payload) {
    if (!memberIds) return io.to(`channel:${code}`).emit(event, payload);
    const ids = [...(io.sockets.adapter.rooms.get(`channel:${code}`) || [])]
      .filter(id => memberIds.has(io.sockets.sockets.get(id)?.user?.id));
    // An admin can reply in a room they are visiting without membership.
    if (socket.user.isAdmin && !memberIds.has(socket.user.id)) ids.push(socket.id);
    if (ids.length) io.to(ids).emit(event, payload);
  }

  // ── The channel's threads (#5506) ───────────────────────
  // Every thread in the channel, newest activity first, so people can find a
  // conversation again without scrolling back to where it started. A thread
  // is a message with replies; capped so a long-lived channel cannot produce
  // an unbounded answer.
  on('get-channel-threads', data => {
    if (!data || typeof data !== 'object') return;
    const code = typeof data.code === 'string' ? data.code.trim() : '';
    if (!/^[a-f0-9]{8}$/i.test(code)) return;
    return steps(function* () {
      const channel = yield messageChannel(db, code);
      if (!channel) return;
      if (pg && channel.is_group) return tell(GROUPS_UNAVAILABLE);
      const refusal = yield* outside(db, permissionsFor(db), channel);
      if (refusal) return tell(refusal);
      const threads = yield channelThreads(db, channel.id);
      const unread = yield threadNotify.newCounts(db, socket.user.id, threads.map(t => ({ id: t.id, userId: t.user_id })), scope(channel));
      socket.emit('channel-threads', { channelCode: code, threads: formatChannelThreads(threads, unread) });
    });
  });

  // ── Open a thread ───────────────────────────────────────
  // Opening it marks the replies it shows seen for this account, and the
  // person's other devices drop the unread dot too (#5641).
  on('get-thread-messages', data => {
    if (!data || typeof data !== 'object' || !isInt(data.parentId)) return;
    const { parentId } = data;
    const user = socket.user;
    return inThread(parentId, () => deliverSteps(db, function* (tx) {
      const channel = yield messageChannel(tx, null, { messageId: parentId });
      if (!channel || channel.is_dm) return;
      if (pg && channel.is_group) return () => tell(GROUPS_UNAVAILABLE);
      const refusal = yield* outside(tx, permissionsFor(tx), channel);
      if (refusal) return () => tell(refusal);
      const parent = yield threadParent(tx, parentId, pg ? { channelId: channel.id } : {});
      if (!parent) return;

      const messages = yield threadMessages(tx, parentId, scope(channel));
      const ids = messages.map(m => m.id);
      const replyIds = [...new Set(messages.filter(m => m.reply_to).map(m => m.reply_to))];
      const replies = new Map((yield threadReplyContexts(tx, replyIds, parentId, channel.id)).map(row => [row.id, row]));
      const reactions = reactionsByMessage(yield reactionsForMessages(tx, ids));
      // Reactions made on Discord (the bridge is SQLite only).
      if (!pg && ids.length) ferryReactions.mergeInto(tx, ids, reactions);
      // Attachment tags on the replies' pictures, for their footers and the
      // Edit tags entry on the picture menu (#5682).
      const tags = new Map();
      if (ids.length) {
        for (const r of yield tx.prepare(`
          SELECT at.message_id, ut.name
          FROM attachment_tags at JOIN upload_tags ut ON ut.id = at.tag_id
          WHERE at.message_id IN (${ids.map(() => '?').join(',')}) ORDER BY ut.name_norm
        `).all(...ids)) {
          if (!tags.has(r.message_id)) tags.set(r.message_id, []);
          if (!tags.get(r.message_id).includes(r.name)) tags.get(r.message_id).push(r.name);
        }
      }
      const parts = yield botComponents.lookup(tx, ids);
      const botAuthors = yield* botIdSteps(tx, messages.map(m => m.user_id));
      const enriched = messages.map(m => {
        const obj = formatThreadMessage(m, replies.get(m.reply_to), reactions.get(m.id));
        if (parts.has(m.id)) Object.assign(obj, parts.get(m.id));
        if (botAuthors.has(m.user_id)) obj.bot = true;
        if (tags.get(m.id)?.length) obj.attachmentTags = tags.get(m.id);
        return obj;
      });
      // Only the replies shown are marked seen, so a later one stays new.
      yield advanceThreadRead(tx, user.id, parentId, ids.reduce((latest, id) => Math.max(latest, id), 0));
      const payload = {
        parentId, channelCode: channel.code,
        // Closed and blog mode: the app shows the post_part replies with the
        // post and the rest under Comments.
        ...(yield* topicThreadFields(tx, channel, parent, user.id, enriched)),
        ...formatThreadParent(parent),
        messages: enriched,
      };
      return () => {
        if (pg) socket.join(`channel:${channel.code}`);
        for (const [, s] of io.sockets.sockets) {
          if (s !== socket && s.user?.id === user.id) s.emit('thread-read', { channelCode: channel.code, parentId });
        }
        socket.emit('thread-messages', payload);
      };
    }, err => console.error('get-thread-messages error:', err.code || err.message)));
  });

  // ── Reply in a thread ───────────────────────────────────
  on('send-thread-message', (data, callback) => {
    const answer = typeof callback === 'function' ? callback : () => {};
    if (!data || typeof data !== 'object') return;
    const user = socket.user;
    const parentId = isInt(data.parentId) ? data.parentId : null;
    const parts = bots.botParts(data);
    if (parts.error) return tell(parts.error);
    // A bot account's ephemeral reply, as in the channel (send-message).
    const ephemeralTo = user.botAccount && data.ephemeral === true ? Number(data.recipientId) : null;
    if (ephemeralTo !== null && !(Number.isInteger(ephemeralTo) && ephemeralTo > 0)) {
      return tell('recipientId is required when ephemeral is true');
    }
    const typed = typeof data.content === 'string' ? data.content.trim() : '';
    if (!parentId || (!typed && !parts.any)) return answer({ error: NOT_SENT });
    if (pg && (parts.any || ephemeralTo)) {
      tell(UNAVAILABLE);
      return answer({ error: UNAVAILABLE });
    }
    // A silent reply makes no sound for anyone (src/silentMessages.js).
    const picked = takeSilent(typed, data.silent);
    const checks = ctx.postingChecks(socket);
    // A refusal is told and answered.
    const refused = text => () => { tell(text); answer({ error: text }); };

    return inThread(parentId, () => checks.run(function* (tx) {
      const flood = checks.flood('message');
      if (flood) return refused(flood);
      const channel = yield messageChannel(tx, null, { messageId: parentId });
      if (!channel) return () => answer({ error: NOT_SENT });
      if (channel.is_dm) return refused('Threads are not available in DMs');
      if (pg && channel.is_group) return refused(GROUPS_UNAVAILABLE);
      const perms = permissionsFor(tx);
      const refusal = yield* outside(tx, perms, channel);
      if (refusal) return refused(refusal);
      // Replies, the sender's read position and the first reply decision
      // stay together: other writers to this thread take the same parent
      // lock before they can insert.
      const parent = yield threadParent(tx, parentId, pg ? { channelId: channel.id, sending: true } : { sending: true });
      // Threads do not hold threads.
      if (!parent || parent.thread_id) return () => answer({ error: NOT_SENT });
      // A closed forum topic takes no more replies, except from moderators
      // (delete_message, the same people who may close it) and admins.
      if (parent.is_forum && parent.closed && !user.isAdmin && !(yield perms.userHasPermission(user.id, 'delete_message', channel.id))) {
        return refused('This topic is closed');
      }
      if (ephemeralTo && !(yield messageChannelMember(tx, channel.id, ephemeralTo))) {
        return refused('recipientId must be a member of this channel');
      }

      // The checks send-message makes (#5483): length, a timeout, read-only,
      // the text and media switches, new accounts, auto-mod and slow mode.
      const maxChars = parseInt((yield tx.prepare("SELECT value FROM server_settings WHERE key = 'max_message_chars'").get())?.value) || 2000;
      const maxAttachments = (yield tx.prepare("SELECT value FROM server_settings WHERE key = 'max_attachments'").get())?.value;
      // Pictures sent together are one reply too (#5799).
      const size = mediaGroup.refusal(picked.content, { maxChars, maxAttachments });
      if (size) return refused(size);
      yield tx.prepare(`SELECT id FROM users WHERE id = ?${tx.sql.lock('share')}`).get(user.id);
      const mute = muteNotice(yield getActiveMute(tx, user.id));
      if (mute) return refused(mute);
      if (channel.read_only === 1 && !user.isAdmin && !(yield perms.userHasPermission(user.id, 'read_only_override', channel.id))) {
        return refused('This channel is read-only');
      }
      const switches = messageFiles.switchRefusal(channel, picked.content, user);
      if (switches) return refused(switches);
      if (yield checks.youngAccount(tx, perms, channel.id)) return () => answer({ error: 'New accounts wait before posting' });
      let content = sanitizeText(picked.content);
      for (const text of [content, parts.any ? botComponents.plainText(parts) : null]) {
        if (!text) continue;
        const blocked = yield checks.text(tx, perms, text, { surface: 'message', channelId: channel.id, markdown: true });
        if (blocked) return () => { blocked(); answer({ error: 'Blocked by auto-mod' }); };
      }
      const slow = yield checks.slowMode(tx, perms, channel);
      if (slow) return refused(slow);
      content = yield* pingSafeSteps(tx, perms, user, channel.id, content);
      if (!content && !parts.any) return;

      // A reply to another reply in the thread, or in a blog to the topic's
      // opening post (a comment on the first picture, #5753). Outside a blog,
      // a reply to the thread's first message is just a reply in the thread;
      // some clients send it on every message.
      const blog = yield* forumBlog.blogMode(tx, channel.id);
      let replyTo = null;
      if (isInt(data.replyTo)) {
        const target = yield tx.prepare('SELECT thread_id FROM messages WHERE id = ? AND channel_id = ?').get(data.replyTo, channel.id);
        if (target && (target.thread_id === parentId || data.replyTo === parentId)) replyTo = data.replyTo;
        if (replyTo === parentId && !blog.on) replyTo = null;
      }
      if (blog.picsOnly && !(yield* forumBlog.commentAllowed(tx, parent, { userId: user.id, replyTo }))) {
        return refused('In this blog, comments go on a picture: open its comments and write there');
      }
      const [reply] = replyTo ? yield threadReplyContexts(tx, [replyTo], parentId, channel.id) : [];
      if (ephemeralTo) {
        return () => {
          bots.sendEphemeral({ code: channel.code, channelId: channel.id, recipientId: ephemeralTo, content, parts, fields: {
            reply_to: replyTo, replyContext: toReplyContext(reply), thread_id: parentId, silent: picked.silent ? true : undefined,
          } });
          answer({ success: true });
        };
      }

      const row = yield insertThreadReply(tx, {
        channelId: channel.id, userId: user.id, content, parentId, replyTo, silent: picked.silent ? 1 : 0,
        blogComment: forumBlog.authorComment(parent, { userId: user.id, replyTo, asComment: data.asComment }),
      });
      const id = row.lastInsertRowid;
      // Your own reply is not news to you (#5641).
      yield advanceThreadRead(tx, user.id, parentId, id);
      const message = {
        id, content, created_at: row.created_at ? utcStamp(row.created_at) : new Date().toISOString(),
        username: user.displayName, user_id: user.id, bot: user.botAccount || undefined,
        avatar: user.avatar || null, avatar_shape: user.avatar_shape || 'circle', border: user.border || null,
        borderTransform: user.borderTransform || null, animateProfile: user.animate_profile || 'trigger',
        reply_to: replyTo, replyContext: toReplyContext(reply), reactions: [], edited_at: null,
        thread_id: parentId, silent: picked.silent ? true : undefined,
      };
      if (parts.any) {
        botComponents.record(db, id, parts);
        if (parts.embeds?.length) message.embeds = parts.embeds;
        if (parts.components?.length) message.components = parts.components;
      }
      // In a blog the server, not the sender, says whether this is part of
      // the post or a comment (#5742), and the topic card counts comments.
      if (blog.on) message.post_part = !!(yield isBlogPart(tx, id));
      const thread = (yield threadSummaries(tx, [parentId], scope(channel))).get(parentId);
      Object.assign(thread, yield* forumBlog.threadExtras(tx, channel.id, parentId));
      // Everyone in the channel gets the reply; the ones taking part in the
      // thread are named so only they hear it (threadNotify.js).
      const memberIds = yield* audience(tx, perms, channel);
      const followers = (yield threadNotify.followerIds(tx, parentId, scope(channel)))
        .filter(followerId => !memberIds || memberIds.has(followerId));
      const startedFor = threadNotify.firstReplyRecipient(thread.count, parent.user_id, user.id, followers);

      return () => {
        const code = channel.code;
        if (pg && memberIds.has(user.id)) socket.join(`channel:${code}`);
        toRoom(code, memberIds, 'new-thread-message', {
          channelCode: code, parentId, message, followerIds: followers, ...(startedFor ? { threadStartedFor: startedFor } : {}),
        });
        // The reply chip on the parent, for everyone. senderId lets forum
        // cards light up for everyone but the person who replied (#5641).
        toRoom(code, memberIds, 'thread-updated', { channelCode: code, parentId, thread: { ...thread, senderId: user.id } });
        if (startedFor) {
          ctx.sendPushNotifications?.(channel.id, code, channel.name, user.id, user.displayName,
            `Started a thread on your message: ${content}`, { onlyUserIds: [startedFor], replyToUserId: startedFor, silent: picked.silent });
        }
        // A reply in the thread pushes its author too, unless the sender
        // turned that off.
        const repliedTo = message.replyContext?.user_id;
        if (repliedTo && repliedTo !== user.id && repliedTo !== startedFor && socket.replyPing !== false) {
          ctx.sendPushNotifications?.(channel.id, code, channel.name, user.id, user.displayName, content,
            { onlyUserIds: [repliedTo], replyToUserId: repliedTo, silent: picked.silent });
        }
        // A reply in a forum topic follows the topic to its Discord post,
        // after the broadcast so Discord never holds up the Haven side.
        ctx.ferryRelayReply?.({ channelId: channel.id, parentId, user, body: content, notify: msg => tell(msg) });
        answer({ success: true });
      };
    }, err => {
      console.error('send-thread-message error:', err.code || err.message);
      answer({ error: 'Failed to send thread message' });
    }));
  });
};
