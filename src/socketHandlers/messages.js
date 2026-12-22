'use strict';

const bcrypt = require('bcryptjs');
const { nsfwAllowed } = require('../messageNsfw');
const { topicAuthorRefusal } = require('../forumTopics');
const { utcStamp, editChannelCode, isString, isInt, sanitizeText, parseBorderTransform, toReplyContext, stripRoleMentions, releasableUploads } = require('./helpers');
const { getActiveTokenizer, minQueryChars, buildMatchQuery } = require('../searchIndex');
const selfDestruct = require('../selfDestruct');
const { isUsableEmoji } = require('../builtinEmojis');
const { applyTagsToMessage, applyTagsToFiles, fileTags, messageTags, setMessageTags, normalizeTagName, escapeLike, extractUploadPath, extractUploadPaths, effectiveLimits } = require('../uploadTags');
const { votesFor, pieceVotesFor } = require('../forumVotes');
const forumBlog = require('../forumBlog');
const highlights = require('../messageHighlights');
const quotes = require('../messageQuotes');
const ferryReactions = require('../ferryReactions');
const forumUnread = require('../forumUnread');
const threadNotify = require('../threadNotify');
const protectedMessages = require('../protectedMessages');
const mediaGroup = require('../mediaGroup');
const { sizeCeiling, sizeRefusal, isGroupEnvelope, isPairEnvelope, editNeedsOriginalImage } = require('../messageLimits');
const { REPLY_CONTEXT_SELECT, insertMessage, getActiveMute, muteNotice, updateMessageContent } = require('../db/messagePosting');
const { addReaction, removeReaction, reactionsForMessages, reactionsByMessage } = require('../db/messageReactions');
const { threadParent, threadMessages, threadReplyContexts, insertThreadReply, threadSummaries,
        channelThreads, formatChannelThreads, formatThreadParent, formatThreadMessage } = require('../db/messageThreads');
const { messageChannel, messageChannelMember, messageForAction, messageAuthor,
        ownDeleteOverride, deleteMessage, findPin, countPins, insertPin, deletePin, clearDestructAt,
        setProtection, listPins, formatPins } = require('../db/messageManagement');
const { takeSilent } = require('../silentMessages');
const botComponents = require('../botComponents');
const { botIds } = require('../botAccounts');
const { parseSlash } = require('../slashParse');
const { tagAccess } = require('../uploadTagRoles');
const { moveToChannel } = require('../moveMessages');
const storage = require('../storage');
const { groupHistoryFloor } = require('../groupHistory');
const { isSafeUploadRelPath } = storage;
const createReadPositions = require('../db/readPositions');
const { advanceThreadRead, openThreadRead, latestTopSql } = createReadPositions;
const emitChannelRead = require('./channelReadEvents');
const { mentionsMeCondition } = require('../mentionFilter');

