'use strict';

// How a message from a bot, or one imported from Discord, looks in a
// channel's history: whose name and picture it carries, and a bot's embeds
// and buttons. Steps for either database (src/db/transactionSteps.js).

const botComponents = require('./botComponents');

// Neither shows a member's own frame.
const PLAIN = { border: null, borderTransform: null, animateProfile: 'trigger' };

function* showBots(db, channelId, messages) {
  const parts = yield botComponents.lookup(db, messages.map(m => m.id));
  // A post without its own picture shows the one its webhook has now.
  const names = [...new Set(messages.filter(m => m.is_webhook && !m.webhook_avatar && m.webhook_username).map(m => m.webhook_username))];
  const pictures = new Map((names.length
    ? yield db.prepare(`SELECT name, avatar_url FROM webhooks
        WHERE channel_id = ? AND name IN (${names.map(() => '?').join(',')}) AND avatar_url IS NOT NULL`).all(channelId, ...names)
    : []).map(row => [row.name, row.avatar_url]));
  for (const m of messages) {
    Object.assign(m, parts.get(m.id));
    if (m.is_webhook) {
      Object.assign(m, PLAIN, {
        is_webhook: true, username: `[BOT] ${m.webhook_username || 'Bot'}`, avatar_shape: 'square',
        avatar: m.webhook_avatar || pictures.get(m.webhook_username) || null,
      });
    }
    if (m.imported_from) Object.assign(m, PLAIN, { username: m.webhook_username || 'Unknown' });
  }
}

module.exports = { showBots };
