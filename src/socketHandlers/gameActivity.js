'use strict';

// "Playing" presence for Haven's own games in Activities (Shippy Container,
// the Flash games, .io Games). The client says which game is open; the name
// shown comes from the server's list, so nobody can put arbitrary text there.

module.exports = function register(socket, ctx, on = socket.on.bind(socket)) {
  const activity = () => ctx.state && ctx.state.activity;

  on('set-game-activity', (data) => {
    // PostgreSQL queues events, so the tab may have closed meanwhile.
    if (!socket.user || !activity() || socket.connected === false) return;
    const game = data && typeof data.game === 'string' ? data.game : '';
    if (!game) {
      socket.havenGame = null;
      // Another tab still playing keeps its game on show.
      for (const [, s] of ctx.io.of('/').sockets) {
        if (s.user && s.user.id === socket.user.id && s.havenGame) return void activity().setHavenGame(socket.user.id, s.havenGame);
      }
    }
    socket.havenGame = activity().setHavenGame(socket.user.id, game) ? game : null;
  });

  // A tab that closes with a game open stops reporting it, unless another
  // of this person's tabs still has a game open.
  socket.on('disconnect', () => {
    if (!socket.havenGame || !socket.user || !activity()) return;
    const uid = socket.user.id;
    for (const [, s] of ctx.io.of('/').sockets) {
      if (s !== socket && s.user && s.user.id === uid && s.havenGame) return;
    }
    activity().setHavenGame(uid, '');
  });
};
