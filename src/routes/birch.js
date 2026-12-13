'use strict';
module.exports = function register({ app, verifyToken, verifyTokenAsync, birch, issueCookie }) {
  app.get('/api/birch/status', async (req, res) => {
    const token = req.headers.authorization?.split(' ')[1];
    const user = req.postgresUser || (token && (verifyTokenAsync ? await verifyTokenAsync(token) : verifyToken(token)));
    if (!user) return res.status(401).json({ error: 'Unauthorized' });
    const { available, reason } = await birch.status();
    if (available && typeof issueCookie === 'function') {
      const cookie = issueCookie(req, user);
      if (cookie) res.set('Set-Cookie', cookie);
    }
    res.set('Cache-Control', 'no-store');
    res.json(user.isAdmin ? { enabled: available, reason } : { enabled: available });
  });
};
