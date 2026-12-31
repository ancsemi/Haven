'use strict';

// What a webhook or bot does with messages over HTTP, on SQLite and
// PostgreSQL: posting one (in its channel, in a thread, or shown to one
// person), deleting one or the last few, and playing a sound. Changing a
// message is in webhookEdit.js, files sent along in webhookFiles.js.
//
// Each request looks the webhook up inside the transaction that writes, so
// one that was switched off, or whose maker lost the channel, writes nothing.

const { getDb } = require('../database');
const { run, transactionSteps, inOrder } = require('../db/transactionSteps');
const { threadHistoryVisible } = require('../db/messageThreads');
const { REPLY_CONTEXT_SELECT } = require('../db/messagePosting');
const { sanitizeText, toReplyContext, utcStamp } = require('../socketHandlers/helpers');
const { cleanWebhookName, cleanWebhookAvatarUrl } = require('../webhookFields');
const { applyWebhookRules } = require('../webhookRules');
const { roleGateAllows } = require('../roleGate');
const { takeSilent } = require('../silentMessages');
const { threadExtras } = require('../forumBlog');
const { auditHttp } = require('../httpAudit');
const { collectUploadRelPaths, relocateUnreferencedUploads } = require('../uploadRecords');
const threadNotify = require('../threadNotify');
const botComponents = require('../botComponents');
const protectedMessages = require('../protectedMessages');
const { Refusal, answered, audienceOf, tell } = require('./webhookRequest');

const NOT_FOUND = 'Webhook not found or inactive';
const positive = value => {
  const n = parseInt(value, 10);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
};
// PostgreSQL's history does not show messages that are timed to disappear.
const shown = db => (db.kind === 'postgres' ? `AND ${threadHistoryVisible('m')}` : '');

