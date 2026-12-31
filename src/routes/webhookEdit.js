'use strict';

// Bot: edit a message the bot posted earlier.
//
//   PATCH /api/webhooks/<token>/messages/<message_id>   { "content": "new text" }
//
// For tools that mirror something from outside (an n8n flow copying comments
// from another service): when the original changes, the bot changes its copy
// instead of deleting it and posting again.
//
// A bot edits only its own messages, whatever else it may do. A moderation
// bot can delete other people's messages, but rewriting what someone else
// said is not moderation. The same limits as posting apply (4,000
// characters, cleaned the same way), and a protected message stays as it is.
//
// "embeds" and "components" (src/botComponents.js) replace the message's own,
// and an empty list takes them off; left out, they stay. This is how a bot
// answers a click by changing the message: a vote count, a button greyed out.
// "content" may be left out too when only those change.
//
// An ephemeral message (a negative id, kept in memory by src/botComponents.js)
// changes the same way, on the screen of the person it was sent to.

const { getDb } = require('../database');
const { run, transactionSteps, inOrder } = require('../db/transactionSteps');
const { sanitizeText } = require('../socketHandlers/helpers');
const { applyWebhookRules } = require('../webhookRules');
const botComponents = require('../botComponents');
const { Refusal, answered, audienceOf, tell } = require('./webhookRequest');

module.exports = function registerWebhookEdit({ app, express, webhookLimiter, findWebhook, getRuntime, getIo }) {
  // Checks the edit and returns what it changes: the new text (undefined when
  // it stays) and the new embeds and buttons (null when they stay).
  function* check(db, token, mid, body) {
    const webhook = yield findWebhook(token, db);
    if (!webhook) throw new Refusal(404, 'Webhook not found or inactive');
    if (!Number.isSafeInteger(mid) || mid === 0) throw new Refusal(400, 'Invalid message ID');

    const parts = botComponents.clean(body);
    if (parts.error) throw new Refusal(400, parts.error);
    const changesParts = parts.embeds !== null || parts.components !== null;
    const hasContent = !!body && 'content' in body;
    const content = sanitizeText(hasContent && typeof body.content === 'string' ? body.content.trim() : '');
    if (content.length > 4000 || (!content && !changesParts)) throw new Refusal(400, 'Content required (max 4000 chars)');

    const kept = mid < 0 ? botComponents.getEphemeral(mid) : null;
    if (mid < 0 && kept?.webhookId !== webhook.id) throw new Refusal(404, 'Ephemeral message not found or expired');
    const msg = kept
      ? { content: kept.content, is_webhook: 1, webhook_id: webhook.id }
      : yield db.prepare(`SELECT m.id, m.content, m.is_webhook, m.webhook_id, m.is_archived FROM messages m
          WHERE m.id = ? AND m.channel_id = ?${db.sql.lock('noKeyUpdate', 'm')}`).get(mid, webhook.channel_id);
    if (!msg) throw new Refusal(404, 'Message not found in this channel');
    if (!(msg.is_webhook && msg.webhook_id === webhook.id)) throw new Refusal(403, 'This bot can only edit its own messages');
    // Protected means kept as it was, the same as for a person's edit.
    if (msg.is_archived) throw new Refusal(409, 'This message is protected. Unprotect it first.');

    // What the message keeps: its text and parts, unless this edit replaces them.
    const before = kept || (yield botComponents.get(db, mid));
    const next = {
      embeds: parts.embeds !== null ? parts.embeds : (before.embeds || []),
      components: parts.components !== null ? parts.components : (before.components || []),
    };
    // "content": "" with parts clears the text, as on Discord.
    const editsText = hasContent && (!!content || changesParts);
    if (!(editsText ? content : msg.content) && !next.embeds.length && !next.components.length) {
      throw new Refusal(400, 'The message would be left empty');
    }
    // Edited text follows the same rules as posted text (src/webhookRules.js).
    const ruled = yield applyWebhookRules(db, getRuntime(), webhook, { content, extra: [parts.embeds, parts.components] });
    if (ruled.error) throw new Refusal(ruled.status, ruled.error);
    return { webhook, kept, content: editsText ? ruled.content : undefined, parts: changesParts ? next : null };
  }

  function* save(tx, token, mid, body) {
    const edit = yield* check(tx, token, mid, body);
    const { webhook, content, parts } = edit;
    const log = getRuntime()?.messageLog;
    const logged = content !== undefined ? log?.captureEdit(webhook.channel_id, mid) : null;
    if (content !== undefined) yield tx.prepare(`UPDATE messages SET content = ?, edited_at = ${tx.sql.now()} WHERE id = ?`).run(content, mid);
    if (parts) yield botComponents.record(tx, mid, parts);
    return { ...edit, logged, audience: yield* audienceOf(tx, getRuntime(), webhook) };
  }

  app.patch('/api/webhooks/:token/messages/:messageId', webhookLimiter, express.json({ limit: '64kb' }), answered(async (req, res) => {
    const db = getDb();
    const io = getIo();
    const mid = parseInt(req.params.messageId, 10);
    if (mid < 0) {
      const { kept, content, parts } = await run(db, check(db, req.params.token, mid, req.body));
      if (io) botComponents.changeEphemeral(io, kept, { content, ...parts });
      return res.json({ success: true, message_id: mid });
    }
    // On PostgreSQL, changes to one message are announced in the order they were saved.
    await inOrder(getRuntime()?.messageChanges, mid, async () => {
      const { webhook, content, parts, logged, audience } = await transactionSteps(db, tx => save(tx, req.params.token, mid, req.body));
      const where = { channelCode: webhook.channel_code, messageId: mid };
      if (content !== undefined) {
        getRuntime()?.messageLog?.edited(logged, content);
        tell(io, audience, 'message-edited', { ...where, userId: null, content, editedAt: new Date().toISOString() });
      }
      if (parts) tell(io, audience, 'message-bot-parts', { ...where, ...parts });
    });
    res.json({ success: true, message_id: mid });
  }, 'Failed to edit message'));
};
