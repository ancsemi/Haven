// Noticing when a game in its own window is closed, so "Playing" goes away.
//
// Over HTTPS the game runs apart from this page (the opener policy in
// server.js) and the window handle reads as closed from the start. The game
// page holds a lock while it is open instead (games/game-window.js).

const GAME_LOCK = 'haven-game-window';
const CHECK_MS = 3000;
// How many checks a game gets to load before its missing lock means closed.
const LOADING_CHECKS = 10;

export default {

// true or false, or null when this browser has no locks (plain HTTP): there
// the window handle can be trusted.
async _gameLockHeld() {
  if (!navigator.locks?.query) return null;
  try {
    const { held } = await navigator.locks.query();
    return held.some(lock => lock.name === GAME_LOCK);
  } catch (err) {
    console.warn('[Games] could not look for an open game', err);
    return null;
  }
},

_watchGameWindow(win, onClosed) {
  clearInterval(this._gameWindowWatch);
  let seen = false;
  let missed = 0;
  const timer = setInterval(async () => {
    if (!win.closed) return;
    const held = await this._gameLockHeld();
    if (this._gameWindowWatch !== timer) return;
    if (held) { seen = true; return; }
    if (held === false && !seen && ++missed < LOADING_CHECKS) return;
    clearInterval(timer);
    this._gameWindowWatch = null;
    onClosed();
  }, CHECK_MS);
  this._gameWindowWatch = timer;
},

};