module.exports = function registerWebhookMessages({
  app, express, webhookLimiter, webhookBody, webhookFiles, findWebhook, botModAuth, modDenied, builtinSounds, getRuntime, getIo,
}) {
  function* knownWebhook(db, token) {
    const webhook = yield findWebhook(token, db);
    if (!webhook) throw new Refusal(404, NOT_FOUND);
    return webhook;
  }

  // ── Posting ─────────────────────────────────────────────

  // Everything about a post but storing it: the webhook, the message as
  // people get it, and its embeds and buttons.
  function* compose(db, token, body, hasFiles) {
    const webhook = yield* knownWebhook(db, token);
    // A bot can post silently too: "silent": true, or "@silent" up front.
    const picked = takeSilent(typeof body.content === 'string' ? body.content.trim() : '', body.silent);
    let content = sanitizeText(picked.content.trim());
    // Embeds, buttons and dropdowns (src/botComponents.js), in Discord's shapes.
    const parts = botComponents.clean(body);
    if (parts.error) throw new Refusal(400, parts.error);
    const hasParts = !!(parts.embeds?.length || parts.components?.length);
    if ((!content && !hasFiles && !hasParts) || content.length > 4000) {
      throw new Refusal(400, hasFiles || hasParts ? 'Content max 4000 chars' : 'Content required (max 4000 chars)');
    }

    // Optional overrides per-message
    const username = (typeof body.username === 'string' && cleanWebhookName(sanitizeText(body.username))) || webhook.name;
    // Only this server's uploads or https images (loaded through the media
    // proxy), never a plain http or other scheme URL every reader fetches.
    const avatar = (typeof body.avatar_url === 'string' ? cleanWebhookAvatarUrl(body.avatar_url) : webhook.avatar_url) || null;

    // Optional thread_id: post as a reply inside a thread (#5706). The parent
    // has to be a top-level message in this bot's channel.
    let threadId = null;
    if (body.thread_id !== undefined && body.thread_id !== null) {
      threadId = positive(body.thread_id);
      const parent = threadId && (yield db.prepare(`SELECT m.id FROM messages m
        WHERE m.id = ? AND m.channel_id = ? AND m.thread_id IS NULL ${shown(db)}${db.sql.lock('noKeyUpdate', 'm')}`).get(threadId, webhook.channel_id));
      if (!parent) throw new Refusal(400, 'thread_id must be a top-level message in this bot\'s channel');
    }
    // Optional reply_to: a message in the same channel (3.13.0), and for a
    // thread reply, in that same thread.
    let reply = null;
    if (positive(body.reply_to)) {
      reply = yield db.prepare(`${REPLY_CONTEXT_SELECT} WHERE m.id = ? AND m.channel_id = ? ${threadId ? 'AND m.thread_id = ?' : ''} ${shown(db)}`)
        .get(positive(body.reply_to), webhook.channel_id, ...(threadId ? [threadId] : []));
    }

    // The rules the person who made the bot is under (src/webhookRules.js).
    const ruled = yield applyWebhookRules(db, getRuntime(), webhook, { content, extra: [username, parts.embeds, parts.components], threadId });
    if (ruled.error) throw new Refusal(ruled.status, ruled.error);
    content = ruled.content;

    // Shown to one person in the channel and never stored.
    const ephemeral = body.ephemeral === true;
    let recipientId = null;
    if (ephemeral) {
      if (hasFiles) throw new Refusal(400, 'Files cannot be sent with ephemeral');
      // In a forum it goes in a topic: on its own it would be a new topic,
      // which is never stored and so could never be opened.
      if (webhook.is_forum && !threadId) {
        throw new Refusal(400, 'An ephemeral message cannot start a forum topic. Send it with thread_id');
      }
      recipientId = positive(body.recipient_id);
      if (!recipientId) throw new Refusal(400, 'recipient_id is required when ephemeral is true');
      if (!(yield* inChannel(db, webhook, recipientId))) throw new Refusal(400, 'recipient_id must be a member of this channel');
    }

    const message = {
      id: null,
      content,
      created_at: new Date().toISOString(),
      username: `[BOT] ${username}`,
      user_id: null,
      avatar,
      avatar_shape: 'square',
      reply_to: reply ? reply.id : null,
      // The client shows the message replied to above this one.
      replyContext: reply ? toReplyContext({ ...reply, content: (reply.content || '').slice(0, 200) }) : null,
      reactions: [],
      is_webhook: true,
      webhook_name: username,
      ephemeral,
      recipient_id: recipientId,
      thread_id: threadId,
      silent: picked.silent || undefined,
    };
    if (parts.embeds?.length) message.embeds = parts.embeds;
    if (parts.components?.length) message.components = parts.components;
    return { webhook, message, parts, hasParts };
  }

  function* inChannel(db, webhook, userId) {
    const member = yield db.prepare(`SELECT u.is_admin FROM channel_members cm JOIN users u ON u.id = cm.user_id
      WHERE cm.channel_id = ? AND cm.user_id = ?`).get(webhook.channel_id, userId);
    if (!member) return false;
    // On SQLite losing the channel's role ends the membership.
    return db.kind !== 'postgres' || !!member.is_admin || (yield roleGateAllows(db, userId, { id: webhook.channel_id, role_gate: webhook.role_gate }));
  }

  // Stores the message and says who hears what about it.
  function* store(tx, { webhook, message, parts, hasParts }) {
    const threadId = message.thread_id;
    const saved = yield tx.prepare(`INSERT INTO messages
      (channel_id, user_id, content, is_webhook, webhook_username, webhook_avatar, reply_to, thread_id, webhook_id, silent)
      VALUES (?, NULL, ?, 1, ?, ?, ?, ?, ?, ?) RETURNING id`)
      .get(webhook.channel_id, message.content, message.webhook_name, message.avatar, message.reply_to, threadId, webhook.id, message.silent ? 1 : 0);
    message.id = saved.id;
    if (hasParts) yield botComponents.record(tx, message.id, parts);
    const channelCode = webhook.channel_code;
    const audience = yield* audienceOf(tx, getRuntime(), webhook);
    if (!threadId) return { audience, events: [['new-message', { channelCode, message }]] };
    // A thread reply: the same two events a person's thread reply sends.
    return {
      audience,
      events: [
        ['new-thread-message', { channelCode, parentId: threadId, message, followerIds: yield* followersOf(tx, webhook, threadId) }],
        ['thread-updated', { channelCode, parentId: threadId, thread: yield* threadNow(tx, webhook, threadId) }],
      ],
    };
  }

  function* followersOf(tx, webhook, threadId) {
    if (tx.kind !== 'postgres') return threadNotify.followerIds(tx, threadId);
    const allowed = [];
    for (const id of yield threadNotify.followerIds(tx, threadId, webhook.channel_id)) {
      if (yield* inChannel(tx, webhook, id)) allowed.push(id);
    }
    return allowed;
  }

  function* threadNow(tx, webhook, threadId) {
    const { count } = yield tx.prepare(`SELECT COUNT(*) AS count FROM messages m WHERE m.thread_id = ? ${shown(tx)}`).get(threadId);
    const last = yield tx.prepare(`SELECT m.id, m.created_at FROM messages m WHERE m.thread_id = ? ${shown(tx)} ORDER BY m.created_at DESC, m.id DESC LIMIT 1`).get(threadId);
    const participants = yield tx.prepare(`
      SELECT CASE WHEN m.is_webhook = 1 THEN '[BOT] ' || COALESCE(m.webhook_username, 'Bot')
                  ELSE COALESCE(m.webhook_username, u.display_name, u.username) END AS username,
             COALESCE(m.webhook_avatar, u.avatar) AS avatar
      FROM messages m LEFT JOIN users u ON m.user_id = u.id
      WHERE m.thread_id = ? ${shown(tx)}
      GROUP BY 1, 2 ORDER BY MAX(m.created_at) DESC, MAX(m.id) DESC LIMIT 5
    `).all(threadId);
    return {
      count, lastReplyAt: utcStamp(last.created_at), lastReplyId: last.id, senderId: null, participants,
      // A bot's reply is always a comment in a blog-mode forum (#5742).
      ...yield* threadExtras(tx, webhook.channel_id, threadId),
    };
  }

  app.post('/api/webhooks/:token', webhookLimiter, webhookBody, answered(async (req, res) => {
    const { token } = req.params;
    if (token.length !== 64) throw new Refusal(400, 'Invalid token');
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const files = Array.isArray(req.webhookFiles) ? req.webhookFiles : [];
    const db = getDb();
    const io = getIo();

    if (body.ephemeral === true) {
      const { webhook, message, parts } = await run(db, compose(db, token, body, files.length > 0));
      const threadId = message.thread_id;
      // Kept in memory for its buttons and edits (src/botComponents.js).
      const kept = botComponents.keepEphemeral({
        webhookId: webhook.id, recipientId: message.recipient_id, channelId: webhook.channel_id, code: webhook.channel_code, threadId,
        content: message.content, embeds: parts.embeds || [], components: parts.components || [],
      });
      message.id = kept.id;
      // A thread reply arrives the way a stored one does, for the thread panel.
      const event = threadId ? 'new-thread-message' : 'new-message';
      const delivered = !!io && botComponents.toEphemeral(io, kept, event, { channelCode: webhook.channel_code, parentId: threadId || undefined, message }) > 0;
      return res.json({ success: true, ephemeral: true, message_id: kept.id, recipient_id: message.recipient_id, delivered, ...(threadId ? { thread_id: threadId } : {}) });
    }

    // Files are stored only once everything else checked out, each on its own
    // line after the text, the way the app sends a picture with a caption.
    let lines = [];
    if (files.length) {
      const { webhook } = await run(db, compose(db, token, body, true));
      let stored;
      try {
        stored = await webhookFiles.store(files, webhook);
      } catch (err) {
        console.warn('[webhook-files] storing failed:', err.message);
        throw new Refusal(500, 'Failed to store the upload');
      }
      if (stored.error) throw new Refusal(400, stored.error);
      lines = stored.lines;
    }

    const runtime = getRuntime();
    async function save() {
      const post = await transactionSteps(db, function* (tx) {
        const composed = yield* compose(tx, token, body, files.length > 0);
        composed.message.content = [composed.message.content, ...lines].filter(Boolean).join('\n');
        return { ...composed, ...yield* store(tx, composed) };
      });
      for (const [event, payload] of post.events) tell(io, post.audience, event, payload);
      return post;
    }
    const threadId = positive(body.thread_id);
    let post;
    try {
      // On PostgreSQL, a thread someone is opening right now gets this either
      // in what it loads or after it.
      post = await (threadId && runtime?.inThreadOrder ? runtime.inThreadOrder(threadId, save) : save());
    } catch (err) {
      // Refused after its files were stored: no message shows them.
      if (lines.length) await relocateUnreferencedUploads(db, collectUploadRelPaths(lines));
      throw err;
    }
    const { webhook, message, parts } = post;
    // Phones, and browsers with push on, are told as for a member's message.
    // Bot posts never pushed, and a browser with push on leaves its pop-ups
    // to the push, so those people heard nothing at all.
    if (io && !message.thread_id && runtime?.sendPushNotifications) {
      runtime.sendPushNotifications(webhook.channel_id, webhook.channel_code, webhook.channel_name, 0, message.webhook_name,
        message.content || botComponents.summary(parts.embeds), { silent: !!message.silent, replyToUserId: message.replyContext?.user_id || undefined });
    }
    res.json({ success: true, message_id: message.id, ...(message.thread_id ? { thread_id: message.thread_id } : {}) });
  }, 'Failed to post the message'));

  // ── Deleting ────────────────────────────────────────────

  // Someone else's message needs the bot's maker to still hold
  // delete_message here, as for the kick, ban and mute routes.
  function* mayModerate(db, webhook) {
    const auth = yield botModAuth(webhook, 'delete_message', webhook.channel_id, db);
    if (!auth) throw new Refusal(403, modDenied);
    return auth.user;
  }
  const messageLog = () => getRuntime()?.messageLog;

  function* removeOne(tx, token, id) {
    const webhook = yield* knownWebhook(tx, token);
    if (!id) throw new Refusal(400, 'Invalid message ID');
    const msg = yield tx.prepare(`SELECT m.id, m.content, m.user_id, m.is_webhook, m.webhook_id, m.webhook_username FROM messages m
      WHERE m.id = ? AND m.channel_id = ?${tx.sql.lock('update', 'm')}`).get(id, webhook.channel_id);
    if (!msg) throw new Refusal(404, 'Message not found in this channel');
    // A bot deletes its own messages. Anyone else's, people's or another
    // bot's, needs a bot with moderation permission, like the bulk delete.
    const own = !!msg.is_webhook && msg.webhook_id === webhook.id;
    if (!own && !webhook.can_moderate) throw new Refusal(403, 'This bot can only delete its own messages');
    const actor = own ? null : yield* mayModerate(tx, webhook);
    const protection = yield protectedMessages.protectionFor(tx, id);
    if (protection?.kept) throw new Refusal(409, protection.is_archived ? protectedMessages.REFUSAL : protectedMessages.THREAD_REFUSAL);

    const replies = yield tx.prepare('SELECT content FROM messages WHERE thread_id = ?').all(id);
    const author = own ? null : yield tx.prepare('SELECT COALESCE(display_name, username) AS name FROM users WHERE id = ?').get(msg.user_id);
    // For bot accounts that hear of deletes (src/messageLog.js).
    const logged = messageLog()?.capture(webhook.channel_id, [id]);
    yield tx.prepare('DELETE FROM pinned_messages WHERE message_id = ?').run(id);
    yield tx.prepare('DELETE FROM reactions WHERE message_id = ?').run(id);
    yield tx.prepare('DELETE FROM messages WHERE id = ?').run(id);
    return {
      webhook, actor, logged, deleted: [id], contents: [msg.content, ...replies.map(r => r.content)],
      audience: yield* audienceOf(tx, getRuntime(), webhook),
      audit: ['message_delete', {
        target_type: 'message', target_id: id, target_name: author?.name || msg.webhook_username || null,
        details: { channel: webhook.channel_name, via: `bot ${webhook.name}` },
      }],
    };
  }

  // The last messages in the channel and their replies. Protected messages,
  // and thread heads holding one, are left out.
  function* removeLast(tx, token, limit) {
    const webhook = yield* knownWebhook(tx, token);
    if (!webhook.can_moderate) throw new Refusal(403, 'This bot does not have moderation permission');
    if (!limit) throw new Refusal(400, 'limit must be an integer between 1 and 100');
    const actor = yield* mayModerate(tx, webhook);
    const messages = yield tx.prepare(`
      WITH RECURSIVE
        roots(id) AS (
          SELECT id FROM (
            SELECT id FROM messages
            WHERE channel_id = ? AND thread_id IS NULL
            ORDER BY created_at DESC, id DESC
            LIMIT ?
          ) latest
        ),
        doomed(id) AS (
          SELECT id FROM roots
          UNION
          SELECT m.id FROM messages m JOIN doomed d ON m.reply_to = d.id OR m.thread_id = d.id
        )
      SELECT m.id, m.channel_id, m.content
      FROM messages m
      JOIN doomed d ON d.id = m.id
      WHERE ${protectedMessages.deletableSql('m')}
      ORDER BY m.id DESC${tx.sql.lock('update', 'm')}
    `).all(webhook.channel_id, limit);
    if (messages.some(message => message.channel_id !== webhook.channel_id)) {
      throw new Refusal(409, 'Related replies exist in another channel');
    }
    const deleted = messages.map(message => message.id);
    // For bot accounts that hear of deletes, sent once this commits.
    const logged = messageLog()?.capture(webhook.channel_id, deleted);
    for (const id of deleted) {
      yield tx.prepare('DELETE FROM pinned_messages WHERE message_id = ?').run(id);
      yield tx.prepare('DELETE FROM reactions WHERE message_id = ?').run(id);
    }
    for (const id of deleted) yield tx.prepare('DELETE FROM messages WHERE id = ? AND channel_id = ?').run(id, webhook.channel_id);
    return {
      webhook, logged, deleted, actor: deleted.length ? actor : null, contents: messages.map(message => message.content),
      audience: yield* audienceOf(tx, getRuntime(), webhook),
      audit: ['messages_bulk_delete', {
        target_type: 'channel', target_id: webhook.channel_id, target_name: webhook.channel_name,
        details: { count: deleted.length, via: `bot ${webhook.name}` },
      }],
    };
  }

  // Once the messages are gone: the logs, the files nothing else uses, and
  // everyone who has the channel open.
  async function finishDelete(db, { webhook, actor, logged, deleted, contents, audience, audit }) {
    messageLog()?.deleted(logged, { webhook: webhook.name }, 'webhook');
    if (actor) await auditHttp(actor, ...audit);
    // Moving every /uploads/ path the text named let a message that quoted
    // someone's avatar or an emoji take that file away from everyone.
    try {
      await relocateUnreferencedUploads(db, collectUploadRelPaths(contents));
    } catch (err) {
      console.error('Bot delete attachment cleanup error:', err);
    }
    for (const messageId of deleted) tell(getIo(), audience, 'message-deleted', { channelCode: webhook.channel_code, messageId });
  }

  app.delete('/api/webhooks/:token/messages/:messageId', webhookLimiter, answered(async (req, res) => {
    const db = getDb();
    const id = positive(req.params.messageId);
    // On PostgreSQL, changes to one message are announced in the order they were saved.
    await inOrder(id && getRuntime()?.messageChanges, id, async () => {
      await finishDelete(db, await transactionSteps(db, tx => removeOne(tx, req.params.token, id)));
    });
    res.json({ success: true });
  }, 'Failed to delete message'));

  app.delete('/api/webhooks/:token/messages', webhookLimiter, answered(async (req, res) => {
    const db = getDb();
    const raw = req.query.limit;
    const limit = typeof raw === 'string' && /^[1-9]\d{0,2}$/.test(raw) && Number(raw) <= 100 ? Number(raw) : null;
    const removed = await transactionSteps(db, tx => removeLast(tx, req.params.token, limit));
    await finishDelete(db, removed);
    res.json({ success: true, deleted: removed.deleted.length });
  }, 'Failed to delete messages'));

  // ── Playing a soundboard sound in the channel ───────────
  app.post('/api/webhooks/:token/sounds', webhookLimiter, express.json({ limit: '16kb' }), answered(async (req, res) => {
    const db = getDb();
    const webhook = await run(db, knownWebhook(db, req.params.token));
    const soundName = typeof req.body?.sound === 'string' ? req.body.sound.trim() : '';
    if (!soundName) throw new Refusal(400, 'sound name required');
    let soundUrl = builtinSounds.find(s => s.name === soundName)?.url;
    if (!soundUrl) {
      const custom = await db.prepare('SELECT filename FROM custom_sounds WHERE name = ?').get(soundName);
      if (!custom) throw new Refusal(404, 'Sound not found');
      soundUrl = `/uploads/${custom.filename}`;
    }
    tell(getIo(), await run(db, audienceOf(db, getRuntime(), webhook)), 'play-sound',
      { channelCode: webhook.channel_code, soundUrl, soundName, botName: webhook.name });
    res.json({ success: true });
  }));
};
