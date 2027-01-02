'use strict';

// Sending messages and reading a channel's history, for both backends:
//
//   send-message   { code, content, replyTo?, silent?, title?, tags?, nsfw?, ... }
//   get-messages   { code, before? | after? | around?, limit?, and a forum's list options }
//   typing         { code }
//   start-dm       { targetUserId }
//   reply-ping     { on }   whether this device pushes the author it replies to
//
// Some of what a message can carry is SQLite only for now, and the PostgreSQL
// server refuses it rather than sending the message without it: messages that
// delete themselves or burn after reading (their timers run on SQLite only),
// official marks, Discord targets, and what bot accounts
// send. Push, outgoing webhooks and the Discord bridge are not on PostgreSQL
// either; those are simply not called there.

const createPermissions = require('./asyncPermissions');
const createBotPosting = require('./botPosting');
const createReadPositions = require('../db/readPositions');
const highlights = require('../messageHighlights');
const quotes = require('../messageQuotes');
const ferryReactions = require('../ferryReactions');
const threadNotify = require('../threadNotify');
const mediaGroup = require('../mediaGroup');
const messageFiles = require('../messageFiles');
const selfDestruct = require('../selfDestruct');
const botComponents = require('../botComponents');
const directMessages = require('../db/directMessages');
const { pollVotes } = require('../db/polls');
const { pollVotesView, parsePoll } = require('../polls');
const { pingSafeSteps } = require('./polls');
const { topicList, forumTopics, decorateTopics } = require('./forumLists');
const { topicTitle, pickTopicTags } = require('../forumTopics');
const { applyTagsToMessageSteps, applyTagsToFilesSteps, readLimits } = require('../uploadTags');
const { heldRoleSteps } = require('../uploadTagRoles');
const { utcStamp, isInt, isString, sanitizeText, parseBorderTransform, toReplyContext, NEW_DMS_PER_HOUR } = require('./helpers');
const { sizeCeiling, sizeRefusal, isGroupEnvelope } = require('../messageLimits');
const { REPLY_CONTEXT_SELECT, insertMessage, getActiveMute, muteNotice } = require('../db/messagePosting');
const { threadSummaries } = require('../db/messageThreads');
const { ownDeleteOverride } = require('../db/messageManagement');
const { takeSilent } = require('../silentMessages');
const { parseSlash } = require('../slashParse');
const { builtinSlash } = require('../slashCommands');
const { botIdSteps } = require('../botAccounts');
const { showBots } = require('../botMessages');
const { seesMember } = require('../memberView');
const { groupHistoryFloor } = require('../groupHistory');
const { uniqueCodeSteps } = require('../channelRotation');
const { run, deliverSteps } = require('../db/transactionSteps');

const UNAVAILABLE = 'This message feature is not available on this server yet';
const GROUPS_UNAVAILABLE = 'This channel type is not available on this server yet';
const CODE = /^[a-f0-9]{8}$/i;

// A channel's history, as the app reads it.
const HISTORY_COLUMNS = `m.id, m.content, m.created_at, m.reply_to, m.edited_at, m.is_webhook, m.webhook_username, m.webhook_avatar,
  m.imported_from, m.is_archived, m.poll_data, m.burn_seconds, m.burning_started_at, m.destruct_at, m.persona_id,
  m.persona_username, m.persona_avatar, m.break_chain, m.ferry_target, m.type, m.silent, m.nsfw,
  COALESCE(u.display_name, u.username, '[Deleted User]') as real_username,
  COALESCE(m.persona_username, m.webhook_username, u.display_name, u.username, '[Deleted User]') as username,
  u.id as user_id, u.avatar, COALESCE(u.avatar_shape, 'circle') as avatar_shape, u.border, u.border_transform,
  COALESCE(u.animate_profile, 'trigger') as animate_profile`;

