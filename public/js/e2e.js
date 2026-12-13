/**
 * Haven: End-to-End Encryption for DMs (v3, True E2E)
 *
 * Crypto: ECDH P-256 key agreement → HKDF-SHA256 → AES-256-GCM
 *
 * Architecture:
 *   - Each user has an ECDH key pair generated in the browser.
 *   - The private key is wrapped (PBKDF2 + AES-GCM) with a key derived
 *     from the user's PASSWORD (never sent to the server as a wrapping key).
 *   - The server stores only the encrypted blob; it cannot decrypt.
 *   - Local IndexedDB caches the key pair for fast startup.
 *   - On login the password is available → wrapping key is derived client-side.
 *   - On auto-login (JWT, no password) IndexedDB provides the cached key pair.
 *   - DM messages are encrypted with a shared secret derived from both users'
 *     public keys via ECDH + HKDF. The server never sees plaintext.
 *
 * Init flow:  IndexedDB → server backup (unwrap with password-key) → generate new
 * If unwrap fails, keys are auto-reset (clean break over stale state).
 */

class HavenE2E {
  constructor() {
    this._db = null;
    this._keyPair = null;
    this._publicKeyJwk = null;
    this._sharedKeys = {};
    this._sharedRawKeys = {};
    this._ready = false;
    this._keysWereReset = false;
    this._serverBackupExists = false;
    this._freshlyGenerated = false;
    this._wrappingKeyCache = null;
    this._pqKemSeed = null;
    this._pqKemPair = null;
    this._pqDsaSeed = null;
    this._pqDsaPair = null;
    this._pqPublicKeyB64 = null;
    this._pqSigningKeyB64 = null;
    this._selfDmKey = null;
    this._pqResetPending = false;
    this._pqInit = null;
  }
  static _getPQ() {
    if (typeof globalThis !== 'undefined' && globalThis.HavenPQ) return globalThis.HavenPQ;
    if (typeof require === 'function') { try { return require('./pq-crypto.js'); } catch { return null; } }
    return null;
  }
  get ready()           { return this._ready; }
  get publicKeyJwk()    { return this._publicKeyJwk; }
  get keysWereReset()   { return this._keysWereReset; }
  get pqReady()         { return !!(this._pqKemPair && this._pqDsaPair); }
  get pqPublicKeyB64()  { return this._pqPublicKeyB64; }
  get pqSigningKeyB64() { return this._pqSigningKeyB64; }
  get pqKemPublicKey()  { return this._pqKemPair ? this._pqKemPair.publicKey : null; }
  get pqKemSecretKey()  { return this._pqKemPair ? this._pqKemPair.secretKey : null; }
  get pqDsaPublicKey()  { return this._pqDsaPair ? this._pqDsaPair.publicKey : null; }
  get pqDsaSecretKey()  { return this._pqDsaPair ? this._pqDsaPair.secretKey : null; }
  static async deriveWrappingKey(password) {
    const enc = new TextEncoder();
    const raw = await crypto.subtle.importKey(
      'raw', enc.encode(password), 'PBKDF2', false, ['deriveBits']
    );
    const bits = await crypto.subtle.deriveBits(
      { name: 'PBKDF2', hash: 'SHA-256', salt: enc.encode('haven-e2e-wrapping-v3'), iterations: 210_000 },
      raw, 256
    );
    return Array.from(new Uint8Array(bits)).map(b => b.toString(16).padStart(2, '0')).join('');
  }
  async init(socket, wrappingKey) {
    try {
      await this._openDB();
      if (wrappingKey) this._wrappingKeyCache = wrappingKey;
      this._keysWereReset = false;
      this._serverBackupExists = false;
      this._serverBackupState = 'unknown';
      this._divergent = false;
      this._ghostState = false;
      this._keyPair = await this._loadLocal();
      await this._loadLocalPQ().catch(() => {});
      if (this._keyPair && socket && wrappingKey) {
        const probe = await this._fetchBackupWithState(socket);
        this._serverBackupState = probe.status;
        if (probe.status === 'present') {
          this._serverBackupExists = true;
          try {
            const localPub = await crypto.subtle.exportKey('jwk', this._keyPair.publicKey);
            if (probe.serverPublicKey && localPub && probe.serverPublicKey.x && localPub.x && probe.serverPublicKey.x !== localPub.x) {
              this._divergent = true;
              console.warn('[E2E] Local key diverges from server backup, awaiting user action');
            }
          } catch {}
        } else if (probe.status === 'none') {
          try { await this._uploadBackup(socket, wrappingKey); this._serverBackupExists = true; }
          catch (err) { console.warn('[E2E] Re-upload after recovery failed:', err.message); }
        } else {
          console.warn('[E2E] Could not reach server for backup probe, skipping re-upload to avoid clobber');
        }
      }
      if (!this._keyPair && socket && wrappingKey) {
        const restored = await this._restoreFromServerWithState(socket, wrappingKey);
        this._keyPair = restored.pair;
        this._serverBackupState = restored.status;
        if (restored.status === 'present') this._serverBackupExists = true;
      }
      if (!this._keyPair && wrappingKey) {
        if (this._serverBackupState !== 'none') {
          this._ghostState = true;
          console.warn('[E2E] Server state ' + this._serverBackupState + ': refusing to generate keys (would risk clobber)');
          this._ready = false;
          return false;
        }
        if (!(await this._canAttemptGenerate())) {
          this._ghostState = true;
          console.warn('[E2E] Regenerate cooldown active, refusing to mint new keypair');
          this._ready = false;
          return false;
        }
        this._keyPair = await this._generate();
        await this._saveLocal(this._keyPair);
        await this._markGenerateAttempt();
        this._freshlyGenerated = true;
        console.log('[E2E] Generated new key pair (first-time setup, server confirmed empty)');
      }
      if (!this._keyPair) {
        if (this._serverBackupExists) {
          console.warn('[E2E] Server backup exists but could not be decrypted; password may be wrong');
        } else {
          console.warn('[E2E] No key pair available. Login with password to unlock E2E');
        }
        this._wrappingKeyCache = null;
        this._ready = false;
        return false;
      }
      this._publicKeyJwk = await crypto.subtle.exportKey('jwk', this._keyPair.publicKey);
      if (socket && wrappingKey && this._freshlyGenerated) {
        try { await this._uploadBackup(socket, wrappingKey); }
        catch (err) { console.warn('[E2E] Backup upload failed:', err.message); }
        this._freshlyGenerated = false;
      }
      this._ready = true;
      console.log('[E2E] Ready');
      return true;
    } catch (err) {
      console.error('[E2E] Init failed:', err);
      this._wrappingKeyCache = null;
      this._ready = false;
      return false;
    }
  }
  get divergent() { return !!this._divergent; }
  get ghostState() { return !!this._ghostState; }
  get serverBackupState() { return this._serverBackupState || 'unknown'; }
  async resetKeys(socket, wrappingKey) {
    if (!wrappingKey) return false;
    try {
      this._wrappingKeyCache = wrappingKey;
      this._sharedKeys = {};
      this._sharedRawKeys = {};
      this._signingPair = null;
      this._pqResetPending = true;
      this._clearPQMemory();
      this._keyPair = await this._generate();
      await this._saveLocal(this._keyPair);
      this._publicKeyJwk = await crypto.subtle.exportKey('jwk', this._keyPair.publicKey);
      await this._uploadBackup(socket, wrappingKey);
      this._ready = true;
      this._keysWereReset = true;
      console.log('[E2E] Keys reset');
      return true;
    } catch (err) {
      this._wrappingKeyCache = null;
      console.warn('[E2E] Reset failed:', err.message);
      return false;
    }
  }
  async reWrapKey(socket, newWrappingKey, extra = {}) {
    if (!this._ready || !this._keyPair) return;
    try {
      await this._uploadBackup(socket, newWrappingKey, extra);
      if (this.pqReady && socket) {
        try { await this._uploadPQBackup(socket, newWrappingKey); }
        catch (err) { console.warn('[E2E] PQ backup re-wrap failed:', err.message); }
      }
    } finally {
      this._wrappingKeyCache = null;
    }
  }
  clearWrappingKey() {
    this._wrappingKeyCache = null;
  }
  lock() {
    this._wrappingKeyCache = null;
    this._clearPQMemory();
    this._keyPair = null;
    this._publicKeyJwk = null;
    this._sharedKeys = {};
    this._sharedRawKeys = {};
    this._signingPair = null;
    this._signingPublicJwk = null;
    this._ready = false;
  }
  clearSharedKey(userId) {
    const drop = (m) => Object.fromEntries(Object.entries(m).filter(([k]) => !k.startsWith(userId + ':')));
    this._sharedKeys = drop(this._sharedKeys);
    this._sharedRawKeys = drop(this._sharedRawKeys);
  }
  _clearPQMemory() {
    if (this._pqKemSeed) this._pqKemSeed.fill(0);
    if (this._pqDsaSeed) this._pqDsaSeed.fill(0);
    this._pqKemSeed = null;
    this._pqKemPair = null;
    this._pqDsaSeed = null;
    this._pqDsaPair = null;
    this._pqPublicKeyB64 = null;
    this._pqSigningKeyB64 = null;
    this._selfDmKey = null;
  }
  _setPQSeeds(kemSeed, dsaSeed) {
    const pq = HavenE2E._getPQ();
    if (!pq || !kemSeed || !dsaSeed || kemSeed.length !== 64 || dsaSeed.length !== 32) return false;
    this._pqKemSeed = new Uint8Array(kemSeed);
    this._pqDsaSeed = new Uint8Array(dsaSeed);
    this._pqKemPair = pq.mlKem1024.keygen(this._pqKemSeed);
    this._pqDsaPair = pq.mlDsa87.keygen(this._pqDsaSeed);
    this._pqPublicKeyB64 = this._toB64(this._pqKemPair.publicKey);
    this._pqSigningKeyB64 = this._toB64(this._pqDsaPair.publicKey);
    this._selfDmKey = null;
    return true;
  }
  async _getSelfDmKey() {
    if (this._selfDmKey) return this._selfDmKey;
    if (!this._pqKemSeed) throw new Error('PQ keys not ready');
    const enc = new TextEncoder();
    const ikm = await crypto.subtle.importKey('raw', this._pqKemSeed, 'HKDF', false, ['deriveKey']);
    this._selfDmKey = await crypto.subtle.deriveKey(
      { name: 'HKDF', hash: 'SHA-256', salt: enc.encode('haven-pq-self-v1'), info: enc.encode('aes-gcm-key') },
      ikm, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']
    );
    return this._selfDmKey;
  }
  _selfWrapAad(ctx = {}) {
    const ch = ctx && ctx.channelId != null ? String(ctx.channelId) : '';
    const s = ctx && ctx.senderId != null ? String(ctx.senderId) : '';
    const r = ctx && ctx.recipientId != null ? String(ctx.recipientId) : '';
    return new TextEncoder().encode(`haven-pq-self-v2|${ch.length}:${ch}|${s.length}:${s}|${r.length}:${r}`);
  }
  async _deriveDmV4Key(ssEcdh, ssKem, ekBytes) {
    const enc = new TextEncoder();
    const ikm = new Uint8Array(ssEcdh.length + ssKem.length);
    ikm.set(ssEcdh, 0);
    ikm.set(ssKem, ssEcdh.length);
    const hk = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
    ikm.fill(0);
    const ekHash = this._toB64(new Uint8Array(await crypto.subtle.digest('SHA-256', ekBytes)));
    const rawBits = new Uint8Array(await crypto.subtle.deriveBits(
      { name: 'HKDF', hash: 'SHA-256', salt: enc.encode('haven-pq-dm-v4'), info: enc.encode(`aes-gcm-key|${ekHash}`) },
      hk, 256
    ));
    const aesKey = await crypto.subtle.importKey('raw', rawBits, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
    return { rawBits, aesKey };
  }
  async encrypt(plaintext, partnerId, partnerJwk, partnerPqPublicKey = null, ctx = null) {
    if (!this._ready) throw new Error('E2E not ready');
    const pq = HavenE2E._getPQ();
    if (partnerPqPublicKey && this.pqReady && pq) {
      const enc = new TextEncoder();
      const ek = this._fromB64(partnerPqPublicKey);
      const ssEcdh = await this.pairKeyRaw(partnerId, partnerJwk);
      const { ciphertext, sharedSecret } = pq.mlKem1024.encaps(ek);
      const { rawBits, aesKey } = await this._deriveDmV4Key(ssEcdh, sharedSecret, ek);
      sharedSecret.fill(0);
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const ct = await crypto.subtle.encrypt(
        { name: 'AES-GCM', iv, additionalData: enc.encode('haven-pq-dm-v4') },
        aesKey, enc.encode(plaintext)
      );
      const selfKey = await this._getSelfDmKey();
      const ivSelf = crypto.getRandomValues(new Uint8Array(12));
      const swAad = this._selfWrapAad({
        channelId: ctx?.channelId ?? '',
        senderId: ctx?.senderId ?? '',
        recipientId: ctx?.recipientId ?? partnerId ?? '',
      });
      const swCt = new Uint8Array(await crypto.subtle.encrypt(
        { name: 'AES-GCM', iv: ivSelf, additionalData: swAad },
        selfKey, rawBits
      ));
      rawBits.fill(0);
      const sw = new Uint8Array(12 + swCt.length);
      sw.set(ivSelf, 0);
      sw.set(swCt, 12);
      return JSON.stringify({ v: 4, kem: this._toB64(ciphertext), sw: this._toB64(sw), iv: this._toB64(iv), ct: this._toB64(new Uint8Array(ct)) });
    }
    const key = await this._deriveShared(partnerId, partnerJwk);
    const iv  = crypto.getRandomValues(new Uint8Array(12));
    const ct  = await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv },
      key,
      new TextEncoder().encode(plaintext)
    );
    return JSON.stringify({
      v: 2,
      iv: this._toB64(iv),
      ct: this._toB64(new Uint8Array(ct))
    });
  }
  async encryptBytes(arrayBuffer, partnerId, partnerJwk) {
    if (!this._ready) throw new Error('E2E not ready');
    const key = await this._deriveShared(partnerId, partnerJwk);
    const iv  = crypto.getRandomValues(new Uint8Array(12));
    const ct  = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, arrayBuffer);
    const out = new Uint8Array(12 + ct.byteLength);
    out.set(iv, 0);
    out.set(new Uint8Array(ct), 12);
    return out;
  }
  async decryptBytes(encData, partnerId, partnerJwk) {
    const key = await this._deriveShared(partnerId, partnerJwk);
    const iv  = encData.slice(0, 12);
    const ct  = encData.slice(12);
    return crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, ct);
  }
  async encryptBytesWithRandomKey(arrayBuffer) {
    const rawFk = crypto.getRandomValues(new Uint8Array(32));
    const key = await crypto.subtle.importKey('raw', rawFk, { name: 'AES-GCM' }, false, ['encrypt']);
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, arrayBuffer);
    const out = new Uint8Array(12 + ct.byteLength);
    out.set(iv, 0);
    out.set(new Uint8Array(ct), 12);
    const fk = this._toB64Url(rawFk);
    rawFk.fill(0);
    return { encrypted: out, fk };
  }
  async decryptBytesWithKey(encData, fkB64Url) {
    const rawFk = this._fromB64Url(fkB64Url);
    const key = await crypto.subtle.importKey('raw', rawFk, { name: 'AES-GCM' }, false, ['decrypt']);
    rawFk.fill(0);
    return crypto.subtle.decrypt({ name: 'AES-GCM', iv: encData.slice(0, 12) }, key, encData.slice(12));
  }
  async decrypt(json, partnerId, partnerJwk, ctx = null) {
    try {
      const o = JSON.parse(json);
      if (o.v === 4) {
        const pq = HavenE2E._getPQ();
        if (!this.pqReady || !pq || !o.iv || !o.ct) return null;
        const enc = new TextEncoder();
        const iv = this._fromB64(o.iv);
        const ct = this._fromB64(o.ct);
        const aad = enc.encode('haven-pq-dm-v4');
        const allowSelf = !!(ctx && (
          ctx.isSelf === true
          || (ctx.senderId != null && ctx.selfId != null && Number(ctx.senderId) === Number(ctx.selfId))
        ));
        if (allowSelf) {
          if (!o.sw) return null;
          const sw = this._fromB64(o.sw);
          const selfKey = await this._getSelfDmKey();
          const swAad = this._selfWrapAad({
            channelId: ctx?.channelId ?? '',
            senderId: ctx?.senderId ?? '',
            recipientId: ctx?.recipientId ?? partnerId ?? '',
          });
          const rawMsgKey = await crypto.subtle.decrypt(
            { name: 'AES-GCM', iv: sw.slice(0, 12), additionalData: swAad },
            selfKey, sw.slice(12)
          );
          const msgKey = await crypto.subtle.importKey('raw', rawMsgKey, { name: 'AES-GCM' }, false, ['decrypt']);
          const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv, additionalData: aad }, msgKey, ct);
          return new TextDecoder().decode(pt);
        }
        if (o.kem && partnerJwk) {
          const ssKem = pq.mlKem1024.decaps(this._pqKemPair.secretKey, this._fromB64(o.kem));
          const ssEcdh = await this.pairKeyRaw(partnerId, partnerJwk);
          const { rawBits, aesKey } = await this._deriveDmV4Key(ssEcdh, ssKem, this._pqKemPair.publicKey);
          ssKem.fill(0);
          rawBits.fill(0);
          const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv, additionalData: aad }, aesKey, ct);
          return new TextDecoder().decode(pt);
        }
        return null;
      }
      if (o.v !== 1 && o.v !== 2) return null;
      const key = await this._deriveShared(partnerId, partnerJwk);
      const plain = await crypto.subtle.decrypt(
        { name: 'AES-GCM', iv: this._fromB64(o.iv) },
        key,
        this._fromB64(o.ct)
      );
      return new TextDecoder().decode(plain);
    } catch {
      return null;
    }
  }
  static parseEnvelope(content) {
    if (typeof content !== 'string' || content.length < 20 || content.charCodeAt(0) !== 123) return null;
    try {
      const o = JSON.parse(content);
      if (!o || typeof o !== 'object' || typeof o.iv !== 'string' || typeof o.ct !== 'string') return null;
      if (o.v === 1 || o.v === 2) return o;
      if (o.v === 4 && typeof o.kem === 'string' && typeof o.sw === 'string') return o;
      return null;
    } catch { return null; }
  }
  static isEncrypted(content) {
    return !!HavenE2E.parseEnvelope(content);
  }
  async getVerificationCode(myJwk, theirJwk, myPqPub = null, theirPqPub = null, myPqSign = null, theirPqSign = null) {
    const normalize = jwk => ({ kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y });
    const usePq = !!(myPqPub && theirPqPub);
    const items = [
      { jwk: normalize(myJwk), pq: usePq ? `${myPqPub}|${myPqSign || ''}` : '' },
      { jwk: normalize(theirJwk), pq: usePq ? `${theirPqPub}|${theirPqSign || ''}` : '' },
    ].sort((a, b) => (a.jwk.x < b.jwk.x ? -1 : a.jwk.x > b.jwk.x ? 1 : 0));
    const payload = usePq
      ? `haven-pq-safety-v1|${JSON.stringify(items[0].jwk)}|${items[0].pq}|${JSON.stringify(items[1].jwk)}|${items[1].pq}`
      : JSON.stringify(items[0].jwk) + JSON.stringify(items[1].jwk);
    const data = new TextEncoder().encode(payload);
    const hash512 = new Uint8Array(await crypto.subtle.digest('SHA-512', data));
    let code = '';
    for (let g = 0; g < 12; g++) {
      const off = g * 4;
      const num = ((hash512[off] << 24) | (hash512[off + 1] << 16) |
                   (hash512[off + 2] << 8) | hash512[off + 3]) >>> 0;
      code += (code ? ' ' : '') + String(num % 100000).padStart(5, '0');
    }
    return code;
  }
  async pairKeyRaw(partnerId, partnerJwk) {
    const cacheKey = `${partnerId}:${partnerJwk.x}`;
    if (this._sharedRawKeys[cacheKey]) return new Uint8Array(this._sharedRawKeys[cacheKey]);
    const theirKey = await crypto.subtle.importKey(
      'jwk', partnerJwk, { name: 'ECDH', namedCurve: 'P-256' }, false, []
    );
    const bits = new Uint8Array(await crypto.subtle.deriveBits(
      { name: 'ECDH', public: theirKey }, this._keyPair.privateKey, 256
    ));
    this._sharedRawKeys[cacheKey] = bits;
    return new Uint8Array(bits);
  }
  async _deriveShared(partnerId, partnerJwk) {
    const cacheKey = `${partnerId}:${partnerJwk.x}`;
    if (this._sharedKeys[cacheKey]) return this._sharedKeys[cacheKey];
    const bits = await this.pairKeyRaw(partnerId, partnerJwk);
    const hkdfKey = await crypto.subtle.importKey('raw', bits, 'HKDF', false, ['deriveKey']);
    const aes = await crypto.subtle.deriveKey(
      {
        name: 'HKDF',
        hash: 'SHA-256',
        salt: new TextEncoder().encode('haven-e2e-dm-v1'),
        info: new TextEncoder().encode('aes-gcm-key')
      },
      hkdfKey,
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt', 'decrypt']
    );
    this._sharedKeys[cacheKey] = aes;
    return aes;
  }
  async _deriveWrappingKey(secret, salt) {
    const raw = await crypto.subtle.importKey(
      'raw', new TextEncoder().encode(secret), 'PBKDF2', false, ['deriveKey']
    );
    return crypto.subtle.deriveKey(
      { name: 'PBKDF2', hash: 'SHA-256', salt, iterations: 600_000 },
      raw,
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt', 'decrypt']
    );
  }
  async _wrap(secret) {
    const jwk = await crypto.subtle.exportKey('jwk', this._keyPair.privateKey);
    const salt = crypto.getRandomValues(new Uint8Array(32));
    const wk = await this._deriveWrappingKey(secret, salt);
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ct = await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv }, wk,
      new TextEncoder().encode(JSON.stringify(jwk))
    );
    const blob = new Uint8Array(12 + ct.byteLength);
    blob.set(iv, 0);
    blob.set(new Uint8Array(ct), 12);
    return { encryptedKey: this._toB64(blob), salt: this._toB64(salt) };
  }
  async _unwrap(secret, encB64, saltB64) {
    const wk = await this._deriveWrappingKey(secret, this._fromB64(saltB64));
    const blob = this._fromB64(encB64);
    const plain = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: blob.slice(0, 12) },
      wk,
      blob.slice(12)
    );
    return JSON.parse(new TextDecoder().decode(plain));
  }
  async _wrapPQ(secret) {
    if (!this._pqKemSeed || !this._pqDsaSeed) throw new Error('PQ keys not ready');
    const enc = new TextEncoder();
    const salt = crypto.getRandomValues(new Uint8Array(32));
    const wk = await this._deriveWrappingKey(secret, salt);
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const payload = JSON.stringify({ v: 1, kemSeed: this._toB64(this._pqKemSeed), dsaSeed: this._toB64(this._pqDsaSeed) });
    const ct = await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv, additionalData: enc.encode('haven-pq-key-backup-v1') },
      wk, enc.encode(payload)
    );
    const blob = new Uint8Array(12 + ct.byteLength);
    blob.set(iv, 0);
    blob.set(new Uint8Array(ct), 12);
    return { pqEncryptedKey: this._toB64(blob), pqKeySalt: this._toB64(salt) };
  }
  async _unwrapPQ(secret, encB64, saltB64) {
    const enc = new TextEncoder();
    const wk = await this._deriveWrappingKey(secret, this._fromB64(saltB64));
    const blob = this._fromB64(encB64);
    const plain = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: blob.slice(0, 12), additionalData: enc.encode('haven-pq-key-backup-v1') },
      wk, blob.slice(12)
    );
    const parsed = JSON.parse(new TextDecoder().decode(plain));
    return { kemSeed: this._fromB64(parsed.kemSeed), dsaSeed: this._fromB64(parsed.dsaSeed) };
  }

  async _importPair(privJwk) {
    const priv = await crypto.subtle.importKey(
      'jwk', privJwk,
      { name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveKey', 'deriveBits']
    );
    const pubJwk = { ...privJwk, key_ops: [] };
    delete pubJwk.d;
    const pub = await crypto.subtle.importKey(
      'jwk', pubJwk,
      { name: 'ECDH', namedCurve: 'P-256' }, true, []
    );
    return { publicKey: pub, privateKey: priv };
  }

  /* ─── Server communication ────────────────────────── */

  _fetchBackup(socket) {
    return this._fetchBackupWithState(socket).then(r => r.status === 'present' ? r.data : null);
  }

  /**
   * Fetch encrypted key backup with explicit status tracking.
   * Returns { status, data, serverPublicKey }:
   *   status = 'present': server returned a backup blob
   *   status = 'none':    server confirmed there is no backup (safe to generate)
   *   status = 'unknown': request timed out or errored (do NOT treat as empty)
   * Retries once before giving up, so transient network blips aren't treated as "no backup".
   * This distinction is load-bearing: the previous 5s-timeout-returns-null design
   * conflated "confirmed empty" with "unreachable", which could let the client
   * overwrite a good server backup after flaky mobile reconnects.
   */
  _fetchBackupWithState(socket) {
    const TIMEOUT = 15000;
    const attempt = () => new Promise(resolve => {
      let done = false;
      const t = setTimeout(() => {
        if (done) return;
        done = true;
        resolve({ status: 'unknown', data: null, serverPublicKey: null });
      }, TIMEOUT);
      socket.once('encrypted-key-result', data => {
        if (done) return;
        done = true;
        clearTimeout(t);
        const hasBlob = data && data.encryptedKey && data.salt;
        if (hasBlob) {
          resolve({ status: 'present', data, serverPublicKey: data.publicKey || null });
        } else if (data && (data.state === 'empty' || (data.state === undefined && data.hasPublicKey === false))) {
          // Server-confirmed empty. Legacy servers (no `state` field) fall back to
          // the hasPublicKey heuristic: if the user has no public key either, the
          // account is truly fresh.
          resolve({ status: 'none', data: null, serverPublicKey: null });
        } else if (data && data.state === 'empty') {
          resolve({ status: 'none', data: null, serverPublicKey: null });
        } else {
          // Legacy server returned null blob but has a public key: ambiguous.
          // Treat as unknown to be safe; we'd rather retry than risk a clobber.
          resolve({ status: 'unknown', data: null, serverPublicKey: null });
        }
      });
      socket.emit('get-encrypted-key');
    });
    return attempt().then(first => {
      if (first.status !== 'unknown') return first;
      console.warn('[E2E] Backup fetch timed out, retrying once');
      return attempt();
    });
  }

  async _uploadBackup(socket, secret, extra = {}) {
    const { encryptedKey, salt } = await this._wrap(secret);
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('Upload timeout')), 5000);
      socket.once('encrypted-key-stored', () => { clearTimeout(t); resolve(); });
      socket.emit('store-encrypted-key', { encryptedKey, salt, ...extra });
    });
  }
  async _uploadPQBackup(socket, secret) {
    const { pqEncryptedKey, pqKeySalt } = await this._wrapPQ(secret);
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('PQ backup upload timeout')), 5000);
      socket.once('pq-backup-stored', () => { clearTimeout(t); resolve(); });
      socket.emit('store-pq-backup', { pqEncryptedKey, pqKeySalt });
    });
  }
  initPQ(socket, wrappingKey = this._wrappingKeyCache, { force = false } = {}) {
    if (!HavenE2E._getPQ() || !this._ready || !socket) return Promise.resolve(false);
    if (this.pqReady && !force && !this._pqResetPending) {
      this._wrappingKeyCache = null;
      return Promise.resolve(true);
    }
    if (!this._pqInit) {
      const key = wrappingKey || this._wrappingKeyCache;
      this._pqInit = this._initPQOnce(socket, key, force).finally(() => {
        this._pqInit = null;
        if (this.pqReady || !this._pqResetPending) this._wrappingKeyCache = null;
      });
    }
    return this._pqInit;
  }
  async _initPQOnce(socket, wrappingKey, force, retried = false) {
    const pq = HavenE2E._getPQ();
    if (!pq || !this._ready || !socket) return false;
    const reply = await this._request(socket, 'get-encrypted-key', undefined, 'encrypted-key-result');
    const probe = reply && reply.data;
    if (!probe) return false;
    const reset = !!(force || this._pqResetPending);
    if (!reset && probe.pqEncryptedKey && probe.pqKeySalt && wrappingKey) {
      try {
        const { kemSeed, dsaSeed } = await this._unwrapPQ(wrappingKey, probe.pqEncryptedKey, probe.pqKeySalt);
        if (this._setPQSeeds(kemSeed, dsaSeed)) {
          await this._saveLocalPQ().catch(() => {});
          if (!probe.pqPublicKey || probe.pqPublicKey !== this._pqPublicKeyB64) {
            await this._request(socket, 'publish-pq-keys', { pqPublicKey: this._pqPublicKeyB64, pqSigningKey: this._pqSigningKeyB64 }, ['pq-keys-published', 'pq-keys-conflict']);
          }
          return true;
        }
      } catch (err) {
        console.warn('[E2E] PQ backup unwrap failed:', err.message);
      }
    }
    if (!reset && this.pqReady) {
      if (!probe.pqPublicKey || probe.pqPublicKey === this._pqPublicKeyB64) {
        if (!probe.pqPublicKey || (wrappingKey && !probe.pqEncryptedKey)) {
          if (!probe.pqPublicKey && !wrappingKey) return false;
          const bk = wrappingKey ? await this._wrapPQ(wrappingKey) : {};
          const res = await this._request(socket, 'publish-pq-keys', { pqPublicKey: this._pqPublicKeyB64, pqSigningKey: this._pqSigningKeyB64, ...bk }, ['pq-keys-published', 'pq-keys-conflict']);
          if (res?.event === 'pq-keys-conflict' && !retried) return this._initPQOnce(socket, wrappingKey, false, true);
        }
        return true;
      }
      this._clearPQMemory();
      return false;
    }
    if ((!probe.pqPublicKey || reset) && wrappingKey) {
      const kemSeed = crypto.getRandomValues(new Uint8Array(64));
      const dsaSeed = crypto.getRandomValues(new Uint8Array(32));
      this._setPQSeeds(kemSeed, dsaSeed);
      await this._saveLocalPQ().catch(() => {});
      const bk = await this._wrapPQ(wrappingKey);
      const res = await this._request(socket, 'publish-pq-keys', { pqPublicKey: this._pqPublicKeyB64, pqSigningKey: this._pqSigningKeyB64, ...bk, force: reset }, ['pq-keys-published', 'pq-keys-conflict']);
      if (res?.event === 'pq-keys-conflict' && !retried) return this._initPQOnce(socket, wrappingKey, false, true);
      if (res?.event === 'pq-keys-published') {
        if (reset) this._pqResetPending = false;
        return true;
      }
    }
    return this.pqReady;
  }
  publishKey(socket, force = false) {
    return new Promise(resolve => {
      const t = setTimeout(() => resolve({ ok: false, conflict: false }), 5000);
      socket.once('public-key-published', () => {
        clearTimeout(t);
        resolve({ ok: true, conflict: false });
        this.initSigning(socket).catch(err => console.warn('[E2E] Signing key setup failed:', err.message));
        this.initPQ(socket, this._wrappingKeyCache, { force }).catch(err => console.warn('[E2E] PQ key setup failed:', err.message));
      });
      socket.once('public-key-conflict', (data) => {
        clearTimeout(t);
        if (force) {
          socket.emit('publish-public-key', { jwk: this._publicKeyJwk, force: true });
          resolve({ ok: true, conflict: false });
        } else {
          console.warn('[E2E] Public key conflict: server has a different key');
          resolve({ ok: false, conflict: true, serverKey: data?.existing || null });
        }
      });
      socket.emit('publish-public-key', { jwk: this._publicKeyJwk, force });
    });
  }

  /**
   * Request a partner's public key from the server.
   * Returns a promise that resolves with the JWK or null.
   */
  pairKey(partnerId, partnerJwk) {
    return this._deriveShared(partnerId, partnerJwk);
  }
  get signingPrivateKey() { return this._signingPair ? this._signingPair.privateKey : null; }
  get signingPublicJwk() { return this._signingPublicJwk || null; }
  async _signingWrapKey() {
    const jwk = await crypto.subtle.exportKey('jwk', this._keyPair.privateKey);
    const d = this._fromB64(jwk.d.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((jwk.d.length + 3) % 4));
    const ikm = await crypto.subtle.importKey('raw', d, 'HKDF', false, ['deriveKey']);
    d.fill(0);
    return crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: new TextEncoder().encode('haven-signing-backup-v1'), info: new TextEncoder().encode('aes-gcm-key') }, ikm, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  }
  /**
   * Emit and wait for the first of `resultEvents`. Resolves { event, data },
   * or null on timeout. A request with a payload carries a random `rid` the
   * server echoes back, so a reply meant for another request is never taken
   * for this one's.
   */
  _request(socket, emitEvent, payload, resultEvents, ms = 5000) {
    const events = [].concat(resultEvents);
    const rid = payload ? this._toB64(crypto.getRandomValues(new Uint8Array(9))) : null;
    return new Promise(resolve => {
      const handlers = events.map(ev => [ev, (d) => {
        if (rid && (!d || d.rid !== rid)) return;
        done({ event: ev, data: d });
      }]);
      const done = (r) => { clearTimeout(t); handlers.forEach(([ev, h]) => socket.off(ev, h)); resolve(r); };
      const t = setTimeout(() => done(null), ms);
      handlers.forEach(([ev, h]) => socket.on(ev, h));
      socket.emit(emitEvent, rid ? { ...payload, rid } : payload);
    });
  }
  /**
   * Load this account's signing key from its backup, or make one. Shared by
   * every caller while it runs: two overlapping runs could each make a key,
   * leaving the backup holding one while the server pinned the other.
   */
  initSigning(socket, { force = false } = {}) {
    if (this._signingPair && !force) return Promise.resolve(true);
    if (!this._signingInit) {
      this._signingInit = this._initSigningOnce(socket, force).finally(() => { this._signingInit = null; });
    }
    return this._signingInit;
  }
  async _initSigningOnce(socket, force, retried = false) {
    if (!this._ready || !this._keyPair || !socket || typeof HavenGroupCrypto === 'undefined') return false;
    const reply = await this._request(socket, 'get-encrypted-key', undefined, 'encrypted-key-result');
    const probe = reply && reply.data;
    if (!probe) return false;
    const wrapKey = await this._signingWrapKey();
    const pinned = probe.signingKey || null;
    let pair = null;
    if (probe.signingBackup && !force) {
      try {
        const o = JSON.parse(probe.signingBackup);
        const raw = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: this._fromB64(o.iv) }, wrapKey, this._fromB64(o.ct));
        const jwk = JSON.parse(new TextDecoder().decode(raw));
        const privateKey = await crypto.subtle.importKey('jwk', jwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
        const publicKey = await crypto.subtle.importKey('jwk', { kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y, ext: true }, { name: 'ECDSA', namedCurve: 'P-256' }, true, ['verify']);
        pair = { privateKey, publicKey };
      } catch (err) {
        // Sealed to an encryption key this account no longer has (a key reset).
        console.warn('[E2E] Signing key backup could not be opened, making a new signing key:', err.message);
        pair = null;
      }
    }
    let publicJwk = pair ? await HavenGroupCrypto.exportPublicJwk(pair.publicKey) : null;
    const matchesPin = !!(pinned && publicJwk && pinned.x === publicJwk.x && pinned.y === publicJwk.y);
    let backup;
    if (!pair || (pinned && !matchesPin)) {
      const fresh = await HavenGroupCrypto.generateSigningKeyPair();
      const privateJwk = await crypto.subtle.exportKey('jwk', fresh.privateKey);
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, wrapKey, new TextEncoder().encode(JSON.stringify(privateJwk)));
      backup = JSON.stringify({ v: 1, iv: this._toB64(iv), ct: this._toB64(new Uint8Array(ct)) });
      pair = fresh;
      publicJwk = await HavenGroupCrypto.exportPublicJwk(fresh.publicKey);
    }
    if (!matchesPin) {
      // The key and its backup are stored in one step, so the server can never
      // pin one key while the backup holds another.
      const res = await this._request(socket, 'publish-signing-key', { jwk: publicJwk, backup, force: !!pinned }, ['signing-key-published', 'signing-key-conflict']);
      if (!res) return false;
      if (res.event === 'signing-key-conflict') {
        // Another tab or device got there first. Its key and backup are on the
        // server now, so load those instead of fighting over it.
        return retried ? false : this._initSigningOnce(socket, false, true);
      }
    }
    this._signingPair = pair;
    this._signingPublicJwk = publicJwk;
    return true;
  }
  requestPartnerKeys(socket, userId) {
    return new Promise(resolve => {
      const t = setTimeout(() => resolve({ jwk: null, pqPublicKey: null, pqSigningKey: null }), 5000);
      const handler = (data) => {
        if (data.userId === userId) {
          clearTimeout(t);
          socket.off('public-key-result', handler);
          resolve({ jwk: data.jwk || null, pqPublicKey: data.pqPublicKey || null, pqSigningKey: data.pqSigningKey || null });
        }
      };
      socket.on('public-key-result', handler);
      socket.emit('get-public-key', { userId });
    });
  }
  requestPartnerKey(socket, userId) {
    return this.requestPartnerKeys(socket, userId).then(r => r.jwk);
  }

  /* ─── Server restore helper ───────────────────────── */

  async _restoreFromServer(socket, secret) {
    const r = await this._restoreFromServerWithState(socket, secret);
    return r.pair;
  }

  /**
   * Restore with status awareness. Returns { pair, status }:
   *   status = 'present': backup found (pair may still be null if unwrap failed)
   *   status = 'none':    server confirmed empty; caller may generate fresh keys
   *   status = 'unknown': network issue; caller MUST NOT overwrite server state
   */
  async _restoreFromServerWithState(socket, secret) {
    const probe = await this._fetchBackupWithState(socket);
    if (probe.status !== 'present') return { pair: null, status: probe.status };
    this._serverBackupExists = true;
    try {
      const jwk = await this._unwrap(secret, probe.data.encryptedKey, probe.data.salt);
      const pair = await this._importPair(jwk);
      await this._saveLocal(pair);
      console.log('[E2E] Restored from server backup');
      return { pair, status: 'present' };
    } catch {
      console.warn('[E2E] Server backup unwrap failed; keys NOT auto-regenerated to protect other devices');
      return { pair: null, status: 'present' };
    }
  }

  /* ─── Regenerate cooldown ─────────────────────────── */

  _cooldownGet() {
    return new Promise(resolve => {
      try {
        const tx = this._db.transaction('keys', 'readonly');
        const r = tx.objectStore('keys').get('last_generate_attempt');
        tx.oncomplete = () => resolve(typeof r.result === 'number' ? r.result : 0);
        tx.onerror = () => resolve(0);
      } catch { resolve(0); }
    });
  }

  _cooldownSet(val) {
    return new Promise(resolve => {
      try {
        const tx = this._db.transaction('keys', 'readwrite');
        const s = tx.objectStore('keys');
        if (val === null) s.delete('last_generate_attempt');
        else s.put(val, 'last_generate_attempt');
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
      } catch { resolve(); }
    });
  }

  async _canAttemptGenerate() {
    const last = await this._cooldownGet();
    if (!last) return true;
    return Date.now() - last >= 5 * 60 * 1000;
  }

  async _markGenerateAttempt() { await this._cooldownSet(Date.now()); }

  /** Clear the regenerate cooldown (e.g. on explicit user-driven reset). */
  async clearGenerateCooldown() { await this._cooldownSet(null); }

  /**
   * Sync keys from the server backup (clears local keys first).
   * Used when another device changed the key and this device needs to catch up.
   *
   * Returns an object: { ok, reason }.
   *   reason values: 'synced' | 'no-backup' | 'bad-password' | 'network' | 'error'
   * Legacy callers that did `if (await syncFromServer(...))` still work because
   * the returned object is truthy; callers that want richer feedback can read .ok.
   */
  async syncFromServer(socket, wrappingKey) {
    this._signingPair = null;
    if (!wrappingKey) return { ok: false, reason: 'bad-password' };
    try {
      await this._openDB();

      // Probe state FIRST before clearing local keys: if the server is
      // unreachable or returns 'unknown', we must NOT wipe a working local
      // keypair. Old behaviour cleared local first, then tried to fetch,
      // which left the user keyless on flaky networks.
      const probe = await this._fetchBackupWithState(socket);
      if (probe.status === 'unknown') {
        return { ok: false, reason: 'network' };
      }
      if (probe.status === 'none') {
        return { ok: false, reason: 'no-backup' };
      }

      let jwk;
      try {
        jwk = await this._unwrap(wrappingKey, probe.data.encryptedKey, probe.data.salt);
      } catch (unwrapErr) {
        // AES-GCM auth tag failure: wrapping key (password-derived) is wrong.
        // Do NOT clear local keys: the user might still have a usable keypair
        // from a previous session. The original bug here treated this as
        // 'no backup' which prompted the user to Reset and lose all DMs.
        console.warn('[E2E] Unwrap failed (password mismatch):', unwrapErr.message);
        return { ok: false, reason: 'bad-password' };
      }

      await this._clearLocal();
      this._sharedKeys = {};
      this._sharedRawKeys = {};
      this._clearPQMemory();
      this._wrappingKeyCache = wrappingKey;
      this._keyPair = await this._importPair(jwk);
      await this._saveLocal(this._keyPair);
      if (probe.data.pqEncryptedKey && probe.data.pqKeySalt && HavenE2E._getPQ()) {
        try {
          const { kemSeed, dsaSeed } = await this._unwrapPQ(wrappingKey, probe.data.pqEncryptedKey, probe.data.pqKeySalt);
          if (this._setPQSeeds(kemSeed, dsaSeed)) {
            await this._saveLocalPQ().catch(() => {});
            this._wrappingKeyCache = null;
          }
        } catch (pqErr) { console.warn('[E2E] PQ sync unwrap failed:', pqErr.message); }
      }
      this._publicKeyJwk = await crypto.subtle.exportKey('jwk', this._keyPair.publicKey);
      this._ready = true;
      console.log('[E2E] Synced keys from server backup');
      return { ok: true, reason: 'synced' };
    } catch (err) {
      this._wrappingKeyCache = null;
      console.warn('[E2E] Sync from server failed:', err.message);
      return { ok: false, reason: 'error' };
    }
  }
  _clearLocal() {
    return new Promise((resolve, reject) => {
      const tx = this._db.transaction('keys', 'readwrite');
      const s  = tx.objectStore('keys');
      s.delete('pub');
      s.delete('priv');
      s.delete('pq_kem_seed');
      s.delete('pq_dsa_seed');
      tx.oncomplete = () => resolve();
      tx.onerror    = () => reject(tx.error);
    });
  }
  async _generate() {
    return crypto.subtle.generateKey(
      { name: 'ECDH', namedCurve: 'P-256' },
      true, ['deriveKey', 'deriveBits']
    );
  }
  _openDB() {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open('haven_e2e', 2);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains('keys')) db.createObjectStore('keys');
      };
      req.onsuccess = () => { this._db = req.result; resolve(); };
      req.onerror  = () => reject(req.error);
    });
  }
  _saveLocal(pair) {
    return new Promise((resolve, reject) => {
      const tx = this._db.transaction('keys', 'readwrite');
      const s  = tx.objectStore('keys');
      s.put(pair.publicKey, 'pub');
      s.put(pair.privateKey, 'priv');
      tx.oncomplete = () => resolve();
      tx.onerror    = () => reject(tx.error);
    });
  }
  _loadLocal() {
    return new Promise((resolve, reject) => {
      const tx = this._db.transaction('keys', 'readonly');
      const s  = tx.objectStore('keys');
      const a  = s.get('pub');
      const b  = s.get('priv');
      tx.oncomplete = () => resolve(a.result && b.result ? { publicKey: a.result, privateKey: b.result } : null);
      tx.onerror    = () => reject(tx.error);
    });
  }
  _saveLocalPQ() {
    if (!this._db || !this._pqKemSeed || !this._pqDsaSeed) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const tx = this._db.transaction('keys', 'readwrite');
      const s = tx.objectStore('keys');
      s.put(new Uint8Array(this._pqKemSeed), 'pq_kem_seed');
      s.put(new Uint8Array(this._pqDsaSeed), 'pq_dsa_seed');
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }
  _loadLocalPQ() {
    if (!this._db || !HavenE2E._getPQ()) return Promise.resolve(false);
    return new Promise((resolve, reject) => {
      const tx = this._db.transaction('keys', 'readonly');
      const s = tx.objectStore('keys');
      const a = s.get('pq_kem_seed');
      const b = s.get('pq_dsa_seed');
      tx.oncomplete = () => {
        const k = a.result instanceof Uint8Array ? a.result : (a.result ? new Uint8Array(a.result) : null);
        const d = b.result instanceof Uint8Array ? b.result : (b.result ? new Uint8Array(b.result) : null);
        resolve(!!(k && d && this._setPQSeeds(k, d)));
      };
      tx.onerror = () => reject(tx.error);
    });
  }
  _toB64(buf) {
    const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
    if (typeof Buffer !== 'undefined') return Buffer.from(bytes).toString('base64');
    let bin = '';
    for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    return btoa(bin);
  }
  _fromB64(b64) {
    if (typeof Buffer !== 'undefined') return new Uint8Array(Buffer.from(b64, 'base64'));
    const bin = atob(b64);
    const buf = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) buf[i] = bin.charCodeAt(i);
    return buf;
  }
  _toB64Url(buf) {
    return this._toB64(buf).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
  }
  _fromB64Url(str) {
    const norm = str.replace(/-/g, '+').replace(/_/g, '/');
    return this._fromB64(norm + '==='.slice((norm.length + 3) % 4));
  }
}
if (typeof window !== 'undefined') window.HavenE2E = HavenE2E;
if (typeof module !== 'undefined' && module.exports) module.exports = HavenE2E;
