// A game in its own window runs apart from the chat page (the opener policy in
// server.js), which then cannot see the window close. This lock is held for as
// long as the game is open and goes away with it, however it ends; the chat
// looks for it (app-game-window.js).
if (window.top === window && navigator.locks) {
  navigator.locks.request('haven-game-window', { mode: 'shared' }, () => new Promise(() => {}))
    .catch(err => console.warn('[game] could not mark the window as open:', err.message));
}
