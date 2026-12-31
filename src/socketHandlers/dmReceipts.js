'use strict';
const { enabled, peerOf, markDelivered, status, logRead, readers } = require('../dmReceipts');
const createPermissions = require('./asyncPermissions');
module.exports = function register(socket, ctx, on = socket.on.bind(socket)) {
  const { io, db } = ctx;
  const uid = socket.user.id;
  const socketsOf = (id) => [...io.sockets.sockets.values()].filter(s => s.user?.id === id);
  const tell = async (to, code, cid, reader) => { if (await enabled(db, to) && await enabled(db, reader)) { const st = { code, ...await status(db, cid, reader, true, to) }; for (const s of socketsOf(to)) s.emit('dm-receipt', st); } };
  // An invisible member looks offline, so nothing here says they are connected.
  const hidden = async (id) => (await (db.async || db).prepare('SELECT status FROM users WHERE id = ?').get(id))?.status === 'invisible';
  setImmediate(async () => { try { if (await hidden(uid)) return; for (const d of await markDelivered(db, uid)) await tell(d.peer, d.code, d.cid, uid); } catch (err) { console.error('dm-receipt delivered error:', err); } });
  let recent = [];
  const limited = () => { const now = Date.now(); recent = recent.filter(t => now - t < 10000); return recent.length >= 40 || (recent.push(now), false); };
  on('get-dm-receipt', async (data, callback) => {
    const cb = typeof callback === 'function' ? callback : () => {};
    if (limited()) return cb({ error: 'Slow down a little' });
    try {
      const p = await peerOf(db, typeof data?.code === 'string' ? data.code : '', uid);
      if (!p) return cb({ off: true });
      if (!(await enabled(db, uid)) || !(await enabled(db, p.peer))) return cb({ code: data.code, off: true });
      cb({ code: data.code, ...await status(db, p.cid, p.peer, socketsOf(p.peer).length > 0 && !(await hidden(p.peer)), uid) });
    } catch (err) { console.error('get-dm-receipt error:', err); cb({ error: 'Could not load the receipt' }); }
  });
  // The author still has to pass the channel's role gate, as to read it.
  const passesGate = async (messageId) => {
    const ch = await (db.async || db).prepare('SELECT c.id, c.role_gate FROM messages m JOIN channels c ON c.id = m.channel_id WHERE m.id = ?').get(messageId);
    return socket.user.isAdmin || (db.kind === 'postgres' ? createPermissions(db) : ctx).roleGateAllows(uid, ch);
  };
  on('get-message-readers', async (data, callback) => {
    const cb = typeof callback === 'function' ? callback : () => {};
    if (limited()) return cb({ error: 'Slow down a little' });
    try {
      const r = Number.isInteger(data?.messageId) && data.messageId > 0 ? await readers(db, data.messageId, uid) : null;
      cb((r && await passesGate(data.messageId)) ? r : { error: 'Only your own messages in channels and group chats show who saw them' });
    } catch (err) { console.error('get-message-readers error:', err); cb({ error: 'Could not load who saw this' }); }
  });
  on('mark-read', async (data) => {
    try {
      const code = typeof data?.code === 'string' ? data.code : '';
      if (!code || !Number.isInteger(data?.messageId) || data.messageId <= 0) return;
      await logRead(db, uid, code, data.messageId);
      const p = await peerOf(db, code, uid);
      if (!p) return;
      await new Promise(r => setImmediate(r));
      await tell(p.peer, code, p.cid, uid);
    } catch (err) { console.error('read receipt error:', err); }
  });
  socket.on('disconnect', async () => { try { if (await hidden(uid)) return; await markDelivered(db, uid); } catch (err) { console.error('dm-receipt delivered error:', err); } });
};