module.exports = function register(socket, ctx) {
  const { io, db, state, userHasPermission, getUserEffectiveLevel, getChannelRoleChain,
          sendPushNotifications, fireWebhookCallbacks, fireWebhookEvent, processSlashCommand,
          touchVoiceActivity, floodCheck, enforceAutomod, parseFerryTarget, ferryRelay, ferryRelayReply,
          logAudit, messageLog } = ctx;
  const { slowModeTracker } = state;
  // Who deleted, for bots that hear of deletes (src/messageLog.js).
  const actingPerson = () => ({ id: socket.user.id, username: socket.user.username, displayName: socket.user.displayName });
  const readPositions = createReadPositions(db);
  // A moderator acting on a message in a channel goes on the audit log, with
  // the channel and whose message it was. DMs are left out: what happens in
  // a conversation is its two people's business.
  const auditMessage = (action, messageId, channelId, extra = {}) => {
    if (typeof logAudit !== 'function') return;
    const ch = db.prepare('SELECT name, is_dm FROM channels WHERE id = ?').get(channelId);
    if (!ch || ch.is_dm) return;
    const author = db.prepare('SELECT u.id, COALESCE(u.display_name, u.username) AS name FROM messages m JOIN users u ON u.id = m.user_id WHERE m.id = ?').get(messageId);
    logAudit({ actor: socket.user, action,
      target_type: 'message', target_id: messageId, target_name: author ? author.name : null,
      details: { channel: ch.name, ...extra } });
  };
  const { youngAccountWait, refuseYoungAccount } = require('./postingWait')(socket, ctx);
  // The upload tags this person may use in a channel: those not limited to a
  // role, and those limited to one they hold there (src/uploadTagRoles.js).
  const tagAccessIn = (channelId) => tagAccess(db, {
    userId: socket.user.id, isAdmin: !!socket.user.isAdmin, channelIds: getChannelRoleChain(channelId),
  });

  // Membership alone is not access. A person can hold a membership row for a
  // channel whose required roles they lack (joining with the server code adds
  // every public channel, gate or not), and the gate is what hides it from
  // them. Every handler that reads a channel or posts in it checks both;
  // only get-messages, send-message and the thread handlers used to.
  // @everyone, @here and @Role reach whole groups, so only people allowed
  // mention_everyone may send them; for anyone else a zero-width space after
  // the @ keeps the text and stops the ping. send-message has always done
  // this; threads, polls and scheduled messages skipped it.
  function pingSafe(content, userId, channelId) {
    if (typeof content !== 'string' || !content.includes('@')) return content;
    const u = db.prepare('SELECT is_admin FROM users WHERE id = ?').get(userId);
    if ((u && u.is_admin) || userHasPermission(userId, 'mention_everyone', channelId)) return content;
    const out = content.replace(/(?<![\w@])@(everyone|here)\b/gi, '@\u200B$1');
    return stripRoleMentions(out, db.prepare('SELECT name FROM roles').all().map(r => r.name));
  }

  // Slow mode for posts other than send-message (thread replies, polls),
  // sharing its clock. Returns the refusal text, or null and counts the post.
  function slowModeRefusal(channelId) {
    if (socket.user.isAdmin) return null;
    const row = db.prepare('SELECT slow_mode_interval FROM channels WHERE id = ?').get(channelId);
    if (!row || !(row.slow_mode_interval > 0)) return null;
    if (getUserEffectiveLevel(socket.user.id, channelId) >= 25) return null;
    const key = `slow:${socket.user.id}:${channelId}`;
    const now = Date.now();
    const waitMs = row.slow_mode_interval * 1000;
    const last = slowModeTracker.get(key) || 0;
    if (now - last < waitMs) return `Slow mode: wait ${Math.ceil((waitMs - (now - last)) / 1000)}s before sending another message`;
    slowModeTracker.set(key, now);
    return null;
  }

  // In a DM only its members; elsewhere the admin, or someone the gate lets in.
  function canTouchChannel(channelId) {
    const ch = db.prepare('SELECT is_dm FROM channels WHERE id = ?').get(channelId);
    if (!ch) return false;
    if (socket.user.isAdmin && !ch.is_dm) return true;
    return hasChannelAccess(channelId);
  }

  function hasChannelAccess(channelId) {
    if (!db.prepare('SELECT 1 FROM channel_members WHERE channel_id = ? AND user_id = ?').get(channelId, socket.user.id)) return false;
    if (socket.user.isAdmin) return true;
    return ctx.roleGateAllows(socket.user.id, db.prepare('SELECT id, role_gate FROM channels WHERE id = ?').get(channelId));
  }

  // The admin's files-per-message setting (Uploads & Limits, #5561).
  function maxAttachmentsSetting() {
    return db.prepare("SELECT value FROM server_settings WHERE key = 'max_attachments'").get()?.value;
  }

  const UPLOAD_PATH_RE = /\/uploads\/((?!(?:bot-audio|deleted-attachments|stickers)\/)(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_.-]+)/g;
  const UPLOAD_PATH_EXACT_RE = /^\/uploads\/((?!(?:bot-audio|deleted-attachments|stickers)\/)(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_.-]+)$/;


  // Thread replies go with the message they hang from (ON DELETE CASCADE), so
  // a forum topic takes its replies, and a blog gallery every picture, with
  // it. Their files go too, each author's own, the same rule as any delete
  // (#5783). Read the replies before the delete; release after it.
  function repliesUnder(ids) {
    const out = [];
    const q = db.prepare('SELECT user_id, content FROM messages WHERE thread_id = ?');
    for (const id of ids) out.push(...q.all(id));
    return out;
  }
  async function releaseReplyUploads(replies) {
    for (const r of replies) {
      if (!Number.isInteger(r.user_id)) continue;
      const rels = [];
      UPLOAD_PATH_RE.lastIndex = 0;
      let m;
      while ((m = UPLOAD_PATH_RE.exec(r.content || '')) !== null) rels.push(m[1]);
      for (const rel of releasableUploads(db, rels, [r.user_id])) await storage.softDelete(rel);
    }
  }

  // A poll's votes as one person sees them. In an anonymous poll, everyone
  // else's vote is a blank entry: the counts stay right and your own vote
  // still shows as yours, but no names or ids leave the server. Only the
  // page used to hide them.
  function pollVotesView(poll, votes, viewerId) {
    const out = {};
    poll.options.forEach((_, i) => { out[i] = []; });
    for (const v of votes) {
      if (!out[v.option_index]) out[v.option_index] = [];
      out[v.option_index].push(poll.anonymous && v.user_id !== viewerId
        ? { user_id: 0, username: '' }
        : { user_id: v.user_id, username: v.username });
    }
    return out;
  }
  function emitPollUpdate(code, messageId, poll, votes) {
    const base = { channelCode: code, messageId, totalVotes: votes.length };
    if (!poll.anonymous) {
      io.to(`channel:${code}`).emit('poll-updated', { ...base, votes: pollVotesView(poll, votes, null) });
      return;
    }
    for (const [, s] of io.sockets.sockets) {
      if (s.user && s.rooms.has(`channel:${code}`)) s.emit('poll-updated', { ...base, votes: pollVotesView(poll, votes, s.user.id) });
    }
  }


  // ── Get message history ─────────────────────────────────
  // ── Forum channels (#144) ──────────────────────────────
  // A forum channel is an ordinary channel whose top-level messages are
  // topics. Replies live in each topic's thread, and the channel lists topics
  // by their latest activity (the topic itself or its newest reply) instead of
  // by when they were posted, so a reply bumps an old topic back to the newest
  // end. Cursors keep the same shape as the chronological queries (a message
  // id) but resolve to that message's activity stamp first, so "older than X"
  // means "less recently active than X".
  const FORUM_ACTIVITY = 'COALESCE((SELECT MAX(t.created_at) FROM messages t WHERE t.thread_id = m.id), m.created_at)';
  // Likes minus dislikes, for the Most liked order (#5742).
  const FORUM_SCORE = '(SELECT COALESCE(SUM(v.value), 0) FROM forum_votes v WHERE v.message_id = m.id)';
  const FORUM_SELECT = `
    SELECT m.id, m.content, m.created_at, m.reply_to, m.edited_at, m.is_webhook, m.webhook_username, m.webhook_avatar, m.imported_from, m.is_archived, m.poll_data, m.burn_seconds, m.burning_started_at, m.destruct_at, m.persona_id, m.persona_username, m.persona_avatar, m.break_chain, m.ferry_target, m.type, m.silent, m.title, m.tags, m.closed, m.nsfw,
           COALESCE(u.display_name, u.username, '[Deleted User]') as real_username,
           COALESCE(m.persona_username, m.webhook_username, u.display_name, u.username, '[Deleted User]') as username, u.id as user_id, u.avatar, COALESCE(u.avatar_shape, 'circle') as avatar_shape, u.border, u.border_transform, COALESCE(u.animate_profile, 'trigger') as animate_profile,
           ${FORUM_ACTIVITY} AS activity_at, ${FORUM_SCORE} AS score
    FROM messages m LEFT JOIN users u ON m.user_id = u.id
    WHERE m.channel_id = ? AND m.thread_id IS NULL`;
  // Sort key for a forum page: 'active' (default, latest reply bumps the
  // topic), 'created' (date posted) or 'top' (most liked). Tags filter with
  // 'some' (any of the picked tags) or 'all' (every picked tag), read from
  // the JSON array on the topic row.
  function forumKeyExpr(sort) { return sort === 'created' ? 'm.created_at' : sort === 'top' ? FORUM_SCORE : FORUM_ACTIVITY; }
  function forumKeyCol(sort) { return sort === 'created' ? 'created_at' : sort === 'top' ? 'score' : 'activity_at'; }
  function forumTagSql(tags, mode) {
    if (!tags.length) return { sql: '', params: [] };
    const one = "EXISTS (SELECT 1 FROM json_each(COALESCE(m.tags, '[]')) je WHERE je.value = ?)";
    return { sql: ` AND (${tags.map(() => one).join(mode === 'all' ? ' AND ' : ' OR ')})`, params: tags };
  }
  function forumKeyOf(id, sort) {
    const row = db.prepare(`SELECT ${forumKeyExpr(sort)} AS k FROM messages m WHERE m.id = ?`).get(id);
    return row ? row.k : null;
  }
  // Less recently active (or older) than the cursor message, newest first
  // (reversed by the caller, like the chronological "before" query).
  function forumOlder(channelId, cursorId, limit, opts) {
    const at = forumKeyOf(cursorId, opts.sort);
    if (at == null) return [];
    const key = forumKeyCol(opts.sort); const tag = forumTagSql(opts.tags, opts.tagMode);
    return db.prepare(`
      SELECT * FROM (${FORUM_SELECT}${tag.sql})
      WHERE ${key} < ? OR (${key} = ? AND id < ?)
      ORDER BY ${key} DESC, id DESC LIMIT ?
    `).all(channelId, ...tag.params, at, at, cursorId, limit);
  }
  function forumNewer(channelId, cursorId, limit, opts) {
    const at = forumKeyOf(cursorId, opts.sort);
    if (at == null) return [];
    const key = forumKeyCol(opts.sort); const tag = forumTagSql(opts.tags, opts.tagMode);
    return db.prepare(`
      SELECT * FROM (${FORUM_SELECT}${tag.sql})
      WHERE ${key} > ? OR (${key} = ? AND id > ?)
      ORDER BY ${key} ASC, id ASC LIMIT ?
    `).all(channelId, ...tag.params, at, at, cursorId, limit);
  }
  function forumHistory(channelId, { before, after, around, limit, sort = 'active', tags = [], tagMode = 'some' }) {
    const opts = { sort, tags, tagMode };
    if (before) return forumOlder(channelId, before, limit, opts);
    if (after) return forumNewer(channelId, after, limit, opts);
    if (around) {
      const half = Math.floor(limit / 2);
      const target = db.prepare(`SELECT * FROM (${FORUM_SELECT}) WHERE id = ?`).all(channelId, around);
      return [...forumOlder(channelId, around, half, opts).reverse(), ...target, ...forumNewer(channelId, around, half, opts)];
    }
    const key = forumKeyCol(sort); const tag = forumTagSql(tags, tagMode);
    // Pinned topics ride on the first page whatever their last activity, so
    // they are on top from the start rather than only once they happen to
    // load. Later pages may hand one back again; the client skips repeats.
    const pinned = db.prepare(`
      SELECT * FROM (${FORUM_SELECT}${tag.sql})
      WHERE id IN (SELECT message_id FROM pinned_messages WHERE channel_id = ?)
      ORDER BY ${key} DESC, id DESC
    `).all(channelId, ...tag.params, channelId);
    const page = db.prepare(`
      SELECT * FROM (${FORUM_SELECT}${tag.sql})
      ORDER BY ${key} DESC, id DESC LIMIT ?
    `).all(channelId, ...tag.params, limit);
    const seen = new Set(pinned.map(r => r.id));
    return [...pinned, ...page.filter(r => !seen.has(r.id))];
  }
  function parseTags(raw) {
    if (!raw) return [];
    try { const a = JSON.parse(raw); return Array.isArray(a) ? a.filter(t => typeof t === 'string') : []; } catch { return []; }
  }

  // What a bot account sent along with its text, checked; nothing for anyone
  // else. { embeds, components, any } or { error }.
  function botParts(data) {
    if (!socket.user.botAccount) return { embeds: null, components: null, any: false };
    const parts = botComponents.clean(data);
    if (parts.error) return parts;
    return { ...parts, any: !!(parts.embeds?.length || parts.components?.length) };
  }

  // A DM or group chat with a bot in it is end to end encrypted both ways,
  // the bot's embeds and components inside its encrypted text (GUIDE.md,
  // "Encryption for bots"). Why this message cannot go out, or null; a bot
  // is told what to change.
  function encryptionRefusal(channel, content, { parts = null, ephemeral = false, files = null } = {}) {
    if (!channel.is_dm) return null;
    const see = ' See "Encryption for bots" in GUIDE.md.';
    if (socket.user.botAccount) {
      if (parts?.any) return `In a DM or group chat, embeds and components go inside the encrypted message, not beside it: encrypt {"haven":"bot-message","content":"...","embeds":[...],"components":[...]} as the text.${see}`;
      // Its files were checked as encrypted when uploaded with scope=dm.
      const encryptedUpload = db.prepare("SELECT 1 FROM upload_ownership WHERE rel_path = ? AND user_id = ? AND scope = 'dm'");
      for (const f of Array.isArray(files) ? files : []) {
        const rel = typeof f === 'string' ? UPLOAD_PATH_EXACT_RE.exec(f)?.[1] : null;
        if (!rel || !encryptedUpload.get(rel, socket.user.id)) {
          return `A file a bot sends in a DM or group chat must be one it uploaded encrypted, with scope=dm, and ${String(f).slice(0, 120)} is not.${see}`;
        }
      }
      if (ephemeral) {
        return isPairEnvelope(content) ? null : `An ephemeral message in a DM or group chat must be encrypted for its one recipient, with the key you share with them, as a DM to them is ({"v":2,"iv","ct"}).${see}`;
      }
      if (channel.is_group) {
        return isGroupEnvelope(content) ? null : `A bot's messages in a group chat must be encrypted with the group's key and signed ({"v":3,...}), as Haven's app sends them.${see}`;
      }
      return isPairEnvelope(content) ? null : `A bot's DMs must be end to end encrypted: encrypt the text with the key you share with the other person ({"v":2,"iv","ct"}), as Haven's app does.${see}`;
    }
    // A person's app sends plain text only to someone with no key.
    if (channel.is_group || isPairEnvelope(content)) return null;
    const other = db.prepare('SELECT user_id FROM channel_members WHERE channel_id = ? AND user_id != ?').get(channel.id, socket.user.id);
    return other && botIds(db, [other.user_id]).size ? 'Messages to a bot must be end to end encrypted. A bot with no encryption key cannot be messaged until it publishes one' : null;
  }

  // A bot account's ephemeral message, which only the member it is for and
  // the bot see. It is not stored, pushed, bridged or handed to webhooks;
  // src/botComponents.js keeps it for its buttons. fields holds what the
  // channel or the thread adds, thread_id for a reply in a thread.
  function sendEphemeral({ code, channelId, recipientId, content, parts, fields }) {
    const message = {
      content,
      created_at: new Date().toISOString(),
      username: socket.user.displayName,
      user_id: socket.user.id,
      bot: true,
      avatar: socket.user.avatar || null,
      avatar_shape: socket.user.avatar_shape || 'circle',
      border: socket.user.border || null,
      borderTransform: socket.user.borderTransform || null,
      animateProfile: socket.user.animate_profile || 'trigger',
      reactions: [],
      edited_at: null,
      ...fields,
      ephemeral: true,
      recipient_id: recipientId,
    };
    if (parts.embeds?.length) message.embeds = parts.embeds;
    if (parts.components?.length) message.components = parts.components;
    const threadId = fields.thread_id || null;
    const kept = botComponents.keepEphemeral({
      userId: socket.user.id, recipientId, channelId, code, threadId,
      content, embeds: parts.embeds || [], components: parts.components || [],
    });
    message.id = kept.id;
    if (threadId) botComponents.toEphemeral(io, kept, 'new-thread-message', { channelCode: code, parentId: threadId, message });
    else botComponents.toEphemeral(io, kept, 'new-message', { channelCode: code, message });
  }

  socket.on('get-messages', (data) => {
    if (!data || typeof data !== 'object') return;
    const code = typeof data.code === 'string' ? data.code.trim() : '';
    if (!code || !/^[a-f0-9]{8}$/i.test(code)) return;
    const before = isInt(data.before) ? data.before : null;
    const after  = isInt(data.after)  ? data.after  : null;
    const around = isInt(data.around) ? data.around : null;
    const limit = isInt(data.limit) && data.limit > 0 && data.limit <= 100 ? data.limit : 80;
    const sort = data.sort === 'created' || data.sort === 'top' ? data.sort : 'active';
    const tags = Array.isArray(data.tags) ? data.tags.filter(t => typeof t === 'string' && t.trim()).map(t => t.trim().slice(0, 30)).slice(0, 10) : [];
    const tagMode = data.tagMode === 'all' ? 'all' : 'some';

    const channel = db.prepare('SELECT id, is_forum, role_gate, forum_blog, is_dm, is_group FROM channels WHERE code = ?').get(code);
    if (!channel) return;

    const member = db.prepare(
      'SELECT 1 FROM channel_members WHERE channel_id = ? AND user_id = ?'
    ).get(channel.id, socket.user.id);
    // Being the admin is no key to other people's DMs.
    if (!member && (!socket.user.isAdmin || channel.is_dm)) return socket.emit('error-msg', 'Not a member of this channel');
    if (!socket.user.isAdmin && !ctx.roleGateAllows(socket.user.id, channel)) return socket.emit('error-msg', 'This channel needs a role you do not hold');

    const floor = groupHistoryFloor(db, channel, socket.user.id);
    // A link can point at a thread reply (or a reply in a forum topic), which
    // never shows in the channel itself. Centre the window on the reply's
    // parent instead and say which reply was asked for, so the client can
    // open the thread at it rather than drawing the reply as a channel message.
    let threadReply = null;
    let center = around;
    if (around) {
      const row = db.prepare('SELECT thread_id FROM messages WHERE id = ? AND channel_id = ? AND id > ?').get(around, channel.id, floor);
      if (row && row.thread_id) {
        threadReply = { parentId: row.thread_id, messageId: around };
        center = row.thread_id;
      }
    }

    // The pages read newest-first walk idx_messages_channel_feed (channel,
    // time, id), which is already in the order shown, and stop after one
    // page. Left to itself SQLite picked the id index and then sorted every
    // message in the channel by time: a second for a million messages on a
    // desktop, long enough on a small board to drop the connection.
    let messages;
    if (channel.is_forum) {
      messages = forumHistory(channel.id, { before, after, around: center, limit, sort, tags, tagMode });
    } else if (before) {
      messages = db.prepare(`
        SELECT m.id, m.content, m.created_at, m.reply_to, m.edited_at, m.is_webhook, m.webhook_username, m.webhook_avatar, m.imported_from, m.is_archived, m.poll_data, m.burn_seconds, m.burning_started_at, m.destruct_at, m.persona_id, m.persona_username, m.persona_avatar, m.break_chain, m.ferry_target, m.type, m.silent, m.nsfw,
               COALESCE(u.display_name, u.username, '[Deleted User]') as real_username,
               COALESCE(m.persona_username, m.webhook_username, u.display_name, u.username, '[Deleted User]') as username, u.id as user_id, u.avatar, COALESCE(u.avatar_shape, 'circle') as avatar_shape, u.border, u.border_transform, COALESCE(u.animate_profile, 'trigger') as animate_profile
        FROM messages m INDEXED BY idx_messages_channel_feed LEFT JOIN users u ON m.user_id = u.id
        WHERE m.channel_id = ? AND m.id < ? AND m.id > ? AND m.thread_id IS NULL
        ORDER BY m.created_at DESC, m.id DESC LIMIT ?
      `).all(channel.id, before, floor, limit);
    } else if (after) {
      messages = db.prepare(`
        SELECT m.id, m.content, m.created_at, m.reply_to, m.edited_at, m.is_webhook, m.webhook_username, m.webhook_avatar, m.imported_from, m.is_archived, m.poll_data, m.burn_seconds, m.burning_started_at, m.destruct_at, m.persona_id, m.persona_username, m.persona_avatar, m.break_chain, m.ferry_target, m.type, m.silent, m.nsfw,
               COALESCE(u.display_name, u.username, '[Deleted User]') as real_username,
               COALESCE(m.persona_username, m.webhook_username, u.display_name, u.username, '[Deleted User]') as username, u.id as user_id, u.avatar, COALESCE(u.avatar_shape, 'circle') as avatar_shape, u.border, u.border_transform, COALESCE(u.animate_profile, 'trigger') as animate_profile
        FROM messages m LEFT JOIN users u ON m.user_id = u.id
        WHERE m.channel_id = ? AND m.id > ? AND m.thread_id IS NULL
        ORDER BY m.created_at ASC, m.id ASC LIMIT ?
      `).all(channel.id, Math.max(after, floor), limit);
    } else if (around) {
      const half = Math.floor(limit / 2);
      const beforeMsgs = db.prepare(`
        SELECT m.id, m.content, m.created_at, m.reply_to, m.edited_at, m.is_webhook, m.webhook_username, m.webhook_avatar, m.imported_from, m.is_archived, m.poll_data, m.burn_seconds, m.burning_started_at, m.destruct_at, m.persona_id, m.persona_username, m.persona_avatar, m.break_chain, m.ferry_target, m.type, m.silent, m.nsfw,
               COALESCE(u.display_name, u.username, '[Deleted User]') as real_username,
               COALESCE(m.persona_username, m.webhook_username, u.display_name, u.username, '[Deleted User]') as username, u.id as user_id, u.avatar, COALESCE(u.avatar_shape, 'circle') as avatar_shape, u.border, u.border_transform, COALESCE(u.animate_profile, 'trigger') as animate_profile
        FROM messages m INDEXED BY idx_messages_channel_feed LEFT JOIN users u ON m.user_id = u.id
        WHERE m.channel_id = ? AND m.id < ? AND m.id > ? AND m.thread_id IS NULL
        ORDER BY m.created_at DESC, m.id DESC LIMIT ?
      `).all(channel.id, center, floor, half);
      const targetMsg = db.prepare(`
        SELECT m.id, m.content, m.created_at, m.reply_to, m.edited_at, m.is_webhook, m.webhook_username, m.webhook_avatar, m.imported_from, m.is_archived, m.poll_data, m.burn_seconds, m.burning_started_at, m.destruct_at, m.persona_id, m.persona_username, m.persona_avatar, m.break_chain, m.ferry_target, m.type, m.silent, m.nsfw,
               COALESCE(u.display_name, u.username, '[Deleted User]') as real_username,
               COALESCE(m.persona_username, m.webhook_username, u.display_name, u.username, '[Deleted User]') as username, u.id as user_id, u.avatar, COALESCE(u.avatar_shape, 'circle') as avatar_shape, u.border, u.border_transform, COALESCE(u.animate_profile, 'trigger') as animate_profile
        FROM messages m LEFT JOIN users u ON m.user_id = u.id
        WHERE m.channel_id = ? AND m.id = ? AND m.id > ?
      `).all(channel.id, center, floor);
      const afterMsgs = db.prepare(`
        SELECT m.id, m.content, m.created_at, m.reply_to, m.edited_at, m.is_webhook, m.webhook_username, m.webhook_avatar, m.imported_from, m.is_archived, m.poll_data, m.burn_seconds, m.burning_started_at, m.destruct_at, m.persona_id, m.persona_username, m.persona_avatar, m.break_chain, m.ferry_target, m.type, m.silent, m.nsfw,
               COALESCE(u.display_name, u.username, '[Deleted User]') as real_username,
               COALESCE(m.persona_username, m.webhook_username, u.display_name, u.username, '[Deleted User]') as username, u.id as user_id, u.avatar, COALESCE(u.avatar_shape, 'circle') as avatar_shape, u.border, u.border_transform, COALESCE(u.animate_profile, 'trigger') as animate_profile
        FROM messages m LEFT JOIN users u ON m.user_id = u.id
        WHERE m.channel_id = ? AND m.id > ? AND m.thread_id IS NULL
        ORDER BY m.created_at ASC, m.id ASC LIMIT ?
      `).all(channel.id, Math.max(center, floor), half);
      // Combine: beforeMsgs is DESC so reverse it, target, then afterMsgs ASC
      messages = [...beforeMsgs.reverse(), ...targetMsg, ...afterMsgs];
    } else {
      messages = db.prepare(`
        SELECT m.id, m.content, m.created_at, m.reply_to, m.edited_at, m.is_webhook, m.webhook_username, m.webhook_avatar, m.imported_from, m.is_archived, m.poll_data, m.burn_seconds, m.burning_started_at, m.destruct_at, m.persona_id, m.persona_username, m.persona_avatar, m.break_chain, m.ferry_target, m.type, m.silent, m.nsfw,
               COALESCE(u.display_name, u.username, '[Deleted User]') as real_username,
               COALESCE(m.persona_username, m.webhook_username, u.display_name, u.username, '[Deleted User]') as username, u.id as user_id, u.avatar, COALESCE(u.avatar_shape, 'circle') as avatar_shape, u.border, u.border_transform, COALESCE(u.animate_profile, 'trigger') as animate_profile
        FROM messages m INDEXED BY idx_messages_channel_feed LEFT JOIN users u ON m.user_id = u.id
        WHERE m.channel_id = ? AND m.id > ? AND m.thread_id IS NULL
        ORDER BY m.created_at DESC, m.id DESC LIMIT ?
      `).all(channel.id, floor, limit);
    }

    // Batch-enrich messages (reply context, reactions, pin status) in 3 queries
    const msgIds = messages.map(m => m.id);
    const replyIds = [...new Set(messages.filter(m => m.reply_to).map(m => m.reply_to))];

    const replyMap = new Map();
    if (replyIds.length > 0) {
      const ph = replyIds.map(() => '?').join(',');
      db.prepare(`${REPLY_CONTEXT_SELECT}
        WHERE m.id IN (${ph}) AND m.channel_id = ?
      `).all(...replyIds, channel.id).forEach(r => replyMap.set(r.id, toReplyContext(r)));
    }

    const reactionMap = new Map();
    const pollVoteMap = new Map();
    const roleMenuMap = new Map();
    const attachmentTagMap = new Map();
    let pinnedSet = null;
    let highlightMap = new Map();
    let quoteMap = new Map();
    let botPartsMap = new Map();
    let botAuthors = new Set();
    if (msgIds.length > 0) {
      const ph = msgIds.map(() => '?').join(',');
      db.prepare(`
        SELECT r.message_id, r.emoji, r.user_id, COALESCE(u.display_name, u.username) as username
        FROM reactions r JOIN users u ON r.user_id = u.id
        WHERE r.message_id IN (${ph}) ORDER BY r.id
      `).all(...msgIds).forEach(r => {
        if (!reactionMap.has(r.message_id)) reactionMap.set(r.message_id, []);
        reactionMap.get(r.message_id).push({ emoji: r.emoji, user_id: r.user_id, username: r.username });
      });
      ferryReactions.mergeInto(db, msgIds, reactionMap);

      pinnedSet = new Set(
        db.prepare(`SELECT message_id FROM pinned_messages WHERE message_id IN (${ph})`)
          .all(...msgIds).map(r => r.message_id)
      );
      highlightMap = highlights.lookup(db, msgIds);
      quoteMap = quotes.lookup(db, msgIds);
      botPartsMap = botComponents.lookup(db, msgIds);
      botAuthors = botIds(db, messages.map(m => m.user_id));

      db.prepare(`SELECT message_id, title, data FROM role_menus WHERE message_id IN (${ph})`).all(...msgIds)
        .forEach(r => { const menu = ctx.buildRoleMenu?.(r, socket.user.id); if (menu) roleMenuMap.set(r.message_id, menu); });

      db.prepare(`
        SELECT pv.message_id, pv.option_index, pv.user_id, COALESCE(u.display_name, u.username) as username
        FROM poll_votes pv JOIN users u ON pv.user_id = u.id
        WHERE pv.message_id IN (${ph}) ORDER BY pv.id
      `).all(...msgIds).forEach(v => {
        if (!pollVoteMap.has(v.message_id)) pollVoteMap.set(v.message_id, []);
        pollVoteMap.get(v.message_id).push(v);
      });

      // Attachment tags (#tagging): every tag across a message's attachments,
      // folded into one deduped list per message for the message footer.
      db.prepare(`
        SELECT at.message_id, ut.name
        FROM attachment_tags at JOIN upload_tags ut ON ut.id = at.tag_id
        WHERE at.message_id IN (${ph}) ORDER BY ut.name_norm
      `).all(...msgIds).forEach(r => {
        if (!attachmentTagMap.has(r.message_id)) attachmentTagMap.set(r.message_id, []);
        const arr = attachmentTagMap.get(r.message_id);
        if (!arr.includes(r.name)) arr.push(r.name);
      });
    }

    const webhookAvatarMap = new Map();
    const webhookNamesNeedingAvatar = [...new Set(
      messages.filter(m => m.is_webhook && !m.webhook_avatar && m.webhook_username)
        .map(m => m.webhook_username)
    )];
    if (webhookNamesNeedingAvatar.length > 0) {
      const ph = webhookNamesNeedingAvatar.map(() => '?').join(',');
      db.prepare(
        `SELECT name, avatar_url FROM webhooks WHERE channel_id = ? AND name IN (${ph}) AND avatar_url IS NOT NULL`
      ).all(channel.id, ...webhookNamesNeedingAvatar).forEach(w => {
        webhookAvatarMap.set(w.name, w.avatar_url);
      });
    }

    // ── Thread metadata enrichment ─────────────────────────
    const threadMap = threadSummaries(db, msgIds);

    // Which reply this account last saw in each topic, for the unread dot on
    // forum cards (#5641).
    const threadReadMap = new Map();
    if (channel.is_forum && msgIds.length > 0) {
      const rph = msgIds.map(() => '?').join(',');
      db.prepare(`SELECT thread_id, last_read_reply_id FROM thread_reads WHERE user_id = ? AND thread_id IN (${rph})`)
        .all(socket.user.id, ...msgIds)
        .forEach(r => threadReadMap.set(r.thread_id, r.last_read_reply_id));
    }
    // Likes and dislikes on forum topics, with this reader's own vote (#5742).
    const topicVotes = channel.is_forum ? votesFor(db, socket.user.id, msgIds) : null;
    // Topics this reader muted: they never light up the forum in the sidebar.
    const mutedTopics = channel.is_forum ? forumUnread.mutedIn(db, socket.user.id, msgIds) : null;
    // Replies you have not seen in the chat threads you follow, for the
    // marker on each thread under its message (threadNotify.js).
    const threadNew = !channel.is_forum && threadMap.size > 0
      ? threadNotify.newCounts(db, socket.user.id, messages.filter(m => threadMap.has(m.id)).map(m => ({ id: m.id, userId: m.user_id })))
      : null;
    // Blog mode: each card counts only the comments, not the author's own
    // follow-ups (#5742).
    const blogComments = channel.is_forum && Number(channel.forum_blog) === 1 ? forumBlog.commentCounts(db, msgIds) : null;
    // The login name a welcome message greets, so the client can link it to
    // the member's profile. Login names never change, so it still matches the
    // text; a deleted account has no user_id and stays plain text.
    const welcomeIds = [...new Set(messages.filter(m => m.type === 'welcome' && m.user_id).map(m => m.user_id))];
    const welcomeNames = new Map(welcomeIds.length
      ? db.prepare(`SELECT id, username FROM users WHERE id IN (${welcomeIds.map(() => '?').join(',')})`).all(...welcomeIds).map(u => [u.id, u.username])
      : []);

    const enriched = messages.map(m => {
      const obj = { ...m };
      if (m.type === 'welcome' && welcomeNames.has(m.user_id)) obj.welcomeName = welcomeNames.get(m.user_id);
      // Border fit travels with the message (like avatar) so it renders even when
      // the author is offline. Parse the stored JSON into the op array the client folds.
      obj.borderTransform = parseBorderTransform(m.border_transform);
      delete obj.border_transform;
      // Animation policy travels with the message too (offline-safe, like the border).
      obj.animateProfile = m.animate_profile || 'trigger';
      delete obj.animate_profile;
      if (obj.created_at && !obj.created_at.endsWith('Z')) obj.created_at = utcStamp(obj.created_at);
      if (obj.edited_at && !obj.edited_at.endsWith('Z')) obj.edited_at = utcStamp(obj.edited_at);
      obj.replyContext = m.reply_to ? (replyMap.get(m.reply_to) || null) : null;
      obj.reactions = reactionMap.get(m.id) || [];
      if (roleMenuMap.has(m.id)) obj.roleMenu = roleMenuMap.get(m.id);
      obj.pinned = pinnedSet ? pinnedSet.has(m.id) : false;
      obj.is_archived = !!m.is_archived;
      if (m.silent) obj.silent = true; else delete obj.silent;
      if (m.type === 'missed_call') obj.system = true;
      if (highlightMap.has(m.id)) obj.highlight = highlightMap.get(m.id);
      if (quoteMap.has(m.id)) obj.quoteOf = quoteMap.get(m.id);
      if (botPartsMap.has(m.id)) Object.assign(obj, botPartsMap.get(m.id));
      if (botAuthors.has(m.user_id)) obj.bot = true;
      obj.thread = threadMap.get(m.id) || null;
      if (threadNew && obj.thread && threadNew.has(m.id)) obj.thread = { ...obj.thread, newCount: threadNew.get(m.id) };
      // A forum topic is unread until you open it (your own topics start
      // read), and again whenever a reply lands after the last one you saw.
      if (channel.is_forum && !m.thread_id) {
        const tinfo = obj.thread || { count: 0, lastReplyAt: null, lastReplyId: 0, participants: [] };
        const lastId = tinfo.lastReplyId || 0;
        const seen = threadReadMap.get(m.id);
        tinfo.unread = seen !== undefined ? lastId > seen : (m.user_id !== socket.user.id || lastId > 0);
        if (blogComments) tinfo.comments = blogComments.get(m.id) || 0;
        if (mutedTopics.has(m.id)) tinfo.muted = true;
        obj.thread = tinfo;
        obj.votes = topicVotes.get(m.id) || { likes: 0, dislikes: 0, mine: 0 };
        delete obj.score;
      }
      if ('tags' in m) obj.tags = parseTags(m.tags);
      const atags = attachmentTagMap.get(m.id);
      if (atags && atags.length) obj.attachmentTags = atags;
      if ('closed' in m) obj.closed = !!m.closed;
      // Sent only when set, so ordinary messages carry nothing extra.
      if (m.nsfw) obj.nsfw = true; else delete obj.nsfw;
      if (m.poll_data) {
        try {
          obj.poll = JSON.parse(m.poll_data);
          const votes = pollVoteMap.get(m.id) || [];
          obj.poll.votes = pollVotesView(obj.poll, votes, socket.user.id);
          obj.poll.totalVotes = votes.length;
        } catch (e) { /* invalid poll_data: send the message without its poll rather than drop it */ }
      }
      if (m.is_webhook) {
        obj.is_webhook = true;
        obj.username = `[BOT] ${m.webhook_username || 'Bot'}`;
        obj.avatar_shape = 'square';
        obj.avatar = m.webhook_avatar || webhookAvatarMap.get(m.webhook_username) || null;
        obj.border = null; obj.borderTransform = null; obj.animateProfile = 'trigger'; // bot identity, not the user's frame
      }
      if (m.imported_from) {
        obj.imported_from = m.imported_from;
        obj.username = m.webhook_username || 'Unknown';
        obj.border = null; obj.borderTransform = null; obj.animateProfile = 'trigger';
      }
      // ── Persona override (#86, #5349) ──
      // Persona display always wins over the real user's avatar/name
      // (it loses to webhook/imported because those represent different
      // message types entirely). The real_username field is preserved so
      // the client can show a "@real_username" hint to mods/owner.
      if (m.persona_id && !m.is_webhook && !m.imported_from) {
        obj.persona_id = m.persona_id;
        obj.persona_username = m.persona_username || null;
        obj.persona_avatar = m.persona_avatar || null;
        obj.real_username = m.real_username;
        obj.username = m.persona_username || m.real_username || obj.username;
        obj.avatar = m.persona_avatar || null;
        obj.avatar_shape = 'circle';
        obj.border = null; obj.borderTransform = null; obj.animateProfile = 'trigger'; // persona identity, not the user's frame
      }
      return obj;
    });

    // Include the user's last-read position so the client can show a
    // "NEW MESSAGES" divider between read and unread messages.
    const readPos = db.prepare(
      'SELECT last_read_message_id FROM read_positions WHERE user_id = ? AND channel_id = ?'
    ).get(socket.user.id, channel.id);
    const lastReadMessageId = readPos ? readPos.last_read_message_id : 0;

    socket.emit('message-history', {
      channelCode: code,
      messages: (after || around) ? enriched : enriched.reverse(),
      lastReadMessageId,
      pinnedCount: db.prepare('SELECT COUNT(*) as cnt FROM pinned_messages WHERE channel_id = ? AND message_id > ?').get(channel.id, floor).cnt,
      ...(around ? { around: center } : {}),
      ...(threadReply ? { threadReply } : {})
    });
  });

  // ── Search messages (global FTS5 across the user's channels) ─────────────
  // Global by default: scoped to every non-DM channel the user is a member of,
  // re-checked server-side on every query so results can never include content
  // they can't access. in:#channel narrows to one channel; from:/has: filter on
  // top. Paginated 25/page with a total count. DMs are searched client-side
  // (E2E), so they never reach here. (search-overhaul phase 2)
  const SEARCH_PAGE_SIZE = 25;
  socket.on('search-messages', (data) => {
    if (!data || typeof data !== 'object') return;
    let query = typeof data.query === 'string' ? data.query.trim().slice(0, 300) : '';
    if (!query) return;

    // Per-account rate limit on the expensive FTS path. On trip we tell the
    // client to stop its spinner and keep the results it already has; the
    // toast text is rendered client-side for translation. (search-overhaul)
    if (floodCheck('search')) {
      return socket.emit('search-throttled', { token: data.token });
    }

    const tokenizer = getActiveTokenizer();
    const page = (Number.isInteger(data.page) && data.page > 0) ? data.page : 1;
    const sort = ['newest', 'oldest', 'relevant'].includes(data.sort) ? data.sort : 'newest';
    // Opaque token echoed back so the client can drop stale (out-of-order) responses.
    const token = data.token;

    // ── Parse filters out of the query text ──
    const filters = { from: null, in: null, has: null, pinned: null, before: null, after: null, during: null, tag: null, mentions: null };
    query = query.replace(/\bfrom:(\S+)/gi, (_, v) => { filters.from = v; return ''; });
    // tag: supports a quoted value so multi-word tags work (tags allow spaces);
    // the filter picker and clickable message tags append the quoted form.
    query = query.replace(/\btag:"([^"]+)"|\btag:(\S+)/gi, (_, quoted, bare) => { filters.tag = quoted || bare; return ''; });
    // A leading # means "this is a channel code" (unambiguous, what the filter
    // picker appends); without it, in: is treated as a channel name.
    query = query.replace(/\bin:(#?)(\S+)/gi, (_, hash, v) => { filters.in = v; filters.inIsCode = !!hash; return ''; });
    query = query.replace(/\bhas:(\S+)/gi, (_, v) => { filters.has = v.toLowerCase(); return ''; });
    query = query.replace(/\bpinned:(\S+)/gi, (_, v) => { filters.pinned = v.toLowerCase(); return ''; });
    query = query.replace(/\bbefore:(\S+)/gi, (_, v) => { filters.before = v; return ''; });
    query = query.replace(/\bafter:(\S+)/gi, (_, v) => { filters.after = v; return ''; });
    query = query.replace(/\bduring:(\S+)/gi, (_, v) => { filters.during = v; return ''; });
    // mentions:me lists messages that @mention you or reply to you (the @ button).
    query = query.replace(/\bmentions:me\b/gi, () => { filters.mentions = 'me'; return ''; });
    query = query.trim();

    // Only keep well-formed YYYY-MM-DD dates; drop anything else silently.
    const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
    ['before', 'after', 'during'].forEach(k => { if (filters[k] && !DATE_RE.test(filters[k])) filters[k] = null; });

    const empty = { results: [], total: 0, page: 1, query: data.query, filters, token };
    const conditions = [];
    const params = [];

    // ── Free-text MATCH (tokenizer-aware; skipped when there's no text) ──
    let usesFts = false;
    if (query.length > 0) {
      if (query.length < minQueryChars(tokenizer)) return socket.emit('search-results', empty);
      const matchExpr = buildMatchQuery(query, tokenizer);
      if (matchExpr) { conditions.push('messages_fts MATCH ?'); params.push(matchExpr); usesFts = true; }
    }

    // Never dump the whole corpus: require free text or at least one filter.
    const anyFilter = filters.from || filters.has || filters.in || filters.pinned ||
                      filters.before || filters.after || filters.during || filters.tag || filters.mentions;
    if (!usesFts && !anyFilter) {
      return socket.emit('search-results', empty);
    }

    // ── Access scope: non-DM channels the user belongs to ──
    if (filters.in) {
      // #code resolves by unique code (unambiguous); a bare name resolves by
      // name, which is not unique so it takes the first match.
      const target = filters.inIsCode
        ? db.prepare('SELECT id FROM channels WHERE code = ? AND is_dm = 0').get(filters.in)
        : db.prepare('SELECT id FROM channels WHERE name = ? COLLATE NOCASE AND is_dm = 0').get(filters.in);
      if (!target) return socket.emit('search-results', empty);
      if (!hasChannelAccess(target.id)) return socket.emit('search-results', empty);
      conditions.push('m.channel_id = ?');
      params.push(target.id);
    } else {
      const reachable = db.prepare(`
        SELECT c.id, c.role_gate FROM channel_members cm
        JOIN channels c ON c.id = cm.channel_id
        WHERE cm.user_id = ? AND c.is_dm = 0
      `).all(socket.user.id)
        .filter(ch => socket.user.isAdmin || ctx.roleGateAllows(socket.user.id, ch))
        .map(ch => ch.id);
      if (!reachable.length) return socket.emit('search-results', empty);
      conditions.push(`m.channel_id IN (${reachable.map(() => '?').join(',')})`);
      params.push(...reachable);
    }

    // ── from:username filter ──
    if (filters.from) {
      conditions.push('(u.username = ? COLLATE NOCASE OR u.display_name = ? COLLATE NOCASE)');
      params.push(filters.from, filters.from);
    }

    // ── has: filter (URL-pattern LIKE on content) ──
    if (filters.has) {
      switch (filters.has) {
        case 'image':
          conditions.push("(m.content LIKE '%/uploads/%.png%' ESCAPE '\\' OR m.content LIKE '%/uploads/%.jpg%' ESCAPE '\\' OR m.content LIKE '%/uploads/%.jpeg%' ESCAPE '\\' OR m.content LIKE '%/uploads/%.gif%' ESCAPE '\\' OR m.content LIKE '%/uploads/%.webp%' ESCAPE '\\' OR m.content LIKE '%/uploads/%.svg%' ESCAPE '\\')");
          break;
        case 'file':
          conditions.push("m.content LIKE '%/uploads/%' ESCAPE '\\'");
          break;
        case 'link':
          conditions.push("(m.content LIKE '%http://%' ESCAPE '\\' OR m.content LIKE '%https://%' ESCAPE '\\')");
          break;
        case 'video':
          conditions.push("(m.content LIKE '%/uploads/%.mp4%' ESCAPE '\\' OR m.content LIKE '%/uploads/%.webm%' ESCAPE '\\' OR m.content LIKE '%/uploads/%.mov%' ESCAPE '\\' OR m.content LIKE '%youtube.com%' ESCAPE '\\' OR m.content LIKE '%youtu.be%' ESCAPE '\\')");
          break;
        case 'audio':
          conditions.push("(m.content LIKE '%/uploads/%.mp3%' ESCAPE '\\' OR m.content LIKE '%/uploads/%.wav%' ESCAPE '\\' OR m.content LIKE '%/uploads/%.ogg%' ESCAPE '\\' OR m.content LIKE '%/uploads/%.m4a%' ESCAPE '\\' OR m.content LIKE '%/uploads/%.flac%' ESCAPE '\\' OR m.content LIKE '%/uploads/%.aac%' ESCAPE '\\' OR m.content LIKE '%/uploads/%.opus%' ESCAPE '\\' OR m.content LIKE '%/uploads/%.weba%' ESCAPE '\\')");
          break;
      }
    }

    // ── pinned: filter ──
    if (filters.pinned === 'true') {
      conditions.push('m.id IN (SELECT message_id FROM pinned_messages)');
    }

    // ── tag: filter (non-strict, case-folded PREFIX match on an attachment
    // tag) ── The value need not be a confirmed vocabulary tag; a typed prefix
    // like "do" matches "dog", so partial queries still surface results. A
    // message matches if any of its attachment tags starts with the value.
    if (filters.tag) {
      const norm = normalizeTagName(filters.tag);
      if (!norm) return socket.emit('search-results', empty);
      conditions.push("m.id IN (SELECT at.message_id FROM attachment_tags at JOIN upload_tags ut ON ut.id = at.tag_id WHERE ut.name_norm LIKE ? ESCAPE '\\')");
      params.push(escapeLike(norm.norm) + '%');
    }

    // ── mentions:me filter (src/mentionFilter.js) ──
    if (filters.mentions) {
      const me = db.prepare('SELECT username FROM users WHERE id = ?').get(socket.user.id);
      const cond = me && mentionsMeCondition(socket.user.id, me.username);
      if (!cond) return socket.emit('search-results', empty);
      conditions.push(cond.sql);
      params.push(...cond.params);
    }

    // ── date filters (created_at). during: is the whole named day. ──
    if (filters.after)  { conditions.push('m.created_at >= ?'); params.push(filters.after); }
    if (filters.before) { conditions.push('m.created_at < ?');  params.push(filters.before); }
    if (filters.during) { conditions.push("m.created_at >= ? AND m.created_at < date(?, '+1 day')"); params.push(filters.during, filters.during); }

    // FTS queries join through messages_fts so bm25() is available for ranking.
    // Channels are joined so each result carries the channel it came from (the
    // results now span channels, and the client jumps into that channel).
    const fromSql = (usesFts
      ? 'messages_fts JOIN messages m ON m.id = messages_fts.rowid LEFT JOIN users u ON m.user_id = u.id'
      : 'messages m LEFT JOIN users u ON m.user_id = u.id')
      + ' LEFT JOIN channels c ON c.id = m.channel_id';
    const orderSql = sort === 'oldest' ? 'm.created_at ASC'
      : (sort === 'relevant' && usesFts) ? 'bm25(messages_fts)'
      : 'm.created_at DESC';
    const whereSql = conditions.join(' AND ');

    let results = [];
    let total = 0;
    try {
      total = db.prepare(`SELECT count(*) AS n FROM ${fromSql} WHERE ${whereSql}`).get(...params).n;
      results = db.prepare(`
        SELECT m.id, m.content, m.created_at,
               COALESCE(u.display_name, u.username, '[Deleted User]') AS username, u.id AS user_id,
               c.name AS channel_name, c.code AS channel_code
        FROM ${fromSql}
        WHERE ${whereSql}
        ORDER BY ${orderSql}
        LIMIT ${SEARCH_PAGE_SIZE} OFFSET ?
      `).all(...params, (page - 1) * SEARCH_PAGE_SIZE);
    } catch (e) {
      console.warn('[search] query failed:', e.message);
      return socket.emit('search-results', empty);
    }

    results.forEach(r => {
      if (r.created_at && !r.created_at.endsWith('Z')) r.created_at = utcStamp(r.created_at);
    });

    // Thread reply counts for this page's results. A result is a thread parent
    // when other messages carry thread_id = its id. One grouped COUNT over the
    // 25 ids (same idiom as the channel loader) drives a display-only badge on
    // the client. (search-overhaul phase 3)
    const resultIds = results.map(r => r.id);
    if (resultIds.length) {
      const ph = resultIds.map(() => '?').join(',');
      const counts = db.prepare(
        `SELECT thread_id, COUNT(*) AS n FROM messages WHERE thread_id IN (${ph}) GROUP BY thread_id`
      ).all(...resultIds);
      const countMap = new Map(counts.map(c => [c.thread_id, c.n]));
      results.forEach(r => { r.thread_count = countMap.get(r.id) || 0; });

      // Attachment tags for this page, so results render the same Tags footer as
      // the channel view (and its chips are clickable). One deduped list per row.
      const tagMap = new Map();
      db.prepare(`
        SELECT at.message_id, ut.name
        FROM attachment_tags at JOIN upload_tags ut ON ut.id = at.tag_id
        WHERE at.message_id IN (${ph}) ORDER BY ut.name_norm
      `).all(...resultIds).forEach(row => {
        if (!tagMap.has(row.message_id)) tagMap.set(row.message_id, []);
        const arr = tagMap.get(row.message_id);
        if (!arr.includes(row.name)) arr.push(row.name);
      });
      results.forEach(r => { const tg = tagMap.get(r.id); if (tg && tg.length) r.attachmentTags = tg; });
    }

    socket.emit('search-results', { results, total, page, query: data.query, filters, token });
  });

  // Tell the client the minimum query length for the active tokenizer (trigram
  // needs 3 chars; word tokenizers 2) so the input gate matches the server.
  socket.emit('search-config', { minChars: minQueryChars(), tokenizer: getActiveTokenizer() });

  // ── Channel media gallery (#5350) ───────────────────────
  // Returns categorized media + links from all messages in a channel.
  // Photos / videos / audio / files come from /uploads/ URLs and the
  // [file:name](/uploads/path) markdown wrapper. Links are http(s)://
  // URLs in message bodies that don't point at /uploads/.
  socket.on('get-channel-media', (data) => {
    if (!data || typeof data !== 'object') return;
    const code = typeof data.code === 'string' ? data.code.trim() : '';
    if (!code || !/^[a-f0-9]{8}$/i.test(code)) return;

    const channel = db.prepare('SELECT id, is_dm, is_group FROM channels WHERE code = ?').get(code);
    if (!channel) return;

    const member = hasChannelAccess(channel.id);
    if (!member && (!socket.user.isAdmin || channel.is_dm)) {
      return socket.emit('error-msg', 'Not a member of this channel');
    }

    // Pull every message in this channel that mentions /uploads/ or http(s)://
    // Cap at 5000 to avoid pathological loads on giant channels.
    const rows = db.prepare(`
      SELECT m.id, m.content, m.created_at, m.original_name,
             m.persona_id, m.persona_username, m.persona_avatar,
             COALESCE(m.persona_username, m.webhook_username, u.display_name, u.username, '[Deleted User]') as username,
             u.id as user_id
      FROM messages m LEFT JOIN users u ON m.user_id = u.id
      WHERE m.channel_id = ? AND m.id > ?
        AND m.thread_id IS NULL
        AND (m.content LIKE '%/uploads/%' ESCAPE '\\' OR m.content LIKE '%http://%' ESCAPE '\\' OR m.content LIKE '%https://%' ESCAPE '\\')
      ORDER BY m.created_at DESC, m.id DESC
      LIMIT 5000
    `).all(channel.id, groupHistoryFloor(db, channel, socket.user.id));

    const photos = [];
    const videos = [];
    const audios = [];
    const files  = [];
    const links  = [];

    const IMG_EXT = /\.(jpe?g|png|gif|webp|bmp|svg|avif)(?:$|[?#|])/i;
    const VID_EXT = /\.(mp4|webm|mov|m4v|mkv|ogv)(?:$|[?#|])/i;
    const AUD_EXT = /\.(mp3|wav|ogg|m4a|flac|aac|opus|weba)(?:$|[?#|])/i;

    // [file:Original Name](/uploads/...|size) markdown wrapper
    // File attachments use [file:name](url|size) format; capture url + size separately
    const fileLinkRe = /\[file:([^\]]+)\]\((\/uploads\/[^)|\s]+)(?:\|([^)]*))?\)/g;
    // bare /uploads/ URL (image markdown ![alt](/uploads/x) or plain path)
    const uploadRe   = /(?:!\[[^\]]*\]\(([^)\s]+)\)|(\/uploads\/[^\s)]+))/g;
    // http(s):// URLs (anywhere in content)
    const httpRe     = /(https?:\/\/[^\s<>"']+)/gi;

    // Resolve a /uploads/<name> path to a byte size from the media index.
    // Memoized per request so a popular file is looked up once. Returns 0
    // when the file is missing or the name is not a plain upload name.
    const sizeCache = new Map();
    const safeName = /^[\w\-.]+$/;
    const liveBytes = db.prepare("SELECT bytes FROM media_objects WHERE rel_path = ? AND state = 'live'");
    const sizeOf = (url) => {
      if (!url || !url.startsWith('/uploads/')) return 0;
      if (sizeCache.has(url)) return sizeCache.get(url);
      const name = url.slice('/uploads/'.length);
      if (!safeName.test(name)) { sizeCache.set(url, 0); return 0; }
      let s = 0;
      try { s = liveBytes.get(name)?.bytes || 0; } catch { /* index unreadable: counts as 0 bytes */ }
      sizeCache.set(url, s);
      return s;
    };

    for (const row of rows) {
      const ts = row.created_at && !row.created_at.endsWith('Z') ? utcStamp(row.created_at) : row.created_at;
      const seen = new Set(); // dedupe URLs within a single message
      const baseEntry = (url, name, sizeHint) => {
        let size = 0;
        if (typeof sizeHint === 'number' && sizeHint > 0) size = sizeHint;
        else if (typeof sizeHint === 'string' && /^\d+$/.test(sizeHint)) size = parseInt(sizeHint, 10);
        else size = sizeOf(url);
        return {
          message_id: row.id,
          url,
          name: name || row.original_name || url.split('/').pop(),
          size,
          created_at: ts,
          username: row.username,
          user_id: row.user_id,
        };
      };

      // 1) [file:name](url|size) wrappers
      let m;
      const content = row.content || '';
      while ((m = fileLinkRe.exec(content)) !== null) {
        const name = m[1];
        const url  = m[2];
        const sizeHint = m[3];
        if (seen.has(url)) continue;
        seen.add(url);
        const entry = baseEntry(url, name, sizeHint);
        if      (IMG_EXT.test(url)) photos.push(entry);
        else if (VID_EXT.test(url)) videos.push(entry);
        else if (AUD_EXT.test(url)) audios.push(entry);
        else                        files.push(entry);
      }
      fileLinkRe.lastIndex = 0;

      // 2) bare /uploads/ URLs / image markdown
      while ((m = uploadRe.exec(content)) !== null) {
        const rawUrl = m[1] || m[2];
        if (!rawUrl || !rawUrl.startsWith('/uploads/')) continue;
        // Strip trailing |size suffix that file attachments embed in the URL slot
        const url = rawUrl.replace(/\|[^)]*$/, '');
        if (seen.has(url)) continue;
        seen.add(url);
        const entry = baseEntry(url);
        if      (IMG_EXT.test(url)) photos.push(entry);
        else if (VID_EXT.test(url)) videos.push(entry);
        else if (AUD_EXT.test(url)) audios.push(entry);
        else                        files.push(entry);
      }
      uploadRe.lastIndex = 0;

      // 3) http(s):// links, excluding /uploads/ (already counted above as
      //    relative paths) and exclude raw image/video CDN links being
      //    used as inline media (those are covered by link-preview, but
      //    for the gallery we still treat them as 'link' to avoid noise).
      while ((m = httpRe.exec(content)) !== null) {
        const url = m[1].replace(/[)\].,!?]+$/, '');
        if (seen.has(url)) continue;
        // Skip same-origin /uploads (already captured)
        if (/\/uploads\//i.test(url)) continue;
        seen.add(url);
        links.push(baseEntry(url, url));
      }
      httpRe.lastIndex = 0;
    }

    // Attach upload tags to each media entry so the gallery can filter by tag
    // and show chips. Tags key on (message_id, rel_path); links have no backing
    // /uploads/ file so they never carry tags. One batched query for the page.
    const withUrls = [...photos, ...videos, ...audios, ...files];
    const mediaMsgIds = [...new Set(withUrls.map(e => e.message_id))];
    if (mediaMsgIds.length) {
      const ph = mediaMsgIds.map(() => '?').join(',');
      const tagRows = db.prepare(
        `SELECT at.message_id, at.rel_path, ut.name
           FROM attachment_tags at JOIN upload_tags ut ON ut.id = at.tag_id
          WHERE at.message_id IN (${ph})
          ORDER BY ut.name_norm`
      ).all(...mediaMsgIds);
      const tagIndex = new Map();
      for (const r of tagRows) {
        const key = `${r.message_id}|${r.rel_path}`;
        if (!tagIndex.has(key)) tagIndex.set(key, []);
        tagIndex.get(key).push(r.name);
      }
      for (const e of withUrls) {
        const tags = tagIndex.get(`${e.message_id}|${e.url}`);
        if (tags && tags.length) e.tags = tags;
      }
    }

    socket.emit('channel-media', {
      channelCode: code,
      photos,
      videos,
      audios,
      files,
      links,
    });
  });

  // ── Channel thread list (#5506) ─────────────────────────
  // Every thread in the channel, newest activity first, so people can find a
  // conversation again without scrolling the channel back to where it started.
  socket.on('get-channel-threads', (data) => {
    if (!data || typeof data !== 'object') return;
    const code = typeof data.code === 'string' ? data.code.trim() : '';
    if (!code || !/^[a-f0-9]{8}$/i.test(code)) return;

    const channel = messageChannel(db, code);
    if (!channel) return;

    const member = hasChannelAccess(channel.id);
    if (!member && (!socket.user.isAdmin || channel.is_dm)) {
      return socket.emit('error-msg', 'Not a member of this channel');
    }

    // A thread is a message that has replies hanging off it, so the join is
    // what defines one: no replies, no thread, nothing to list. Capped like
    // the media gallery so a long-lived channel cannot produce an unbounded
    // payload. Ordered by last reply, because "which thread is alive" is the
    // question people open this to answer.
    const threads = channelThreads(db, channel.id);

    const threadNew = threadNotify.newCounts(db, socket.user.id, threads.map(t => ({ id: t.id, userId: t.user_id })));
    socket.emit('channel-threads', {
      channelCode: code,
      threads: formatChannelThreads(threads, threadNew),
    });
  });

  // ── Shared bulk message delete ──────────────────────────
  // Deletes many messages by id in one transaction using the same
  // permission rules as the single `delete-message` handler, moves their
  // attachments to deleted-attachments/, and broadcasts `message-deleted`
  // for each so other clients update. Shared by the Files & Media gallery
  // (delete-channel-media, #5375) and the multi-select toolbar Delete
  // (delete-messages, #5460) so both stay behaviourally identical.
  const bulkDeleteMessagesByIds = async (data, cb) => {
    if (!data || typeof data !== 'object') return cb({ error: 'Bad request' });
    const code = typeof data.code === 'string' ? data.code.trim() : '';
    if (!code || !/^[a-f0-9]{8}$/i.test(code)) return cb({ error: 'Bad channel' });

    const ids = Array.isArray(data.messageIds)
      ? Array.from(new Set(data.messageIds.filter(isInt))).slice(0, 500)
      : [];
    if (ids.length === 0) return cb({ error: 'No items selected' });

    const channel = db.prepare('SELECT id, is_dm FROM channels WHERE code = ?').get(code);
    if (!channel) return cb({ error: 'Channel not found' });

    // In a channel, the people its gate lets in (and the admin). In a DM, only
    // its two people, and each only their own messages: a server-wide delete
    // permission, or being the admin, is not a key to other people's DMs.
    const canReach = channel.is_dm ? hasChannelAccess(channel.id) : (socket.user.isAdmin || hasChannelAccess(channel.id));
    if (!canReach) return cb({ error: 'Not a member' });

    const canDeleteAny  = !channel.is_dm && (socket.user.isAdmin || userHasPermission(socket.user.id, 'delete_message', channel.id));
    const canDeleteLowr = !channel.is_dm && !canDeleteAny && userHasPermission(socket.user.id, 'delete_lower_messages', channel.id);
    const myLevel = (!canDeleteAny && canDeleteLowr) ? getUserEffectiveLevel(socket.user.id, channel.id) : 0;

    // Allow self-delete fallback only if the policy allows it. Mirrors
    // `delete-message`'s logic for own messages.
    let allowOwnDelete = true;
    if (!socket.user.isAdmin) {
      try {
        // (#5433) Channel-scoped override rows only apply in their channel.
        const chain = getChannelRoleChain(channel.id);
        const ph = chain.map(() => '?').join(',');
        const deny = db.prepare(
          `SELECT allowed FROM user_role_perms WHERE user_id = ? AND permission = 'delete_own_messages' AND (channel_id IS NULL OR channel_id IN (${ph})) ORDER BY allowed ASC LIMIT 1`
        ).get(socket.user.id, ...chain);
        if (deny && deny.allowed === 0) allowOwnDelete = false;
      } catch (err) {
        // Could not rule out a deny override, so fail closed.
        allowOwnDelete = false;
        console.error('bulk delete: delete_own_messages check failed:', err.message);
      }
    }

    const placeholders = ids.map(() => '?').join(',');
    const rows = db.prepare(
      `SELECT m.id, m.user_id, m.content, ${protectedMessages.keptSql('m')} AS kept
       FROM messages m WHERE m.channel_id = ? AND m.id IN (${placeholders})`
    ).all(channel.id, ...ids);

    // Selected messages that are no longer there (another delete or a scrub
    // got to them first, and this screen was never told) are done already:
    // they come off this screen, and count as deleted rather than refused.
    const found = new Set(rows.map(r => r.id));
    const gone = ids.filter(id => !found.has(id));
    for (const id of gone) socket.emit('message-deleted', { channelCode: code, messageId: id });

    const deletable = [];
    const skipped = [];
    let kept = 0;
    for (const r of rows) {
      // Protected messages stay, and so does a thread head holding one.
      if (r.kept) { skipped.push(r.id); kept++; continue; }
      let ok = false;
      if (r.user_id === socket.user.id) {
        ok = allowOwnDelete;
      } else if (canDeleteAny) {
        ok = true;
      } else if (canDeleteLowr) {
        const targetLevel = getUserEffectiveLevel(r.user_id, channel.id);
        ok = myLevel > targetLevel;
      }
      if (ok) deletable.push(r);
      else    skipped.push(r.id);
    }

    if (deletable.length === 0) {
      if (gone.length && !skipped.length) return cb({ success: true, deleted: gone.length, skipped: 0, kept: 0 });
      if (kept && kept === rows.length) return cb({ error: protectedMessages.REFUSAL, deleted: 0, skipped: skipped.length, kept });
      return cb({ error: 'You don\'t have permission to delete the selected items', deleted: 0, skipped: skipped.length, kept });
    }

    const delPin = db.prepare('DELETE FROM pinned_messages WHERE message_id = ?');
    const delRx  = db.prepare('DELETE FROM reactions WHERE message_id = ?');
    const delMsg = db.prepare('DELETE FROM messages WHERE id = ?');
    const bulkReplies = repliesUnder(deletable.map(r => r.id));
    const logged = messageLog?.capture(channel.id, deletable.map(r => r.id));
    const purge = db.transaction(() => {
      for (const r of deletable) {
        delPin.run(r.id);
        delRx.run(r.id);
        delMsg.run(r.id);
      }
    });
    try { purge(); } catch (err) {
      console.error('Bulk media delete error:', err);
      return cb({ error: 'Failed to delete items', detail: err && err.message });
    }
    messageLog?.deleted(logged, actingPerson(), 'bulk');
    const othersDeleted = deletable.filter(r => r.user_id !== socket.user.id);
    if (othersDeleted.length && !channel.is_dm && typeof logAudit === 'function') {
      const authorIds = [...new Set(othersDeleted.map(r => r.user_id))];
      const names = db.prepare(`SELECT COALESCE(display_name, username) AS name FROM users WHERE id IN (${authorIds.map(() => '?').join(',')})`)
        .all(...authorIds).map(r => r.name);
      const chName = db.prepare('SELECT name FROM channels WHERE id = ?').get(channel.id)?.name || null;
      logAudit({ actor: socket.user, action: 'messages_bulk_delete',
        target_type: 'channel', target_id: channel.id, target_name: chName,
        details: { count: othersDeleted.length, authors: names, messageIds: othersDeleted.map(r => r.id).slice(0, 100) } });
    }

    // Move attachment files to deleted-attachments/ for each deleted message,
    // but only each author's own attachments (releasableUploads).
    const uploadRe = UPLOAD_PATH_RE;
    for (const r of deletable) {
      const toRelease = [];
      uploadRe.lastIndex = 0;
      let m;
      while ((m = uploadRe.exec(r.content || '')) !== null) toRelease.push(m[1]);
      // For E2E DMs the content is ciphertext; honor client-supplied URLs
      // the same way `delete-message` does. (`data.attachmentsByMessage`
      // is an object map { [messageId]: [url, url, ...] }.)
      if (channel.is_dm && data.attachmentsByMessage && typeof data.attachmentsByMessage === 'object') {
        const urls = data.attachmentsByMessage[r.id];
        if (Array.isArray(urls)) {
          for (const url of urls.slice(0, 50)) {
            if (typeof url !== 'string') continue;
            const match = url.match(UPLOAD_PATH_EXACT_RE);
            if (!match || !isSafeUploadRelPath(match[1])) continue;
            toRelease.push(match[1]);
          }
        }
      }
      for (const rel of releasableUploads(db, toRelease, [r.user_id])) await storage.softDelete(rel);
    }
    await releaseReplyUploads(bulkReplies);

    // Broadcast individual deletes so all clients' message lists, pin lists,
    // and open Files & Media views stay consistent.
    for (const r of deletable) {
      io.to(`channel:${code}`).emit('message-deleted', {
        channelCode: code,
        messageId: r.id
      });
    }

    cb({ success: true, deleted: deletable.length + gone.length, skipped: skipped.length, kept });
  };

  // ── Delete every message you wrote (#5686) ────────────────
  // For someone leaving a server for good. Off unless an admin turned on
  // "Members can delete all their own messages" under Members; that switch is
  // the permission, so the per-role delete-own-messages rule does not apply.
  // Messages a moderator protected stay, the same as the account deletion's
  // scrub. Deleting a message takes its thread along, as a single delete does.
  socket.on('self-purge-messages', async (data, callback) => {
    const cb = typeof callback === 'function' ? callback : () => {};
    if (!data || typeof data !== 'object') return cb({ error: 'Invalid request' });
    const uid = socket.user.id;
    const allowRow = db.prepare("SELECT value FROM server_settings WHERE key = 'allow_self_purge'").get();
    if (!allowRow || allowRow.value !== 'true') return cb({ error: 'This server does not allow deleting all your messages at once' });
    if (socket.user.isGuest) return cb({ error: 'Guest accounts cannot do this' });

    const password = typeof data.password === 'string' ? data.password : '';
    if (!password) return cb({ error: 'Password is required' });
    const userRow = db.prepare('SELECT password_hash, COALESCE(display_name, username) AS username FROM users WHERE id = ?').get(uid);
    if (!userRow) return cb({ error: 'User not found' });
    try {
      if (!(await bcrypt.compare(password, userRow.password_hash))) return cb({ error: 'Incorrect password' });
    } catch (err) {
      console.error('Self-purge password verification error:', err);
      return cb({ error: 'Password verification failed' });
    }

    if (!state.selfPurgeInFlight) state.selfPurgeInFlight = new Set();
    if (state.selfPurgeInFlight.has(uid)) return cb({ error: 'Already deleting, give it a moment' });
    state.selfPurgeInFlight.add(uid);
    try {
      const rows = db.prepare(`
        SELECT m.id, m.content, c.code, c.is_dm
        FROM messages m JOIN channels c ON c.id = m.channel_id
        WHERE m.user_id = ? AND ${protectedMessages.deletableSql('m')}
      `).all(uid);
      const kept = db.prepare(`SELECT COUNT(*) AS n FROM messages m WHERE m.user_id = ? AND ${protectedMessages.keptSql('m')}`).get(uid).n;
      if (!rows.length) return cb({ success: true, deleted: 0, kept });

      // Reactions, votes, tags and thread replies follow through the foreign
      // keys; pins are cleared by hand, the way the bulk delete does it.
      const delPin = db.prepare('DELETE FROM pinned_messages WHERE message_id = ?');
      const delMsg = db.prepare('DELETE FROM messages WHERE id = ?');
      const othersReplies = repliesUnder(rows.map(r => r.id)).filter(r => r.user_id !== uid);
      const logged = messageLog?.capture(null, rows.map(r => r.id));
      db.transaction(() => {
        for (const r of rows) { delPin.run(r.id); delMsg.run(r.id); }
      })();
      messageLog?.deleted(logged, actingPerson(), 'purge');
      await releaseReplyUploads(othersReplies);

      const toRelease = [];
      for (const r of rows) {
        UPLOAD_PATH_RE.lastIndex = 0;
        let m;
        while ((m = UPLOAD_PATH_RE.exec(r.content || '')) !== null) toRelease.push(m[1]);
      }
      for (const rel of releasableUploads(db, toRelease, [uid])) await storage.softDelete(rel);

      // One event per channel rather than one per message: a person with
      // years of history would otherwise send thousands of events to every
      // open client. The client drops that author's rows and reloads the
      // channel it has open.
      const codes = new Set(rows.map(r => r.code));
      for (const code of codes) {
        io.to(`channel:${code}`).emit('messages-purged', { channelCode: code, userId: uid });
      }
      logAudit({ actor: socket.user, action: 'self_purge_messages',
        target_type: 'user', target_id: uid, target_name: userRow.username,
        details: { deleted: rows.length, kept, channels: codes.size } });
      console.log(`🗑️  ${userRow.username} (id: ${uid}) deleted all their messages: ${rows.length} removed, ${kept} protected kept`);
      cb({ success: true, deleted: rows.length, kept });
    } catch (err) {
      console.error('Self-purge error:', err);
      cb({ error: 'Failed to delete messages' });
    } finally {
      state.selfPurgeInFlight.delete(uid);
    }
  });

  // ── Bulk delete from media gallery (#5375) ──────────────
  socket.on('delete-channel-media', (data, callback) => {
    const cb = typeof callback === 'function' ? callback : () => {};
    bulkDeleteMessagesByIds(data, cb);
  });

  // ── Bulk delete from the multi-select toolbar (#5460) ────
  // Piggybacks the "Select messages" move selector: a mod picks messages and
  // hits Delete instead of "Move to". Per-message permission is enforced in
  // the shared helper, so a lower mod can only remove what they could already
  // delete one at a time.
  socket.on('delete-messages', (data, callback) => {
    const cb = typeof callback === 'function' ? callback : () => {};
    bulkDeleteMessagesByIds(data, cb);
  });

  // ── Send message ────────────────────────────────────────
  socket.on('send-message', (data) => {
    if (!data || typeof data !== 'object') return;
    const code = typeof data.code === 'string' ? data.code.trim() : '';
    let content = typeof data.content === 'string' ? data.content : '';

    if (!code || !/^[a-f0-9]{8}$/i.test(code)) return;
    // Embeds, buttons and dropdowns come from bot accounts only, and an
    // embed alone is a whole message (src/botComponents.js).
    const parts = botParts(data);
    if (parts.error) return socket.emit('error-msg', parts.error);
    if ((!content || content.trim().length === 0) && !parts.any) return;
    // A bot account's ephemeral message: shown to one member only and never
    // stored (src/botComponents.js keeps it for its buttons).
    const ephemeralTo = socket.user.botAccount && data.ephemeral === true ? Number(data.recipientId) : null;
    if (ephemeralTo !== null && !(Number.isInteger(ephemeralTo) && ephemeralTo > 0)) {
      return socket.emit('error-msg', 'recipientId is required when ephemeral is true');
    }
    // Silent messages (src/silentMessages.js): "@silent" up front, or the
    // composer's toggle. No sound, pop-up or push for anyone.
    const _silentPick = takeSilent(content, data.silent);
    content = _silentPick.content;
    const silent = _silentPick.silent ? 1 : 0;
    const _maxCharsRow = db.prepare("SELECT value FROM server_settings WHERE key = 'max_message_chars'").get();
    const _maxChars = parseInt(_maxCharsRow?.value) || 2000;
    // Nothing could be this long; the exact check waits for the channel.
    if (content.length > sizeCeiling(_maxChars, !!socket.user.botAccount)) {
      return socket.emit('error-msg', `Message too long (max ${_maxChars} characters)`);
    }

    touchVoiceActivity(socket.user.id);

    if (floodCheck('message')) {
      return socket.emit('error-msg', 'Slow down, you\'re sending messages too fast');
    }

    const channel = db.prepare('SELECT id, name, slow_mode_interval, text_enabled, voice_enabled, media_enabled, read_only, is_dm, is_group, is_self_dm, is_forum, forum_tags, role_gate FROM channels WHERE code = ?').get(code);
    if (!channel) return socket.emit('error-msg', 'Channel not found. Try switching channels and back');
    const _encryptWhy = encryptionRefusal(channel, content, { parts, ephemeral: !!ephemeralTo, files: data.files });
    if (_encryptWhy) return socket.emit('error-msg', _encryptWhy);
    // A bot's ephemeral message in a group is for one member, so it is
    // encrypted as a DM to them (checked above), not with the group's key.
    if (channel.is_group && !ephemeralTo && !isGroupEnvelope(content)) return socket.emit('error-msg', 'Group messages must be end-to-end encrypted. Update Haven to send here.');
    // A top-level message in a forum is a topic, written in New Post.
    const _sizeWhy = sizeRefusal(content, channel, { maxChars: _maxChars, maxAttachments: maxAttachmentsSetting(), forumTopic: !!channel.is_forum, bot: !!socket.user.botAccount });
    if (_sizeWhy) return socket.emit('error-msg', _sizeWhy);

    // A moderation mute covers the server's channels, not private messages:
    // a muted person can still DM, which is also how they reach a mod about
    // the mute (#5640).
    if (!channel.is_dm) {
      const sendMute = activeMuteNotice(socket.user.id);
      if (sendMute) return socket.emit('error-msg', sendMute);
    }

    // Forum topics carry a title and a pick of the channel's tags. Both are
    // ignored outside forum channels so a stale client cannot tag chat.
    let topicTitle = null;
    let topicTags = null;
    let topicNsfw = 0;
    if (channel.is_forum) {
      if (typeof data.title === 'string' && data.title.trim()) topicTitle = sanitizeText(data.title.trim().replace(/\s+/g, ' ').slice(0, 120)) || null;
      if (topicTitle && enforceAutomod(topicTitle, { surface: channel.is_dm ? 'dm' : 'message', channelId: channel.id })) return;
      // The poster can mark the topic NSFW (#5633).
      if (data.nsfw === true) topicNsfw = 1;
      const allowed = new Set(parseChannelTags(channel.forum_tags).map(t => t.name));
      if (Array.isArray(data.tags)) {
        const picked = [...new Set(data.tags.filter(t => typeof t === 'string').map(t => t.trim()).filter(t => allowed.has(t)))].slice(0, 5);
        if (picked.length) topicTags = JSON.stringify(picked);
      }
    }

    const member = db.prepare(
      'SELECT 1 FROM channel_members WHERE channel_id = ? AND user_id = ?'
    ).get(channel.id, socket.user.id);
    if (!member) return socket.emit('error-msg', 'Not a member of this channel');
    if (!socket.user.isAdmin && !ctx.roleGateAllows(socket.user.id, channel)) return socket.emit('error-msg', 'This channel needs a role you do not hold');
    if (ephemeralTo) {
      // Here it would be a new topic, which is never stored and so could
      // never be opened. In a topic it goes with send-thread-message.
      if (channel.is_forum) return socket.emit('error-msg', 'An ephemeral message cannot start a forum topic. Send it in the topic');
      if (!db.prepare('SELECT 1 FROM channel_members WHERE channel_id = ? AND user_id = ?').get(channel.id, ephemeralTo)) {
        return socket.emit('error-msg', 'recipientId must be a member of this channel');
      }
    }

    // New accounts wait before posting (#5742): messages, forum topics,
    // attachments and DMs alike. A DM with yourself is notes, not a post.
    if (!channel.is_self_dm && refuseYoungAccount(channel.id)) return;

    // ── Auto-mod link policy (v3.42.0) ────────────────────
    // Runs before the message is persisted or broadcast. A blocked message
    // never reaches another client, which is the only way to stop the passive
    // IP leak from inline images and link-preview og:image fetches.
    // The checks below read exactly what will be stored, so clean it first.
    content = sanitizeText(content.trim());
    if (enforceAutomod(content, { surface: channel.is_dm ? 'dm' : 'message', channelId: channel.id, markdown: true })) return;
    if (parts.any && enforceAutomod(botComponents.plainText(parts), { surface: channel.is_dm ? 'dm' : 'message', channelId: channel.id, markdown: true })) return;

    if (channel.read_only === 1 && !socket.user.isAdmin && !userHasPermission(socket.user.id, 'read_only_override', channel.id)) {
      return socket.emit('error-msg', 'This channel is read-only');
    }

    // Strip @everyone / @here from senders who lack mention_everyone, so
    // unauthorized users can't trigger an everyone-mention notification.
    // We replace the trigger with a zero-width-joined form so the visible
    // text is preserved but the client-side mention regex no longer matches.
    if (!socket.user.isAdmin && !userHasPermission(socket.user.id, 'mention_everyone', channel.id)) {
      const stripped = content.replace(/(?<![\w@])@(everyone|here)\b/gi, '@\u200B$1');
      if (stripped !== content) content = stripped;
      // @Role pings fan out the same way, so they sit behind the same permission. (#5579)
      const roleNames = db.prepare('SELECT name FROM roles').all().map(r => r.name);
      const roleStripped = stripRoleMentions(content, roleNames);
      if (roleStripped !== content) content = roleStripped;
    }

    // Every line is read, not just the first, now that several uploads can
    // share a message with text above them (#5799).
    if (channel.text_enabled === 0) {
      if (!mediaGroup.isMediaOnly(content) || channel.media_enabled === 0) {
        return socket.emit('error-msg', 'Text messages are disabled in this channel');
      }
    }

    if (channel.media_enabled === 0 && !socket.user.isAdmin) {
      if (mediaGroup.hasMedia(content)) {
        return socket.emit('error-msg', 'Media uploads are disabled in this channel');
      }
    }

    // Bundled media: images/files attached alongside a text message are sent
    // as a separate socket event by the client. They've already consumed one
    // slow-mode slot (via the text message). Skip the check so the media
    // arrives with its parent message instead of being blocked. (#5342)
    // The flag comes from the client, so it only counts for an attachment
    // (optionally after a persona prefix) that follows the sender's own
    // counted message within a minute; set on anything, it skipped slow mode.
    const _bare = String(content || '').trim().replace(/^::\S+\s+/, '');
    const _ferryTo = data.bundled === true && !channel.is_dm && parseFerryTarget(channel.id, _bare, data.ferryDiscordUserId);
    const _media = _ferryTo ? _ferryTo.body : _bare;
    const _mediaOnly = mediaGroup.isMediaOnly(_media) || (channel.is_dm && data.encrypted === true);
    const _lastCounted = slowModeTracker.get(`slow:${socket.user.id}:${channel.id}`) || 0;
    const _bundledOk = data.bundled === true && _mediaOnly && Date.now() - _lastCounted < 60000;
    if (channel.slow_mode_interval > 0 && !socket.user.isAdmin && getUserEffectiveLevel(socket.user.id, channel.id) < 25 && !_bundledOk) {
      const slowKey = `slow:${socket.user.id}:${channel.id}`;
      const now = Date.now();
      const lastSent = slowModeTracker.get(slowKey) || 0;
      const waitMs = channel.slow_mode_interval * 1000;
      if (now - lastSent < waitMs) {
        const remaining = Math.ceil((waitMs - (now - lastSent)) / 1000);
        return socket.emit('error-msg', `Slow mode: wait ${remaining}s before sending another message`);
      }
      slowModeTracker.set(slowKey, now);
    }

    // ── /break prefix (#5393) ─────────────────────────────
    // User-controlled override: prefixing a message with "/break " (or
    // "/break\n") forces the renderer to start a new visual message group
    // instead of compacting under the previous message. Strip the prefix
    // before any further processing so it never reaches storage or echo.
    let breakChain = 0;
    {
      const breakMatch = content.match(/^\s*\/break(?:\s+|\n)([\s\S]+)$/);
      if (breakMatch) {
        content = breakMatch[1];
        breakChain = 1;
      }
    }

    // Self-destructing messages (src/selfDestruct.js). Channels only: DMs
    // have burn-after-read instead.
    const destructAt = channel.is_dm ? null : selfDestruct.destructAtFromSeconds(data.destructSeconds);
    // Who may send them is a role permission (send_self_destruct).
    if (destructAt && !socket.user.isAdmin && !userHasPermission(socket.user.id, 'send_self_destruct', channel.id)) {
      return socket.emit('error-msg', 'You don\'t have permission to send self-destructing messages');
    }
    // A message that deletes itself is its sender deleting it, so someone
    // denied delete_own_messages cannot send one. Refused rather than sent
    // as a normal message, which the sender did not ask for; fails closed.
    if (destructAt && !socket.user.isAdmin) {
      try {
        const chain = getChannelRoleChain(channel.id);
        const ph = chain.map(() => '?').join(',');
        const deny = db.prepare(
          `SELECT allowed FROM user_role_perms WHERE user_id = ? AND permission = 'delete_own_messages' AND (channel_id IS NULL OR channel_id IN (${ph})) ORDER BY allowed ASC LIMIT 1`
        ).get(socket.user.id, ...chain);
        if (deny && deny.allowed === 0) {
          return socket.emit('error-msg', 'You don\'t have permission to send self-destructing messages');
        }
      } catch (err) {
        console.error('send-message: delete_own_messages check failed:', err.message);
        return socket.emit('error-msg', 'Failed to send message');
      }
    }

    const trimmed = content.trim();
    const isImage = data.isImage === true;
    const isUpload = /^\/uploads\b/i.test(trimmed);
    const slash = (!isImage && !isUpload && !ephemeralTo) ? parseSlash(trimmed) : null;
    if (slash) {
      const { cmd, arg } = slash;
      const slashResult = processSlashCommand(cmd, arg, socket.user.displayName, channel.id, code);
      if (slashResult && slashResult.botCommand) {
        // Bot command fired; bot will respond via webhook endpoint
        return;
      }
      if (slashResult) {
        const finalContent = slashResult.content;

        const result = db.prepare(
          'INSERT INTO messages (channel_id, user_id, content, reply_to, break_chain, destruct_at, silent) VALUES (?, ?, ?, ?, ?, ?, ?)'
        ).run(channel.id, socket.user.id, finalContent, null, breakChain, destructAt, silent);
        if (destructAt) selfDestruct.schedule(destructAt);

        const message = {
          id: result.lastInsertRowid,
          content: finalContent,
          created_at: new Date().toISOString(),
          username: socket.user.displayName,
          user_id: socket.user.id,
          bot: socket.user.botAccount || undefined,
          avatar: socket.user.avatar || null,
          avatar_shape: socket.user.avatar_shape || 'circle',
          border: socket.user.border || null,
          borderTransform: socket.user.borderTransform || null,
          animateProfile: socket.user.animate_profile || 'trigger',
          reply_to: null,
          replyContext: null,
          reactions: [],
          edited_at: null,
          thread: null,
          break_chain: breakChain || undefined,
          destruct_at: destructAt || undefined,
          silent: silent ? true : undefined
        };
        if (slashResult.tts) message.tts = true;

        io.to(`channel:${code}`).emit('new-message', { channelCode: code, message });
        sendPushNotifications(channel.id, code, channel.name, socket.user.id, socket.user.displayName,
          destructAt ? '🔥 Sent a self-destructing message' : slashResult.content, { silent: !!silent });
        fireWebhookCallbacks(channel.id, code, message);

        readPositions.advance(socket.user.id, channel.id, result.lastInsertRowid)
          .catch(() => { /* only the sender's own unread marker; it catches up on their next read */ });
        return;
      }
    }

    let replyTo = isInt(data.replyTo) ? data.replyTo : null;
    const safeContent = sanitizeText(content.trim());
    if (!safeContent && !parts.any) return;

    // Validate replyTo belongs to same channel (prevents cross-channel data leaks).
    // A self destructing message takes no replies, so nothing outlives it.
    if (replyTo) {
      const replyMsg = db.prepare('SELECT channel_id, destruct_at FROM messages WHERE id = ?').get(replyTo);
      if (!replyMsg || replyMsg.channel_id !== channel.id || replyMsg.destruct_at) replyTo = null;
    }

    if (ephemeralTo) {
      return sendEphemeral({ code, channelId: channel.id, recipientId: ephemeralTo, content: safeContent, parts, fields: {
        reply_to: replyTo,
        replyContext: replyTo ? toReplyContext(db.prepare(`${REPLY_CONTEXT_SELECT}
          WHERE m.id = ? AND m.channel_id = ?
        `).get(replyTo, channel.id)) : null,
        break_chain: breakChain || undefined,
        silent: silent ? true : undefined,
      } });
    }

    // The sender can turn off pushing the author they reply to (app-reply-ping.js).
    const replyPing = socket.replyPing !== false;

    // (#5280) burn-after-read for DMs, capped at 5 minutes; only honored
    // for is_dm channels (the issue scopes burn to direct messages only).
    let burnSeconds = 0;
    if (channel.is_dm) {
      const reqBurn = parseInt(data && data.burnSeconds);
      if (Number.isFinite(reqBurn) && reqBurn >= 1 && reqBurn <= 300) burnSeconds = reqBurn;
    }

    // ── Persona detection (#86, #5349) ────────────────────
    // Pattern: "::PersonaName actual message body"
    // The leading "::" is a deliberate, unambiguous trigger that does not
    // conflict with any markdown syntax. We iterate over the sender's own
    // personas (longest name first to handle prefix ambiguity) and do a
    // case-insensitive prefix match: this correctly handles persona names
    // that contain spaces, which a single regex with [^\s] cannot do.
    let personaId = null;
    let personaUsername = null;
    let personaAvatar = null;
    let finalContent = safeContent;
    if (safeContent.startsWith('::')) {
      const userPersonas = db.prepare(
        'SELECT id, name, avatar FROM user_personas WHERE user_id = ?'
      ).all(socket.user.id);
      // Sort longest name first to prefer the most specific match.
      userPersonas.sort((a, b) => b.name.length - a.name.length);
      const lower = safeContent.toLowerCase();
      for (const persona of userPersonas) {
        // Allow "::Name message" (space separator) or "::Name: message" (colon+space)
        const base = '::' + persona.name.toLowerCase();
        let body = null;
        if (lower.startsWith(base + ' ')) {
          body = safeContent.slice(base.length + 1).trim();
        } else if (lower.startsWith(base + ': ')) {
          body = safeContent.slice(base.length + 2).trim();
        } else if (lower.startsWith(base + ':') && safeContent.length > base.length + 1) {
          body = safeContent.slice(base.length + 1).trim();
        }
        if (body && body.length > 0) {
          personaId = persona.id;
          personaUsername = persona.name;
          personaAvatar = persona.avatar || null;
          finalContent = body;
          break;
        }
      }
    }

    // ── Ferry target (Discord bridge) ─────────────────────
    // Runs after persona detection so the two prefixes compose: "::Alter
    // =>Server#general hi" resolves the persona first and leaves the ferry
    // prefix for this step. The target is stripped from what Haven stores and
    // kept in ferry_target instead, so channel history reads as plain messages
    // with a small destination badge rather than raw routing syntax.
    let ferryTarget = null;
    let ferryLabel = null;
    if (!channel.is_dm) {
      ferryTarget = parseFerryTarget(channel.id, finalContent, data.ferryDiscordUserId);
      if (ferryTarget) {
        finalContent = ferryTarget.body;
        ferryLabel = ferryTarget.dm
          ? 'dm'
          : `${ferryTarget.link.guild_name || 'Discord'}#${ferryTarget.link.discord_channel_name || ''}`;
        // An addressed message with nothing after the target is a typo, not a
        // send. Bail before writing an empty row into channel history.
        if (!finalContent) return socket.emit('error-msg', 'Add a message after the Discord target');
      }
    }

    // Encrypted DM files (#5699): the server cannot read an encrypted message
    // to find the file it points at, so the sender names it. Only files this
    // sender uploaded count, so nobody can get someone else's file removed.
    let e2eFiles = null;
    if (channel.is_dm && data.encrypted === true && Array.isArray(data.files)) {
      const owns = db.prepare('SELECT 1 FROM upload_ownership WHERE rel_path = ? AND user_id = ?');
      e2eFiles = data.files.slice(0, mediaGroup.MAX_GROUP_MEDIA)
        .map(f => (typeof f === 'string' ? UPLOAD_PATH_EXACT_RE.exec(f) : null))
        .map(m => (m ? m[1] : null))
        .filter(rel => rel && isSafeUploadRelPath(rel) && owns.get(rel, socket.user.id));
      e2eFiles = e2eFiles.length ? JSON.stringify([...new Set(e2eFiles)]) : null;
    }

    try {
      const result = insertMessage(db, {
        channelId: channel.id, userId: socket.user.id, content: finalContent, replyTo, burnSeconds,
        personaId, personaUsername, personaAvatar, breakChain, ferryLabel,
        topicTitle, topicTags, topicNsfw, e2eFiles, destructAt, silent,
      });
      if (destructAt) selfDestruct.schedule(destructAt);

      // Attachment tags (#tagging): the composer sends `attachmentTags` alongside
      // an upload's URL. Global vocabulary, applied to the file this message
      // carries. Not on E2E DMs (server never sees their plaintext). Minting a
      // new tag needs manage_tags; applying an existing one is open to uploaders.
      // Tagging is non-critical: a failure here never sinks the message.
      // Pictures sent together (#5799) send `mediaTags` instead, one entry per
      // file, so each keeps its own.
      let appliedTags = [];
      if (!channel.is_dm && Array.isArray(data.mediaTags) && data.mediaTags.length) {
        try {
          const canCreate = socket.user.isAdmin || userHasPermission(socket.user.id, 'manage_tags', null);
          const { maxTags, maxLen } = effectiveLimits(db);
          appliedTags = applyTagsToFiles(db, {
            messageId: result.lastInsertRowid,
            content: finalContent,
            perFile: data.mediaTags,
            userId: socket.user.id,
            canCreate,
            maxTags,
            maxLen,
            access: tagAccessIn(channel.id),
          });
        } catch (e) {
          console.warn('send-message attachment tagging failed:', e.message);
        }
      } else if (!channel.is_dm && Array.isArray(data.attachmentTags) && data.attachmentTags.length) {
        try {
          const canCreate = socket.user.isAdmin || userHasPermission(socket.user.id, 'manage_tags', null);
          const { maxTags, maxLen } = effectiveLimits(db);
          appliedTags = applyTagsToMessage(db, {
            messageId: result.lastInsertRowid,
            content: finalContent,
            tagNames: data.attachmentTags,
            userId: socket.user.id,
            canCreate,
            maxTags,
            maxLen,
            access: tagAccessIn(channel.id),
          }) || [];
        } catch (e) {
          // Tags are best-effort and never sink the message, but the tags the
          // uploader picked were dropped.
          console.warn('send-message attachment tagging failed:', e.message);
        }
      }

      const message = {
        id: result.lastInsertRowid,
        content: finalContent,
        title: topicTitle || undefined,
        tags: topicTags ? JSON.parse(topicTags) : undefined,
        nsfw: topicNsfw ? true : undefined,
        created_at: new Date().toISOString(),
        username: personaUsername || socket.user.displayName,
        user_id: socket.user.id,
        bot: socket.user.botAccount || undefined,
        avatar: personaAvatar || socket.user.avatar || null,
        avatar_shape: personaId ? 'circle' : (socket.user.avatar_shape || 'circle'),
        border: personaId ? null : (socket.user.border || null),
        borderTransform: personaId ? null : (socket.user.borderTransform || null),
        animateProfile: personaId ? 'trigger' : (socket.user.animate_profile || 'trigger'),
        reply_to: replyTo,
        replyContext: null,
        reactions: [],
        edited_at: null,
        thread: null,
        burn_seconds: burnSeconds || undefined,
        destruct_at: destructAt || undefined,
        persona_id: personaId || undefined,
        persona_username: personaUsername || undefined,
        persona_avatar: personaAvatar || undefined,
        real_username: personaId ? socket.user.displayName : undefined,
        break_chain: breakChain || undefined,
        ferry_target: ferryLabel || undefined,
        attachmentTags: appliedTags.length ? appliedTags : undefined,
        silent: silent ? true : undefined,
      };
      // Sent as an official message (src/messageHighlights.js), when allowed.
      // The message is stored by now, so a failure here only drops the mark.
      if (data.highlight === true && !channel.is_dm && !personaId) {
        try {
          if (socket.user.isAdmin || userHasPermission(socket.user.id, 'highlight_messages', channel.id)) {
            message.highlight = highlights.mark(db, { messageId: message.id, userId: socket.user.id, channelId: channel.id, getUserHighestRole: ctx.getUserHighestRole });
          }
        } catch (err) {
          console.warn('[highlight] could not mark a new message:', err.message);
        }
      }

      if (parts.any) {
        botComponents.record(db, message.id, parts);
        if (parts.embeds?.length) message.embeds = parts.embeds;
        if (parts.components?.length) message.components = parts.components;
      }

      // Sent from the Quote action: the quote leads back to its message
      // (src/messageQuotes.js). The message is stored either way.
      if (isInt(data.quoteOf)) {
        try {
          const quoteOf = quotes.record(db, { messageId: message.id, quoteOf: data.quoteOf, channelId: channel.id });
          if (quoteOf) message.quoteOf = quoteOf;
        } catch (err) {
          console.warn('[quote] could not link a quote to its message:', err.message);
        }
      }

      if (replyTo) {
        message.replyContext = toReplyContext(db.prepare(`${REPLY_CONTEXT_SELECT}
          WHERE m.id = ? AND m.channel_id = ?
        `).get(replyTo, channel.id));
      }

      io.to(`channel:${code}`).emit('new-message', { channelCode: code, message });
      // Burn messages must not reveal their content in push notifications:
      // the whole point is that the recipient has to actively reveal them.
      // A self-destructing message is kept out of push for the same reason: a
      // notification outlives the message on the phone.
      const pushContent = burnSeconds > 0 ? '🔥 Sent a burn message'
        : destructAt ? '🔥 Sent a self-destructing message' : finalContent;
      const pushDisplayName = personaUsername || socket.user.displayName;
      sendPushNotifications(channel.id, code, channel.name, socket.user.id, pushDisplayName, pushContent,
        { replyToUserId: replyPing ? message.replyContext?.user_id : null, pingText: finalContent, silent: !!silent });
      fireWebhookCallbacks(channel.id, code, message);

      // Deliberately after the broadcast: the Haven message is already sent and
      // stored, so a slow or broken Discord never holds up the channel. A
      // self-destructing message is not bridged: its Discord copy would stay.
      if (!channel.is_dm && !destructAt) {
        ferryRelay({
          channelId: channel.id,
          user: socket.user,
          body: finalContent,
          havenMessageId: Number(result.lastInsertRowid),
          replyTo,
          target: ferryTarget,
          personaUsername, personaAvatar,
          notify: (msg) => socket.emit('error-msg', msg),
          // Every top-level message in a forum is a topic, and goes to a
          // paired Discord forum as a new post.
          topic: channel.is_forum
            ? { id: result.lastInsertRowid, title: topicTitle, tags: topicTags ? JSON.parse(topicTags) : [], nsfw: !!topicNsfw }
            : null,
        });
      }

      readPositions.advance(socket.user.id, channel.id, result.lastInsertRowid)
        .catch(() => { /* only the sender's own unread marker; it catches up on their next read */ });
    } catch (err) {
      console.error('send-message error:', err.message);
      socket.emit('error-msg', 'Failed to send message. Please try again');
    }
  });

  // ── Retroactively edit an attachment's tags (#tagging phase 3) ──────────────
  // Replace the full tag set on a message that carries an upload. Editing your
  // own message is always allowed; editing someone else's needs manage_tags.
  // Minting a NEW tag needs manage_tags either way (same rule as the composer).
  // Applying an existing tag to your own message is open. Broadcast so every
  // viewer's Tags footer updates live. Not for DMs (E2E; server has no plaintext).
  socket.on('set-message-tags', (data) => {
    if (!data || typeof data !== 'object' || !isInt(data.messageId)) return;
    if (!Array.isArray(data.tags)) return;
    if (floodCheck('tagEdit')) return socket.emit('error-msg', 'Slow down a moment');

    const msg = db.prepare('SELECT id, channel_id, user_id, content FROM messages WHERE id = ?').get(data.messageId);
    if (!msg) return socket.emit('error-msg', 'Message not found');
    if (!extractUploadPath(msg.content)) return socket.emit('error-msg', 'That message has no attachment to tag');

    const channel = db.prepare('SELECT id, code, is_dm FROM channels WHERE id = ?').get(msg.channel_id);
    if (!channel || channel.is_dm) return;   // DMs are E2E; no server-side tags

    const isAdmin = socket.user.isAdmin;
    const member = hasChannelAccess(channel.id);
    if (!member && !isAdmin) return socket.emit('error-msg', 'Not a member of this channel');

    const isOwn = msg.user_id === socket.user.id;
    const canManage = isAdmin || userHasPermission(socket.user.id, 'manage_tags', channel.id);
    if (!isOwn && !canManage) return socket.emit('error-msg', 'You cannot edit tags on this message');

    // One picture of several sent together (#5799) can be named by `url`.
    const relPath = typeof data.url === 'string' ? data.url : null;
    if (relPath && !extractUploadPaths(msg.content).includes(relPath)) return socket.emit('error-msg', 'That message has no attachment to tag');

    try {
      const { maxTags, maxLen } = effectiveLimits(db);
      const applied = setMessageTags(db, {
        messageId: msg.id,
        content: msg.content,
        tagNames: data.tags,
        userId: socket.user.id,
        canCreate: canManage,   // creating a new tag always needs manage_tags
        maxTags,
        maxLen,
        relPath,
        access: tagAccessIn(channel.id),
      });
      io.to(`channel:${channel.code}`).emit('message-tags-updated', {
        channelCode: channel.code,
        messageId: msg.id,
        tags: relPath ? messageTags(db, msg.id) : applied,
      });
    } catch (e) {
      console.error('set-message-tags error:', e.message);
      socket.emit('error-msg', 'Failed to update tags');
    }
  });

  // ── Bulk tag management from the media gallery (#tagging phase 3b) ───
  // Replace or append tags across many selected attachments in one action.
  // Gated to manage_tags (or admin), the curation permission, which also
  // lets it mint new tags. Per message: replace clears then relinks (an empty
  // list wipes all tags); append is additive and deduped. Broadcasts
  // message-tags-updated per message so any open footers repaint live, and
  // returns each message's full resulting set so the gallery updates in place.
  socket.on('bulk-tag-messages', (data, cb) => {
    const ack = typeof cb === 'function' ? cb : () => {};
    if (!data || typeof data !== 'object') return ack({ error: 'Bad request' });
    const code = typeof data.code === 'string' ? data.code.trim() : '';
    if (!code || !/^[a-f0-9]{8}$/i.test(code)) return ack({ error: 'Bad channel' });
    const mode = data.mode === 'append' ? 'append' : (data.mode === 'replace' ? 'replace' : null);
    if (!mode) return ack({ error: 'Bad mode' });
    if (!Array.isArray(data.tags)) return ack({ error: 'Bad request' });
    // The gallery names each file it changes (`items`), so one picture of
    // several sent together (#5799) keeps its own set. `messageIds` alone
    // still works, on each message's first file as before.
    const items = Array.isArray(data.items)
      ? data.items.filter(it => it && isInt(it.messageId) && typeof it.url === 'string').slice(0, 500)
      : null;
    const messageIds = items
      ? Array.from(new Set(items.map(it => it.messageId)))
      : Array.isArray(data.messageIds)
        ? Array.from(new Set(data.messageIds.filter(isInt))).slice(0, 500)
        : [];
    if (!messageIds.length) return ack({ error: 'No messages selected' });
    if (floodCheck('tagEdit')) return ack({ error: 'Slow down a moment' });

    // Appending nothing is a deliberate no-op (replacing with nothing clears).
    if (mode === 'append' && data.tags.length === 0) return ack({ ok: true, updated: 0, results: [] });

    const channel = db.prepare('SELECT id, code, is_dm FROM channels WHERE code = ?').get(code);
    if (!channel) return ack({ error: 'Channel not found' });
    if (channel.is_dm) return ack({ error: 'Cannot tag in DMs' });

    const isAdmin = socket.user.isAdmin;
    const member = hasChannelAccess(channel.id);
    if (!member && !isAdmin) return ack({ error: 'Not a member of this channel' });

    const canManage = isAdmin || userHasPermission(socket.user.id, 'manage_tags', channel.id);
    if (!canManage) return ack({ error: 'You need the manage tags permission' });

    const readFull = db.prepare(
      `SELECT ut.name FROM attachment_tags at JOIN upload_tags ut ON ut.id = at.tag_id
        WHERE at.message_id = ? ORDER BY ut.name_norm`
    );
    const results = [];
    const { maxTags, maxLen } = effectiveLimits(db);
    const access = tagAccessIn(channel.id);
    try {
      if (items) {
        const msgs = new Map();
        for (const it of items) {
          if (!msgs.has(it.messageId)) msgs.set(it.messageId, db.prepare('SELECT id, content, channel_id FROM messages WHERE id = ?').get(it.messageId) || null);
          const msg = msgs.get(it.messageId);
          if (!msg || msg.channel_id !== channel.id) continue;
          if (!extractUploadPaths(msg.content).includes(it.url)) continue;
          const args = { messageId: msg.id, content: msg.content, userId: socket.user.id, canCreate: true, maxTags, maxLen, access };
          if (mode === 'replace') setMessageTags(db, { ...args, tagNames: data.tags, relPath: it.url });
          else applyTagsToFiles(db, { ...args, perFile: [{ url: it.url, tags: data.tags }] });
          results.push({ messageId: msg.id, url: it.url, tags: fileTags(db, msg.id, it.url) });
        }
        for (const msg of msgs.values()) {
          if (!msg || msg.channel_id !== channel.id) continue;
          io.to(`channel:${channel.code}`).emit('message-tags-updated', {
            channelCode: channel.code, messageId: msg.id, tags: messageTags(db, msg.id),
          });
        }
        return ack({ ok: true, updated: results.length, results });
      }
      for (const id of messageIds) {
        const msg = db.prepare('SELECT id, content, channel_id FROM messages WHERE id = ?').get(id);
        if (!msg || msg.channel_id !== channel.id) continue;
        if (!extractUploadPath(msg.content)) continue;
        const args = { messageId: msg.id, content: msg.content, tagNames: data.tags, userId: socket.user.id, canCreate: true, maxTags, maxLen, access };
        if (mode === 'replace') setMessageTags(db, args);
        else applyTagsToMessage(db, args);
        // Read the full current set (append's return is only the new names).
        const full = readFull.all(msg.id).map(r => r.name);
        results.push({ messageId: msg.id, tags: full });
        io.to(`channel:${channel.code}`).emit('message-tags-updated', {
          channelCode: channel.code, messageId: msg.id, tags: full,
        });
      }
    } catch (e) {
      console.error('bulk-tag-messages error:', e.message);
      return ack({ error: 'Failed to update tags' });
    }
    ack({ ok: true, updated: results.length, results });
  });

  // ── Burn-after-read mark + sweep (#5280) ────────────────────
  // The recipient (or sender, but typically recipient) emits `mark-burning`
  // the first time the message is revealed. Server stamps
  // `burning_started_at` once and fans out `message-burning` so every
  // viewer can run a synced countdown. Subsequent emits for the same
  // message are no-ops. The actual delete fires from the periodic sweep
  // below, which also handles the "server restarted mid-timer" case
  // (sweep on next get-messages catches expired burns regardless).
  socket.on('mark-burning', (data) => {
    if (!data || typeof data !== 'object') return;
    const messageId = parseInt(data.messageId);
    const code = typeof data.code === 'string' ? data.code.trim() : '';
    if (!Number.isFinite(messageId) || !code) return;
    const channel = db.prepare('SELECT id, is_dm FROM channels WHERE code = ?').get(code);
    if (!channel || !channel.is_dm) return;
    const member = db.prepare('SELECT 1 FROM channel_members WHERE channel_id = ? AND user_id = ?').get(channel.id, socket.user.id);
    if (!member) return;
    const msg = db.prepare('SELECT id, channel_id, burn_seconds, burning_started_at FROM messages WHERE id = ?').get(messageId);
    if (!msg || msg.channel_id !== channel.id) return;
    if (!msg.burn_seconds || msg.burn_seconds <= 0) return;
    if (msg.burning_started_at) return; // already burning, synced countdown is already live
    const startedAt = new Date().toISOString();
    db.prepare('UPDATE messages SET burning_started_at = ? WHERE id = ?').run(startedAt, messageId);
    io.to(`channel:${code}`).emit('message-burning', {
      channelCode: code,
      messageId,
      burnSeconds: msg.burn_seconds,
      burningStartedAt: startedAt
    });
  });

  // Periodic sweep: every 10 seconds, delete any burning message whose
  // timer is up. Emits `message-burned` so clients can replace the row
  // with a "[message burned]" placeholder. Uses datetime() arithmetic
  // so SQLite handles the timezone math.
  if (!global.__havenBurnSweep) {
    global.__havenBurnSweep = setInterval(() => {
      try {
        const expired = db.prepare(`
          SELECT m.id, m.channel_id, c.code AS channel_code
          FROM messages m
          JOIN channels c ON c.id = m.channel_id
          WHERE m.burn_seconds > 0
            AND m.burning_started_at IS NOT NULL
            AND datetime(m.burning_started_at, '+' || m.burn_seconds || ' seconds') <= datetime('now')
            AND ${protectedMessages.deletableSql('m')}
        `).all();
        for (const row of expired) {
          db.prepare('DELETE FROM messages WHERE id = ?').run(row.id);
          io.to(`channel:${row.channel_code}`).emit('message-burned', {
            channelCode: row.channel_code,
            messageId: row.id
          });
        }
      } catch (err) {
        console.error('[burn-sweep] error:', err.message);
      }
    }, 10000);
  }

  // ── Scheduled messages (#5638) ──────────────────────────
  // Held on the server, so they go out whether or not the sender is online.
  // Not for DMs: those are encrypted in the browser, and a message parked
  // here in plain text would defeat that.
  const SCHEDULE_MAX_DAYS = 30;
  const SCHEDULE_MAX_PENDING = 25;
  function parseSendAt(raw) {
    const ts = Date.parse(typeof raw === 'string' ? raw : '');
    if (!Number.isFinite(ts)) return null;
    if (ts < Date.now() + 15000 || ts > Date.now() + SCHEDULE_MAX_DAYS * 86400000) return null;
    return new Date(ts).toISOString();
  }
  function scheduledList(userId) {
    return db.prepare(`
      SELECT s.id, s.content, s.send_at, c.code AS channelCode, c.name AS channelName
      FROM scheduled_messages s JOIN channels c ON c.id = s.channel_id
      WHERE s.user_id = ? ORDER BY s.send_at ASC
    `).all(userId).map(r => ({ id: r.id, content: r.content, sendAt: r.send_at, channelCode: r.channelCode, channelName: r.channelName }));
  }
  function scheduleMaxChars() {
    return parseInt(db.prepare("SELECT value FROM server_settings WHERE key = 'max_message_chars'").get()?.value) || 2000;
  }
  // A scheduled message may carry files like a live one: the typed text is
  // held to the limit, with room for the upload lines, and the channel has
  // to take media. Why it cannot be queued, or null.
  function scheduleRefusal(content, channel, isAdmin) {
    const why = sizeRefusal(content, channel, { maxChars: scheduleMaxChars(), maxAttachments: maxAttachmentsSetting() });
    if (why) return why;
    const media = mediaGroup.hasMedia(content);
    if (channel.text_enabled === 0 && !(media && mediaGroup.isMediaOnly(content))) return 'Text messages are disabled in this channel';
    if (media && channel.media_enabled === 0 && !isAdmin) return 'Media uploads are disabled in this channel';
    return null;
  }

  socket.on('schedule-message', (data, callback) => {
    const cb = typeof callback === 'function' ? callback : () => {};
    if (!data || typeof data !== 'object') return cb({ error: 'Invalid request' });
    const code = typeof data.code === 'string' ? data.code.trim() : '';
    if (!/^[a-f0-9]{8}$/i.test(code)) return cb({ error: 'Invalid channel' });
    if (!isString(data.content, 1, sizeCeiling(scheduleMaxChars()))) return cb({ error: 'Nothing to send, or the message is too long' });
    const sendAt = parseSendAt(data.sendAt);
    if (!sendAt) return cb({ error: `Pick a time in the future, up to ${SCHEDULE_MAX_DAYS} days away` });
    const channel = db.prepare('SELECT id, is_dm, read_only, text_enabled, media_enabled FROM channels WHERE code = ?').get(code);
    if (!channel) return cb({ error: 'Channel not found' });
    if (channel.is_dm) return cb({ error: 'Scheduled sends are not available in direct messages' });
    const refusal = scheduleRefusal(data.content.trim(), channel, socket.user.isAdmin);
    if (refusal) return cb({ error: refusal });
    if (!hasChannelAccess(channel.id)) return cb({ error: 'Not a member of this channel' });
    if (channel.read_only === 1 && !socket.user.isAdmin && !userHasPermission(socket.user.id, 'read_only_override', channel.id)) return cb({ error: 'This channel is read-only' });
    const mute = activeMuteNotice(socket.user.id);
    if (mute) return cb({ error: mute });
    const wait = youngAccountWait(channel.id);
    if (wait) return cb({ error: wait.message, newAccountWait: wait.minutes });
    const content = pingSafe(sanitizeText(data.content.trim()), socket.user.id, channel.id);
    if (!content) return cb({ error: 'Nothing to send' });
    // The same checks a live send gets, at the moment it is queued.
    if (enforceAutomod(content, { surface: 'message', channelId: channel.id, markdown: true })) return cb({ error: 'That message was blocked' });
    const pending = db.prepare('SELECT COUNT(*) AS c FROM scheduled_messages WHERE user_id = ?').get(socket.user.id).c;
    if (pending >= SCHEDULE_MAX_PENDING) return cb({ error: `You already have ${SCHEDULE_MAX_PENDING} messages waiting to send` });
    try {
      const r = db.prepare('INSERT INTO scheduled_messages (user_id, channel_id, content, send_at) VALUES (?, ?, ?, ?)').run(socket.user.id, channel.id, content, sendAt);
      cb({ success: true, id: r.lastInsertRowid, sendAt, items: scheduledList(socket.user.id) });
    } catch (err) {
      console.error('schedule-message error:', err);
      cb({ error: 'Failed to schedule the message' });
    }
  });

  socket.on('get-scheduled-messages', (data, callback) => {
    const cb = typeof callback === 'function' ? callback : (typeof data === 'function' ? data : () => {});
    try { cb({ items: scheduledList(socket.user.id) }); } catch { cb({ items: [] }); }
  });

  socket.on('update-scheduled-message', (data, callback) => {
    const cb = typeof callback === 'function' ? callback : () => {};
    if (!data || typeof data !== 'object' || !isInt(data.id)) return cb({ error: 'Invalid request' });
    const row = db.prepare('SELECT id, channel_id FROM scheduled_messages WHERE id = ? AND user_id = ?').get(data.id, socket.user.id);
    if (!row) return cb({ error: 'That scheduled message is gone' });
    if (!isString(data.content, 1, sizeCeiling(scheduleMaxChars()))) return cb({ error: 'Nothing to send, or the message is too long' });
    const sendAt = parseSendAt(data.sendAt);
    if (!sendAt) return cb({ error: `Pick a time in the future, up to ${SCHEDULE_MAX_DAYS} days away` });
    const content = sanitizeText(data.content.trim());
    if (!content) return cb({ error: 'Nothing to send' });
    const chRow = db.prepare('SELECT id, is_dm, text_enabled, media_enabled FROM channels WHERE id = ?').get(row.channel_id);
    const refusal = chRow ? scheduleRefusal(content, chRow, socket.user.isAdmin) : 'Channel not found';
    if (refusal) return cb({ error: refusal });
    if (enforceAutomod(content, { surface: 'edit', channelId: row.channel_id, markdown: true })) return cb({ error: 'That message was blocked' });
    db.prepare('UPDATE scheduled_messages SET content = ?, send_at = ? WHERE id = ?').run(content, sendAt, row.id);
    cb({ success: true, items: scheduledList(socket.user.id) });
  });

  socket.on('cancel-scheduled-message', (data, callback) => {
    const cb = typeof callback === 'function' ? callback : () => {};
    if (!data || typeof data !== 'object' || !isInt(data.id)) return cb({ error: 'Invalid request' });
    db.prepare('DELETE FROM scheduled_messages WHERE id = ? AND user_id = ?').run(data.id, socket.user.id);
    cb({ success: true, items: scheduledList(socket.user.id) });
  });

  // How long until this person may post here again under slow mode, in ms.
  function scheduledSlowWait(userId, channelId) {
    const row = db.prepare('SELECT slow_mode_interval FROM channels WHERE id = ?').get(channelId);
    if (!row || !(row.slow_mode_interval > 0)) return 0;
    if (db.prepare('SELECT is_admin FROM users WHERE id = ?').get(userId)?.is_admin || getUserEffectiveLevel(userId, channelId) >= 25) return 0;
    return (slowModeTracker.get(`slow:${userId}:${channelId}`) || 0) + row.slow_mode_interval * 1000 - Date.now();
  }

  // Every 15 seconds, post whatever has come due. Membership is checked
  // again at send time, so leaving a channel drops what was queued for it.
  if (!global.__havenScheduleSweep) {
    global.__havenScheduleSweep = setInterval(() => {
      let due = [];
      try {
        due = db.prepare(`
          SELECT s.id, s.user_id, s.channel_id, s.content, c.code, c.name AS channel_name
          FROM scheduled_messages s JOIN channels c ON c.id = s.channel_id
          WHERE s.send_at <= ? ORDER BY s.send_at ASC LIMIT 20
        `).all(new Date().toISOString());
      } catch (err) { console.error('[schedule-sweep] query error:', err.message); return; }
      for (const row of due) {
        try {
          // Slow mode counts these like any other post: one too soon waits.
          const wait = scheduledSlowWait(row.user_id, row.channel_id);
          if (wait > 0) {
            db.prepare('UPDATE scheduled_messages SET send_at = ? WHERE id = ?').run(new Date(Date.now() + wait).toISOString(), row.id);
            continue;
          }
          db.prepare('DELETE FROM scheduled_messages WHERE id = ?').run(row.id);
          const author = db.prepare('SELECT id, username, display_name, avatar, avatar_shape, border, border_transform, animate_profile, is_admin FROM users WHERE id = ?').get(row.user_id);
          const member = db.prepare('SELECT 1 FROM channel_members WHERE channel_id = ? AND user_id = ?').get(row.channel_id, row.user_id);
          if (!author || !member) continue;
          // The rules at the moment it goes out, not when it was queued: a
          // ban or a mute since then, a channel gone read-only, text-off or
          // media-off, required roles lost, or mention_everyone taken away
          // all count.
          if (db.prepare('SELECT 1 FROM bans WHERE user_id = ?').get(author.id)) continue;
          if (activeMuteNotice(author.id)) continue;
          const chNow = db.prepare('SELECT id, read_only, text_enabled, media_enabled, role_gate FROM channels WHERE id = ?').get(row.channel_id);
          if (!chNow) continue;
          const media = mediaGroup.hasMedia(row.content);
          if (chNow.text_enabled === 0 && !(media && mediaGroup.isMediaOnly(row.content))) continue;
          if (media && chNow.media_enabled === 0 && !author.is_admin) continue;
          if (!author.is_admin && chNow.read_only === 1 && !userHasPermission(author.id, 'read_only_override', chNow.id)) continue;
          if (!author.is_admin && !ctx.roleGateAllows(author.id, chNow)) continue;
          // A scheduled "@silent" message goes out silent too.
          const sched = takeSilent(row.content);
          const sendContent = pingSafe(sched.content, author.id, chNow.id);
          slowModeTracker.set(`slow:${row.user_id}:${row.channel_id}`, Date.now());
          const result = db.prepare('INSERT INTO messages (channel_id, user_id, content, silent) VALUES (?, ?, ?, ?)').run(row.channel_id, row.user_id, sendContent, sched.silent ? 1 : 0);
          const message = {
            id: result.lastInsertRowid, content: sendContent, created_at: new Date().toISOString(),
            username: author.display_name || author.username, user_id: author.id,
            avatar: author.avatar || null, avatar_shape: author.avatar_shape || 'circle',
            border: author.border || null, borderTransform: parseBorderTransform(author.border_transform),
            animateProfile: author.animate_profile || 'trigger',
            reply_to: null, replyContext: null, reactions: [], edited_at: null, thread: null,
            silent: sched.silent ? true : undefined
          };
          io.to(`channel:${row.code}`).emit('new-message', { channelCode: row.code, message });
          sendPushNotifications(row.channel_id, row.code, row.channel_name, author.id, message.username, sendContent, { silent: sched.silent });
          fireWebhookCallbacks(row.channel_id, row.code, message);
          for (const [, s] of io.sockets.sockets) {
            if (s.user && s.user.id === author.id) s.emit('scheduled-message-sent', { id: row.id, channelCode: row.code, channelName: row.channel_name });
          }
        } catch (err) {
          console.error('[schedule-sweep] send error:', err.message);
        }
      }
    }, 15000);
  }

  // ── Typing indicator ────────────────────────────────────
  // The channel on screen, or a DM or group chat you are in: those are typed
  // in from the pop-out too, without being the channel on screen.
  const typingDmMember = db.prepare(`SELECT 1 FROM channels c
    JOIN channel_members m ON m.channel_id = c.id AND m.user_id = ?
    WHERE c.code = ? AND c.is_dm = 1`);
  socket.on('typing', (data) => {
    if (!data || typeof data !== 'object') return;
    if (!isString(data.code, 8, 8)) return;
    if (data.code !== socket.currentChannel && !typingDmMember.get(socket.user.id, data.code)) return;
    socket.to(`channel:${data.code}`).emit('user-typing', {
      channelCode: data.code,
      userId: socket.user.id,
      username: socket.user.displayName
    });
  });

  // ── Ping / latency measurement ──────────────────────────
  socket.on('ping-check', () => {
    socket.emit('pong-check');
  });

  // ── Edit message ────────────────────────────────────────
  function parseChannelTags(raw) {
    if (!raw) return [];
    try { const a = JSON.parse(raw); return Array.isArray(a) ? a.filter(t => t && typeof t.name === 'string') : []; } catch { return []; }
  }

  // Retitle or retag a forum topic. The author, or anyone who may manage
  // messages in the channel, may do it.
  socket.on('set-topic-meta', (data) => {
    if (!data || typeof data !== 'object' || !isInt(data.messageId)) return;
    const msg = db.prepare('SELECT m.id, m.user_id, m.channel_id, m.thread_id, m.is_archived, m.title, m.nsfw, m.nsfw_by, c.code, c.is_forum, c.is_dm, c.forum_tags FROM messages m JOIN channels c ON c.id = m.channel_id WHERE m.id = ?').get(data.messageId);
    if (!msg || !msg.is_forum || msg.thread_id) return socket.emit('error-msg', 'Not a forum topic');
    const mine = msg.user_id === socket.user.id;
    // There is no manage_messages permission, so this used to let nobody but
    // the author and admins in. delete_message is what moderators hold.
    const isMod = !!socket.user.isAdmin || !!userHasPermission(socket.user.id, 'delete_message', msg.channel_id);
    if (!mine && !isMod) {
      return socket.emit('error-msg', 'You don\'t have permission to edit this topic');
    }
    if (!socket.user.isAdmin && !hasChannelAccess(msg.channel_id)) return socket.emit('error-msg', 'Not a forum topic');
    // The author changing their own topic is held to what edit-message asks.
    if (!isMod) {
      const refusal = topicAuthorRefusal({
        mute: activeMuteNotice(socket.user.id),
        mayEdit: userHasPermission(socket.user.id, 'edit_own_messages', msg.channel_id),
        archived: msg.is_archived,
      });
      if (refusal) return socket.emit('error-msg', refusal);
    }
    // A title is shown like message text, so it gets the same cleaning and
    // the same automod check.
    const title = typeof data.title === 'string' ? sanitizeText(data.title.trim().replace(/\s+/g, ' ').slice(0, 120)) : null;
    if (title && enforceAutomod(title, { surface: 'edit', channelId: msg.channel_id })) return;
    const allowed = new Set(parseChannelTags(msg.forum_tags).map(t => t.name));
    const tags = Array.isArray(data.tags) ? [...new Set(data.tags.filter(t => typeof t === 'string').map(t => t.trim()).filter(t => allowed.has(t)))].slice(0, 5) : [];
    // Closed is only changed when the editor sent it, so an older client that
    // edits the title leaves it alone (#5624).
    const closed = typeof data.closed === 'boolean' ? (data.closed ? 1 : 0) : null;
    // Same rule for the NSFW flag (#5633).
    // The editor always sends the flag, so only a change to it is a change.
    const nsfw = typeof data.nsfw === 'boolean' && data.nsfw !== !!msg.nsfw ? (data.nsfw ? 1 : 0) : null;
    if (nsfw !== null && !nsfwAllowed({ msg, user: socket.user, isMod, nsfw: data.nsfw })) {
      return socket.emit('error-msg', 'You can\'t change the NSFW mark on this message');
    }
    try {
      db.prepare('UPDATE messages SET title = ?, tags = ? WHERE id = ?').run(title || null, tags.length ? JSON.stringify(tags) : null, msg.id);
      if (closed !== null) db.prepare('UPDATE messages SET closed = ? WHERE id = ?').run(closed, msg.id);
      if (nsfw !== null) db.prepare('UPDATE messages SET nsfw = ?, nsfw_by = ? WHERE id = ?').run(nsfw, nsfw ? socket.user.id : null, msg.id);
      const row = db.prepare('SELECT closed, nsfw FROM messages WHERE id = ?').get(msg.id) || {};
      const closedNow = closed !== null ? closed : (row.closed || 0);
      const nsfwNow = nsfw !== null ? nsfw : (row.nsfw || 0);
      io.to(`channel:${msg.code}`).emit('topic-updated', { channelCode: msg.code, messageId: msg.id, title: title || null, tags, closed: !!closedNow, nsfw: !!nsfwNow });
      if (!mine) auditMessage('topic_edit', msg.id, msg.channel_id, { title: title || null, tags, closed: !!closedNow });
    } catch (err) {
      console.error('set-topic-meta error:', err);
      socket.emit('error-msg', 'Failed to update the topic');
    }
  });

  // "You are muted for N more minutes", or null when the user has no active
  // mute. Sends, edits and reactions in the server's channels all go through
  // it; DMs are exempt (#5640).
  function activeMuteNotice(userId) {
    return muteNotice(getActiveMute(db, userId));
  }

  socket.on('edit-message', (data) => {
    if (!data || typeof data !== 'object') return;
    const _editMaxRow = db.prepare("SELECT value FROM server_settings WHERE key = 'max_message_chars'").get();
    const _editMax = parseInt(_editMaxRow?.value) || 2000;
    if (!isInt(data.messageId) || !isString(data.content, 1, sizeCeiling(_editMax, !!socket.user.botAccount))) return;

    // Accept an explicit channelCode from the client (e.g. DM PiP, where
    // socket.currentChannel is a different server channel). Fall back to
    // socket.currentChannel for backwards compatibility.
    const code = editChannelCode(data.channelCode, socket.currentChannel);
    if (!code) return;

    const channel = db.prepare('SELECT id, is_dm, is_group, is_forum, text_enabled, media_enabled FROM channels WHERE code = ?').get(code);
    if (!channel) return;
    // Editing takes still being there: someone removed from a channel or a
    // group could otherwise keep rewriting what they had posted in it.
    if (!(socket.user.isAdmin && !channel.is_dm) && !hasChannelAccess(channel.id)) return;

    // A bot's ephemeral message is kept in memory, not stored (src/botComponents.js).
    const kept = data.messageId < 0 ? botComponents.getEphemeral(data.messageId) : null;
    const editEncryptWhy = encryptionRefusal(channel, data.content, { ephemeral: !!kept });
    if (editEncryptWhy) return socket.emit('error-msg', editEncryptWhy);
    if (channel.is_group && !kept && !isGroupEnvelope(data.content)) return socket.emit('error-msg', 'Group messages must be end-to-end encrypted. Update Haven to send here.');
    const msg = kept
      ? kept.channelId === channel.id && { id: data.messageId, user_id: kept.userId, thread_id: null }
      : db.prepare(
        'SELECT id, user_id, is_archived, thread_id, type FROM messages WHERE id = ? AND channel_id = ?'
      ).get(data.messageId, channel.id);
    if (!msg) return;
    // Welcome lines and group notices are the server's words about someone,
    // not that person's message.
    if (msg.type && msg.type !== 'user') return socket.emit('error-msg', 'This message cannot be edited');
    // The same size rules as sending: the typed text, with room for the
    // upload lines of pictures sent together (#5799).
    const editSizeWhy = sizeRefusal(data.content, channel, { maxChars: _editMax, maxAttachments: maxAttachmentsSetting(), forumTopic: !!channel.is_forum && !msg.thread_id, bot: !!socket.user.botAccount });
    if (editSizeWhy) return socket.emit('error-msg', editSizeWhy);

    if (msg.user_id !== socket.user.id) {
      return socket.emit('error-msg', 'You can only edit your own messages');
    }
    // A protected message is kept as it was, as a record; editing it would
    // undo that as surely as deleting it.
    if (msg.is_archived) return socket.emit('error-msg', 'This message is protected. Unprotect it first.');
    if (!socket.user.isAdmin && !userHasPermission(socket.user.id, 'edit_own_messages', channel.id)) {
      return socket.emit('error-msg', 'You don\'t have permission to edit messages');
    }
    const editMute = channel.is_dm ? null : activeMuteNotice(socket.user.id);
    if (editMute) return socket.emit('error-msg', editMute);

    const newContent = channel.is_dm ? sanitizeText(data.content.trim()) : pingSafe(sanitizeText(data.content.trim()), socket.user.id, channel.id);
    if (!newContent) return;
    // The channel's text and media switches hold for edits as for sends.
    if (channel.text_enabled === 0 && !channel.is_dm && !mediaGroup.isMediaOnly(newContent)) return socket.emit('error-msg', 'Text messages are disabled in this channel');
    if (channel.media_enabled === 0 && !channel.is_dm && !socket.user.isAdmin && mediaGroup.hasMedia(newContent)) return socket.emit('error-msg', 'Media uploads are disabled in this channel');

    // Edits get the same link policy as sends. Without this the filter is
    // trivially bypassed: post something harmless, then edit the payload in.
    if (enforceAutomod(newContent, { surface: 'edit', channelId: channel.id, markdown: true })) return;

    if (editNeedsOriginalImage(newContent)) {
      const origMsg = db.prepare('SELECT original_name FROM messages WHERE id = ?').get(data.messageId);
      if (!origMsg || !origMsg.original_name) {
        return socket.emit('error-msg', 'Cannot change a text message into an image');
      }
    }
    if (kept) return botComponents.changeEphemeral(io, kept, { content: newContent });

    const logged = messageLog?.captureEdit(channel.id, data.messageId);
    try {
      updateMessageContent(db, data.messageId, newContent);
    } catch (err) {
      console.error('Edit message error:', err);
      return socket.emit('error-msg', 'Failed to edit message');
    }
    messageLog?.edited(logged, newContent);

    io.to(`channel:${code}`).emit('message-edited', {
      channelCode: code,
      messageId: data.messageId,
      userId: socket.user.id,
      // In a DM the app takes a bot's embeds and components from the text.
      bot: socket.user.botAccount || undefined,
      content: newContent,
      editedAt: new Date().toISOString()
    });
  });

  // ── Delete message ──────────────────────────────────────
  socket.on('delete-message', async (data) => {
    if (!data || typeof data !== 'object') return;
    if (!isInt(data.messageId)) return;

    // Allow the PiP DM overlay (and similar cases where the socket is joined to
    // a different channel) to pass the target channel explicitly so the lookup
    // isn't blocked by socket.currentChannel pointing at a server channel.
    const code = editChannelCode(data.channelCode, socket.currentChannel);
    if (!code) return;

    const channel = messageChannel(db, code);
    if (!channel) return;
    // Deleting starts with being there. A DM belongs to its two people, so
    // only they can delete in it, whatever server-wide delete permission
    // someone else holds; anywhere else, a non-admin must be in the channel.
    const _inChannel = !!messageChannelMember(db, channel.id, socket.user.id);
    if (channel.is_dm ? !_inChannel : (!_inChannel && !socket.user.isAdmin)) return;
    // A role-gated channel is out of reach for people its gate keeps out.
    if (!channel.is_dm && !socket.user.isAdmin && !hasChannelAccess(channel.id)) return;

    const msg = messageForAction(db, channel.id, data.messageId);
    // Already gone (a scrub or another delete got there first, and this
    // screen was never told): take it off this screen instead of doing nothing.
    if (!msg) return socket.emit('message-deleted', { channelCode: code, messageId: data.messageId });
    // Protected means kept, whoever asks, the admin included.
    const kept = protectedMessages.refusal(db, msg.id);
    if (kept) return socket.emit('error-msg', kept);

    if (msg.user_id === socket.user.id) {
      if (!socket.user.isAdmin) {
        try {
          // (#5433) Channel-scoped override rows only apply in their channel.
          const deny = ownDeleteOverride(db, socket.user.id, getChannelRoleChain(channel.id));
          if (deny && deny.allowed === 0) {
            return socket.emit('error-msg', 'You don\'t have permission to delete messages');
          }
        } catch (err) {
          // Could not rule out a deny override, so fail closed.
          console.error('delete-message: delete_own_messages check failed:', err.message);
          return socket.emit('error-msg', 'Failed to delete message');
        }
      }
    } else {
      // In a DM each person deletes only their own messages.
      if (channel.is_dm) return socket.emit('error-msg', 'You can only delete your own messages');
      const canDeleteAny = socket.user.isAdmin || userHasPermission(socket.user.id, 'delete_message', channel.id);
      let canDeleteLower = false;
      if (!canDeleteAny && userHasPermission(socket.user.id, 'delete_lower_messages', channel.id)) {
        const myLevel = getUserEffectiveLevel(socket.user.id, channel.id);
        const targetLevel = getUserEffectiveLevel(msg.user_id, channel.id);
        canDeleteLower = myLevel > targetLevel;
      }
      if (!canDeleteAny && !canDeleteLower) {
        return socket.emit('error-msg', 'You can only delete your own messages');
      }
    }

    const replies = repliesUnder([msg.id]);
    // Looked up before the row goes, for the audit entry.
    const othersMessage = msg.user_id !== socket.user.id && !channel.is_dm;
    const authorName = othersMessage
      ? messageAuthor(db, msg.user_id)?.name || null
      : null;
    const logged = messageLog?.capture(channel.id, [msg.id]);
    try {
      deletePin(db, data.messageId);
      db.prepare('DELETE FROM reactions WHERE message_id = ?').run(data.messageId);
      deleteMessage(db, data.messageId);
    } catch (err) {
      console.error('Delete message error:', err);
      return socket.emit('error-msg', 'Failed to delete message');
    }
    messageLog?.deleted(logged, actingPerson(), 'moderator');
    if (othersMessage && typeof logAudit === 'function') {
      const chName = channel.name || null;
      logAudit({ actor: socket.user, action: 'message_delete',
        target_type: 'message', target_id: msg.id, target_name: authorName, details: { channel: chName } });
    }
    await releaseReplyUploads(replies);
    // Deleted before its timer ran out: the self-destruct timer may have been
    // waiting for this one, so let it move on to the next, or sleep.
    if (msg.destruct_at) selfDestruct.forget(msg.destruct_at);

    const toRelease = [];
    const uploadRe = UPLOAD_PATH_RE;
    uploadRe.lastIndex = 0;
    let m;
    while ((m = uploadRe.exec(msg.content || '')) !== null) toRelease.push(m[1]);

    // For E2E DMs, the message content is encrypted ciphertext, so the
    // upload regex above can't find attachments. The client (which has the
    // decrypted content) passes the URLs in `data.attachments`. (#5299)
    // Either way, only the author's own attachments go (releasableUploads).
    if (channel.is_dm && Array.isArray(data.attachments)) {
      for (const url of data.attachments.slice(0, 50)) {
        if (typeof url !== 'string') continue;
        const match = url.match(UPLOAD_PATH_EXACT_RE);
        if (!match || !isSafeUploadRelPath(match[1])) continue;
        toRelease.push(match[1]);
      }
    }
    for (const rel of releasableUploads(db, toRelease, [msg.user_id])) await storage.softDelete(rel);

    io.to(`channel:${code}`).emit('message-deleted', {
      channelCode: code,
      messageId: data.messageId
    });
  });

  // ── Move messages ───────────────────────────────────────
  socket.on('move-messages', (data, callback) => {
    if (!data || typeof data !== 'object') return;
    const cb = typeof callback === 'function' ? callback : () => {};

    const messageIds = Array.isArray(data.messageIds) ? data.messageIds.filter(id => isInt(id)) : [];
    if (messageIds.length === 0 || messageIds.length > 200) return cb({ error: 'Select between 1 and 200 messages' });

    const fromCode = typeof data.fromChannel === 'string' ? data.fromChannel.trim() : '';
    const toCode   = typeof data.toChannel   === 'string' ? data.toChannel.trim()   : '';
    if (!fromCode || !toCode || fromCode === toCode) return cb({ error: 'Invalid channels' });
    if (!/^[a-f0-9]{8}$/i.test(fromCode) || !/^[a-f0-9]{8}$/i.test(toCode)) return cb({ error: 'Invalid channel codes' });

    const fromCh = db.prepare('SELECT id, name, is_dm, is_forum FROM channels WHERE code = ?').get(fromCode);
    const toCh   = db.prepare('SELECT id, name, is_dm, is_forum, read_only, text_enabled, media_enabled FROM channels WHERE code = ?').get(toCode);
    if (!fromCh || !toCh) return cb({ error: 'Channel not found' });
    if (fromCh.is_dm || toCh.is_dm) return cb({ error: 'Cannot move messages to or from DMs' });

    if (!socket.user.isAdmin && !userHasPermission(socket.user.id, 'move_messages', fromCh.id)) {
      return cb({ error: 'You need the Move Messages permission to move messages' });
    }
    // Moving is reading one channel and posting into another, so the mover
    // needs to be able to do both: access to each end, and the right to post
    // at the destination. Each message's text and files are checked against
    // the destination in moveMessages.js.
    if (!socket.user.isAdmin) {
      if (!hasChannelAccess(fromCh.id) || !hasChannelAccess(toCh.id)) return cb({ error: 'Channel not found' });
      if (toCh.read_only === 1 && !userHasPermission(socket.user.id, 'read_only_override', toCh.id)) {
        return cb({ error: 'That channel is read-only' });
      }
      const muted = activeMuteNotice(socket.user.id);
      if (muted) return cb({ error: muted });
    }

    // A thread comes along with its message; the rules are in moveMessages.js.
    let result;
    try {
      result = moveToChannel(db, { from: fromCh, to: toCh, messageIds, isAdmin: socket.user.isAdmin });
    } catch (err) {
      console.error('Move messages error:', err);
      return cb({ error: 'Failed to move messages' });
    }
    if (result.error) return cb({ error: result.error });
    forumUnread.forget(fromCh.id);
    forumUnread.forget(toCh.id);

    // messageIds are the top-level messages: the source drops them from its
    // feed and the destination reloads, which shows their threads' chips.
    // No new-thread-message goes out for the replies, so no sounds or markers.
    io.to(`channel:${fromCode}`).emit('messages-moved', {
      channelCode: fromCode,
      messageIds: result.moved,
      toChannel: toCode
    });
    io.to(`channel:${toCode}`).emit('messages-received', {
      channelCode: toCode,
      fromChannel: fromCode,
      messageIds: result.moved,
      brought: result.brought
    });

    if (typeof logAudit === 'function') {
      logAudit({
        actor: socket.user, action: 'messages_move',
        target_type: 'channel', target_id: toCh.id, target_name: toCh.name,
        details: { fromChannel: fromCh.name, messages: result.moved.length, broughtReplies: result.brought.length, messageIds: result.moved },
      });
    }
    cb({ success: true, moved: result.moved.length, brought: result.brought.length, kept: result.kept.length });
  });

  // ── Pin / Unpin message ─────────────────────────────────
  socket.on('pin-message', (data) => {
    if (!data || typeof data !== 'object') return;
    if (!isInt(data.messageId)) return;

    const code = socket.currentChannel;
    const channel = code ? messageChannel(db, code) : null;
    if (!socket.user.isAdmin && !userHasPermission(socket.user.id, 'pin_message', channel ? channel.id : null)) {
      return socket.emit('error-msg', 'You don\'t have permission to pin messages');
    }

    if (!channel) return;
    // currentChannel is where the person last was, not proof they still
    // reach it: a gate, a role or going private can have taken it away.
    if (!canTouchChannel(channel.id)) return;

    const msg = messageForAction(db, channel.id, data.messageId);
    if (!msg) return socket.emit('error-msg', 'Message not found');

    const existing = findPin(db, data.messageId);
    if (existing) return socket.emit('error-msg', 'Message is already pinned');

    const pinCount = countPins(db, channel.id);
    if (pinCount.cnt >= 50) {
      return socket.emit('error-msg', 'Channel has reached the 50-pin limit');
    }

    try {
      insertPin(db, data.messageId, channel.id, socket.user.id);
      auditMessage('message_pin', data.messageId, channel.id);
      // Pinning keeps a self-destructing message, as it keeps one from
      // auto-cleanup: the timer is dropped.
      if (msg.destruct_at) {
        clearDestructAt(db, msg.id);
        selfDestruct.forget(msg.destruct_at);
      }
    } catch (err) {
      console.error('Pin message error:', err);
      return socket.emit('error-msg', 'Failed to pin message');
    }

    io.to(`channel:${code}`).emit('message-pinned', {
      channelCode: code,
      messageId: data.messageId,
      pinnedBy: socket.user.displayName
    });
  });

  socket.on('unpin-message', (data) => {
    if (!data || typeof data !== 'object') return;
    if (!isInt(data.messageId)) return;

    const code = socket.currentChannel;
    const channel = code ? messageChannel(db, code) : null;
    if (!socket.user.isAdmin && !userHasPermission(socket.user.id, 'pin_message', channel ? channel.id : null)) {
      return socket.emit('error-msg', 'You don\'t have permission to unpin messages');
    }

    if (!channel) return;
    // currentChannel is where the person last was, not proof they still
    // reach it: a gate, a role or going private can have taken it away.
    if (!canTouchChannel(channel.id)) return;

    const pin = findPin(db, data.messageId);
    if (!pin || pin.channel_id !== channel.id) return socket.emit('error-msg', 'Message is not pinned');

    try {
      deletePin(db, data.messageId);
      auditMessage('message_unpin', data.messageId, channel.id);
    } catch (err) {
      console.error('Unpin message error:', err);
      return socket.emit('error-msg', 'Failed to unpin message');
    }

    io.to(`channel:${code}`).emit('message-unpinned', {
      channelCode: code,
      messageId: data.messageId
    });
  });

  // ── Archive / Unarchive message ─────────────────────────
  socket.on('archive-message', (data) => {
    if (!data || typeof data !== 'object') return;
    if (!isInt(data.messageId)) return;

    const code = socket.currentChannel;
    const channel = code ? messageChannel(db, code) : null;
    if (!socket.user.isAdmin && !userHasPermission(socket.user.id, 'archive_messages', channel ? channel.id : null)) {
      return socket.emit('error-msg', 'You don\'t have permission to archive messages');
    }

    if (!channel) return;
    // currentChannel is where the person last was, not proof they still
    // reach it: a gate, a role or going private can have taken it away.
    if (!canTouchChannel(channel.id)) return;

    const msg = messageForAction(db, channel.id, data.messageId);
    if (!msg) return socket.emit('error-msg', 'Message not found');
    if (msg.is_archived) return socket.emit('error-msg', 'Message is already archived');

    try {
      // A protected message is kept: its self-destruct and burn-after-read
      // timers stop, the same as auto-cleanup and self-purge leave it alone.
      setProtection(db, data.messageId, true);
      auditMessage('message_protect', data.messageId, channel.id);
      if (msg.destruct_at) selfDestruct.forget(msg.destruct_at);
    } catch (err) {
      console.error('Archive message error:', err);
      return socket.emit('error-msg', 'Failed to archive message');
    }

    io.to(`channel:${code}`).emit('message-archived', {
      channelCode: code,
      messageId: data.messageId,
      archivedBy: socket.user.displayName
    });
  });

  socket.on('unarchive-message', (data) => {
    if (!data || typeof data !== 'object') return;
    if (!isInt(data.messageId)) return;

    const code = socket.currentChannel;
    const channel = code ? messageChannel(db, code) : null;
    if (!socket.user.isAdmin && !userHasPermission(socket.user.id, 'archive_messages', channel ? channel.id : null)) {
      return socket.emit('error-msg', 'You don\'t have permission to unarchive messages');
    }

    if (!channel) return;
    // currentChannel is where the person last was, not proof they still
    // reach it: a gate, a role or going private can have taken it away.
    if (!canTouchChannel(channel.id)) return;

    const msg = messageForAction(db, channel.id, data.messageId);
    if (!msg) return socket.emit('error-msg', 'Message not found');
    if (!msg.is_archived) return socket.emit('error-msg', 'Message is not archived');

    try {
      setProtection(db, data.messageId, false);
      auditMessage('message_unprotect', data.messageId, channel.id);
    } catch (err) {
      console.error('Unarchive message error:', err);
      return socket.emit('error-msg', 'Failed to unarchive message');
    }

    io.to(`channel:${code}`).emit('message-unarchived', {
      channelCode: code,
      messageId: data.messageId
    });
  });

  // ── Get pinned messages ─────────────────────────────────
  socket.on('get-pinned-messages', (data) => {
    if (!data || typeof data !== 'object') return;
    const code = typeof data.code === 'string' ? data.code.trim() : '';
    if (!code || !/^[a-f0-9]{8}$/i.test(code)) return;

    const channel = messageChannel(db, code);
    if (!channel) return;

    const member = hasChannelAccess(channel.id);
    if (!member) return;

    const pins = listPins(db, channel.id, groupHistoryFloor(db, channel, socket.user.id));
    socket.emit('pinned-messages', { channelCode: code, pins: formatPins(pins) });
  });

  // ── Reactions ───────────────────────────────────────────
  socket.on('add-reaction', (data) => {
    try {
      if (!data || typeof data !== 'object') return;
      if (!isInt(data.messageId) || !isString(data.emoji, 1, 70)) return;
      const reactMute = activeMuteNotice(socket.user.id);
      if (reactMute) return socket.emit('error-msg', reactMute);

      // A Unicode emoji, or :name: for one of Haven's own or the server's custom ones.
      if (!isUsableEmoji(db, data.emoji)) return;

      // Look up the channel from the message itself, not socket.currentChannel.
      // Reactions can be triggered from the DM PiP while the user's main pane
      // (and therefore socket.currentChannel) is a completely different
      // channel. Using socket.currentChannel made the reaction silently
      // fail because the message wouldn't be found in that channel. (#bug-#4)
      const msg = db.prepare(
        'SELECT m.id, c.code, c.id as channel_id, c.is_dm, c.reactions_enabled FROM messages m JOIN channels c ON m.channel_id = c.id WHERE m.id = ?'
      ).get(data.messageId);
      if (!msg) return;
      const code = msg.code;
      if (!msg.is_dm) {
        const reactMute = activeMuteNotice(socket.user.id);
        if (reactMute) return socket.emit('error-msg', reactMute);
      }

      // Verify membership of the channel the message lives in. Being the
      // admin is no key to other people's DMs.
      const member = hasChannelAccess(msg.channel_id);
      if (!member && (!socket.user.isAdmin || msg.is_dm)) return;
      if (msg.reactions_enabled === 0) {
        return socket.emit('error-msg', 'Reactions are disabled in this channel');
      }

      addReaction(db, data.messageId, socket.user.id, data.emoji);
      ctx.applySelfRoleReaction?.(socket, data.messageId, data.emoji, true);
      // On a message Ferry carried, the Discord copy gets the bot's reaction.
      ctx.ferryReactionChanged?.({ messageId: data.messageId, channelId: msg.channel_id, emoji: data.emoji, added: true });

      const reactions = ferryReactions.listFor(db, data.messageId);

      io.to(`channel:${code}`).emit('reactions-updated', {
        channelCode: code,
        messageId: data.messageId,
        reactions
      });
      ctx.emitRolePickers?.(code, data.messageId);

      // Webhook event: reaction-added (3.13.0)
      try {
        fireWebhookEvent?.(msg.channel_id, code, 'reaction-added', {
          messageId: data.messageId,
          emoji: data.emoji,
          author: { id: socket.user.id, username: socket.user.displayName }
        });
      } catch { /* fireWebhookEvent catches and logs its own errors; this only guards the call */ }
    } catch (err) {
      console.error('add-reaction error:', err.message);
    }
  });

  socket.on('remove-reaction', (data) => {
    try {
      if (!data || typeof data !== 'object') return;
      if (!isInt(data.messageId) || !isString(data.emoji, 1, 70)) return;

      // Look up the channel from the message (see add-reaction comment).
      const msgRow = db.prepare(
        'SELECT m.id, c.code, c.id as channel_id, c.is_dm, c.reactions_enabled FROM messages m JOIN channels c ON m.channel_id = c.id WHERE m.id = ?'
      ).get(data.messageId);
      if (!msgRow) return;
      const code = msgRow.code;

      const member = hasChannelAccess(msgRow.channel_id);
      if (!member && (!socket.user.isAdmin || msgRow.is_dm)) return;
      if (msgRow.reactions_enabled === 0) {
        return socket.emit('error-msg', 'Reactions are disabled in this channel');
      }

      removeReaction(db, data.messageId, socket.user.id, data.emoji);
      ctx.applySelfRoleReaction?.(socket, data.messageId, data.emoji, false);
      ctx.ferryReactionChanged?.({ messageId: data.messageId, channelId: msgRow.channel_id, emoji: data.emoji, added: false });

      const reactions = ferryReactions.listFor(db, data.messageId);

      io.to(`channel:${code}`).emit('reactions-updated', {
        channelCode: code,
        messageId: data.messageId,
        reactions
      });
      ctx.emitRolePickers?.(code, data.messageId);
    } catch (err) {
      console.error('remove-reaction error:', err.message);
    }
  });

  // ── Polls ───────────────────────────────────────────────
  socket.on('create-poll', (data) => {
    try {
      if (!data || typeof data !== 'object') return;
      const question = typeof data.question === 'string' ? sanitizeText(data.question.trim()) : '';
      if (!question || question.length > 300) return;
      const maxPollOpts = parseInt(db.prepare('SELECT value FROM server_settings WHERE key = ?').get('max_poll_options')?.value) || 10;
      const options = Array.isArray(data.options) ? data.options : [];
      if (options.length < 2 || options.length > maxPollOpts) return;
      const cleanOptions = options.map(o => typeof o === 'string' ? sanitizeText(o.trim()) : '').filter(Boolean);
      if (cleanOptions.length < 2 || cleanOptions.length > maxPollOpts) return;
      if (cleanOptions.some(o => o.length > 100)) return;
      const multiVote = !!data.multiVote;
      const anonymous = !!data.anonymous;
      // One optional picture per option, as an upload path on this server;
      // anything else is dropped rather than rendered (#5648).
      const rawImages = Array.isArray(data.images) ? data.images : [];
      const images = options.map((_, i) => {
        const u = typeof rawImages[i] === 'string' ? rawImages[i].trim() : '';
        return UPLOAD_PATH_EXACT_RE.test(u) ? u : null;
      }).filter((_, i) => options[i] && typeof options[i] === 'string' && options[i].trim());
      const hasImages = images.some(Boolean);
      // A picture poll can be laid out in columns (#5648).
      const columns = hasImages ? Math.min(5, Math.max(0, parseInt(data.columns, 10) || 0)) : 0;

      if (floodCheck('message')) {
        return socket.emit('error-msg', 'Slow down, you\'re sending messages too fast');
      }

      const activeMute = db.prepare(
        'SELECT id, expires_at FROM mutes WHERE user_id = ? AND expires_at > datetime(\'now\') ORDER BY expires_at DESC LIMIT 1'
      ).get(socket.user.id);
      if (activeMute) {
        const remaining = Math.ceil((new Date(activeMute.expires_at + 'Z') - Date.now()) / 60000);
        return socket.emit('error-msg', `You are in a timeout for ${remaining} more minute${remaining !== 1 ? 's' : ''}`);
      }

      const code = socket.currentChannel;
      if (!code) return;
      const channel = db.prepare('SELECT id, name, text_enabled, media_enabled, read_only, is_dm FROM channels WHERE code = ?').get(code);
      if (!channel) return;
      // A poll's question and answers are stored and sent as plain text, so
      // a DM, which is encrypted end to end, cannot have one.
      if (channel.is_dm) return socket.emit('error-msg', 'Polls are not available in direct messages');
      if (channel.text_enabled === 0) return socket.emit('error-msg', 'Polls are not allowed when text is disabled');
      if (hasImages && channel.media_enabled === 0 && !socket.user.isAdmin) return socket.emit('error-msg', 'Media uploads are disabled in this channel');
      const member = hasChannelAccess(channel.id);
      if (!member) return socket.emit('error-msg', 'Not a member of this channel');
      if (channel.read_only === 1 && !socket.user.isAdmin && !userHasPermission(socket.user.id, 'read_only_override', channel.id)) {
        return socket.emit('error-msg', 'This channel is read-only');
      }
      if (refuseYoungAccount(channel.id)) return;
      if (enforceAutomod([question, ...cleanOptions].join('\n'), { surface: 'message', channelId: channel.id })) return;
      const pollSlow = slowModeRefusal(channel.id);
      if (pollSlow) return socket.emit('error-msg', pollSlow);
      for (let i = 0; i < cleanOptions.length; i++) cleanOptions[i] = pingSafe(cleanOptions[i], socket.user.id, channel.id);

      const safeQuestion = pingSafe(question, socket.user.id, channel.id);

      const pollData = JSON.stringify({ question: safeQuestion, options: cleanOptions, multiVote, anonymous, ...(hasImages && { images }), ...(columns > 1 && { columns }) });
      const content = `📊 Poll: ${safeQuestion}`;
      const result = db.prepare(
        'INSERT INTO messages (channel_id, user_id, content, poll_data) VALUES (?, ?, ?, ?)'
      ).run(channel.id, socket.user.id, content, pollData);

      const message = {
        id: result.lastInsertRowid,
        content,
        created_at: new Date().toISOString(),
        username: socket.user.displayName,
        user_id: socket.user.id,
        bot: socket.user.botAccount || undefined,
        avatar: socket.user.avatar || null,
        avatar_shape: socket.user.avatar_shape || 'circle',
        border: socket.user.border || null,
        borderTransform: socket.user.borderTransform || null,
        animateProfile: socket.user.animate_profile || 'trigger',
        reply_to: null,
        replyContext: null,
        reactions: [],
        edited_at: null,
        thread: null,
        poll: { question: safeQuestion, options: cleanOptions, multiVote, anonymous, ...(hasImages && { images }), ...(columns > 1 && { columns }), votes: {}, totalVotes: 0 }
      };
      cleanOptions.forEach((_, i) => { message.poll.votes[i] = []; });

      io.to(`channel:${code}`).emit('new-message', { channelCode: code, message });
      sendPushNotifications(channel.id, code, channel.name, socket.user.id, socket.user.displayName, content);
      fireWebhookCallbacks(channel.id, code, message);

      try {
        db.prepare(`
          INSERT INTO read_positions (user_id, channel_id, last_read_message_id)
          VALUES (?, ?, ?)
          ON CONFLICT(user_id, channel_id) DO UPDATE SET last_read_message_id = MAX(last_read_message_id, excluded.last_read_message_id)
        `).run(socket.user.id, channel.id, result.lastInsertRowid);
      } catch (e) { /* only the sender's own unread marker; it catches up on their next read */ }
    } catch (err) {
      console.error('create-poll error:', err.message);
      socket.emit('error-msg', 'Failed to create poll');
    }
  });

  socket.on('vote-poll', (data) => {
    try {
      if (!data || typeof data !== 'object') return;
      if (!isInt(data.messageId)) return;
      const optionIndex = typeof data.optionIndex === 'number' ? data.optionIndex : -1;
      if (optionIndex < 0 || optionIndex > 9 || !Number.isInteger(optionIndex)) return;

      const code = socket.currentChannel;
      if (!code) return;
      const channel = db.prepare('SELECT id FROM channels WHERE code = ?').get(code);
      if (!channel || !hasChannelAccess(channel.id)) return;

      const msg = db.prepare('SELECT id, poll_data FROM messages WHERE id = ? AND channel_id = ?').get(data.messageId, channel.id);
      if (!msg || !msg.poll_data) return;

      let poll;
      try { poll = JSON.parse(msg.poll_data); } catch (e) { return; }
      if (optionIndex >= poll.options.length) return;

      if (!poll.multiVote) {
        db.prepare('DELETE FROM poll_votes WHERE message_id = ? AND user_id = ?').run(data.messageId, socket.user.id);
      }

      db.prepare(
        'INSERT OR IGNORE INTO poll_votes (message_id, user_id, option_index) VALUES (?, ?, ?)'
      ).run(data.messageId, socket.user.id, optionIndex);

      const votes = db.prepare(`
        SELECT pv.option_index, pv.user_id, COALESCE(u.display_name, u.username) as username
        FROM poll_votes pv JOIN users u ON pv.user_id = u.id
        WHERE pv.message_id = ? ORDER BY pv.id
      `).all(data.messageId);

      emitPollUpdate(code, data.messageId, poll, votes);
    } catch (err) {
      console.error('vote-poll error:', err.message);
    }
  });

  socket.on('unvote-poll', (data) => {
    try {
      if (!data || typeof data !== 'object') return;
      if (!isInt(data.messageId)) return;
      const optionIndex = typeof data.optionIndex === 'number' ? data.optionIndex : -1;
      if (optionIndex < 0 || optionIndex > 9 || !Number.isInteger(optionIndex)) return;

      const code = socket.currentChannel;
      if (!code) return;
      const channel = db.prepare('SELECT id FROM channels WHERE code = ?').get(code);
      if (!channel || !hasChannelAccess(channel.id)) return;
      const msg = db.prepare('SELECT id, poll_data FROM messages WHERE id = ? AND channel_id = ?').get(data.messageId, channel.id);
      if (!msg || !msg.poll_data) return;

      db.prepare('DELETE FROM poll_votes WHERE message_id = ? AND user_id = ? AND option_index = ?')
        .run(data.messageId, socket.user.id, optionIndex);

      let poll;
      try { poll = JSON.parse(msg.poll_data); } catch (e) { return; }

      const votes = db.prepare(`
        SELECT pv.option_index, pv.user_id, COALESCE(u.display_name, u.username) as username
        FROM poll_votes pv JOIN users u ON pv.user_id = u.id
        WHERE pv.message_id = ? ORDER BY pv.id
      `).all(data.messageId);

      emitPollUpdate(code, data.messageId, poll, votes);
    } catch (err) {
      console.error('unvote-poll error:', err.message);
    }
  });

  // ── Read positions ──────────────────────────────────────
  socket.on('mark-read', async (data) => {
    if (!data || typeof data !== 'object') return;
    const code = typeof data.code === 'string' ? data.code.trim() : '';
    if (!code || !/^[a-f0-9]{8}$/i.test(code)) return;
    if (!isInt(data.messageId) || data.messageId <= 0) return;

    try {
      const result = await readPositions.markRead(socket.user.id, code, data.messageId);
      // Only a receipt that was actually stored (the account is a member)
      // is worth telling the account's other devices about.
      if (result?.changes) emitChannelRead(io, socket.user.id, [{ channelCode: code, messageId: data.messageId }]);
    } catch (err) {
      console.error('Mark read error:', err);
    }
  });

  // Mark entire channel as read (context menu action)
  socket.on('mark-read-channel', async (data) => {
    if (!data || typeof data !== 'object') return;
    const code = typeof data.code === 'string' ? data.code.trim() : '';
    if (!code || !/^[a-f0-9]{8}$/i.test(code)) return;

    try {
      // Mark up to the latest non-thread message. Thread replies have their
      // own panel and don't participate in channel-level read positions.
      const result = await readPositions.markChannelRead(socket.user.id, code);
      if (result?.changes) {
        const latest = await (db.async || db).prepare(`
          SELECT MAX(m.id) AS "messageId"
          FROM channels c JOIN messages m ON m.channel_id = c.id AND m.thread_id IS NULL
          WHERE c.code = ?
        `).get(code);
        emitChannelRead(io, socket.user.id, [{ channelCode: code, messageId: latest?.messageId || null }]);
      }
    } catch (err) {
      console.error('Mark read channel error:', err);
    }
  });

  // Mark everything read (#5683): every channel and DM this account belongs
  // to moves to its latest message, including ones the sidebar is not showing,
  // which is where a badge nobody can reach to clear comes from.
  socket.on('mark-all-read', async (data, callback) => {
    const cb = typeof callback === 'function' ? callback : () => {};
    try {
      const channels = await readPositions.markAllRead(socket.user.id);
      const driver = db.async || db;
      const readChannels = await driver.prepare(`
        SELECT c.code, ${latestTopSql('c.id')} AS "messageId"
        FROM channels c
        JOIN channel_members cm ON cm.channel_id = c.id AND cm.user_id = ?
      `).all(socket.user.id);
      emitChannelRead(io, socket.user.id, readChannels
        .filter(channel => channel.messageId)
        .map(channel => ({ channelCode: channel.code, messageId: channel.messageId })));
      cb({ ok: true, channels });
    } catch (err) {
      console.error('Mark all read error:', err);
      cb({ error: 'Could not mark everything read' });
    }
  });

  // Mark every topic in a forum channel read for this account (#5641). Each
  // topic's row moves to its latest reply, or 0 when it has none, so the dot
  // comes back only for replies that land after this.
  socket.on('mark-forum-read', async (data) => {
    if (!data || typeof data !== 'object') return;
    const code = typeof data.code === 'string' ? data.code.trim() : '';
    if (!code || !/^[a-f0-9]{8}$/i.test(code)) return;

    try {
      if (!await readPositions.markForumRead(socket.user.id, code, socket.user.isAdmin)) return;
      for (const [, s] of io.sockets.sockets) {
        if (s.user && s.user.id === socket.user.id) s.emit('forum-read', { channelCode: code });
      }
    } catch (err) {
      console.error('Mark forum read error:', err);
    }
  });

  // A reply that lands while you have the thread open on screen has been
  // seen: record it so a reload, or another device, does not flag it (#5641).
  socket.on('mark-thread-read', async (data) => {
    if (!data || typeof data !== 'object' || !isInt(data.parentId)) return;
    try {
      const parentRow = await readPositions.markThreadRead(socket.user.id, data.parentId, socket.user.isAdmin);
      if (!parentRow) return;
      for (const [, s] of io.sockets.sockets) {
        if (s !== socket && s.user && s.user.id === socket.user.id) s.emit('thread-read', { channelCode: parentRow.channel_code, parentId: data.parentId });
      }
    } catch (err) {
      console.error('Mark thread read error:', err);
    }
  });

  // ═══════════════════════════════════════════════════════
  // THREADS
  // ═══════════════════════════════════════════════════════

  // ── Get thread messages ─────────────────────────────────
  socket.on('get-thread-messages', (data) => {
    if (!data || typeof data !== 'object') return;
    const parentId = isInt(data.parentId) ? data.parentId : null;
    if (!parentId) return;

    // Look up the channel from the parent message rather than relying on
    // socket.currentChannel: the thread panel can persist across channel
    // switches, and a stale currentChannel would silently empty the thread
    // (issue: web users seeing 28 replies but no messages, mobile fine).
    const parent = threadParent(db, parentId);
    if (!parent) return;
    if (parent.is_dm) return; // Threads are not available in DMs
    const channel = { id: parent.channel_id };

    // Verify the user is a member of the channel (admins exempt).
    const member = messageChannelMember(db, channel.id, socket.user.id);
    if (!member && !socket.user.isAdmin) return;
    // A role gate on the channel covers its threads too (#5597).
    if (!socket.user.isAdmin && !ctx.roleGateAllows(socket.user.id, db.prepare('SELECT id, role_gate FROM channels WHERE id = ?').get(channel.id))) return;

    // Opening a thread marks every reply in it seen for this account, and the
    // person's other devices drop the unread dot too (#5641).
    try {
      openThreadRead(db, socket.user.id, parentId);
      for (const [, s] of io.sockets.sockets) {
        if (s !== socket && s.user && s.user.id === socket.user.id) s.emit('thread-read', { channelCode: parent.channel_code, parentId });
      }
    } catch (err) {
      console.error('Thread read error:', err);
    }

    const messages = threadMessages(db, parentId);

    // Enrich with reactions and reply context
    const msgIds = messages.map(m => m.id);
    const replyIds = [...new Set(messages.filter(m => m.reply_to).map(m => m.reply_to))];

    const replyMap = new Map(threadReplyContexts(db, replyIds).map(row => [row.id, row]));
    const reactionMap = reactionsByMessage(reactionsForMessages(db, msgIds));
    if (msgIds.length > 0) ferryReactions.mergeInto(db, msgIds, reactionMap);

    // Attachment tags on the replies' pictures, for their footers and the
    // Edit tags entry on the image menu (#5682).
    const threadTagMap = new Map();
    if (msgIds.length > 0) {
      const ph = msgIds.map(() => '?').join(',');
      db.prepare(`
        SELECT at.message_id, ut.name
        FROM attachment_tags at JOIN upload_tags ut ON ut.id = at.tag_id
        WHERE at.message_id IN (${ph}) ORDER BY ut.name_norm
      `).all(...msgIds).forEach(r => {
        if (!threadTagMap.has(r.message_id)) threadTagMap.set(r.message_id, []);
        const arr = threadTagMap.get(r.message_id);
        if (!arr.includes(r.name)) arr.push(r.name);
      });
    }

    // Blog mode (#5742): which replies are the author's additions to the post.
    const blogParts = forumBlog.blogOn(db, channel.id) ? forumBlog.partIdsOf(db, parentId) : null;

    const threadBotParts = botComponents.lookup(db, msgIds);
    const threadBots = botIds(db, messages.map(m => m.user_id));
    const enriched = messages.map(m => {
      const obj = formatThreadMessage(m, replyMap.get(m.reply_to), reactionMap.get(m.id));
      if (threadBotParts.has(m.id)) Object.assign(obj, threadBotParts.get(m.id));
      if (threadBots.has(m.user_id)) obj.bot = true;
      const atags = threadTagMap.get(m.id);
      if (atags && atags.length) obj.attachmentTags = atags;
      if (blogParts) obj.post_part = blogParts.has(m.id);
      return obj;
    });

    socket.emit('thread-messages', {
      parentId,
      // Blog mode (#5742): the client shows the post_part replies with the
      // post and the rest under Comments.
      blog: !!blogParts,
      blogPicsOnly: !!blogParts && forumBlog.picsOnly(db, channel.id),
      // Each picture's likes and dislikes, and this reader's own vote (#5784).
      pieceVotes: blogParts ? pieceVotesFor(db, socket.user.id, [parentId, ...blogParts]) : undefined,
      // A closed forum topic: only moderators and admins may still reply.
      closed: !!(parent.is_forum && parent.closed),
      ...formatThreadParent(parent),
      messages: enriched
    });
  });

  // ── Send message to thread ──────────────────────────────
  socket.on('send-thread-message', (data, callback) => {
    if (!data || typeof data !== 'object') return;
    const parentId = isInt(data.parentId) ? data.parentId : null;
    let content = typeof data.content === 'string' ? data.content.trim() : '';
    const parts = botParts(data);
    if (parts.error) return socket.emit('error-msg', parts.error);
    // A bot account's ephemeral reply, as in the channel (send-message).
    const ephemeralTo = socket.user.botAccount && data.ephemeral === true ? Number(data.recipientId) : null;
    if (ephemeralTo !== null && !(Number.isInteger(ephemeralTo) && ephemeralTo > 0)) {
      return socket.emit('error-msg', 'recipientId is required when ephemeral is true');
    }
    if (!parentId || (!content && !parts.any)) return;
    // A silent reply makes no sound for anyone (src/silentMessages.js).
    const tSilent = takeSilent(content, data.silent);
    content = tSilent.content.trim();

    if (floodCheck('message')) return;

    // Resolve channel via the parent message (not socket.currentChannel) so
    // sending from a thread panel still works after the user has navigated
    // away from the parent's channel. (#thread-blank-web)
    const parent = threadParent(db, parentId);
    if (!parent || parent.thread_id) return; // Can't create sub-threads
    if (parent.is_dm) return socket.emit('error-msg', 'Threads are not available in DMs');
    const code = parent.channel_code;
    const channel = { id: parent.channel_id, is_dm: parent.is_dm };

    // Verify the user is a member of the channel (admins exempt).
    const tMember = messageChannelMember(db, channel.id, socket.user.id);
    if (!tMember && !socket.user.isAdmin) return;
    // A role gate on the channel covers its threads too (#5597).
    if (!socket.user.isAdmin && !ctx.roleGateAllows(socket.user.id, db.prepare('SELECT id, role_gate FROM channels WHERE id = ?').get(channel.id))) return;

    // A closed forum topic takes no more replies, except from moderators
    // (delete_message, the same people who may close it) and admins.
    if (parent.is_forum && parent.closed && !socket.user.isAdmin &&
        !userHasPermission(socket.user.id, 'delete_message', channel.id)) {
      return socket.emit('error-msg', 'This topic is closed');
    }
    if (ephemeralTo && !messageChannelMember(db, channel.id, ephemeralTo)) {
      return socket.emit('error-msg', 'recipientId must be a member of this channel');
    }

    // ── Moderation controls (#5483) ───────────────────────
    // This handler grew up alongside send-message but never picked up the
    // checks that live there, so a thread reply was a way around all of them.
    // @birdcrazy noticed links posting freely in threads; the mute bypass and
    // the missing length cap were sitting in the same gap.
    const tMaxRow = db.prepare("SELECT value FROM server_settings WHERE key = 'max_message_chars'").get();
    const tMax = parseInt(tMaxRow?.value) || 2000;
    // Pictures sent together are one reply too (#5799), held to the same
    // count and typed length as in the channel.
    const tSizeWhy = mediaGroup.refusal(content, { maxChars: tMax, maxAttachments: maxAttachmentsSetting() });
    if (tSizeWhy) return socket.emit('error-msg', tSizeWhy);

    const tMute = muteNotice(getActiveMute(db, socket.user.id));
    if (tMute) return socket.emit('error-msg', tMute);

    const tChannelRow = db.prepare('SELECT read_only, text_enabled, media_enabled FROM channels WHERE id = ?').get(channel.id);
    if (tChannelRow && tChannelRow.read_only === 1 && !socket.user.isAdmin &&
        !userHasPermission(socket.user.id, 'read_only_override', channel.id)) {
      return socket.emit('error-msg', 'This channel is read-only');
    }
    // The channel's text and media switches, as send-message applies them.
    if (tChannelRow && tChannelRow.text_enabled === 0 && (!mediaGroup.isMediaOnly(content) || tChannelRow.media_enabled === 0)) {
      return socket.emit('error-msg', 'Text messages are disabled in this channel');
    }
    if (tChannelRow && tChannelRow.media_enabled === 0 && mediaGroup.hasMedia(content) && !socket.user.isAdmin) {
      return socket.emit('error-msg', 'Media uploads are disabled in this channel');
    }

    if (refuseYoungAccount(channel.id)) return;
    content = sanitizeText(content);
    if (enforceAutomod(content, { surface: 'message', channelId: channel.id, markdown: true })) return;
    if (parts.any && enforceAutomod(botComponents.plainText(parts), { surface: 'message', channelId: channel.id, markdown: true })) return;
    const tSlow = slowModeRefusal(channel.id);
    if (tSlow) return socket.emit('error-msg', tSlow);

    const safeContent = pingSafe(content, socket.user.id, channel.id);
    if (!safeContent && !parts.any) return;

    let replyTo = isInt(data.replyTo) ? data.replyTo : null;
    if (replyTo) {
      // A reply in the thread, or the topic's own opening post (a comment on
      // the first picture of a blog post, #5753).
      const replyMsg = db.prepare('SELECT thread_id FROM messages WHERE id = ?').get(replyTo);
      if (!replyMsg || (replyMsg.thread_id !== parentId && replyTo !== parentId)) replyTo = null;
      // Outside a blog, a reply to the thread's first message is just a
      // reply in the thread; some clients send it on every message.
      if (replyTo === parentId && !forumBlog.blogOn(db, channel.id)) replyTo = null;
    }
    if (!forumBlog.commentAllowed(db, { channelId: channel.id, parentId, userId: socket.user.id, replyTo })) {
      return socket.emit('error-msg', 'In this blog, comments go on a picture: open its comments and write there');
    }
    if (ephemeralTo) {
      sendEphemeral({ code, channelId: channel.id, recipientId: ephemeralTo, content: safeContent, parts, fields: {
        reply_to: replyTo,
        replyContext: replyTo ? toReplyContext(threadReplyContexts(db, [replyTo])[0]) : null,
        thread_id: parentId,
        silent: tSilent.silent ? true : undefined,
      } });
      if (typeof callback === 'function') callback({ success: true });
      return;
    }

    const blogComment = forumBlog.authorComment(db, { parentId, userId: socket.user.id, replyTo, asComment: data.asComment });

    try {
      const result = insertThreadReply(db, {
        channelId: channel.id, userId: socket.user.id, content: safeContent, parentId, replyTo,
        silent: tSilent.silent ? 1 : 0, blogComment,
      });
      // Your own reply is not news to you (#5641).
      advanceThreadRead(db, socket.user.id, parentId, result.lastInsertRowid);

      const message = {
        id: result.lastInsertRowid,
        content: safeContent,
        created_at: new Date().toISOString(),
        username: socket.user.displayName,
        user_id: socket.user.id,
        bot: socket.user.botAccount || undefined,
        avatar: socket.user.avatar || null,
        avatar_shape: socket.user.avatar_shape || 'circle',
        border: socket.user.border || null,
        borderTransform: socket.user.borderTransform || null,
        animateProfile: socket.user.animate_profile || 'trigger',
        reply_to: replyTo,
        replyContext: null,
        reactions: [],
        edited_at: null,
        thread_id: parentId,
        silent: tSilent.silent ? true : undefined
      };
      if (parts.any) {
        botComponents.record(db, message.id, parts);
        if (parts.embeds?.length) message.embeds = parts.embeds;
        if (parts.components?.length) message.components = parts.components;
      }

      if (replyTo) message.replyContext = toReplyContext(threadReplyContexts(db, [replyTo])[0]);
      // Blog mode (#5742): the server, not the sender, says whether this is
      // part of the post or a comment.
      const blogMode = forumBlog.blogOn(db, channel.id);
      if (blogMode) message.post_part = forumBlog.isPart(db, message.id);

      // Everyone in the channel gets the reply; the ones taking part in the
      // thread are named so only they hear it (threadNotify.js).
      const followers = threadNotify.followerIds(db, parentId);
      const startedFor = threadNotify.startedFor(db, parentId, socket.user.id, followers);
      io.to(`channel:${code}`).emit('new-thread-message', {
        channelCode: code,
        parentId,
        message,
        followerIds: followers,
        ...(startedFor ? { threadStartedFor: startedFor } : {})
      });
      if (startedFor) {
        sendPushNotifications(channel.id, code, channel.name, socket.user.id, socket.user.displayName,
          `Started a thread on your message: ${safeContent}`,
          { onlyUserIds: [startedFor], replyToUserId: startedFor, silent: !!tSilent.silent });
      }
      // A reply in the thread pushes its author too, unless the sender turned that off.
      const repliedTo = message.replyContext?.user_id;
      if (repliedTo && repliedTo !== socket.user.id && repliedTo !== startedFor && socket.replyPing !== false) {
        sendPushNotifications(channel.id, code, channel.name, socket.user.id, socket.user.displayName, safeContent,
          { onlyUserIds: [repliedTo], replyToUserId: repliedTo, silent: !!tSilent.silent });
      }

      // Update thread preview on the parent message for all users
      const threadCount = db.prepare('SELECT COUNT(*) as count FROM messages WHERE thread_id = ?').get(parentId);
      const lastMsg = db.prepare(`
        SELECT m.id, m.content, m.created_at, COALESCE(u.display_name, u.username) as username
        FROM messages m LEFT JOIN users u ON m.user_id = u.id
        WHERE m.thread_id = ? ORDER BY m.created_at DESC LIMIT 1
      `).get(parentId);

      // Get up to 5 unique participants
      const participants = db.prepare(`
        SELECT DISTINCT COALESCE(u.display_name, u.username) as username, u.avatar, COALESCE(u.avatar_shape, 'circle') as avatar_shape
        FROM messages m JOIN users u ON m.user_id = u.id
        WHERE m.thread_id = ? ORDER BY m.created_at DESC LIMIT 5
      `).all(parentId);

      io.to(`channel:${code}`).emit('thread-updated', {
        channelCode: code,
        parentId,
        thread: {
          count: threadCount.count,
          lastReplyAt: lastMsg ? lastMsg.created_at : null,
          lastReplyId: lastMsg ? lastMsg.id : null,
          // Lets forum cards light up for everyone but the person who replied (#5641).
          senderId: socket.user.id,
          participants: participants.map(p => ({ username: p.username, avatar: p.avatar, avatarShape: p.avatar_shape })),
          ...(blogMode ? forumBlog.threadExtras(db, channel.id, parentId) : {})
        }
      });

      // A reply in a forum topic follows the topic to its Discord post, after
      // the broadcast so Discord never holds up the Haven side.
      ferryRelayReply?.({
        channelId: channel.id,
        parentId,
        user: socket.user,
        body: safeContent,
        notify: (msg) => socket.emit('error-msg', msg),
      });

      if (typeof callback === 'function') callback({ success: true });
    } catch (err) {
      console.error('send-thread-message error:', err.message);
      if (typeof callback === 'function') callback({ error: 'Failed to send thread message' });
    }
  });
};
