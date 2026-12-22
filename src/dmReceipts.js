'use strict';
const drv = (db) => db.async || db;
const READERS_MAX = 100;
const MARKS_KEPT = 100;
const utc = (v) => v instanceof Date ? v.toISOString() : v ? (/Z$|[+-]\d\d:?\d\d$/i.test(String(v)) ? String(v) : String(v).replace(' ', 'T') + 'Z') : null;
const pref = async (db, uid, key) => (await drv(db).prepare('SELECT value FROM user_preferences WHERE user_id = ? AND key = ?').get(uid, key))?.value;
// Off until the member turns it on, the same as in channels.
const enabled = async (db, uid) => (await pref(db, uid, 'read_receipts')) === 'on';
const channelOn = async (db, uid) => (await pref(db, uid, 'channel_read_receipts')) === 'on';
const latest = async (db, cid) => Number((await drv(db).prepare('SELECT MAX(id) AS m FROM messages WHERE channel_id = ? AND thread_id IS NULL').get(cid))?.m || 0);
async function peerOf(db, code, uid) {
  const d = drv(db);
  const ch = await d.prepare('SELECT id FROM channels WHERE code = ? AND is_dm = 1 AND COALESCE(is_group, 0) = 0').get(code);
  if (!ch || !(await d.prepare('SELECT 1 FROM channel_members WHERE channel_id = ? AND user_id = ?').get(ch.id, uid))) return null;
  const p = await d.prepare('SELECT user_id FROM channel_members WHERE channel_id = ? AND user_id != ? LIMIT 1').get(ch.id, uid);
  return p ? { cid: ch.id, peer: p.user_id } : null;
}
async function markDelivered(db, uid) {
  const d = drv(db);
  const rows = await d.prepare(`SELECT c.id, c.code, (SELECT user_id FROM channel_members WHERE channel_id = c.id AND user_id != ? LIMIT 1) AS peer
    FROM channels c JOIN channel_members cm ON cm.channel_id = c.id WHERE c.is_dm = 1 AND COALESCE(c.is_group, 0) = 0 AND cm.user_id = ?`).all(uid, uid);
  const top = d.kind === 'postgres' ? 'GREATEST(dm_delivered.last_id, excluded.last_id)' : 'MAX(dm_delivered.last_id, excluded.last_id)';
  const up = d.prepare(`INSERT INTO dm_delivered (user_id, channel_id, last_id) VALUES (?, ?, ?) ON CONFLICT(user_id, channel_id) DO UPDATE SET last_id = ${top}`);
  const out = [];
  for (const r of rows) if (r.peer) { await up.run(uid, r.id, await latest(db, r.id)); out.push({ code: r.code, cid: r.id, peer: r.peer }); }
  return out;
}
async function status(db, cid, reader, online, viewer) {
  const d = drv(db);
  const newest = await latest(db, cid);
  const read = Math.min(newest, Number((await d.prepare('SELECT last_read_message_id AS r FROM read_positions WHERE user_id = ? AND channel_id = ?').get(reader, cid))?.r || 0));
  const kept = Number((await d.prepare('SELECT last_id FROM dm_delivered WHERE user_id = ? AND channel_id = ?').get(reader, cid))?.last_id || 0);
  const out = { read, delivered: Math.max(read, online ? newest : kept) };
  const mine = viewer ? Number((await d.prepare('SELECT MAX(id) AS m FROM messages WHERE channel_id = ? AND thread_id IS NULL AND user_id = ?').get(cid, viewer))?.m || 0) : 0;
  const at = mine && read >= mine ? (await d.prepare('SELECT MIN(read_at) AS t FROM read_marks WHERE user_id = ? AND channel_id = ? AND upto_id >= ?').get(reader, cid, mine))?.t : null;
  return at ? { ...out, readAt: utc(at) } : out;
}
async function logRead(db, uid, code, messageId) {
  const d = drv(db);
  const ch = await d.prepare('SELECT c.id, c.is_dm FROM channels c JOIN channel_members cm ON cm.channel_id = c.id AND cm.user_id = ? WHERE c.code = ?').get(uid, code);
  if (!ch || !(Number(ch.is_dm) ? await enabled(db, uid) : await channelOn(db, uid))) return false;
  const upto = Math.min(messageId, Number((await d.prepare('SELECT MAX(id) AS m FROM messages WHERE channel_id = ?').get(ch.id))?.m || 0));
  const seen = Number((await d.prepare('SELECT MAX(upto_id) AS m FROM read_marks WHERE user_id = ? AND channel_id = ?').get(uid, ch.id))?.m || 0);
  if (upto <= seen) return false;
  await d.prepare('INSERT INTO read_marks (user_id, channel_id, upto_id) VALUES (?, ?, ?)').run(uid, ch.id, upto);
  await d.prepare(`DELETE FROM read_marks WHERE user_id = ? AND channel_id = ? AND id < (SELECT id FROM read_marks WHERE user_id = ? AND channel_id = ? ORDER BY id DESC LIMIT 1 OFFSET ${MARKS_KEPT - 1})`).run(uid, ch.id, uid, ch.id);
  return true;
}
async function readers(db, messageId, uid) {
  const d = drv(db);
  const m = await d.prepare('SELECT m.id, m.user_id, m.channel_id, m.thread_id, c.is_dm, c.is_group FROM messages m JOIN channels c ON c.id = m.channel_id WHERE m.id = ?').get(messageId);
  if (!m || m.thread_id || Number(m.user_id) !== uid || (Number(m.is_dm) && !Number(m.is_group))) return null;
  if (!(await d.prepare('SELECT 1 FROM channel_members WHERE channel_id = ? AND user_id = ?').get(m.channel_id, uid))) return null;
  const dm = !!Number(m.is_dm);
  if (!(dm ? await enabled(db, uid) : await channelOn(db, uid))) return { messageId: m.id, off: true };
  const rows = await d.prepare(`SELECT u.id, u.username, COALESCE(u.display_name, u.username) AS "displayName", MIN(rm.read_at) AS "readAt"
    FROM read_marks rm JOIN users u ON u.id = rm.user_id
    JOIN channel_members cm ON cm.channel_id = rm.channel_id AND cm.user_id = rm.user_id
    LEFT JOIN user_preferences p ON p.user_id = u.id AND p.key = ?
    WHERE rm.channel_id = ? AND rm.upto_id >= ? AND rm.user_id != ? AND p.value = 'on'
    GROUP BY u.id, u.username, u.display_name
    ORDER BY MIN(rm.read_at), LOWER(u.username) LIMIT ?`).all(dm ? 'read_receipts' : 'channel_read_receipts', m.channel_id, m.id, uid, READERS_MAX + 1);
  return { messageId: m.id, readers: rows.slice(0, READERS_MAX).map(r => ({ id: r.id, username: r.username, displayName: r.displayName, readAt: utc(r.readAt) })), more: rows.length > READERS_MAX };
}
module.exports = { enabled, channelOn, peerOf, markDelivered, status, logRead, readers, utc, READERS_MAX, MARKS_KEPT };
