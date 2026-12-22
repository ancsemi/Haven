// The rules of Shippy Container, one fixed step at a time: no drawing, no
// clock, no input. The game page plays it and the server replays it, so both
// must load this same file and it must stay exactly repeatable: the same seed
// and the same flaps always give the same score. Only plain arithmetic here;
// Math.sin and friends may differ between machines.

(function (root, make) {
  if (typeof module === 'object' && module.exports) module.exports = make();
  else root.ShippySim = make();
})(typeof self !== 'undefined' ? self : this, function () {
  const RULES = {
    W: 480, H: 640,
    TICKS_PER_SECOND: 60,
    BIRD_X: 80, BIRD_SIZE: 44,
    PIPE_W: 70, GAP: 160, PIPE_SPEED: 2.5, PIPE_EVERY: 90,
    GRAVITY: 0.35, FLAP: -6.5, FLOOR: 40, EDGE: 80,
    COLORS: 8,
  };

  // mulberry32: whole-number maths only, so every engine agrees.
  function random(seed) {
    let a = seed >>> 0;
    return () => {
      a = (a + 0x6D2B79F5) >>> 0;
      let t = a;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  // A round begins with the flap that starts it.
  function create(seed) {
    return {
      next: random(seed),
      tick: 0, score: 0, dead: false,
      y: RULES.H / 2, prevY: RULES.H / 2, vy: RULES.FLAP,
      pipes: [],
    };
  }

  function flap(s) { if (!s.dead) s.vy = RULES.FLAP; }

  function step(s) {
    if (s.dead) return;
    s.tick++;
    s.prevY = s.y;
    s.vy += RULES.GRAVITY;
    s.y += s.vy;

    if (s.tick % RULES.PIPE_EVERY === 0) {
      const room = RULES.H - RULES.GAP - 2 * RULES.EDGE;
      const topH = RULES.EDGE + Math.floor(s.next() * room);
      s.pipes.push({ x: RULES.W + 10, topH, bottomY: topH + RULES.GAP, scored: false, color: Math.floor(s.next() * RULES.COLORS) });
    }
    for (const p of s.pipes) {
      p.x -= RULES.PIPE_SPEED;
      if (!p.scored && p.x + RULES.PIPE_W < RULES.BIRD_X) { p.scored = true; s.score++; }
    }
    if (s.pipes.length && s.pipes[0].x + RULES.PIPE_W < -10) s.pipes.shift();

    if (s.y < 0 || s.y + RULES.BIRD_SIZE > RULES.H - RULES.FLOOR) { s.dead = true; return; }
    const left = RULES.BIRD_X + 4, right = RULES.BIRD_X + RULES.BIRD_SIZE - 4;
    for (const p of s.pipes) {
      if (right > p.x && left < p.x + RULES.PIPE_W && (s.y + 4 < p.topH || s.y + RULES.BIRD_SIZE - 4 > p.bottomY)) { s.dead = true; return; }
    }
  }

  return { RULES, create, flap, step };
});
