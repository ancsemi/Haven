'use strict';

const { deliverSteps } = require('../db/transactionSteps');
const registerPolls = require('./polls');
const registerMessageMarks = require('./messageMarks');
const registerMessageSending = require('./messageSending');
const registerMessageThreads = require('./messageThreads');
const registerMessageMoves = require('./messageMoves');
const registerMessageTags = require('./messageTags');
const registerMessageEdits = require('./messageEdits');
const registerForumTopics = require('./forumTopics');
const registerTopicCohosts = require('./topicCohosts');
const { startBurnSweep } = require('../burnAfterRead');

module.exports = function register(socket, ctx) {
  const { io, db, state, getUserEffectiveLevel, floodCheck, enforceAutomod } = ctx;
  const { slowModeTracker } = state;
  const { refuseYoungAccount } = require('./postingWait')(socket, ctx);

  // Slow mode for every post, on one clock per person and channel. Returns
  // the refusal text, or null and counts the post. A file sent along with a
  // text message (`file`) comes as a message of its own: the text has had
  // its turn, so within a minute of it the file passes without counting.
  function slowModeRefusal(channelId, { file = false } = {}) {
    if (socket.user.isAdmin) return null;
    const row = db.prepare('SELECT slow_mode_interval FROM channels WHERE id = ?').get(channelId);
    if (!row || !(row.slow_mode_interval > 0)) return null;
    if (getUserEffectiveLevel(socket.user.id, channelId) >= 25) return null;
    const key = `slow:${socket.user.id}:${channelId}`;
    const now = Date.now();
    const waitMs = row.slow_mode_interval * 1000;
    const last = slowModeTracker.get(key) || 0;
    if (file && now - last < 60000) return null;
    if (now - last < waitMs) return `Slow mode: wait ${Math.ceil((waitMs - (now - last)) / 1000)}s before sending another message`;
    slowModeTracker.set(key, now);
    return null;
  }

  // Burn after reading (#5280): mark-burning is in messageEdits.js, and the
  // sweep that deletes what has burned in src/burnAfterRead.js.
  if (!global.__havenBurnSweep) global.__havenBurnSweep = startBurnSweep({ io, db });

  // ── Pins, protection and reactions ──────────────────────
  registerMessageMarks(socket, ctx);

  // ── Polls ───────────────────────────────────────────────
  // The checks the shared handlers make before posting, with this socket's
  // flood and slow mode clocks. text() answers what to do about a refusal.
  // Built on ctx rather than copied from it, so what other handlers add to
  // ctx later (roles.js adds buildRoleMenu) still shows through.
  const shared = Object.assign(Object.create(ctx), {
    postingChecks: () => ({
      run: (work, failed) => deliverSteps(db, work, failed),
      flood: () => (floodCheck('message') ? 'Slow down, you\'re sending messages too fast' : null),
      youngAccount: (_tx, _permissions, channelId) => refuseYoungAccount(channelId),
      text: (_tx, _permissions, text, opts) => (enforceAutomod(text, opts) ? () => { /* already told */ } : null),
      slowMode: (_tx, _permissions, channel, opts) => slowModeRefusal(channel.id, opts),
    }),
  });
  registerMessageSending(socket, shared);
  registerMessageThreads(socket, shared);
  registerMessageMoves(socket, shared);
  registerMessageTags(socket, shared);
  registerPolls(socket, shared);
  registerForumTopics(socket, shared);
  registerTopicCohosts(socket, shared);

  // ── Editing and deleting messages ───────────────────────
  registerMessageEdits(socket, shared);
};
