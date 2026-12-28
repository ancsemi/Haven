'use strict';

const { reserveCode } = require('./directMessages');

function* insertChannel(db, values, generateCode) {
  // Keys are the fixed channel fields selected by the two creation handlers.
  const fields = Object.keys(values);
  const sql = `INSERT INTO channels (code, ${fields.join(', ')}) VALUES (?, ${fields.map(() => '?').join(', ')})`;
  const args = Object.values(values);
  if (db.kind === 'postgres') {
    const insert = db.prepare(sql + ' ON CONFLICT(code) DO NOTHING RETURNING id AS "lastInsertRowid"');
    return yield reserveCode(db, generateCode, code => insert.get(code, ...args));
  }
  const code = generateCode();
  const result = db.prepare(sql).run(code, ...args);
  return { code, id: result.lastInsertRowid };
}

// The first channel shows the welcome text.
function* markWelcome(db, channelId) {
  const count = yield db.prepare('SELECT COUNT(*) AS n FROM channels WHERE is_dm = 0').get();
  if (count.n === 1) yield db.prepare('UPDATE channels SET show_welcome = 1 WHERE id = ?').run(channelId);
}

function* nextPosition(db, parentId) {
  const row = parentId == null
    ? yield db.prepare('SELECT MAX(position) AS mp FROM channels WHERE parent_channel_id IS NULL AND is_dm = 0').get()
    : yield db.prepare('SELECT MAX(position) AS mp FROM channels WHERE parent_channel_id = ?').get(parentId);
  return (row.mp ?? -1) + 1;
}

function reparentRooms(db, code, newParentCode) {
  // Opposite moves lock the same pair in id order, before either can reparent it.
  const lock = db.kind === 'postgres' ? ' FOR NO KEY UPDATE' : '';
  return db.prepare(`SELECT id, code, name, parent_channel_id FROM channels
    WHERE is_dm = 0 AND code IN (?, ?) ORDER BY id${lock}`).all(code, newParentCode);
}

function* moveSibling(db, channel, direction, canMove) {
  const order = db.kind === 'postgres' ? 'position, id' : 'position';
  const siblings = channel.parent_channel_id
    ? yield db.prepare(`SELECT id, position FROM channels WHERE parent_channel_id = ? ORDER BY ${order}`).all(channel.parent_channel_id)
    : yield db.prepare(`SELECT id, position FROM channels WHERE parent_channel_id IS NULL AND is_dm = 0 ORDER BY ${order}`).all();
  const index = siblings.findIndex(s => s.id === channel.id);
  const neighbor = siblings[index + (direction === 'up' ? -1 : 1)];
  if (index < 0 || !neighbor) return;
  const tied = siblings[index].position === neighbor.position;
  if (canMove) {
    for (const room of tied ? siblings : [siblings[index], neighbor]) {
      if (!(yield* canMove(room))) return 'denied';
    }
  }
  const update = db.prepare('UPDATE channels SET position = ? WHERE id = ?');
  if (tied) {
    // The first move on a tied list assigns distinct positions and asks the
    // client to reload. A subsequent click makes the swap.
    for (const [i, s] of siblings.entries()) yield update.run(i, s.id);
    return 'reload';
  }
  yield update.run(neighbor.position, channel.id);
  yield update.run(siblings[index].position, neighbor.id);
  return 'moved';
}

module.exports = { insertChannel, markWelcome, nextPosition, reparentRooms, moveSibling };