module.exports = function register(socket, ctx, on = socket.on.bind(socket)) {
  const { io, db } = ctx;
  const pg = db.kind === 'postgres';
  const permissionsFor = tx => (pg ? createPermissions(tx) : ctx);
  const readPositions = createReadPositions(db);
  const bots = createBotPosting(socket, io);
  const tell = text => socket.emit('error-msg', text);
  const refuse = text => () => tell(text);
  // Reads outside a transaction: at once on SQLite, a promise on PostgreSQL.
  const steps = work => run(db, work());
  // The pages read newest-first walk idx_messages_channel_feed (channel,
  // time, id), which is already in the order shown, and stop after one page.
  // Left to itself SQLite picked the id index and then sorted every message
  // in the channel by time: a second for a million messages on a desktop.
  const feedIndex = pg ? '' : 'INDEXED BY idx_messages_channel_feed';
  // Self-destructing and burn messages run on timers PostgreSQL does not have
  // yet, so it shows none (as its other message handlers do).
  const timedOut = pg ? 'AND m.destruct_at IS NULL AND COALESCE(m.burn_seconds, 0) = 0' : '';

  // Membership alone is not access: the role gate counts too. Being the admin
  // is no key to other people's DMs.
  function* reaches(tx, perms, channel) {
    const user = socket.user;
    const member = yield tx.prepare(`SELECT 1 FROM channel_members WHERE channel_id = ? AND user_id = ?${tx.sql.lock('share')}`).get(channel.id, user.id);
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
    if (ids.length) io.to(ids).emit(event, payload);
  }

  // How the sender shows on a message they just sent.
  function author(persona = null) {
    const user = socket.user;
    return {
      username: persona?.name || user.displayName,
      user_id: user.id,
      bot: user.botAccount || undefined,
      avatar: (persona ? persona.avatar : null) || user.avatar || null,
      avatar_shape: persona ? 'circle' : (user.avatar_shape || 'circle'),
      border: persona ? null : (user.border || null),
      borderTransform: persona ? null : (user.borderTransform || null),
      animateProfile: persona ? 'trigger' : (user.animate_profile || 'trigger'),
    };
  }

  // "::Name message body" posts as one of the sender's personas (#86,
  // #5349). Longest name first, so a name that starts another one wins; a
  // name can have spaces. "::Name:" works too.
  function* findPersona(tx, content) {
    if (!content.startsWith('::')) return null;
    const personas = yield tx.prepare('SELECT id, name, avatar FROM user_personas WHERE user_id = ?').all(socket.user.id);
    personas.sort((a, b) => b.name.length - a.name.length);
    const lower = content.toLowerCase();
    for (const persona of personas) {
      const base = '::' + persona.name.toLowerCase();
      let body = null;
      if (lower.startsWith(base + ' ')) body = content.slice(base.length + 1).trim();
      else if (lower.startsWith(base + ': ')) body = content.slice(base.length + 2).trim();
      else if (lower.startsWith(base + ':') && content.length > base.length + 1) body = content.slice(base.length + 1).trim();
      if (body) return { id: persona.id, name: persona.name, avatar: persona.avatar || null, body };
    }
    return null;
  }

  // Attachment tags (#tagging): the composer sends `attachmentTags` with an
  // upload's URL, or `mediaTags`, one entry per picture sent together
  // (#5799). Not on E2E DMs (the server never sees their plaintext).
  // Minting a new tag needs manage_tags; applying an existing one is open to
  // uploaders. On SQLite a failure here only drops the tags; on PostgreSQL
  // it fails the send, since the transaction cannot carry on past it.
  function* applyTags(tx, perms, channel, messageId, content, data) {
    if (channel.is_dm) return [];
    const perFile = Array.isArray(data.mediaTags) && data.mediaTags.length;
    if (!perFile && !(Array.isArray(data.attachmentTags) && data.attachmentTags.length)) return [];
    const user = socket.user;
    try {
      const options = {
        messageId, content, userId: user.id, ...(yield* readLimits(tx)),
        canCreate: user.isAdmin || !!(yield perms.userHasPermission(user.id, 'manage_tags', null)),
        access: user.isAdmin ? { all: true, held: new Set() }
          : { all: false, held: yield* heldRoleSteps(tx, user.id, yield perms.getChannelRoleChain(channel.id)) },
      };
      return (perFile ? yield* applyTagsToFilesSteps(tx, { ...options, perFile: data.mediaTags })
        : yield* applyTagsToMessageSteps(tx, { ...options, tagNames: data.attachmentTags })) || [];
    } catch (err) {
      if (pg) throw err;
      console.warn('send-message attachment tagging failed:', err.message);
      return [];
    }
  }

  // ── Send a message ──────────────────────────────────────
  on('send-message', data => {
    if (!data || typeof data !== 'object') return;
    const code = typeof data.code === 'string' ? data.code.trim() : '';
    if (!CODE.test(code)) return;
    const user = socket.user;
    // Embeds, buttons and dropdowns come from bot accounts only, and an
    // embed alone is a whole message (src/botComponents.js).
    const parts = bots.botParts(data);
    if (parts.error) return tell(parts.error);
    const typed = typeof data.content === 'string' ? data.content : '';
    if (!typed.trim() && !parts.any) return;
    // A bot account's ephemeral message: shown to one member only and never
    // stored (src/botComponents.js keeps it for its buttons).
    const ephemeralTo = user.botAccount && data.ephemeral === true ? Number(data.recipientId) : null;
    if (ephemeralTo !== null && !(Number.isInteger(ephemeralTo) && ephemeralTo > 0)) {
      return tell('recipientId is required when ephemeral is true');
    }
    if (pg && (parts.any || ephemeralTo)) return tell(UNAVAILABLE);
    // Silent messages (src/silentMessages.js): "@silent" up front, or the
    // composer's toggle. No sound, pop-up or push for anyone.
    const picked = takeSilent(typed, data.silent);
    const silent = picked.silent ? 1 : 0;
    ctx.touchVoiceActivity?.(user.id);
    const checks = ctx.postingChecks(socket);

    return checks.run(function* (tx) {
      let content = picked.content;
      const maxChars = parseInt((yield tx.prepare("SELECT value FROM server_settings WHERE key = 'max_message_chars'").get())?.value) || 2000;
      // Nothing could be this long; the exact check waits for the channel.
      if (content.length > sizeCeiling(maxChars, !!user.botAccount)) return refuse(`Message too long (max ${maxChars} characters)`);
      const flood = checks.flood('message');
      if (flood) return refuse(flood);

      // The channel stays locked through the insert, so a change to its
      // posting options cannot slip between the checks and the write.
      const channel = yield tx.prepare(`SELECT id, code, name, slow_mode_interval, text_enabled, voice_enabled, media_enabled, read_only,
        is_dm, is_group, is_self_dm, is_forum, forum_tags, role_gate FROM channels WHERE code = ?${tx.sql.lock('share')}`).get(code);
      if (!channel) return refuse('Channel not found. Try switching channels and back');
      if (pg && channel.is_group) return refuse(GROUPS_UNAVAILABLE);
      const encryption = yield* bots.encryptionRefusal(tx, channel, content, { parts, ephemeral: !!ephemeralTo, files: data.files });
      if (encryption) return refuse(encryption);
      // A bot's ephemeral message in a group is for one member, so it is
      // encrypted as a DM to them (checked above), not with the group's key.
      if (channel.is_group && !ephemeralTo && !isGroupEnvelope(content)) return refuse('Group messages must be end-to-end encrypted. Update Haven to send here.');
      // A top-level message in a forum is a topic, written in New Post.
      const maxAttachments = (yield tx.prepare("SELECT value FROM server_settings WHERE key = 'max_attachments'").get())?.value;
      const size = sizeRefusal(content, channel, { maxChars, maxAttachments, forumTopic: !!channel.is_forum, bot: !!user.botAccount });
      if (size) return refuse(size);

      // A moderation mute covers the server's channels, not private messages:
      // a muted person can still DM, which is also how they reach a mod about
      // the mute (#5640). A timeout locks the account through its commit, so
      // holding the lock keeps the check and the insert together.
      if (!channel.is_dm) {
        yield tx.prepare(`SELECT id FROM users WHERE id = ?${tx.sql.lock('share')}`).get(user.id);
        const mute = muteNotice(yield getActiveMute(tx, user.id));
        if (mute) return refuse(mute);
      }

      const perms = permissionsFor(tx);
      // Forum topics carry a title, a pick of the forum's tags and the
      // poster's NSFW mark (#5633). All three are ignored outside forums, so
      // a stale client cannot tag chat.
      let topic = null;
      if (channel.is_forum) {
        topic = { title: topicTitle(data.title), tags: pickTopicTags(channel.forum_tags, data.tags), nsfw: data.nsfw === true };
        if (topic.title) {
          const blocked = yield checks.text(tx, perms, topic.title, { surface: 'message', channelId: channel.id });
          if (blocked) return blocked;
        }
      }

      const member = yield tx.prepare(`SELECT 1 FROM channel_members WHERE channel_id = ? AND user_id = ?${tx.sql.lock('share')}`).get(channel.id, user.id);
      if (!member || (yield tx.prepare('SELECT 1 FROM bans WHERE user_id = ?').get(user.id))) return refuse('Not a member of this channel');
      if (!user.isAdmin && !(yield perms.roleGateAllows(user.id, channel))) return refuse('This channel needs a role you do not hold');
      if (ephemeralTo) {
        // Here it would be a new topic, which is never stored and so could
        // never be opened. In a topic it goes with send-thread-message.
        if (channel.is_forum) return refuse('An ephemeral message cannot start a forum topic. Send it in the topic');
        if (!(yield tx.prepare('SELECT 1 FROM channel_members WHERE channel_id = ? AND user_id = ?').get(channel.id, ephemeralTo))) {
          return refuse('recipientId must be a member of this channel');
        }
      }

      // New accounts wait before posting (#5742): messages, forum topics,
      // attachments and DMs alike. A DM with yourself is notes, not a post.
      if (!channel.is_self_dm && (yield checks.youngAccount(tx, perms, channel.id))) return;

      // Auto-mod runs before the message is stored or sent. A blocked message
      // never reaches another client, which is the only way to stop the
      // passive IP leak from inline images and link previews. The checks read
      // exactly what will be stored, so clean it first.
      const surface = channel.is_dm ? 'dm' : 'message';
      content = sanitizeText(content.trim());
      for (const text of [content, parts.any ? botComponents.plainText(parts) : null]) {
        if (!text) continue;
        const blocked = yield checks.text(tx, perms, text, { surface, channelId: channel.id, markdown: true });
        if (blocked) return blocked;
      }

      if (channel.read_only === 1 && !user.isAdmin && !(yield perms.userHasPermission(user.id, 'read_only_override', channel.id))) {
        return refuse('This channel is read-only');
      }

      // @everyone, @here and @Role ping only from people allowed to mention
      // everyone; for anyone else the text stays and the ping is stopped.
      content = yield* pingSafeSteps(tx, perms, user, channel.id, content);
      const switches = messageFiles.switchRefusal(channel, content, user);
      if (switches) return refuse(switches);

      // Pictures and files sent with a text message come as a message of
      // their own, after the text used up the slow mode turn (#5342). Within
      // a minute of it they pass without waiting or counting. The flag comes
      // from the client, so it counts only for an attachment (after a persona
      // or Discord prefix).
      let bundledFile = false;
      if (data.bundled === true) {
        const bare = String(content || '').trim().replace(/^::\S+\s+/, '');
        const ferryTo = !channel.is_dm && ctx.parseFerryTarget?.(channel.id, bare, data.ferryDiscordUserId);
        bundledFile = mediaGroup.isMediaOnly(ferryTo ? ferryTo.body : bare) || !!(channel.is_dm && data.encrypted === true);
      }
      const slow = yield checks.slowMode(tx, perms, channel, { file: bundledFile });
      if (slow) return refuse(slow);

      // "/break " up front starts a new group of messages instead of joining
      // the one before (#5393). It never reaches storage.
      let breakChain = 0;
      const split = content.match(/^\s*\/break(?:\s+|\n)([\s\S]+)$/);
      if (split) {
        content = split[1];
        breakChain = 1;
      }

      // Self-destructing messages (src/selfDestruct.js), in channels only:
      // DMs burn after reading instead. Sending one takes send_self_destruct,
      // and as it is its sender deleting it, someone denied
      // delete_own_messages cannot.
      const destructAt = channel.is_dm ? null : selfDestruct.destructAtFromSeconds(data.destructSeconds);
      if (destructAt) {
        if (pg) return refuse(UNAVAILABLE);
        if (!user.isAdmin && !(yield perms.userHasPermission(user.id, 'send_self_destruct', channel.id))) {
          return refuse('You don\'t have permission to send self-destructing messages');
        }
        if (!user.isAdmin && (yield ownDeleteOverride(tx, user.id, ctx.getChannelRoleChain(channel.id)))?.allowed === 0) {
          return refuse('You don\'t have permission to send self-destructing messages');
        }
      }
      // Burn after reading, in DMs only, for up to five minutes (#5280).
      const burnAsked = parseInt(data.burnSeconds);
      const burnSeconds = channel.is_dm && Number.isFinite(burnAsked) && burnAsked >= 1 && burnAsked <= 300 ? burnAsked : 0;
      if (pg && (burnSeconds || data.highlight === true || data.ferryDiscordUserId || /^=>\S/.test(content.trim()))) {
        return refuse(UNAVAILABLE);
      }

      const trimmed = content.trim();
      const slash = data.isImage !== true && !/^\/uploads\b/i.test(trimmed) && !ephemeralTo ? parseSlash(trimmed) : null;
      if (slash) {
        const mayTts = slash.cmd === 'tts' && !!slash.arg && !!(yield perms.userHasPermission(user.id, 'use_tts'));
        let result = builtinSlash(slash.cmd, slash.arg, user.displayName, mayTts);
        // A bot's own command goes to the bot, which answers through its
        // webhook (SQLite; PostgreSQL has no bot commands yet).
        if (result === undefined) result = pg ? null : ctx.processSlashCommand(slash.cmd, slash.arg, user.displayName, channel.id, code);
        if (result?.botCommand) return;
        if (result) {
          const row = yield insertMessage(tx, { channelId: channel.id, userId: user.id, content: result.content, breakChain, destructAt, silent });
          const memberIds = yield* audience(tx, perms, channel);
          return () => {
            if (destructAt) selfDestruct.schedule(destructAt);
            const message = {
              id: row.lastInsertRowid, content: result.content, created_at: sentAt(row), ...author(),
              reply_to: null, replyContext: null, reactions: [], edited_at: null, thread: null,
              break_chain: breakChain || undefined, destruct_at: destructAt || undefined, silent: silent ? true : undefined,
            };
            if (result.tts) message.tts = true;
            delivered(channel, memberIds, message, {
              push: destructAt ? '🔥 Sent a self-destructing message' : result.content, silent,
            });
          };
        }
      }

      content = sanitizeText(content.trim());
      if (!content && !parts.any) return;

      // A reply names a message in this channel. A self destructing message
      // takes no replies, so nothing outlives it.
      let reply = null;
      if (isInt(data.replyTo)) {
        reply = yield tx.prepare(`${REPLY_CONTEXT_SELECT}
          WHERE m.id = ? AND m.channel_id = ? AND m.destruct_at IS NULL ${timedOut}
          ${tx.sql.lock('share', 'm')}`).get(data.replyTo, channel.id);
      }

      if (ephemeralTo) {
        return () => bots.sendEphemeral({ code, channelId: channel.id, recipientId: ephemeralTo, content, parts, fields: {
          reply_to: reply?.id ?? null, replyContext: toReplyContext(reply),
          break_chain: breakChain || undefined, silent: silent ? true : undefined,
        } });
      }

      const persona = yield* findPersona(tx, content);
      if (persona) content = persona.body;

      // A Discord target ("=>Server#channel hi", Discord bridge) is kept in
      // ferry_target, out of the text, after the persona so the two prefixes
      // compose. SQLite only.
      let ferryTarget = null;
      let ferryLabel = null;
      if (!channel.is_dm && ctx.parseFerryTarget) {
        ferryTarget = ctx.parseFerryTarget(channel.id, content, data.ferryDiscordUserId);
        if (ferryTarget) {
          content = ferryTarget.body;
          ferryLabel = ferryTarget.dm ? 'dm' : `${ferryTarget.link.guild_name || 'Discord'}#${ferryTarget.link.discord_channel_name || ''}`;
          // An addressed message with nothing after the target is a typo.
          if (!content) return refuse('Add a message after the Discord target');
        }
      }

      const e2eFiles = channel.is_dm && data.encrypted === true ? yield* messageFiles.sealedFiles(tx, data.files, user.id) : null;
      const row = yield insertMessage(tx, {
        channelId: channel.id, userId: user.id, content, replyTo: reply?.id ?? null, burnSeconds,
        personaId: persona?.id ?? null, personaUsername: persona?.name ?? null, personaAvatar: persona?.avatar ?? null,
        breakChain, ferryLabel, e2eFiles, destructAt, silent,
        topicTitle: topic?.title ?? null, topicTags: topic?.tags.length ? JSON.stringify(topic.tags) : null, topicNsfw: topic?.nsfw ? 1 : 0,
      });
      const id = row.lastInsertRowid;
      const appliedTags = yield* applyTags(tx, perms, channel, id, content, data);
      const message = {
        id, content,
        title: topic?.title || undefined, tags: topic?.tags.length ? topic.tags : undefined, nsfw: topic?.nsfw || undefined,
        created_at: sentAt(row), ...author(persona),
        reply_to: reply?.id ?? null, replyContext: toReplyContext(reply),
        reactions: [], edited_at: null, thread: null,
        burn_seconds: burnSeconds || undefined, destruct_at: destructAt || undefined,
        persona_id: persona?.id || undefined, persona_username: persona?.name || undefined, persona_avatar: persona?.avatar || undefined,
        real_username: persona ? user.displayName : undefined,
        break_chain: breakChain || undefined, ferry_target: ferryLabel || undefined,
        attachmentTags: appliedTags.length ? appliedTags : undefined,
        silent: silent ? true : undefined,
      };
      // Sent as an official message (src/messageHighlights.js), when allowed.
      // The message is stored by now, so a failure here only drops the mark.
      if (data.highlight === true && !channel.is_dm && !persona) {
        try {
          if (user.isAdmin || ctx.userHasPermission(user.id, 'highlight_messages', channel.id)) {
            message.highlight = highlights.mark(db, { messageId: id, userId: user.id, channelId: channel.id, getUserHighestRole: ctx.getUserHighestRole });
          }
        } catch (err) {
          console.warn('[highlight] could not mark a new message:', err.message);
        }
      }
      if (parts.any) {
        botComponents.record(db, id, parts);
        if (parts.embeds?.length) message.embeds = parts.embeds;
        if (parts.components?.length) message.components = parts.components;
      }
      // Sent from the Quote action: the quote leads back to its message.
      if (isInt(data.quoteOf)) {
        const quoteOf = yield* quotes.recordSteps(tx, { messageId: id, quoteOf: data.quoteOf, channelId: channel.id });
        if (quoteOf) message.quoteOf = quoteOf;
      }
      const memberIds = yield* audience(tx, perms, channel);

      return () => {
        if (destructAt) selfDestruct.schedule(destructAt);
        // Burn messages must not show their text in a push notification: the
        // recipient has to reveal them. Nor self-destructing ones, as a
        // notification outlives the message on the phone.
        delivered(channel, memberIds, message, {
          push: burnSeconds > 0 ? '🔥 Sent a burn message' : destructAt ? '🔥 Sent a self-destructing message' : content,
          pushName: persona?.name, pingText: content, silent,
          replyToUserId: socket.replyPing !== false ? message.replyContext?.user_id : null,
        });
        // After the broadcast: the Haven message is sent and stored, so a slow
        // or broken Discord never holds up the channel. A self-destructing
        // message is not bridged, as its Discord copy would stay.
        if (!channel.is_dm && !destructAt) {
          ctx.ferryRelay?.({
            channelId: channel.id, user, body: content, havenMessageId: Number(id), replyTo: reply?.id ?? null,
            target: ferryTarget, personaUsername: persona?.name ?? null, personaAvatar: persona?.avatar ?? null,
            notify: msg => tell(msg),
            // Every top-level message in a forum is a topic, and goes to a
            // paired Discord forum as a new post.
            topic: channel.is_forum ? { id, title: topic.title, tags: topic.tags, nsfw: topic.nsfw } : null,
          });
        }
      };
    }, err => {
      console.error('send-message error:', err.code || err.message);
      tell('Failed to send message. Please try again');
    });
  });

  const sentAt = row => (row.created_at ? utcStamp(row.created_at) : new Date().toISOString());

  // A stored message goes to the channel, to push and to outgoing webhooks,
  // and the sender has read up to it.
  function delivered(channel, memberIds, message, { push, pushName, pingText, silent, replyToUserId = null }) {
    const user = socket.user;
    const code = channel.code;
    // Only sockets that still have access hear it, the sender's included.
    if (pg) socket.join(`channel:${code}`);
    toRoom(code, memberIds, 'new-message', { channelCode: code, message });
    ctx.sendPushNotifications?.(channel.id, code, channel.name, user.id, pushName || user.displayName, push,
      { replyToUserId, pingText, silent: !!silent });
    ctx.fireWebhookCallbacks?.(channel.id, code, message);
    return readPositions.advance(user.id, channel.id, message.id)
      .catch(() => { /* only the sender's own unread marker; it catches up on their next read */ });
  }

  // ── Message history ─────────────────────────────────────
  on('get-messages', data => {
    if (!data || typeof data !== 'object') return;
    const code = typeof data.code === 'string' ? data.code.trim() : '';
    if (!CODE.test(code)) return;
    const before = isInt(data.before) ? data.before : null;
    const after = isInt(data.after) ? data.after : null;
    const around = isInt(data.around) ? data.around : null;
    const limit = isInt(data.limit) && data.limit > 0 && data.limit <= 100 ? data.limit : 80;
    const user = socket.user;

    return steps(function* () {
      const channel = yield db.prepare('SELECT * FROM channels WHERE code = ?').get(code);
      if (!channel) return;
      const perms = permissionsFor(db);
      const outside = yield* reaches(db, perms, channel);
      if (outside) return tell(outside);
      if (pg && channel.is_group) return tell(GROUPS_UNAVAILABLE);

      const floor = pg ? 0 : groupHistoryFloor(db, channel, user.id);
      // A link can point at a thread reply (or a reply in a forum topic),
      // which never shows in the channel itself. Centre the window on the
      // reply's parent instead and say which reply was asked for, so the app
      // opens the thread at it.
      let threadReply = null;
      let center = around;
      if (around) {
        const row = yield db.prepare(`SELECT thread_id FROM messages m WHERE id = ? AND channel_id = ? AND id > ? ${timedOut}`).get(around, channel.id, floor);
        if (row && row.thread_id) {
          threadReply = { parentId: row.thread_id, messageId: around };
          center = row.thread_id;
        }
      }

      // One run of the channel's messages, oldest or newest first.
      const page = (index, where, order, params, count = null) => db.prepare(`
        SELECT ${HISTORY_COLUMNS}
        FROM messages m ${index} LEFT JOIN users u ON m.user_id = u.id
        WHERE m.channel_id = ? ${where} ${timedOut}
        ORDER BY m.created_at ${order}, m.id ${order}${count === null ? '' : ' LIMIT ?'}
      `).all(channel.id, ...params, ...(count === null ? [] : [count]));
      let messages;
      if (channel.is_forum) {
        messages = yield* forumTopics(db, channel, user, { ...topicList(data), around: center });
      } else if (before) {
        messages = yield page(feedIndex, 'AND m.id < ? AND m.id > ? AND m.thread_id IS NULL', 'DESC', [before, floor], limit);
      } else if (after) {
        messages = yield page('', 'AND m.id > ? AND m.thread_id IS NULL', 'ASC', [Math.max(after, floor)], limit);
      } else if (around) {
        const half = Math.floor(limit / 2);
        const earlier = yield page(feedIndex, 'AND m.id < ? AND m.id > ? AND m.thread_id IS NULL', 'DESC', [center, floor], half);
        const target = yield page('', 'AND m.id = ? AND m.id > ?', 'ASC', [center, floor]);
        const later = yield page('', 'AND m.id > ? AND m.thread_id IS NULL', 'ASC', [Math.max(center, floor)], half);
        messages = [...earlier.reverse(), ...target, ...later];
      } else {
        messages = yield page(feedIndex, 'AND m.id > ? AND m.thread_id IS NULL', 'DESC', [floor], limit);
      }

      const enriched = yield* decorate(db, channel, messages);
      if (channel.is_forum) yield* decorateTopics(db, channel, user, enriched);

      // The reader's last-read position, for the "NEW MESSAGES" divider.
      const read = yield db.prepare('SELECT last_read_message_id FROM read_positions WHERE user_id = ? AND channel_id = ?').get(user.id, channel.id);
      const pinned = yield db.prepare('SELECT COUNT(*) as cnt FROM pinned_messages WHERE channel_id = ? AND message_id > ?').get(channel.id, floor);
      socket.emit('message-history', {
        channelCode: code,
        messages: (after || around) ? enriched : enriched.reverse(),
        lastReadMessageId: read ? read.last_read_message_id : 0,
        pinnedCount: Number(pinned.cnt),
        ...(around ? { around: center } : {}),
        ...(threadReply ? { threadReply } : {}),
      });
    });
  });

  const marks = ids => ids.map(() => '?').join(',');

  // What a page of history carries besides the rows: reply banners,
  // reactions, pins, official marks, quotes, bots, role menus, polls,
  // attachment tags, thread chips, welcome names and personas.
  function* decorate(tx, channel, messages) {
    const user = socket.user;
    const ids = messages.map(m => m.id);
    const replyIds = [...new Set(messages.filter(m => m.reply_to).map(m => m.reply_to))];
    const replies = new Map();
    if (replyIds.length) {
      for (const row of yield tx.prepare(`${REPLY_CONTEXT_SELECT}
        WHERE m.id IN (${marks(replyIds)}) AND m.channel_id = ? ${timedOut}
      `).all(...replyIds, channel.id)) replies.set(row.id, toReplyContext(row));
    }

    const reactions = new Map();
    const votes = new Map();
    const roleMenus = new Map();
    const tags = new Map();
    let pins = new Set();
    let marked = new Map();
    let quoted = new Map();
    let botAuthors = new Set();
    if (ids.length) {
      for (const r of yield tx.prepare(`
        SELECT r.message_id, r.emoji, r.user_id, COALESCE(u.display_name, u.username) as username
        FROM reactions r JOIN users u ON r.user_id = u.id
        WHERE r.message_id IN (${marks(ids)}) ORDER BY r.id
      `).all(...ids)) {
        if (!reactions.has(r.message_id)) reactions.set(r.message_id, []);
        reactions.get(r.message_id).push({ emoji: r.emoji, user_id: r.user_id, username: r.username });
      }
      // Reactions made on Discord (the bridge is SQLite only).
      if (!pg) ferryReactions.mergeInto(tx, ids, reactions);
      pins = new Set((yield tx.prepare(`SELECT message_id FROM pinned_messages WHERE message_id IN (${marks(ids)})`).all(...ids)).map(r => r.message_id));
      marked = yield* highlights.lookupSteps(tx, ids);
      quoted = yield* quotes.lookupSteps(tx, ids);
      botAuthors = yield* botIdSteps(tx, messages.map(m => m.user_id));
      // Role menus are SQLite only until roles are on PostgreSQL.
      if (ctx.buildRoleMenu) {
        for (const r of yield tx.prepare(`SELECT message_id, title, data FROM role_menus WHERE message_id IN (${marks(ids)})`).all(...ids)) {
          const menu = ctx.buildRoleMenu(r, user.id);
          if (menu) roleMenus.set(r.message_id, menu);
        }
      }
      const polls = messages.filter(m => m.poll_data).map(m => m.id);
      if (polls.length) {
        for (const vote of yield pollVotes(tx, polls)) {
          if (!votes.has(vote.message_id)) votes.set(vote.message_id, []);
          votes.get(vote.message_id).push(vote);
        }
      }
      // Every tag across a message's attachments, in one list per message
      // for its footer.
      for (const r of yield tx.prepare(`
        SELECT at.message_id, ut.name
        FROM attachment_tags at JOIN upload_tags ut ON ut.id = at.tag_id
        WHERE at.message_id IN (${marks(ids)}) ORDER BY ut.name_norm
      `).all(...ids)) {
        if (!tags.has(r.message_id)) tags.set(r.message_id, []);
        if (!tags.get(r.message_id).includes(r.name)) tags.get(r.message_id).push(r.name);
      }
    }

    // Thread chips, and the replies you have not seen in the chat threads
    // you follow (threadNotify.js). Forum topics show a dot instead.
    const scope = pg ? channel.id : undefined;
    const threads = yield threadSummaries(tx, ids, scope);
    const threadNew = !channel.is_forum && threads.size > 0
      ? yield threadNotify.newCounts(tx, user.id, messages.filter(m => threads.has(m.id)).map(m => ({ id: m.id, userId: m.user_id })), scope)
      : null;
    // The login name a welcome message greets, so the app can link it to the
    // member's profile. Login names never change, so it still matches.
    const welcomeIds = [...new Set(messages.filter(m => m.type === 'welcome' && m.user_id).map(m => m.user_id))];
    const welcomeNames = new Map(welcomeIds.length
      ? (yield tx.prepare(`SELECT id, username FROM users WHERE id IN (${marks(welcomeIds)})`).all(...welcomeIds)).map(u => [u.id, u.username])
      : []);

    const enriched = messages.map(m => {
      const obj = { ...m };
      if (m.type === 'welcome' && welcomeNames.has(m.user_id)) obj.welcomeName = welcomeNames.get(m.user_id);
      // Border fit and animation policy travel with the message, so they
      // show when the author is offline.
      obj.borderTransform = parseBorderTransform(m.border_transform);
      delete obj.border_transform;
      obj.animateProfile = m.animate_profile || 'trigger';
      delete obj.animate_profile;
      if (obj.created_at) obj.created_at = utcStamp(obj.created_at);
      if (obj.edited_at) obj.edited_at = utcStamp(obj.edited_at);
      obj.replyContext = m.reply_to ? (replies.get(m.reply_to) || null) : null;
      obj.reactions = reactions.get(m.id) || [];
      if (roleMenus.has(m.id)) obj.roleMenu = roleMenus.get(m.id);
      obj.pinned = pins.has(m.id);
      obj.is_archived = !!m.is_archived;
      if (m.silent) obj.silent = true; else delete obj.silent;
      if (m.type === 'missed_call') obj.system = true;
      if (marked.has(m.id)) obj.highlight = marked.get(m.id);
      if (quoted.has(m.id)) obj.quoteOf = quoted.get(m.id);
      if (botAuthors.has(m.user_id)) obj.bot = true;
      obj.thread = threads.get(m.id) || null;
      if (threadNew && obj.thread && threadNew.has(m.id)) obj.thread = { ...obj.thread, newCount: threadNew.get(m.id) };
      if (tags.get(m.id)?.length) obj.attachmentTags = tags.get(m.id);
      // Sent only when set, so ordinary messages carry nothing extra.
      if (m.nsfw) obj.nsfw = true; else delete obj.nsfw;
      // A poll that does not parse goes out as a plain message.
      const poll = m.poll_data ? parsePoll(m.poll_data) : null;
      delete obj.poll_data;
      if (poll) {
        const cast = votes.get(m.id) || [];
        obj.poll = { ...poll, votes: pollVotesView(poll, cast, user.id), totalVotes: cast.length };
      }
      // A persona's name and picture win over the member's own; the real
      // name stays for the "@name" hint mods see (#86, #5349). Webhook and
      // imported messages are other kinds of message entirely.
      if (m.persona_id && !m.is_webhook && !m.imported_from) {
        obj.persona_username = m.persona_username || null;
        obj.persona_avatar = m.persona_avatar || null;
        obj.username = m.persona_username || m.real_username || obj.username;
        obj.avatar = m.persona_avatar || null;
        obj.avatar_shape = 'circle';
        obj.border = null; obj.borderTransform = null; obj.animateProfile = 'trigger';
      }
      return obj;
    });
    yield* showBots(tx, channel.id, enriched);
    return enriched;
  }

  // ── Typing indicator ────────────────────────────────────
  // The channel on screen, or a DM or group chat you are in: those are typed
  // in from the pop-out too, without being the channel on screen.
  on('typing', data => {
    if (!data || typeof data !== 'object' || !isString(data.code, 8, 8)) return;
    const { code } = data;
    const user = socket.user;
    return steps(function* () {
      if (code !== socket.currentChannel && !(yield db.prepare(`SELECT 1 FROM channels c
        JOIN channel_members m ON m.channel_id = c.id AND m.user_id = ?
        WHERE c.code = ? AND c.is_dm = 1`).get(user.id, code))) return;
      const payload = { channelCode: code, userId: user.id, username: user.displayName };
      if (!pg) return socket.to(`channel:${code}`).emit('user-typing', payload);
      // On PostgreSQL only the people who may still see the channel, and only
      // while the typist can.
      const channel = yield db.prepare('SELECT * FROM channels WHERE code = ?').get(code);
      if (!channel || channel.is_group) return;
      const memberIds = yield* audience(db, permissionsFor(db), channel);
      if (!memberIds.has(user.id)) return;
      memberIds.delete(user.id);
      toRoom(code, memberIds, 'user-typing', payload);
    });
  });

  // Whether this device notifies the author of a message it replies to.
  on('reply-ping', data => {
    if (data && typeof data.on === 'boolean') socket.replyPing = data.on;
  });

  // ── Direct messages ─────────────────────────────────────
  on('start-dm', data => {
    if (!data || typeof data !== 'object') return;
    const user = socket.user;
    // (#5381) Guests have no E2E key (no password, so no key to wrap one
    // with), so their DMs could not be encrypted.
    if (user.isGuest) return tell('Guests cannot send direct messages');
    const targetId = isInt(data.targetUserId) ? data.targetUserId : null;
    if (!targetId) return;
    const isSelfDm = targetId === user.id;
    const checks = ctx.postingChecks(socket);

    return deliverSteps(db, function* (tx) {
      // Lock the two accounts in id order: opens in opposite directions, and
      // starts by one person that share the hourly cap, wait for each other.
      yield tx.prepare(`SELECT id FROM users WHERE id IN (?, ?) ORDER BY id${tx.sql.lock('noKeyUpdate')}`).all(user.id, targetId);
      if (!isSelfDm && !(yield directMessages.target(tx, user.id))) return refuse('Your account cannot start a conversation');
      const target = yield directMessages.target(tx, targetId);
      if (!target) return refuse('User not found');
      const dmTarget = { id: target.id, username: target.username };
      const existing = yield directMessages.existing(tx, user.id, targetId);
      if (existing) {
        return () => {
          socket.join(`channel:${existing.code}`);
          socket.emit('dm-opened', { id: existing.id, code: existing.code, name: existing.name, is_dm: 1, is_self_dm: isSelfDm ? 1 : 0, dm_target: dmTarget });
        };
      }
      if (!isSelfDm) {
        const perms = permissionsFor(tx);
        if (yield checks.youngAccount(tx, perms, null)) return;
        // Someone who may not see the server's members cannot open a new
        // conversation with one of them (#5931). One that already exists
        // was answered above.
        const sees = pg ? yield* seesMember(tx, perms, user, targetId) : ctx.memberView.canSeeMember(user, targetId);
        if (!sees) return refuse('You cannot message this person yet.');
        if (!user.isAdmin && Number((yield directMessages.recentCount(tx, user.id)).n) >= NEW_DMS_PER_HOUR) {
          return refuse('You have started a lot of new conversations in the last hour. Try again later.');
        }
      }
      let created = null;
      for (let attempt = 0; !created; attempt++) {
        if (attempt === 8) throw new Error('Unable to generate a unique channel code');
        const code = yield* uniqueCodeSteps(tx, ctx.generateChannelCode);
        const row = yield directMessages.create(tx, code, user.id, isSelfDm);
        if (row) created = { id: row.lastInsertRowid, code };
      }
      yield directMessages.join(tx, created.id, user.id);
      // A DM with yourself has one member.
      if (!isSelfDm) yield directMessages.join(tx, created.id, targetId);
      return () => {
        const room = `channel:${created.code}`;
        socket.join(room);
        socket.emit('dm-opened', { id: created.id, code: created.code, name: 'DM', is_dm: 1, is_self_dm: isSelfDm ? 1 : 0, dm_target: dmTarget });
        // Every device of both people needs the room before the first message.
        for (const [, s] of io.of('/').sockets) {
          if (s === socket || !s.user || (s.user.id !== user.id && s.user.id !== targetId)) continue;
          s.join(room);
          if (!isSelfDm && s.user.id === targetId) {
            s.emit('dm-opened', { id: created.id, code: created.code, name: 'DM', is_dm: 1, dm_target: { id: user.id, username: user.displayName } });
          }
        }
      };
    }, err => {
      console.error('Start DM error:', err.code || err.message);
      tell('Failed to create DM');
    });
  });
};
