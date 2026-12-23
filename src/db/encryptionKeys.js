'use strict';

// Encryption key queries. Key reads use the selected connection's awaited
// interface. SQLite keeps its rowid ordering; PostgreSQL records publication
// order in an insertion sequence.
module.exports = function createEncryptionKeyReads(db) {
  const driver = () => db.async || db;
  return {
    async publicKey(userId) {
      return driver().prepare('SELECT public_key FROM users WHERE id = ?').get(userId);
    },
    async encryptedKey(userId) {
      return driver().prepare('SELECT encrypted_private_key, e2e_key_salt, public_key, signing_key, signing_backup FROM users WHERE id = ?').get(userId);
    },
    async signingKeys(userId) {
      const current = driver();
      const order = current.kind === 'postgres' ? 'insertion_id' : 'rowid';
      // Current key and history used to be read without yielding on SQLite.
      // One statement retains that snapshot when a rotation happens mid-read.
      const rows = await current.prepare(`
        SELECT u.signing_key, history.jwk
        FROM users u LEFT JOIN (
          SELECT jwk, ${order} AS key_order FROM user_signing_keys
          WHERE user_id = ? ORDER BY ${order} DESC LIMIT 50
        ) history ON 1 = 1
        WHERE u.id = ? ORDER BY history.key_order DESC
      `).all(userId, userId);
      return { row: rows[0], keys: rows.filter(row => row.jwk !== null) };
    },
  };
};

// column is 'public_key' or 'signing_key', never request text.
function currentKey(db, column, userId) {
  return db.prepare(`SELECT ${column} FROM users WHERE id = ?${db.sql.lock('noKeyUpdate')}`).get(userId);
}

function* publishKey(tx, column, userId, jwk, backup) {
  const stored = JSON.stringify(jwk);
  if (backup) yield storeSigningBackup(tx, userId, backup);
  yield tx.prepare(`UPDATE users SET ${column} = ? WHERE id = ?`).run(stored, userId);
  // Append-only: a replaced key stays on record for the messages it signed.
  if (column === 'signing_key') {
    yield tx.prepare('INSERT INTO user_signing_keys (user_id, fp, jwk) VALUES (?, ?, ?) ON CONFLICT DO NOTHING').run(userId, `${jwk.x}.${jwk.y}`, stored);
  }
}

// separate: whether the backup has its own passphrase, null to leave as saved.
function storeKeyBackup(db, userId, { encryptedKey, salt, separate }) {
  return db.prepare(`UPDATE users SET encrypted_private_key = ?, e2e_key_salt = ?, e2e_passphrase = COALESCE(CAST(? AS INTEGER), e2e_passphrase) WHERE id = ?`)
    .run(encryptedKey, salt, separate === null ? null : Number(separate), userId);
}

function storeSigningBackup(db, userId, backup) {
  return db.prepare('UPDATE users SET signing_backup = ? WHERE id = ?').run(backup, userId);
}

Object.assign(module.exports, { currentKey, publishKey, storeKeyBackup, storeSigningBackup });
