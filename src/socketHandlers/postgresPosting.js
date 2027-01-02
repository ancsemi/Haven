'use strict';

const automod = require('../automod');
const { waitMessage } = require('./postingWait');
const { runAsync } = require('../db/transactionSteps');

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

function createPostgresPosting(db) {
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
      async text(tx, perms, text, { surface, channelId, markdown = false }) {
        const refusal = await textRefusal(tx, text, user, await postingSettings(tx), { surface, markdown, effectiveLevel: await levelIn(perms, channelId) });
        return refusal ? () => {
          socket.emit('automod-refused', { surface });
          socket.emit('error-msg', refusal);
        } : null;
      },
      async slowMode(tx, perms, channel, { file = false } = {}) {
        const level = await levelIn(perms, channel.id);
        return refusalOf(() => { slowKey = checkSlowMode(user, channel, level, { file }); });
      },
    };
  }

  return {
    postingChecks, creationTopicRefusal,
    close: () => { floodTimes.clear(); slowTimes.clear(); pendingPosts.clear(); },
  };
}

module.exports = { createPostgresPosting, postingSettings, textRefusal, checkText };
