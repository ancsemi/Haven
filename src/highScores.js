'use strict';

// Game scores. The page never reports a score: it reports the round it played
// (issued here) and when the player pressed the button, and the server plays
// that round again to get the score. A game with no way to do that has no
// leaderboard.

const crypto = require('crypto');
const ShippySim = require('../public/games/shippy-sim');

const ROUND_MAX_AGE_MS = 6 * 60 * 60 * 1000;
const MAX_TICKS = 2 * 60 * 60 * ShippySim.RULES.TICKS_PER_SECOND;
const MAX_FLAPS = 40000;
// Timer rounding and clock drift between the two machines.
const CLOCK_SLACK_MS = 3000;

function shippyScore(seed, flaps, ticks) {
  const s = ShippySim.create(seed);
  let i = 0;
  let nextFlap = flaps.length ? flaps[0] : -1;
  while (!s.dead && s.tick < ticks) {
    while (i < flaps.length && nextFlap === s.tick) {
      ShippySim.flap(s);
      i++;
      if (i < flaps.length) nextFlap += flaps[i];
    }
    ShippySim.step(s);
  }
  return s.score;
}

const GAMES = { flappy: shippyScore };
function isKnownGame(game) {
  return typeof game === 'string' && Object.prototype.hasOwnProperty.call(GAMES, game);
}

// Rounds carry their own proof instead of being stored, so a restart in the
// middle of a game costs nobody their score. The key is separate from the
// one sign-in tokens use.
function roundKey() {
  const secret = process.env.JWT_SECRET;
  if (!secret) throw new Error('JWT_SECRET required to issue game rounds');
  return crypto.createHmac('sha256', secret).update('haven-game-round').digest();
}
const sign = (body) => crypto.createHmac('sha256', roundKey()).update(body).digest('base64url');

function issueRound(userId, game, now = Date.now()) {
  if (!isKnownGame(game) || !Number.isInteger(userId)) return null;
  const seed = crypto.randomBytes(4).readUInt32LE(0);
  const body = Buffer.from(JSON.stringify([userId, game, seed, now])).toString('base64url');
  return { round: `${body}.${sign(body)}`, seed };
}

function readRound(round) {
  if (typeof round !== 'string' || round.length > 400) return null;
  const [body, mac, extra] = round.split('.');
  if (!body || !mac || extra !== undefined) return null;
  const want = Buffer.from(sign(body));
  const got = Buffer.from(mac);
  if (want.length !== got.length || !crypto.timingSafeEqual(want, got)) return null;
  const [userId, game, seed, issuedAt] = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
  return { userId, game, seed, issuedAt };
}

// The score a played round earned, or null when it cannot be one: not this
// person's round, too old, more play than time has passed since it was issued,
// or a list of presses that makes no sense. `flaps` holds the step of each
// press, counted from the one before.
function scoreRound(userId, game, play, now = Date.now()) {
  if (!isKnownGame(game) || !play || typeof play !== 'object') return null;
  const { flaps, ticks } = play;
  if (!Number.isInteger(ticks) || ticks < 1 || ticks > MAX_TICKS) return null;
  if (!Array.isArray(flaps) || flaps.length > MAX_FLAPS || !flaps.every(f => Number.isInteger(f) && f >= 0 && f <= MAX_TICKS)) return null;
  const round = readRound(play.round);
  if (!round || round.userId !== userId || round.game !== game) return null;
  const age = now - round.issuedAt;
  if (age < 0 || age > ROUND_MAX_AGE_MS) return null;
  if (ticks * 1000 / ShippySim.RULES.TICKS_PER_SECOND > age + CLOCK_SLACK_MS) return null;
  return GAMES[game](round.seed, flaps, ticks);
}

const BOARD_SQL = `
  SELECT hs.user_id, COALESCE(u.display_name, u.username) as username, hs.score
  FROM high_scores hs JOIN users u ON hs.user_id = u.id
  WHERE hs.game = ? AND hs.score > 0
    AND NOT EXISTS (
      SELECT 1 FROM user_preferences up
      WHERE up.user_id = u.id AND up.key = 'hide_score_badge' AND up.value = 'true'
    )
  ORDER BY hs.score DESC LIMIT 50`;
function leaderboard(db, game) { return db.prepare(BOARD_SQL).all(game); }

// Keeps the score if it beats the person's own best.
function saveScore(db, userId, game, score) {
  const current = db.prepare('SELECT score FROM high_scores WHERE user_id = ? AND game = ?').get(userId, game);
  const previous = current ? current.score : 0;
  if (score <= previous) return { improved: false, previous };
  db.prepare("INSERT OR REPLACE INTO high_scores (user_id, game, score, updated_at) VALUES (?, ?, ?, datetime('now'))").run(userId, game, score);
  return { improved: true, previous };
}

module.exports = { isKnownGame, issueRound, scoreRound, leaderboard, saveScore, MAX_TICKS, ROUND_MAX_AGE_MS };
