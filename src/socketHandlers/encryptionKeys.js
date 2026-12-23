'use strict';

// End-to-end encryption keys, for both backends: publishing this account's
// public and signing keys, storing the encrypted backups of the private ones,
// and reading other people's public keys. The server never holds a private
// key it can open.

const createEncryptionKeyReads = require('../db/encryptionKeys');
const { currentKey, publishKey, storeKeyBackup, storeSigningBackup } = createEncryptionKeyReads;
const { dmPartners } = require('../db/userProfiles');
const { deliverSteps } = require('../db/transactionSteps');
const { isP256Key } = require('./helpers');

const userIdOf = value => {
  const id = typeof value === 'number' ? value : parseInt(value, 10);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
};
const validBackup = backup => typeof backup === 'string' && !!backup && backup.length <= 4096;

module.exports = function register(socket, ctx, on = socket.on.bind(socket)) {
  const { io, db } = ctx;
  const keyReads = createEncryptionKeyReads(db);

  // Save a public key unless a different one is already published: replacing
  // it takes `force`, so nobody's key is swapped out quietly.
  function* publish(tx, column, { jwk, force }, backup = null) {
    const publicJwk = { kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y };
    const stored = (yield currentKey(tx, column, socket.user.id))?.[column];
    const existing = stored ? JSON.parse(stored) : null;
    const changed = !!existing && (existing.x !== publicJwk.x || existing.y !== publicJwk.y);
    if (changed && !force) {
      console.warn(`[E2E] User ${socket.user.id} tried to overwrite ${column}, blocked`);
      return { conflict: existing };
    }
    yield* publishKey(tx, column, socket.user.id, publicJwk, backup);
    return { publicJwk, changed };
  }

  on('publish-public-key', data => {
    if (!data || typeof data !== 'object') return;
    if (!isP256Key(data.jwk)) return socket.emit('error-msg', 'Invalid public key format');
    return deliverSteps(db, function* (tx) {
      const { conflict, publicJwk, changed } = yield* publish(tx, 'public_key', data);
      if (conflict) return () => socket.emit('public-key-conflict', { existing: conflict });
      const partners = new Set(changed ? (yield dmPartners(tx, socket.user.id)).map(partner => partner.user_id) : []);
      return () => {
        socket.emit('public-key-published');
        if (!changed) return;
        for (const s of io.sockets.sockets.values()) {
          if (!s.user || s === socket) continue;
          if (s.user.id === socket.user.id) s.emit('e2e-key-sync');
          else if (partners.has(s.user.id)) s.emit('public-key-result', { userId: socket.user.id, jwk: publicJwk });
        }
        console.log(`[E2E] Notified ${partners.size} DM partner(s) + other sessions of key change for user ${socket.user.id}`);
      };
    }, err => {
      console.error('Publish public key error:', err);
      socket.emit('error-msg', 'Failed to store public key');
    });
  });

  // Pinned exactly like the ECDH key: an unpinned signing key would let an
  // operator swap in their own and author messages as anyone.
  on('publish-signing-key', data => {
    if (!data || typeof data !== 'object') return;
    if (!isP256Key(data.jwk)) return socket.emit('error-msg', 'Invalid signing key format');
    // Echoed back so a client can tell its own reply from another request's.
    const rid = typeof data.rid === 'string' ? data.rid.slice(0, 64) : undefined;
    // The private key's backup travels with the public key and is stored in
    // the same write, so the two can never disagree.
    const backup = data.backup ?? null;
    if (data.backup !== undefined && !(backup === null || validBackup(backup))) {
      return socket.emit('error-msg', 'Invalid signing key backup');
    }
    return deliverSteps(db, function* (tx) {
      const { conflict } = yield* publish(tx, 'signing_key', data, backup);
      return () => {
        if (conflict) socket.emit('signing-key-conflict', { existing: conflict, rid });
        else socket.emit('signing-key-published', { rid });
      };
    }, err => {
      console.error('Publish signing key error:', err);
      socket.emit('error-msg', 'Failed to store signing key');
    });
  });

  on('get-public-key', async data => {
    const userId = userIdOf(data?.userId);
    if (!userId) return;
    try {
      const row = await keyReads.publicKey(userId);
      socket.emit('public-key-result', { userId, jwk: row?.public_key ? JSON.parse(row.public_key) : null });
    } catch (err) {
      console.error('Get public key error:', err);
      socket.emit('error-msg', 'Failed to get public key');
    }
  });

  // A user's current signing key, plus every key they have published before
  // (newest first), so history signed before a key reset still verifies.
  on('get-signing-key', async data => {
    const userId = Number.isInteger(data?.userId) ? userIdOf(data.userId) : null;
    if (!userId) return;
    try {
      const { row, keys } = await keyReads.signingKeys(userId);
      socket.emit('signing-key-result', {
        userId,
        jwk: row?.signing_key ? JSON.parse(row.signing_key) : null,
        keys: keys.map(r => JSON.parse(r.jwk)),
      });
    } catch (err) {
      console.error('Get signing key error:', err);
      socket.emit('error-msg', 'Failed to get signing key');
    }
  });

  // ── Encrypted private key storage ───────────────────────
  on('store-encrypted-key', data => {
    if (!data || typeof data !== 'object') return;
    const { encryptedKey, salt } = data;
    if (typeof encryptedKey !== 'string' || typeof salt !== 'string') return socket.emit('error-msg', 'Invalid encrypted key data');
    if (encryptedKey.length > 4096 || salt.length > 128) return socket.emit('error-msg', 'Encrypted key data too large');
    // separatePassphrase says what this backup is locked with, when the
    // client is switching between its login password and a passphrase of
    // its own; the two are saved together so they never disagree.
    const separate = typeof data.separatePassphrase === 'boolean' ? data.separatePassphrase : null;
    return deliverSteps(db, function* (tx) {
      yield storeKeyBackup(tx, socket.user.id, { encryptedKey, salt, separate });
      return () => {
        if (separate !== null) socket.user.e2ePassphrase = separate;
        socket.emit('encrypted-key-stored');
      };
    }, err => {
      console.error('Store encrypted key error:', err);
      socket.emit('error-msg', 'Failed to store encrypted key');
    });
  });

  on('store-signing-backup', data => {
    if (!validBackup(data?.backup)) return socket.emit('error-msg', 'Invalid signing key backup');
    return deliverSteps(db, function* (tx) {
      yield storeSigningBackup(tx, socket.user.id, data.backup);
      return () => socket.emit('signing-backup-stored');
    }, err => {
      console.error('Store signing backup error:', err);
      socket.emit('error-msg', 'Failed to store signing key backup');
    });
  });

  on('get-encrypted-key', async () => {
    try {
      const row = await keyReads.encryptedKey(socket.user.id);
      // Forward just the pub-key JWK (x,y) so clients can detect
      // local-vs-server divergence without an extra round-trip. Additive:
      // legacy clients ignore it.
      let publicKey = null;
      if (row?.public_key) {
        try {
          const { kty, crv, x, y } = JSON.parse(row.public_key);
          if (x && y) publicKey = { kty, crv, x, y };
        } catch { /* stored pub key not JSON: send none, the client copes with that */ }
      }
      socket.emit('encrypted-key-result', {
        encryptedKey: row?.encrypted_private_key || null,
        salt: row?.e2e_key_salt || null,
        hasPublicKey: !!row?.public_key,
        publicKey,
        signingKey: row?.signing_key ? JSON.parse(row.signing_key) : null,
        signingBackup: row?.signing_backup || null,
        state: row?.encrypted_private_key && row.e2e_key_salt ? 'present' : 'empty',
      });
    } catch (err) {
      console.error('Get encrypted key error:', err);
      socket.emit('encrypted-key-result', { encryptedKey: null, salt: null, hasPublicKey: false, publicKey: null, state: 'error' });
    }
  });
};
