'use strict';

// Game leaderboards. Scores come from src/highScores.js, which works them out
// from the round that was played.

const rateLimit = require('express-rate-limit');
const { isKnownGame, issueRound, scoreRound, leaderboard, saveScore } = require('../highScores');

module.exports = function registerHighScoreRoutes({ app, verifyToken, userHasPermission, getDb, getIo, getLogAudit }) {
  const limiter = rateLimit({ windowMs: 60 * 1000, max: 120, message: { error: 'Rate limit exceeded' } });

  const signedIn = (req) => {
    const token = req.headers.authorization?.split(' ')[1];
    return token ? verifyToken(token) : null;
  };

  const isBanned = (user) => !!getDb().prepare('SELECT 1 FROM bans WHERE user_id = ?').get(user.id);
  // Whoever runs the server day to day keeps its leaderboards honest.
  const mayRemove = (user) => !!user && !isBanned(user) && userHasPermission(user.id, 'manage_server');

  // Signed in, not banned, and asking about a game that keeps scores.
  function player(req, res, next) {
    const user = signedIn(req);
    if (!user) return res.status(401).json({ error: 'Unauthorized' });
    if (isBanned(user)) return res.status(403).json({ error: 'Not allowed' });
    if (!isKnownGame(req.body?.game)) return res.status(400).json({ error: 'Invalid game id' });
    req.player = user;
    next();
  }

  const tellEveryone = (game) => getIo()?.except('bot-sockets').emit('high-scores', { game, leaderboard: leaderboard(getDb(), game) });

  // Answered without a sign-in, so it carries names and scores only. People
  // who may remove an entry also get the account ids that takes.
  app.get('/api/high-scores/:game', (req, res) => {
    const { game } = req.params;
    if (!/^[a-z0-9_-]{1,32}$/.test(game)) return res.status(400).json({ error: 'Invalid game id' });
    const canRemove = mayRemove(signedIn(req));
    const board = leaderboard(getDb(), game);
    res.json({ game, canRemove, leaderboard: canRemove ? board : board.map(({ username, score }) => ({ username, score })) });
  });

  app.post('/api/high-scores/round', limiter, player, (req, res) => {
    res.json(issueRound(req.player.id, req.body.game));
  });

  app.post('/api/high-scores', limiter, player, (req, res) => {
    const { game } = req.body;
    const db = getDb();
    const score = scoreRound(req.player.id, game, req.body);
    if (score === null) return res.status(400).json({ error: 'Invalid round' });
    const { improved, previous } = score > 0 ? saveScore(db, req.player.id, game, score) : { improved: false };
    if (improved) {
      const row = db.prepare('SELECT COALESCE(display_name, username) AS name FROM users WHERE id = ?').get(req.player.id);
      const rooms = new Set();
      for (const s of getIo()?.sockets.sockets.values() || []) {
        if (s.user?.id === req.player.id && s.currentChannel) rooms.add(s.currentChannel);
      }
      if (rooms.size) getIo().to([...rooms]).emit('new-high-score', { user_id: req.player.id, username: row?.name, game, score, previous });
      tellEveryone(game);
    }
    res.json({ game, score, canRemove: mayRemove(req.player), leaderboard: leaderboard(db, game) });
  });

  app.delete('/api/high-scores/:game/:userId', limiter, (req, res) => {
    const user = signedIn(req);
    if (!user) return res.status(401).json({ error: 'Unauthorized' });
    if (!mayRemove(user)) return res.status(403).json({ error: 'You need the Manage Server permission' });
    const { game } = req.params;
    const userId = /^\d{1,15}$/.test(req.params.userId) ? Number(req.params.userId) : null;
    if (!isKnownGame(game) || !userId) return res.status(400).json({ error: 'Invalid request' });
    const db = getDb();
    const row = db.prepare('SELECT score FROM high_scores WHERE user_id = ? AND game = ?').get(userId, game);
    if (row) {
      db.prepare('DELETE FROM high_scores WHERE user_id = ? AND game = ?').run(userId, game);
      getLogAudit()?.({ actor: user, action: 'high_score_remove', target_type: 'user', target_id: userId, details: { game, score: row.score } });
      tellEveryone(game);
    }
    res.json({ game, canRemove: true, leaderboard: leaderboard(db, game) });
  });
};
