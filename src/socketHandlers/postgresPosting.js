'use strict';

const { generateChannelCode } = require('../auth');
const automod = require('../automod');
const mediaGroup = require('../mediaGroup');
const { switchRefusal, sealedFiles } = require('../messageFiles');
const { looksEncrypted, isGroupEnvelope, sizeCeiling, sizeRefusal } = require('../messageLimits');
const { takeSilent } = require('../silentMessages');
const { parseSlash } = require('../slashParse');
const { sanitizeText, stripRoleMentions, toReplyContext, utcStamp, NEW_DMS_PER_HOUR } = require('./helpers');
const { waitMessage } = require('./postingWait');
const createPermissions = require('./asyncPermissions');
const { REPLY_CONTEXT_SELECT, getActiveMute, muteNotice, insertMessage } = require('../db/messagePosting');
const { runAsync } = require('../db/transactionSteps');
const directMessages = require('../db/directMessages');
const { pickTopicTags, topicTitle } = require('../forumTopics');

const unavailable = 'This message feature is not available on this server yet';

async function postingSettings(db) {
  const rows = await db.prepare(`
    SELECT key, value FROM server_settings
    WHERE key LIKE 'automod_%' OR key IN ('max_message_chars', 'max_attachments')
  `).all();
  return { ...automod.DEFAULTS, ...Object.fromEntries(rows.map(row => [row.key, row.value])) };
}

async function textRefusal(db, text, user, saved, { surface, effectiveLevel, markdown = false }) {
  if (!text || user.isAdmin || saved.automod_enabled !== 'true') return;
  const domains = await db.prepare('SELECT domain, mode, include_subdomains FROM automod_domains').all();
  const verdict = automod.checkTextWithSettings(text, {
    isAdmin: user.isAdmin, createdAt: user.createdAt, effectiveLevel, surface, markdown,
  }, saved, domains);
  return verdict.ok ? null : verdict.message;
}

async function checkText(...args) {
  const refusal = await textRefusal(...args);
  if (refusal) throw new Error(refusal);
}

async function creationTopicRefusal(tx, user, perms, channelId, topic) {
  if (user.isAdmin) return;
  const saved = await postingSettings(tx);
  const effectiveLevel = saved.automod_enabled === 'true' ? await perms.getUserEffectiveLevel(user.id, channelId) : 0;
  return textRefusal(tx, topic, user, saved, { surface: 'channel', effectiveLevel });
}

// null, or how long this new account still waits before posting.
function youngAccountWait({ isAdmin, createdAt }, saved, effectiveLevel) {
  const minutes = automod.newAccountWaitMinutes({ isAdmin, createdAt, effectiveLevel }, saved);
  return minutes > 0 ? { minutes, message: waitMessage(minutes) } : null;
}

function refuseYoungAccount(socket, saved, effectiveLevel) {
  const wait = youngAccountWait(socket.user, saved, effectiveLevel);
  if (wait) socket.emit('new-account-wait', wait);
  return !!wait;
}

function needsUnmigratedSend(data, content) {
  return data.highlight === true || data.ephemeral === true
    || data.burnSeconds > 0 || data.destructSeconds > 0 || Number.isInteger(data.quoteOf)
    || data.ferryDiscordUserId || data.mediaTags?.length || data.attachmentTags?.length
    || content.startsWith('::') || /^=>\S/.test(content);
}

function dmPayload(channel, target, isSelfDm) {
  return { ...channel, is_dm: 1, is_self_dm: isSelfDm ? 1 : 0, dm_target: target };
}

