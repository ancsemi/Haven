'use strict';

// Key reads use the selected connection's awaited interface. SQLite keeps its
// rowid ordering; PostgreSQL records publication order in an insertion sequence.
module.exports = function createEncryptionKeyReads(db) {
  const driver = () => db.async || db;
  return {
    async publicKey(userId) {
      return driver().prepare('SELECT public_key, pq_public_key, pq_signing_key FROM users WHERE id = ?').get(userId);
    },
    async encryptedKey(userId) {
      return driver().prepare('SELECT encrypted_private_key, e2e_key_salt, public_key, signing_key, signing_backup, pq_public_key, pq_signing_key, pq_encrypted_key, pq_key_salt FROM users WHERE id = ?').get(userId);
    },
    async signingKeys(userId) {
      const current = driver();
      const order = current.kind === 'postgres' ? 'insertion_id' : 'rowid';
      // Current key and history used to be read without yielding on SQLite.
      // One statement retains that snapshot when a rotation happens mid-read.
      const rows = await current.prepare(`
        SELECT u.signing_key, u.pq_signing_key, history.kind, history.val
        FROM users u LEFT JOIN (
          SELECT kind, val, key_order FROM (
            SELECT 'ec' AS kind, jwk AS val, ${order} AS key_order FROM user_signing_keys
            WHERE user_id = ? ORDER BY ${order} DESC LIMIT 50
          ) ec_h
          UNION ALL
          SELECT kind, val, key_order FROM (
            SELECT 'pq' AS kind, key_b64 AS val, ${order} AS key_order FROM user_pq_signing_keys
            WHERE user_id = ? ORDER BY ${order} DESC LIMIT 50
          ) pq_h
        ) history ON 1 = 1
        WHERE u.id = ? ORDER BY history.key_order DESC
      `).all(userId, userId, userId);
      return {
        row: rows[0],
        keys: rows.filter(r => r.kind === 'ec' && r.val !== null).map(r => ({ jwk: r.val })),
        pqKeys: rows.filter(r => r.kind === 'pq' && r.val !== null).map(r => r.val),
      };
    },
  };
};
