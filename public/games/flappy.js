// ═══════════════════════════════════════════════════════════
// Shippy Container: Haven Mini-Game (External JS for CSP)
// ═══════════════════════════════════════════════════════════

// Apply saved theme immediately
const savedTheme = localStorage.getItem('haven_theme');
if (savedTheme) document.documentElement.setAttribute('data-theme', savedTheme);

document.addEventListener('DOMContentLoaded', async () => {
  await I18n.init();
  const canvas = document.getElementById('game');
  const ctx = canvas.getContext('2d');
  const W = canvas.width;
  const H = canvas.height;

  // Back button handler
  document.getElementById('back-btn').addEventListener('click', () => {
    window.close();
    window.location.href = '/app';
  });

  // ── Leaderboard slide-out toggle (mobile) ─────────────
  const lbPanel = document.getElementById('leaderboard-panel');
  const lbToggle = document.getElementById('lb-toggle-btn');
  const lbBackdrop = document.getElementById('lb-backdrop');
  function toggleLB() {
    const open = lbPanel.classList.toggle('lb-open');
    lbBackdrop.classList.toggle('lb-open', open);
  }
  if (lbToggle) lbToggle.addEventListener('click', toggleLB);
  if (lbBackdrop) lbBackdrop.addEventListener('click', toggleLB);

  // ── Sound: blip on flap ──────────────────────────────
  const AudioCtx = window.AudioContext || window.webkitAudioContext;
  let audioCtx = null;

  function playBlip() {
    try {
      if (!audioCtx) audioCtx = new AudioCtx();
      const osc = audioCtx.createOscillator();
      const gain = audioCtx.createGain();
      osc.connect(gain);
      gain.connect(audioCtx.destination);
      osc.type = 'square';
      osc.frequency.setValueAtTime(880, audioCtx.currentTime);
      osc.frequency.exponentialRampToValueAtTime(440, audioCtx.currentTime + 0.08);
      gain.gain.setValueAtTime(0.12, audioCtx.currentTime);
      gain.gain.exponentialRampToValueAtTime(0.001, audioCtx.currentTime + 0.1);
      osc.start(audioCtx.currentTime);
      osc.stop(audioCtx.currentTime + 0.1);
    } catch { /* audio not available */ }
  }

  // ── Player Avatar (loaded from image file) ──
  const { RULES } = ShippySim;
  const { BIRD_SIZE, BIRD_X, PIPE_W } = RULES;

  const birdImg = new Image();
  birdImg.src = '/games/bird-avatar.png';

  function drawBird(x, y) {
    if (birdImg.complete && birdImg.naturalWidth > 0) {
      ctx.drawImage(birdImg, x, y, BIRD_SIZE, BIRD_SIZE);
    } else {
      // Minimal placeholder while image loads
      ctx.fillStyle = '#7c5cfc';
      ctx.beginPath();
      ctx.arc(x + BIRD_SIZE / 2, y + BIRD_SIZE / 2, BIRD_SIZE / 2, 0, Math.PI * 2);
      ctx.fill();
    }
  }

  // ── Shipping Container Pipe ──────────────────────────
  const CONTAINER_H = 30;

  const CONTAINER_COLORS = [
    '#e74c3c', '#3498db', '#2ecc71', '#f39c12',
    '#9b59b6', '#1abc9c', '#e67e22', '#c0392b'
  ];

  function drawContainer(x, y, w, h, colorIdx) {
    const color = CONTAINER_COLORS[colorIdx % CONTAINER_COLORS.length];
    ctx.fillStyle = color;
    ctx.fillRect(x, y, w, h);
    ctx.strokeStyle = 'rgba(0,0,0,0.3)';
    ctx.lineWidth = 1.5;
    ctx.strokeRect(x + 2, y + 2, w - 4, h - 4);
    ctx.strokeStyle = 'rgba(255,255,255,0.15)';
    ctx.lineWidth = 0.8;
    for (let rx = x + 8; rx < x + w - 4; rx += 10) {
      ctx.beginPath();
      ctx.moveTo(rx, y + 1);
      ctx.lineTo(rx, y + h - 1);
      ctx.stroke();
    }
    ctx.fillStyle = 'rgba(255,255,255,0.1)';
    ctx.fillRect(x, y, w, h * 0.3);
  }

  function drawPipeColumn(x, topH, bottomY, colorSeed) {
    let cy = topH - CONTAINER_H;
    let idx = colorSeed;
    while (cy >= -CONTAINER_H) {
      drawContainer(x, cy, PIPE_W, CONTAINER_H - 2, idx);
      cy -= CONTAINER_H;
      idx++;
    }
    cy = bottomY;
    idx = colorSeed + 3;
    while (cy < H) {
      drawContainer(x, cy, PIPE_W, CONTAINER_H - 2, idx);
      cy += CONTAINER_H;
      idx++;
    }
  }

  // ── Background: ocean + clouds ────────────────────────
  function drawBackground() {
    const grad = ctx.createLinearGradient(0, 0, 0, H);
    grad.addColorStop(0, '#0a1628');
    grad.addColorStop(0.6, '#132744');
    grad.addColorStop(1, '#1a3a5c');
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, W, H);

    ctx.fillStyle = 'rgba(255,255,255,0.3)';
    for (let i = 0; i < 40; i++) {
      const sx = (i * 137 + 50) % W;
      const sy = (i * 91 + 20) % (H * 0.5);
      ctx.fillRect(sx, sy, 1.5, 1.5);
    }

    ctx.fillStyle = 'rgba(30,80,140,0.4)';
    ctx.fillRect(0, H - 40, W, 40);
    ctx.fillStyle = 'rgba(60,120,180,0.2)';
    for (let wx = 0; wx < W; wx += 30) {
      ctx.fillRect(wx + Math.sin(Date.now() / 1000 + wx) * 5, H - 38, 20, 2);
    }
  }

  // ── Sign-in, for saving scores ────────────────────────
  const _authToken = new URLSearchParams(location.hash.replace('#', '')).get('token') || localStorage.getItem('haven_token') || '';
  function api(method, path, body) {
    const headers = {};
    if (_authToken) headers.Authorization = 'Bearer ' + _authToken;
    if (body) headers['Content-Type'] = 'application/json';
    return fetch('/api/high-scores' + path, { method, headers, body: body ? JSON.stringify(body) : undefined })
      .then(r => (r.ok ? r.json() : Promise.reject(new Error('HTTP ' + r.status))));
  }

  // ── Rounds ────────────────────────────────────────────
  // The server hands out each round and works out its score from the presses
  // sent back. Without one (signed out, offline) the game still plays, but
  // the score stays on this screen.
  const ROUND_FRESH_MS = 60 * 60 * 1000;
  let round = null;      // { round, seed, at }
  let roundWait = null;  // the request in flight
  function fetchRound() {
    round = null;
    if (!_authToken) return Promise.resolve();
    const wait = api('POST', '/round', { game: 'flappy' })
      .then(r => { round = { ...r, at: Date.now() }; })
      .catch(err => console.warn('[flappy] no round from the server, this score will not be saved:', err.message))
      .finally(() => { if (roundWait === wait) roundWait = null; });
    roundWait = wait;
    return wait;
  }

  // ── Game State ────────────────────────────────────────
  const STEP_MS = 1000 / RULES.TICKS_PER_SECOND;
  let sim = ShippySim.create(0);
  let playing = null;    // the round being played, null when it cannot be saved
  let flaps = [];        // steps between presses
  let lastFlap = 0;
  let best = parseInt(localStorage.getItem('haven_shippy_best') || '0');
  let state = 'waiting';
  let starting = false;
  let notSaved = false;
  let lastTime = 0;
  let owed = 0;          // time not yet played, less than one step

  document.getElementById('best-display').textContent = best;

  async function start() {
    if (starting) return;
    starting = true;
    if (roundWait) await roundWait;
    else if (!round || Date.now() - round.at > ROUND_FRESH_MS) await fetchRound();
    playing = round;
    round = null;
    sim = ShippySim.create(playing ? playing.seed : Math.floor(Math.random() * 4294967296));
    flaps = [];
    lastFlap = 0;
    owed = 0;
    notSaved = false;
    document.getElementById('score-display').textContent = '0';
    state = 'playing';
    starting = false;
    playBlip();
  }

  function flap() {
    if (state === 'waiting') { start(); return; }
    if (state === 'dead') {
      state = 'waiting';
      sim = ShippySim.create(0);
      document.getElementById('score-display').textContent = '0';
      return;
    }
    ShippySim.flap(sim);
    flaps.push(sim.tick - lastFlap);
    lastFlap = sim.tick;
    playBlip();
  }

  // ── Input ─────────────────────────────────────────────
  canvas.addEventListener('click', flap);
  canvas.addEventListener('touchstart', (e) => { e.preventDefault(); flap(); }, { passive: false });
  document.addEventListener('keydown', (e) => {
    if (e.code === 'Space' || e.code === 'ArrowUp') {
      e.preventDefault();
      flap();
    }
  });

  // ── Game Loop ─────────────────────────────────────────
  function update(dt) {
    if (state !== 'playing') return;
    // Fixed steps whatever the screen's refresh rate; a long gap (the tab was
    // hidden) plays on slowly instead of jumping.
    owed += Math.min(dt, STEP_MS * 3);
    const before = sim.score;
    while (owed >= STEP_MS && !sim.dead) {
      owed -= STEP_MS;
      ShippySim.step(sim);
    }
    if (sim.score !== before) document.getElementById('score-display').textContent = sim.score;
    if (sim.dead) die();
  }

  function die() {
    state = 'dead';
    const played = playing;
    playing = null;
    if (sim.score > best) {
      best = sim.score;
      localStorage.setItem('haven_shippy_best', String(best));
      document.getElementById('best-display').textContent = best;
    }
    if (sim.score > 0 && played) {
      api('POST', '', { game: 'flappy', round: played.round, flaps, ticks: sim.tick })
        .then(renderLeaderboard)
        .catch(err => { notSaved = true; console.warn('[flappy] score not saved:', err.message); });
    } else {
      notSaved = sim.score > 0;
      requestLeaderboard();
    }
    fetchRound();
  }

  // ── Leaderboard ───────────────────────────────────────
  let canRemove = false;
  function requestLeaderboard() {
    api('GET', '/flappy').then(renderLeaderboard).catch(err => console.warn('[flappy] leaderboard unavailable:', err.message));
  }

  function renderLeaderboard(board) {
    const list = document.getElementById('leaderboard-list');
    if (!list || !board) return;
    if (typeof board.canRemove === 'boolean') canRemove = board.canRemove;
    const data = board.leaderboard;
    if (!data || !data.length) {
      list.innerHTML = `<p style="font-size:11px;color:var(--text-muted)">${t('games.flappy.no_scores')}</p>`;
      return;
    }
    // Built with textContent so a crafted name or score can never become markup.
    list.textContent = '';
    data.slice(0, 20).forEach((s, i) => {
      const row = document.createElement('div');
      row.className = 'lb-row';
      const rank = document.createElement('span');
      rank.className = 'lb-rank';
      rank.textContent = i === 0 ? '🥇' : i === 1 ? '🥈' : i === 2 ? '🥉' : (i + 1) + '.';
      const name = document.createElement('span');
      name.className = 'lb-name';
      name.textContent = String((s && s.username) || '');
      const sc = document.createElement('span');
      sc.className = 'lb-score';
      const n = Number(s && s.score);
      sc.textContent = Number.isFinite(n) ? String(n) : '0';
      row.append(rank, name, sc);
      if (canRemove && s && Number.isInteger(s.user_id)) {
        const del = document.createElement('button');
        del.className = 'lb-remove';
        del.textContent = '✕';
        del.title = t('games.flappy.remove_score');
        del.setAttribute('aria-label', del.title);
        del.addEventListener('click', () => {
          if (!confirm(t('games.flappy.remove_score_confirm', { user: name.textContent, score: sc.textContent }))) return;
          api('DELETE', '/flappy/' + s.user_id).then(renderLeaderboard).catch(err => alert(t('games.flappy.remove_score_failed') + ' ' + err.message));
        });
        row.append(del);
      }
      list.appendChild(row);
    });
  }

  window.addEventListener('message', (e) => {
    // Only the Haven window that opened or embeds this game may feed it data.
    if (e.origin !== location.origin) return;
    const fromOpener = !!window.opener && e.source === window.opener;
    const fromParent = window.parent !== window && e.source === window.parent;
    if (!fromOpener && !fromParent) return;
    if (e.data && e.data.type === 'leaderboard-data' && Array.isArray(e.data.leaderboard)) {
      renderLeaderboard({ leaderboard: e.data.leaderboard });
    }
  });

  requestLeaderboard();
  fetchRound();

  function draw() {
    drawBackground();

    // Drawn part way between steps, so faster screens stay smooth.
    const part = state === 'playing' ? owed / STEP_MS : 1;
    for (const p of sim.pipes) {
      drawPipeColumn(p.x + RULES.PIPE_SPEED * (1 - part), p.topH, p.bottomY, p.color);
    }

    drawBird(BIRD_X, sim.prevY + (sim.y - sim.prevY) * part);

    ctx.fillStyle = 'rgba(255,255,255,0.9)';
    ctx.font = 'bold 36px monospace';
    ctx.textAlign = 'center';
    if (state === 'playing') {
      ctx.fillText(sim.score, W / 2, 60);
    }

    if (state === 'waiting') {
      drawOverlay('🚢 Shippy Container', t('games.flappy.start'));
    } else if (state === 'dead') {
      drawOverlay(t('games.flappy.score_value', { score: sim.score }), t('games.flappy.retry'));
      if (notSaved) {
        ctx.fillStyle = 'rgba(255,255,255,0.6)';
        ctx.font = '14px sans-serif';
        ctx.fillText(t('games.flappy.not_saved'), W / 2, H / 2 + 62);
      }
      if (sim.score === best && sim.score > 0) {
        ctx.fillStyle = '#ffc107';
        ctx.font = 'bold 18px sans-serif';
        ctx.fillText(t('games.flappy.new_best'), W / 2, H / 2 + 40);
      }
    }
  }

  function drawOverlay(title, sub) {
    ctx.fillStyle = 'rgba(0,0,0,0.55)';
    ctx.fillRect(0, H / 2 - 60, W, 100);
    ctx.fillStyle = '#fff';
    ctx.font = 'bold 28px sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText(title, W / 2, H / 2 - 15);
    ctx.fillStyle = 'rgba(255,255,255,0.6)';
    ctx.font = '16px sans-serif';
    ctx.fillText(sub, W / 2, H / 2 + 18);
  }

  function gameLoop(timestamp) {
    const dt = lastTime ? (timestamp - lastTime) : STEP_MS;
    lastTime = timestamp;
    update(dt);
    draw();
    requestAnimationFrame(gameLoop);
  }

  requestAnimationFrame(gameLoop);
});