function createPostgresPosting(io, db, readPositions, channelMembers) {
  const floodTimes = new Map();
  const slowTimes = new Map();
  const pendingPosts = new Map();

  function checkFlood(user) {
    if (user.isAdmin) return;
    const now = Date.now();
    const times = (floodTimes.get(user.id) || []).filter(at => now - at < 10000);
    if (times.length >= 10) throw new Error("Slow down, you're sending messages too fast");
    times.push(now);
    floodTimes.set(user.id, times);
  }

  // A file sent along with a text message (`file`) comes as a message of its
  // own. The text has had its turn, so within a minute of it the file passes
  // without waiting or counting (#5342).
  function checkSlowMode(user, channel, level, { file = false } = {}) {
    if (user.isAdmin || !(channel.slow_mode_interval > 0) || level >= 25) return;
    const key = String(user.id) + ':' + channel.id;
    const now = Date.now();
    if (file && now - (slowTimes.get(key) || 0) < 60000) return;
    const remaining = Math.ceil(((slowTimes.get(key) || 0) + channel.slow_mode_interval * 1000 - now) / 1000);
    if (remaining > 0) throw new Error(`Slow mode: wait ${remaining}s before sending another message`);
    return key;
  }

  async function withPostingTransaction(user, write) {
    // Room messages and thread replies share slow mode across a member's
    // devices. Let the previous send commit or roll back before checking it.
    const previous = pendingPosts.get(user.id) || Promise.resolve();
    const current = previous.catch(() => { /* the previous caller handles its error */ }).then(async () => {
      const result = await db.withTransaction(write);
      if (result?.slowKey) slowTimes.set(result.slowKey, Date.now());
      return result;
    });
    pendingPosts.set(user.id, current);
    try {
      return await current;
    } finally {
      if (pendingPosts.get(user.id) === current) pendingPosts.delete(user.id);
    }
  }

  async function checkChannelPosting(tx, socket, channel, permissions, saved) {
    const user = socket.user;
    if (!channel.is_dm) {
      // Timeout changes lock this account through commit. Once we hold the
      // shared lock, the mute read and the room or thread insert stay together.
      await tx.prepare('SELECT id FROM users WHERE id = ? FOR SHARE').get(user.id);
      const mute = muteNotice(await getActiveMute(tx, user.id));
      if (mute) throw new Error(mute);
    }
    if (!user.isAdmin && !await permissions.roleGateAllows(user.id, channel)) {
      throw new Error('This channel needs a role you do not hold');
    }
    let level = 0;
    if (!user.isAdmin && (saved.automod_enabled === 'true' || channel.slow_mode_interval > 0)) {
      level = await permissions.getUserEffectiveLevel(user.id, channel.id);
    }
    if (!channel.is_self_dm && refuseYoungAccount(socket, saved, level)) return null;
    if (channel.read_only === 1 && !user.isAdmin &&
        !await permissions.userHasPermission(user.id, 'read_only_override', channel.id)) {
      throw new Error('This channel is read-only');
    }
    return level;
  }

  async function cleanRoomText(tx, data, content, user, channel, permissions, saved, level, { thread = false } = {}) {
    // Thread composers send text directly. The main composer also parses
    // slash commands before a message can reach the database.
    if ((!thread && parseSlash(content)) || needsUnmigratedSend(data, content)) throw new Error(unavailable);
    // Cleaned first, so the ping and automod checks read what is stored.
    let cleaned = sanitizeText(content.trim());
    if (cleaned.includes('@') && !user.isAdmin &&
        !await permissions.userHasPermission(user.id, 'mention_everyone', channel.id)) {
      const roles = await tx.prepare('SELECT name FROM roles').all();
      cleaned = stripRoleMentions(cleaned.replace(/(?<![\w@])@(everyone|here)\b/gi, '@\u200B$1'), roles.map(role => role.name));
    }
    await checkText(tx, cleaned, user, saved, { surface: 'message', effectiveLevel: level, markdown: true });
    const why = switchRefusal(channel, cleaned, user);
    if (why) throw new Error(why);
    return cleaned;
  }

  async function startDm(socket, data) {
    const targetId = data?.targetUserId;
    if (!Number.isSafeInteger(targetId) || targetId <= 0) return;
    const user = socket.user;
    if (user.isGuest) throw new Error('Guests cannot send direct messages');
    const isSelfDm = targetId === user.id;

    const opened = await db.withTransaction(async tx => {
      // Lock the two accounts in id order. Opposite-direction opens share
      // this lock, as do starts by the same user that share the hourly cap.
      await tx.prepare(`
        SELECT id FROM users WHERE id IN (?, ?) ORDER BY id FOR NO KEY UPDATE
      `).all(user.id, targetId);
      if (!isSelfDm && !await directMessages.target(tx, user.id)) throw new Error('Your account cannot start a conversation');
      const target = await directMessages.target(tx, targetId);
      if (!target) throw new Error('User not found');
      const existing = await directMessages.existing(tx, user.id, targetId);
      if (existing) return { channel: existing, target, created: false };
      if (!isSelfDm && !user.isAdmin) {
        const saved = await postingSettings(tx);
        const age = { createdAt: user.createdAt, isAdmin: false };
        if (automod.newAccountWaitMinutes(age, saved) > 0) {
          const level = await createPermissions(tx).getUserEffectiveLevel(user.id);
          if (refuseYoungAccount(socket, saved, level)) return null;
        }
        const count = await directMessages.recentCount(tx, user.id);
        if (count.n >= NEW_DMS_PER_HOUR) {
          throw new Error('You have started a lot of new conversations in the last hour. Try again later.');
        }
      }
      const reserved = await directMessages.reserveCode(tx, generateChannelCode, code => directMessages.create(tx, code, user.id, isSelfDm));
      const channel = { ...reserved, name: 'DM' };
      await directMessages.join(tx, channel.id, user.id);
      if (!isSelfDm) await directMessages.join(tx, channel.id, targetId);
      return { channel, target, created: true };
    });
    if (!opened) return;

    const { channel, target, created } = opened;
    const room = 'channel:' + channel.code;
    socket.join(room);
    socket.emit('dm-opened', dmPayload(channel, target, isSelfDm));
    if (created) {
      // Other tabs of either member need the room before the first send.
      for (const peer of io.sockets.sockets.values()) {
        if (peer.user.id === user.id || peer.user.id === targetId) peer.join(room);
        if (!isSelfDm && peer.user.id === targetId) {
          peer.emit('dm-opened', dmPayload(channel, { id: user.id, username: user.displayName }, false));
        }
      }
    }
  }

  async function send(socket, data) {
    const code = typeof data?.code === 'string' ? data.code.trim() : '';
    if (!/^[a-f0-9]{8}$/i.test(code) || typeof data.content !== 'string' || !data.content.trim()) return;
    const user = socket.user;
    const picked = takeSilent(data.content, data.silent);
    const limit = await db.prepare("SELECT value FROM server_settings WHERE key = 'max_message_chars'").get();
    const maxChars = parseInt(limit?.value, 10) || 2000;
    // The exact limit depends on the channel. Refuse anything past even the
    // largest allowed envelope before taking room locks or a flood slot.
    if (picked.content.length > sizeCeiling(maxChars)) throw new Error(`Message too long (max ${maxChars} characters)`);
    checkFlood(user);
    const result = await withPostingTransaction(user, async tx => {
      // Lock both rows through the insert. A removal or a change to the
      // channel's posting options cannot slip between the check and write.
      const channel = await tx.prepare(`
        SELECT c.* FROM channels c
        JOIN channel_members cm ON cm.channel_id = c.id AND cm.user_id = ?
        WHERE c.code = ? AND NOT EXISTS (SELECT 1 FROM bans b WHERE b.user_id = cm.user_id)
        FOR SHARE OF c, cm
      `).get(user.id, code);
      if (!channel) throw new Error('Not a member of this channel');
      if (channel.is_group) throw new Error('This channel type is not available on this server yet');

      const saved = await postingSettings(tx);
      let content = picked.content.trim();
      // A top-level message in a forum is a topic, written in New Post.
      const size = sizeRefusal(picked.content, channel, {
        maxChars: parseInt(saved.max_message_chars, 10) || 2000, maxAttachments: saved.max_attachments,
        forumTopic: !!channel.is_forum,
      });
      if (size) throw new Error(size);

      if (channel.is_dm) {
        if (user.isGuest) throw new Error('Guests cannot send direct messages');
        if (!looksEncrypted(content) || isGroupEnvelope(content)) throw new Error('Direct messages must be end-to-end encrypted');
      }

      const permissions = createPermissions(tx);
      const level = await checkChannelPosting(tx, socket, channel, permissions, saved);
      if (level === null) return null;

      // Forum topics carry a title, a pick of the forum's tags and the
      // poster's NSFW mark. All three are ignored outside forums, so a stale
      // client cannot tag chat.
      let topic = null;
      if (channel.is_forum) {
        const title = topicTitle(data.title);
        if (title) await checkText(tx, title, user, saved, { surface: 'message', effectiveLevel: level });
        topic = { title, tags: pickTopicTags(channel.forum_tags, data.tags), nsfw: data.nsfw === true };
      }

      let breakChain = 0;
      if (!channel.is_dm) {
        const split = content.match(/^\/break\s+([\s\S]+)$/);
        if (split) {
          content = split[1];
          breakChain = 1;
        }
        content = await cleanRoomText(tx, data, content, user, channel, permissions, saved, level);
      } else if (needsUnmigratedSend(data, content)) {
        throw new Error(unavailable);
      }
      if (!content) return null;

      // Reply data is scoped to the same channel and locked through the write.
      // Ephemeral messages need their own workers before they can be quoted.
      let reply = null;
      if (Number.isSafeInteger(data.replyTo) && data.replyTo > 0) {
        reply = await tx.prepare(`${REPLY_CONTEXT_SELECT}
          WHERE m.id = ? AND m.channel_id = ? AND m.thread_id IS NULL
            AND m.destruct_at IS NULL AND COALESCE(m.burn_seconds, 0) = 0
          FOR SHARE OF m
        `).get(data.replyTo, channel.id);
      }
      const slowKey = checkSlowMode(user, channel, level, { file: data.bundled === true && mediaGroup.isMediaOnly(content) });
      const e2eFiles = channel.is_dm && data.encrypted === true ? await runAsync(sealedFiles(tx, data.files, user.id)) : null;
      const row = await insertMessage(tx, {
        channelId: channel.id, userId: user.id, content, replyTo: reply?.id ?? null, e2eFiles,
        silent: picked.silent ? 1 : 0, breakChain,
        topicTitle: topic?.title ?? null, topicTags: topic?.tags.length ? JSON.stringify(topic.tags) : null, topicNsfw: topic?.nsfw ? 1 : 0,
      });
      const members = await channelMembers(tx, channel, permissions);
      return {
        slowKey, channelId: channel.id, memberIds: new Set(members.map(member => member.id)),
        message: {
          id: row.lastInsertRowid, content, created_at: utcStamp(row.created_at),
          title: topic?.title || undefined, tags: topic?.tags.length ? topic.tags : undefined, nsfw: topic?.nsfw || undefined,
          username: user.displayName, user_id: user.id,
          avatar: user.avatar, avatar_shape: user.avatar_shape, border: user.border,
          borderTransform: user.borderTransform, animateProfile: user.animate_profile,
          reply_to: reply?.id ?? null, replyContext: toReplyContext(reply),
          reactions: [], edited_at: null, thread: null,
          silent: picked.silent || undefined, break_chain: breakChain || undefined,
        },
      };
    });
    if (!result) return;

    // Join the sender and deliver only to sockets that still have access.
    // A Socket.IO subscription alone does not prove database membership.
    const room = 'channel:' + code;
    socket.join(room);
    const receivers = [...(io.sockets.adapter.rooms.get(room) || [])].filter(id =>
      result.memberIds.has(io.sockets.sockets.get(id)?.user?.id));
    if (receivers.length) io.to(receivers).emit('new-message', { channelCode: code, message: result.message });
    await readPositions.advance(user.id, result.channelId, result.message.id)
      .catch(() => { /* only the sender's own unread marker; it catches up on their next read */ });
  }

  // What the handlers shared with SQLite ask before posting (messages.js has
  // the SQLite set). Slow mode counts the post once its transaction commits.
  function postingChecks(socket) {
    const user = socket.user;
    let slowKey;
    const refusalOf = check => { try { check(); return null; } catch (err) { return err.message; } };
    const levelIn = (perms, channelId) => (user.isAdmin ? 100 : perms.getUserEffectiveLevel(user.id, channelId));
    return {
      run: (work, failed) => withPostingTransaction(user, async tx => ({ effect: await runAsync(work(tx)), slowKey }))
        .then(({ effect }) => effect?.(), failed),
      // Only posting has a limit of its own here; anything else ('event')
      // counts towards the limit on all of a member's requests.
      flood: (bucket = 'message') => (bucket === 'message' ? refusalOf(() => checkFlood(user)) : null),
      youngAccountWait: async (tx, perms, channelId) => youngAccountWait(user, await postingSettings(tx), await levelIn(perms, channelId)),
      youngAccount: async (tx, perms, channelId) => refuseYoungAccount(socket, await postingSettings(tx), await levelIn(perms, channelId)),
      async text(tx, perms, text, { surface, channelId }) {
        const refusal = await textRefusal(tx, text, user, await postingSettings(tx), { surface, effectiveLevel: await levelIn(perms, channelId) });
        return refusal ? () => {
          socket.emit('automod-refused', { surface });
          socket.emit('error-msg', refusal);
        } : null;
      },
      async slowMode(tx, perms, channel) {
        const level = await levelIn(perms, channel.id);
        return refusalOf(() => { slowKey = checkSlowMode(user, channel, level); });
      },
    };
  }

  return {
    postingChecks, send, startDm, checkFlood, checkSlowMode, withPostingTransaction, checkChannelPosting, cleanRoomText,
    creationTopicRefusal,
    close: () => { floodTimes.clear(); slowTimes.clear(); pendingPosts.clear(); },
  };
}

module.exports = { createPostgresPosting, postingSettings, textRefusal, checkText };
