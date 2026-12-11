/**
 * Group DM key distribution.
 *
 * The server stores wrapped key blobs and never holds a key that opens any of
 * them. It is not passive, though: it enforces the structure that keeps the
 * scheme honest, because a client cannot check these for itself:
 *
 *   - only a current member may publish an epoch
 *   - an epoch must cover EXACTLY the current membership
 *   - epochs are append-only and strictly sequential
 *   - a member reads only their own wrapped blob
 */
const { isInt } = require('./helpers');
const createEncryptionKeyReads = require('../db/encryptionKeys');
const { listInvites } = require('../db/groupDms');
const { registerGroupDms } = require('./groupDms');
const registerGroupKeys = require('./groupKeys');

module.exports = function register(socket, ctx) {
  const { db } = ctx;
  const keyReads = createEncryptionKeyReads(db);

  const memberIds = (channelId) =>
    db.prepare('SELECT user_id FROM channel_members WHERE channel_id = ? ORDER BY user_id').all(channelId).map((r) => r.user_id);

  const isMember = (channelId, userId) =>
    !!db.prepare('SELECT 1 FROM channel_members WHERE channel_id = ? AND user_id = ?').get(channelId, userId);

  const groupChannel = (code) =>
    db.prepare('SELECT id, code, key_epoch FROM channels WHERE code = ? AND is_dm = 1').get(code);

  const sameIds = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);

  /* ── Signing identity ───────────────────────────────
     Pinned exactly like the ECDH key: an unpinned signing key would let an
     operator swap in their own and author messages as anyone. */

  socket.on('publish-signing-key', (data) => {
    if (!data || typeof data !== 'object') return;
    const jwk = data.jwk;
    if (!jwk || jwk.kty !== 'EC' || jwk.crv !== 'P-256' || !jwk.x || !jwk.y) {
      return socket.emit('error-msg', 'Invalid signing key format');
    }
    // Echoed back so a client can tell its own reply from another request's.
    const rid = typeof data.rid === 'string' ? data.rid.slice(0, 64) : undefined;
    // The private key's backup travels with the public key and is stored in
    // the same write, so the two can never disagree.
    const backup = data.backup === undefined ? null : data.backup;
    if (backup !== null && (typeof backup !== 'string' || !backup || backup.length > 4096)) {
      return socket.emit('error-msg', 'Invalid signing key backup');
    }
    const publicJwk = { kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y };
    const current = db.prepare('SELECT signing_key FROM users WHERE id = ?').get(socket.user.id);
    if (current && current.signing_key && !data.force) {
      const existing = JSON.parse(current.signing_key);
      if (existing.x !== publicJwk.x || existing.y !== publicJwk.y) {
        console.warn(`[E2E] User ${socket.user.id} tried to overwrite signing key, blocked`);
        return socket.emit('signing-key-conflict', { existing, rid });
      }
    }
    const stored = JSON.stringify(publicJwk);
    db.transaction(() => {
      if (backup) {
        db.prepare('UPDATE users SET signing_key = ?, signing_backup = ? WHERE id = ?').run(stored, backup, socket.user.id);
      } else {
        db.prepare('UPDATE users SET signing_key = ? WHERE id = ?').run(stored, socket.user.id);
      }
      // Append-only: a replaced key stays on record for the messages it signed.
      db.prepare('INSERT OR IGNORE INTO user_signing_keys (user_id, fp, jwk) VALUES (?, ?, ?)')
        .run(socket.user.id, `${publicJwk.x}.${publicJwk.y}`, stored);
    })();
    socket.emit('signing-key-published', { rid });
  });

  /**
   * A user's current signing key, plus every key they have published before
   * (newest first), so history signed before a key reset still verifies.
   */
  socket.on('get-signing-key', async (data) => {
    const userId = isInt(data && data.userId) ? data.userId : null;
    if (!userId) return;
    try {
      const { row, keys: history } = await keyReads.signingKeys(userId);
      const keys = history.map((r) => JSON.parse(r.jwk));
      socket.emit('signing-key-result', {
        userId,
        jwk: row && row.signing_key ? JSON.parse(row.signing_key) : null,
        keys,
      });
    } catch (err) {
      console.error('Get signing key error:', err);
      socket.emit('error-msg', 'Failed to get signing key');
    }
  });

  const groupReads = { memberIds, isMember, groupChannel, sameIds };
  registerGroupDms(socket, socket.on.bind(socket), ctx);
  socket.on('get-group-invites', () => {
    socket.emit('group-dm-invites', { invites: listInvites(db, socket.user.id) });
  });
  registerGroupKeys(socket, ctx, groupReads);
};
