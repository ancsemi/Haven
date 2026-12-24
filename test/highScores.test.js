'use strict';

// Leaderboard scores are worked out by the server from a round it issued,
// never taken from the page.
//
//   node --test test/highScores.test.js

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

process.env.JWT_SECRET ||= 'test-secret-for-high-scores';
const Sim = require('../public/games/shippy-sim');
const { issueRound, scoreRound, saveScore, isKnownGame, ROUND_MAX_AGE_MS } = require('../src/highScores');

// Plays a seed well enough to pass `goal` ships, then stops pressing.
function play(seed, goal) {
  const s = Sim.create(seed);
  const flaps = [];
  let last = 0;
  while (!s.dead && s.tick < 200000) {
    const next = s.pipes.find(p => p.x + Sim.RULES.PIPE_W > Sim.RULES.BIRD_X);
    const aim = next ? next.bottomY - 60 : 340;
    if (s.score < goal && s.y + s.vy > aim) { Sim.flap(s); flaps.push(s.tick - last); last = s.tick; }
    Sim.step(s);
  }
  return { flaps, ticks: s.tick, score: s.score };
}
// A round this simple player gets through: it crashes early on some seeds.
function playedRound(goal) {
  for (let i = 0; i < 500; i++) {
    const r = issueRound(7, 'flappy', NOW);
    const p = play(r.seed, goal);
    if (p.score >= goal) return { r, p };
  }
  return assert.fail('no round was played to the goal');
}
const NOW = 1_800_000_000_000;
const lasted = (p) => NOW + p.ticks * 1000 / 60;

test('a played round scores what the player got', () => {
  const { r, p } = playedRound(12);
  assert.equal(scoreRound(7, 'flappy', { round: r.round, flaps: p.flaps, ticks: p.ticks }, lasted(p)), p.score);
  assert.equal(scoreRound(7, 'flappy', { round: r.round, flaps: p.flaps, ticks: p.ticks, score: 7777 }, lasted(p)), p.score, 'a number sent along is ignored');
});

test('a round is refused when it is not this one, not theirs, or faster than real time', () => {
  const { r, p } = playedRound(12);
  const send = { round: r.round, flaps: p.flaps, ticks: p.ticks };
  const at = lasted(p);
  assert.equal(scoreRound(8, 'flappy', send, at), null, 'someone else');
  assert.equal(scoreRound(7, 'tanks', send, at), null, 'a game that keeps no scores');
  assert.equal(scoreRound(7, 'flappy', send, NOW + 1000), null, 'more play than time passed');
  assert.equal(scoreRound(7, 'flappy', send, NOW + ROUND_MAX_AGE_MS + 1), null, 'too old');
  assert.equal(scoreRound(7, 'flappy', send, NOW - 1), null, 'from the future');
  const [body, mac] = r.round.split('.');
  const other = Buffer.from(JSON.stringify([7, 'flappy', 1, NOW - 9e6])).toString('base64url');
  for (const round of [`${other}.${mac}`, body, `${body}.`, `${body}.x`, `${body}.${mac}.x`, '', null, {}, 5, [r.round]]) {
    assert.equal(scoreRound(7, 'flappy', { ...send, round }, at), null, JSON.stringify(round));
  }
  for (const flaps of [null, 'x', {}, [-1], [1.5], ['1'], [NaN], new Array(40001).fill(1)]) {
    assert.equal(scoreRound(7, 'flappy', { ...send, flaps }, at), null);
  }
  for (const ticks of [0, -1, 1.5, '900', 1e300, null]) assert.equal(scoreRound(7, 'flappy', { ...send, ticks }, at), null);
  for (const play of [null, undefined, 5, 'x', {}]) assert.equal(scoreRound(7, 'flappy', play, at), null);
});

test('only games the server can score keep a leaderboard', () => {
  assert.ok(isKnownGame('flappy'));
  for (const g of ['tanks', '__proto__', 'constructor', ['flappy'], null, 5]) assert.equal(isKnownGame(g), false);
  assert.equal(issueRound(7, 'tanks'), null);
});

test('a lower score never replaces a better one', () => {
  const db = new (require('better-sqlite3'))(':memory:');
  db.exec("CREATE TABLE high_scores (user_id INTEGER, game TEXT, score INTEGER, updated_at TEXT, PRIMARY KEY (user_id, game))");
  assert.deepEqual(saveScore(db, 1, 'flappy', 9), { improved: true, previous: 0 });
  assert.deepEqual(saveScore(db, 1, 'flappy', 5), { improved: false, previous: 9 });
  assert.equal(db.prepare('SELECT score FROM high_scores').get().score, 9);
});

test('no other way to report a score is left', () => {
  const root = path.join(__dirname, '..');
  const read = f => fs.readFileSync(path.join(root, f), 'utf8');
  for (const f of ['server.js', ...['src/socketHandlers', 'public/js/modules'].flatMap(d => fs.readdirSync(path.join(root, d)).map(n => `${d}/${n}`))]) {
    if (!f.endsWith('.js')) continue;
    const src = read(f);
    assert.doesNotMatch(src, /submit-high-score/, f);
    assert.doesNotMatch(src, /INTO high_scores/, f);
  }
  assert.doesNotMatch(read('public/games/shippy-sim.js').replace(/\/\/.*/g, ''), /Math\.(sin|cos|random|pow|sqrt)|Date|performance/, 'the rules must repeat exactly');
});
