'use strict';

const group = require('../db/groupDms');
const { isInt } = require('./helpers');

function registerGroupKeys(socket, io, { event, reply, error, socketsOf }) {
  event('publish-group-epoch', function* (tx, data) {
    if (!data || typeof data !== 'object') return;
    const ch = yield group.channel(tx, data.code, { lock: true });
    if (!ch) return error('Channel not found');
    if (!(yield group.member(tx, ch.id, socket.user.id))) return error('Not a member of this channel');

    const { epoch, keys, roster, sig } = data;
    if (!isInt(epoch) || !epoch || !Array.isArray(keys)) return error('Malformed epoch publication');
    const conflict = currentEpoch => reply('group-epoch-conflict', { code: ch.code, currentEpoch });
    if (epoch !== ch.key_epoch + 1) return conflict(ch.key_epoch);

    // The signed statement and the wrapped keys must cover the same current
    // members. The channel lock holds membership and epoch steady until commit.
    const expected = yield* group.memberIds(tx, ch.id);
    const got = [...new Set(keys.map(k => k?.recipientId))].sort((a, b) => a - b);
    if (!group.sameIds(got, expected)) return error('Epoch must contain exactly one key per current member');
    if (keys.some(k => typeof k.wrappedKey !== 'string' || !k.wrappedKey || k.wrappedKey.length > 4096)) {
      return error('Malformed wrapped key');
    }
    const jwkOk = j => j && typeof j.x === 'string' && typeof j.y === 'string' && j.x.length <= 100 && j.y.length <= 100;
    if (typeof sig !== 'string' || !sig || sig.length > 512 || !Array.isArray(roster)
      || roster.some(m => !m || !isInt(m.id) || !jwkOk(m.ecdhJwk) || !jwkOk(m.signJwk))
      || !group.sameIds([...new Set(roster.map(m => m.id))].sort((a, b) => a - b), expected) || roster.length !== expected.length) {
      return error('Epoch must be signed for exactly the current members');
    }
    const pick = j => ({ kty: 'EC', crv: 'P-256', x: j.x, y: j.y });
    const storedRoster = JSON.stringify(roster.map(m => ({ id: m.id, ecdhJwk: pick(m.ecdhJwk), signJwk: pick(m.signJwk) })));

    yield tx.exec('SAVEPOINT group_epoch');
    try {
      const insert = tx.prepare(`INSERT INTO dm_group_keys (channel_id, epoch, recipient_id, wrapped_key, wrapped_by)
        VALUES (?, ?, ?, ?, ?)`);
      for (const k of keys) yield insert.run(ch.id, epoch, k.recipientId, k.wrappedKey, socket.user.id);
      yield tx.prepare('INSERT INTO dm_group_epochs (channel_id, epoch, published_by, sig, roster) VALUES (?, ?, ?, ?, ?)')
        .run(ch.id, epoch, socket.user.id, sig, storedRoster);
      yield tx.prepare('UPDATE channels SET key_epoch = ? WHERE id = ?').run(epoch, ch.id);
    } catch {
      yield tx.exec('ROLLBACK TO SAVEPOINT group_epoch');
      const row = yield tx.prepare('SELECT key_epoch FROM channels WHERE id = ?').get(ch.id);
      return conflict(row.key_epoch);
    } finally {
      yield tx.exec('RELEASE SAVEPOINT group_epoch');
    }
    return () => io.to('channel:' + ch.code).emit('group-epoch-published', { code: ch.code, epoch });
  });

  event('get-group-keys', function* (tx, data) {
    const ch = yield group.channel(tx, data?.code);
    if (!ch) return;
    if (!(yield group.member(tx, ch.id, socket.user.id))) return error('Not a member of this channel');
    const sinceEpoch = isInt(data.sinceEpoch) ? data.sinceEpoch : 0;
    const rows = yield tx.prepare(`SELECT k.epoch, k.wrapped_key AS "wrappedKey", k.wrapped_by AS "wrappedBy",
        e.published_by AS "publishedBy", e.sig, e.roster
      FROM dm_group_keys k LEFT JOIN dm_group_epochs e ON e.channel_id = k.channel_id AND e.epoch = k.epoch
      WHERE k.channel_id = ? AND k.recipient_id = ? AND k.epoch > ? ORDER BY k.epoch`).all(ch.id, socket.user.id, sinceEpoch);
    const keys = rows.map(r => ({ ...r, roster: r.roster ? JSON.parse(r.roster) : null }));
    const covered = yield tx.prepare('SELECT recipient_id FROM dm_group_keys WHERE channel_id = ? AND epoch = ? ORDER BY recipient_id').all(ch.id, ch.key_epoch);
    const signed = yield tx.prepare('SELECT 1 FROM dm_group_epochs WHERE channel_id = ? AND epoch = ?').get(ch.id, ch.key_epoch);
    const needsRotation = ch.key_epoch === 0 || !signed || !group.sameIds(covered.map(r => r.recipient_id), yield* group.memberIds(tx, ch.id));
    return reply('group-keys', { code: ch.code, currentEpoch: ch.key_epoch, keys, needsRotation });
  }, { readOnly: true });

  event('request-group-rewrap', function* (tx, data) {
    const ch = yield group.channel(tx, data?.code, { lock: true });
    if (!ch || !(yield group.member(tx, ch.id, socket.user.id))) return;
    yield tx.prepare(`INSERT INTO dm_group_rewrap_requests (channel_id, epoch, requester_id) VALUES (?, ?, ?)
      ON CONFLICT(channel_id, epoch, requester_id) DO NOTHING`).run(ch.id, ch.key_epoch, socket.user.id);
    return () => socket.to('channel:' + ch.code).emit('group-rewrap-requested', { code: ch.code, userId: socket.user.id, epoch: ch.key_epoch });
  });

  event('rewrap-group-key', function* (tx, data) {
    if (!data || typeof data !== 'object') return;
    const ch = yield group.channel(tx, data.code, { lock: true });
    if (!ch) return;
    if (!(yield group.member(tx, ch.id, socket.user.id))) return error('Not a member of this channel');
    const { recipientId, epoch, wrappedKey } = data;
    if (!isInt(recipientId) || !recipientId || !isInt(epoch) || !epoch || typeof wrappedKey !== 'string') return;
    if (!(yield group.member(tx, ch.id, recipientId))) return error('Recipient is not a member');
    if (!wrappedKey || wrappedKey.length > 4096) return error('Malformed wrapped key');
    const asked = yield tx.prepare('SELECT 1 FROM dm_group_rewrap_requests WHERE channel_id = ? AND epoch = ? AND requester_id = ?')
      .get(ch.id, epoch, recipientId);
    if (!asked) return error('No outstanding rewrap request from that member');

    // A key reset on another connection must wait until the wrapper's check
    // and write have both finished.
    const lock = tx.kind === 'postgres' ? ' FOR SHARE' : '';
    const pinned = yield tx.prepare('SELECT public_key FROM users WHERE id = ?' + lock).get(recipientId);
    if (!pinned?.public_key || pinned.public_key !== data.recipientPublicKey) {
      let existing = null;
      try { existing = pinned?.public_key ? JSON.parse(pinned.public_key) : null; } catch { /* invalid stored key */ }
      return reply('public-key-conflict', { existing });
    }
    yield tx.prepare(`INSERT INTO dm_group_keys (channel_id, epoch, recipient_id, wrapped_key, wrapped_by) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(channel_id, epoch, recipient_id) DO UPDATE SET wrapped_key = excluded.wrapped_key, wrapped_by = excluded.wrapped_by`)
      .run(ch.id, epoch, recipientId, wrappedKey, socket.user.id);
    yield tx.prepare('DELETE FROM dm_group_rewrap_requests WHERE channel_id = ? AND epoch = ? AND requester_id = ?')
      .run(ch.id, epoch, recipientId);
    return () => {
      for (const s of socketsOf([recipientId])) s.emit('group-key-rewrapped', { code: ch.code, epoch });
      socket.to('channel:' + ch.code).emit('group-rewrap-fulfilled', { code: ch.code, userId: recipientId, epoch });
    };
  });
}

module.exports = { registerGroupKeys };
