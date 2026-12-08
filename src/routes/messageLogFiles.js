'use strict';

// GET /api/message-logs/file?entry=&path=&mt=: a file of a message in the
// message log (src/messageLogStore.js), for the Message Logs viewer. Deleted
// files wait in deleted-attachments, which /uploads never serves, so they
// come through here instead, live ones too. The media token (mt) stands in
// for the sign-in, since an <img> or <video> cannot send one. The reader
// needs View Audit Log and the channel the message was in, as for the log
// itself; the admin sees all. Served like /uploads, ranges and all, but
// never cached outside the reader's browser.

const mediaProxy = require('../mediaProxy');
const { serveUploads } = require('../storage/serve');
const { DELETED_PREFIX } = require('../storage/paths');
const { roleGateAllows } = require('../roleGate');

module.exports = function registerMessageLogFiles({ app, db, storage, userHasPermission }) {
  const serve = serveUploads(storage);

  app.get('/api/message-logs/file', (req, res) => {
    const userId = mediaProxy.verifyToken(typeof req.query.mt === 'string' ? req.query.mt.trim() : '', db);
    if (!userId) return res.status(401).end();
    const user = db.prepare('SELECT id, is_admin FROM users WHERE id = ?').get(userId);
    if (!user || !(user.is_admin || userHasPermission(userId, 'view_audit_log'))) return res.status(403).end();

    const rel = typeof req.query.path === 'string' ? req.query.path : '';
    const row = db.prepare(`SELECT l.channel_id, o.state FROM message_log_files f
        JOIN message_log l ON l.id = f.log_id LEFT JOIN media_objects o ON o.rel_path = f.rel_path
        WHERE f.log_id = ? AND f.rel_path = ?`).get(parseInt(req.query.entry, 10) || 0, rel);
    if (!row || !row.state) return res.status(404).end();
    if (!user.is_admin) {
      const ch = db.prepare('SELECT id, role_gate FROM channels WHERE id = ?').get(row.channel_id);
      const member = ch && db.prepare('SELECT 1 FROM channel_members WHERE channel_id = ? AND user_id = ?').get(ch.id, userId);
      if (!member || !roleGateAllows(db, userId, ch)) return res.status(403).end();
    }

    const setHeader = res.setHeader.bind(res);
    res.setHeader = (name, value) => setHeader(name, /^cache-control$/i.test(name) ? 'private, no-store' : value);
    req.url = '/' + (row.state === 'deleted' ? DELETED_PREFIX : '') + rel;
    serve(req, res, () => res.status(404).end());
  });
};
