'use strict';

// What a bot may post. A bot acts for the person who made it (see
// src/botAccess.js), so its messages follow that person's rules: nothing
// while they are timed out or in a topic closed to them, the automod checks,
// and pings only as they could ping. An admin's bot is held to none of it,
// and neither is a bot with no maker on record.

const automod = require('./automod');
const { sqlite } = require('./db/dialect');
const { run } = require('./db/transactionSteps');
const { stripRoleMentions } = require('./socketHandlers/helpers');

// Addresses loaded through the media proxy, and values nobody reads.
const NOT_TEXT = new Set(['image', 'thumbnail', 'icon_url', 'custom_id', 'type', 'style', 'color', 'timestamp', 'emoji']);

function textsIn(value, out = [], depth = 0) {
  if (typeof value === 'string') out.push(value);
  else if (value && typeof value === 'object' && depth < 8) {
    for (const [key, inner] of Object.entries(value)) if (!NOT_TEXT.has(key)) textsIn(inner, out, depth + 1);
  }
  return out;
}

// Returns { error, status } when the post is refused, else { content } with
// the text to store; on PostgreSQL, a promise of it. `runtime` is the socket
// layer's permission functions. On PostgreSQL they are made here instead, to
// read through the caller's transaction.
function applyWebhookRules(db, runtime, webhook, post) {
  const permissions = runtime && db.kind === 'postgres' ? require('./socketHandlers/asyncPermissions')(db) : runtime;
  return run(db, rules(db, permissions, webhook, post));
}

// Why AutoMod refuses this text, or null.
function* automodRefusal(db, text, maker, effectiveLevel) {
  const about = { surface: 'message', markdown: true, effectiveLevel };
  if (db.kind === 'postgres') {
    // No settings are kept in memory there.
    const { postingSettings, textRefusal } = require('./socketHandlers/postgresPosting');
    return yield textRefusal(db, text, { isAdmin: false, createdAt: maker.created_at }, yield postingSettings(db), about);
  }
  const verdict = automod.checkText(text, { ...about, userId: maker.id, isAdmin: false, createdAt: maker.created_at });
  return verdict && !verdict.ok ? verdict.message : null;
}

function* rules(db, runtime, webhook, { content = '', extra = [], threadId = null }) {
  if (!webhook.created_by) return { content };
  const maker = yield db.prepare('SELECT id, is_admin, created_at FROM users WHERE id = ?').get(webhook.created_by);
  if (maker?.is_admin) return { content };
  if (!maker || !runtime) return { status: 503, error: 'The server is not ready to check this bot yet' };
  const may = (permission) => runtime.userHasPermission(maker.id, permission, webhook.channel_id);

  if (yield db.prepare(`SELECT 1 FROM mutes WHERE user_id = ? AND expires_at > ${(db.sql || sqlite).now()} LIMIT 1`).get(maker.id)) {
    return { status: 403, error: 'The person who made this bot is timed out' };
  }
  if (threadId) {
    const topic = yield db.prepare('SELECT m.closed, c.is_forum FROM messages m JOIN channels c ON c.id = m.channel_id WHERE m.id = ?').get(threadId);
    if (topic?.is_forum && topic.closed && !(yield may('delete_message'))) return { status: 403, error: 'This topic is closed' };
  }
  const refused = yield* automodRefusal(db, [content, ...textsIn(extra)].filter(Boolean).join('\n'), maker,
    yield runtime.getUserEffectiveLevel(maker.id, webhook.channel_id));
  if (refused) return { status: 403, error: refused };

  if (content.includes('@') && !(yield may('mention_everyone'))) {
    content = stripRoleMentions(content.replace(/(?<![\w@])@(everyone|here)\b/gi, '@\u200B$1'),
      (yield db.prepare('SELECT name FROM roles').all()).map(r => r.name));
  }
  return { content };
}

module.exports = { applyWebhookRules };
