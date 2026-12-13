(function (root, factory) {
  const pq = (typeof root !== 'undefined' && root.HavenPQ) || (typeof require === 'function' ? (() => { try { return require('./pq-crypto.js'); } catch { return null; } })() : null);
  const api = factory((typeof crypto !== 'undefined' && crypto.subtle) ? crypto : require('crypto').webcrypto, pq);
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.HavenGroupCrypto = api;
})(typeof self !== 'undefined' ? self : globalThis, function (cryptoRef, HavenPQ) {
  'use strict';
  const subtle = cryptoRef.subtle;
  const enc = new TextEncoder();
  const dec = new TextDecoder();
  const SIG_CONTEXT = 'havenmsg:v1';
  const ROSTER_CONTEXT = 'havenroster:v1';
  const PQ_ROSTER_CONTEXT = 'havenpqroster:v1';
  const EPOCH_CONTEXT = 'havenepoch:v1';
  const EPOCH_COMMIT_CONTEXT = 'havenepochkey:v1';
  const VOICE_CONTEXT = 'havenvoice:v2';
  const WRAP_INFO = 'haven-group-key-wrap';
  const PQ_GROUP_WRAP_SALT = 'haven-pq-group-wrap-v1';
  const PQ_GROUP_WRAP_AAD = 'haven-group-key-wrap-pq';
  const PQ_VOICE_WRAP_SALT = 'haven-pq-voice-wrap-v1';
  const PQ_VOICE_WRAP_AAD = 'haven-voice-key-wrap-pq';
  const b64 = (bytes) => {
    const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    if (typeof Buffer !== 'undefined') return Buffer.from(arr).toString('base64');
    let s = '';
    for (let i = 0; i < arr.length; i++) s += String.fromCharCode(arr[i]);
    return btoa(s);
  };
  const unb64 = (str) => {
    if (typeof Buffer !== 'undefined') return new Uint8Array(Buffer.from(str, 'base64'));
    const bin = atob(str);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  };
  const getPQ = () => HavenPQ || (typeof globalThis !== 'undefined' ? globalThis.HavenPQ : null);
  const concat = (a, b) => {
    const out = new Uint8Array(a.length + b.length);
    out.set(a, 0);
    out.set(b, a.length);
    return out;
  };
  const lp = (parts) => enc.encode(parts.map((p) => `${p.length}:${p}`).join('|'));
  async function keyHashB64(raw) {
    return b64(new Uint8Array(await subtle.digest('SHA-256', raw)));
  }
  async function pqKeyFingerprint(keyB64) {
    if (typeof keyB64 !== 'string' || !keyB64) return '';
    const bytes = unb64(keyB64);
    const digest = new Uint8Array(await subtle.digest('SHA-256', bytes));
    let hex = '';
    for (let i = 0; i < digest.length; i++) hex += digest[i].toString(16).padStart(2, '0');
    return `sha256:${hex}`;
  }
  async function deriveHybridAesKey(ssEcdh, ssKem, ekBytes, saltStr) {
    const ikm = concat(ssEcdh instanceof Uint8Array ? ssEcdh : new Uint8Array(ssEcdh), ssKem);
    const hkdfKey = await subtle.importKey('raw', ikm, 'HKDF', false, ['deriveKey']);
    ikm.fill(0);
    const info = `aes-gcm-key|${await keyHashB64(ekBytes)}`;
    return subtle.deriveKey(
      { name: 'HKDF', hash: 'SHA-256', salt: enc.encode(saltStr), info: enc.encode(info) },
      hkdfKey,
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt', 'decrypt']
    );
  }
  async function generateSigningKeyPair() {
    return subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  }
  async function exportPublicJwk(key) {
    const jwk = await subtle.exportKey('jwk', key);
    return { kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y };
  }
  const importVerifyKey = (jwk) =>
    subtle.importKey('jwk', { ...jwk, ext: true }, { name: 'ECDSA', namedCurve: 'P-256' }, true, ['verify']);
  async function generateEpochKey() {
    return subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt']);
  }
  async function wrapEpochKey(epochKey, pairKey) {
    const raw = new Uint8Array(await subtle.exportKey('raw', epochKey));
    const iv = cryptoRef.getRandomValues(new Uint8Array(12));
    const ct = await subtle.encrypt({ name: 'AES-GCM', iv, additionalData: enc.encode(WRAP_INFO) }, pairKey, raw);
    raw.fill(0);
    return JSON.stringify({ v: 1, iv: b64(iv), ct: b64(new Uint8Array(ct)) });
  }
  async function wrapRawKeyPQ(rawKeyBytes, ssEcdh, memberPqEkB64, salt = PQ_GROUP_WRAP_SALT, aad = PQ_GROUP_WRAP_AAD) {
    const pq = getPQ();
    if (!pq) throw new Error('PQ crypto unavailable');
    const ek = unb64(memberPqEkB64);
    const { ciphertext, sharedSecret } = pq.mlKem1024.encaps(ek);
    const wrapKey = await deriveHybridAesKey(ssEcdh, sharedSecret, ek, salt);
    sharedSecret.fill(0);
    const iv = cryptoRef.getRandomValues(new Uint8Array(12));
    const ct = await subtle.encrypt({ name: 'AES-GCM', iv, additionalData: enc.encode(aad) }, wrapKey, rawKeyBytes);
    return JSON.stringify({ v: 2, kem: b64(ciphertext), iv: b64(iv), ct: b64(new Uint8Array(ct)) });
  }
  async function wrapEpochKeyPQ(epochKey, ssEcdh, memberPqEkB64, salt = PQ_GROUP_WRAP_SALT, aad = PQ_GROUP_WRAP_AAD) {
    const raw = new Uint8Array(await subtle.exportKey('raw', epochKey));
    try { return await wrapRawKeyPQ(raw, ssEcdh, memberPqEkB64, salt, aad); }
    finally { raw.fill(0); }
  }
  async function unwrapRawKey(wrapped, pairKey, pqOpts = null) {
    const o = typeof wrapped === 'string' ? JSON.parse(wrapped) : wrapped;
    if (o && o.v === 2) {
      const pq = getPQ();
      if (!pq || !pqOpts || !pqOpts.ssEcdh || !pqOpts.myPqSecretKey || !pqOpts.myPqPublicKey) {
        throw new Error('PQ key required to unwrap v2 epoch key');
      }
      const ssKem = pq.mlKem1024.decaps(pqOpts.myPqSecretKey, unb64(o.kem));
      const wrapKey = await deriveHybridAesKey(pqOpts.ssEcdh, ssKem, pqOpts.myPqPublicKey, pqOpts.salt || PQ_GROUP_WRAP_SALT);
      ssKem.fill(0);
      const raw = await subtle.decrypt(
        { name: 'AES-GCM', iv: unb64(o.iv), additionalData: enc.encode(pqOpts.aad || PQ_GROUP_WRAP_AAD) },
        wrapKey, unb64(o.ct)
      );
      return new Uint8Array(raw);
    }
    const raw = await subtle.decrypt(
      { name: 'AES-GCM', iv: unb64(o.iv), additionalData: enc.encode(WRAP_INFO) },
      pairKey, unb64(o.ct)
    );
    return new Uint8Array(raw);
  }
  async function unwrapEpochKey(wrapped, pairKey, pqOpts = null) {
    const raw = await unwrapRawKey(wrapped, pairKey, pqOpts);
    return subtle.importKey('raw', raw, { name: 'AES-GCM' }, true, ['encrypt', 'decrypt']);
  }
  function signingInput({ channelId, epoch, senderId, prev, iv, ct }) {
    return lp([SIG_CONTEXT, String(channelId), String(epoch), String(senderId), prev || '', iv, ct]);
  }
  const sign = async (signingPrivateKey, fields) =>
    b64(new Uint8Array(await subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, signingPrivateKey, signingInput(fields))));
  async function verify(signingPublicJwk, sig, fields) {
    try {
      return await subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, await importVerifyKey(signingPublicJwk), unb64(sig), signingInput(fields));
    } catch { return false; }
  }
  function signPQ(pqSigningSecretKey, fields) {
    const pq = getPQ();
    if (!pq || !pqSigningSecretKey) return null;
    return b64(pq.mlDsa87.sign(pqSigningSecretKey, signingInput(fields)));
  }
  function verifyPQ(pqSigningPublicKeyB64, pqSigB64, fields) {
    try {
      const pq = getPQ();
      if (!pq || !pqSigningPublicKeyB64 || !pqSigB64) return false;
      return pq.mlDsa87.verify(unb64(pqSigningPublicKeyB64), signingInput(fields), unb64(pqSigB64));
    } catch { return false; }
  }
  async function envelopeHash(envelope) {
    const s = typeof envelope === 'string' ? envelope : JSON.stringify(envelope);
    return b64(new Uint8Array(await subtle.digest('SHA-256', enc.encode(s))));
  }
  async function encryptGroupMessage(plaintext, { epochKey, epoch, channelId, senderId, prev, signingPrivateKey, pqSigningSecretKey = null }) {
    const iv = cryptoRef.getRandomValues(new Uint8Array(12));
    const ct = await subtle.encrypt({ name: 'AES-GCM', iv }, epochKey, enc.encode(plaintext));
    const ivB = b64(iv);
    const ctB = b64(new Uint8Array(ct));
    const fields = { channelId, epoch, senderId, prev, iv: ivB, ct: ctB };
    const sig = await sign(signingPrivateKey, fields);
    const out = { v: 3, e: epoch, prev: prev || null, iv: ivB, ct: ctB, sig };
    if (pqSigningSecretKey && getPQ()) out.pqSig = signPQ(pqSigningSecretKey, fields);
    return out;
  }
  async function decryptGroupMessage(envelope, { epochKey, channelId, senderId, signingPublicJwk, pqSigningPublicKey = null, requirePq = false }) {
    const env = typeof envelope === 'string' ? JSON.parse(envelope) : envelope;
    if (!env || env.v !== 3) return { ok: false, plaintext: null, reason: 'unsupported-version' };
    if (!env.sig) return { ok: false, plaintext: null, reason: 'unsigned' };
    const fields = { channelId, epoch: env.e, senderId, prev: env.prev, iv: env.iv, ct: env.ct };
    const good = await verify(signingPublicJwk, env.sig, fields);
    if (!good) return { ok: false, plaintext: null, reason: 'bad-signature' };
    if (requirePq && !env.pqSig) return { ok: false, plaintext: null, reason: 'pq-downgrade' };
    if (env.pqSig && pqSigningPublicKey) {
      if (!verifyPQ(pqSigningPublicKey, env.pqSig, fields)) return { ok: false, plaintext: null, reason: 'bad-pq-signature' };
    } else if (requirePq) {
      return { ok: false, plaintext: null, reason: 'bad-pq-signature' };
    }
    try {
      const pt = await subtle.decrypt({ name: 'AES-GCM', iv: unb64(env.iv) }, epochKey, unb64(env.ct));
      return { ok: true, plaintext: dec.decode(pt), reason: null, pqVerified: !!(env.pqSig && pqSigningPublicKey) };
    } catch {
      return { ok: false, plaintext: null, reason: 'wrong-epoch-key' };
    }
  }
  async function rosterDigest(members) {
    const canon = members
      .map((m) => ({
        id: Number(m.id),
        ecdh: m.ecdhJwk ? `${m.ecdhJwk.x}.${m.ecdhJwk.y}` : '',
        sign: m.signJwk ? `${m.signJwk.x}.${m.signJwk.y}` : '',
      }))
      .sort((a, b) => a.id - b.id)
      .map((m) => `${m.id}:${m.ecdh}:${m.sign}`)
      .join('|');
    const bytes = await subtle.digest('SHA-256', enc.encode(`${ROSTER_CONTEXT}|${canon}`));
    return b64(new Uint8Array(bytes));
  }
  async function pqRosterDigest(members) {
    const hashKey = async (k) => (k ? keyHashB64(unb64(k)) : '');
    const sorted = [...members].sort((a, b) => Number(a.id) - Number(b.id));
    const parts = [];
    for (const m of sorted) {
      const kh = await hashKey(m.pqPublicKey);
      const sh = await hashKey(m.pqSigningKey);
      parts.push(`${Number(m.id)}:${kh}:${sh}`);
    }
    const bytes = await subtle.digest('SHA-256', enc.encode(`${PQ_ROSTER_CONTEXT}|${parts.join('|')}`));
    return b64(new Uint8Array(bytes));
  }
  async function epochKeyCommit(epochKey) {
    const raw = new Uint8Array(await subtle.exportKey('raw', epochKey));
    const ctx = enc.encode(EPOCH_COMMIT_CONTEXT);
    const buf = new Uint8Array(ctx.length + raw.length);
    buf.set(ctx, 0);
    buf.set(raw, ctx.length);
    raw.fill(0);
    const digest = new Uint8Array(await subtle.digest('SHA-256', buf));
    buf.fill(0);
    return b64(digest);
  }
  function epochInput({ channelId, epoch, publisherId, keyCommit, roster }) {
    return lp([EPOCH_CONTEXT, String(channelId), String(epoch), String(publisherId), keyCommit || '', roster || '']);
  }
  function pqEpochInput(fields, pqRosterDigestStr) {
    return enc.encode(`${dec.decode(epochInput(fields))}|pq:${pqRosterDigestStr}`);
  }
  const signEpoch = async (signingPrivateKey, fields) =>
    b64(new Uint8Array(await subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, signingPrivateKey, epochInput(fields))));
  async function verifyEpoch(signingPublicJwk, sig, fields) {
    try {
      return await subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, await importVerifyKey(signingPublicJwk), unb64(sig), epochInput(fields));
    } catch { return false; }
  }
  function signEpochPQ(pqSigningSecretKey, fields, pqRosterDigestStr) {
    const pq = getPQ();
    if (!pq || !pqSigningSecretKey) return null;
    return b64(pq.mlDsa87.sign(pqSigningSecretKey, pqEpochInput(fields, pqRosterDigestStr)));
  }
  function verifyEpochPQ(pqSigningPublicKeyB64, pqSigB64, fields, pqRosterDigestStr) {
    try {
      const pq = getPQ();
      if (!pq || !pqSigningPublicKeyB64 || !pqSigB64) return false;
      return pq.mlDsa87.verify(unb64(pqSigningPublicKeyB64), pqEpochInput(fields, pqRosterDigestStr), unb64(pqSigB64));
    } catch { return false; }
  }
  function voiceSignInput({ channelId, senderId, targetUserId, keyId, wrapped, sessionNonce = '', timestamp = 0 }) {
    return lp([VOICE_CONTEXT, String(channelId), String(senderId), String(targetUserId), String(keyId), wrapped, String(sessionNonce || ''), String(timestamp || 0)]);
  }
  async function signVoiceKey(signingPrivateKey, pqSigningSecretKey, fields) {
    const msg = voiceSignInput(fields);
    const sig = b64(new Uint8Array(await subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, signingPrivateKey, msg)));
    const pq = getPQ();
    const pqSig = pq && pqSigningSecretKey ? b64(pq.mlDsa87.sign(pqSigningSecretKey, msg)) : null;
    return { sig, pqSig };
  }
  async function verifyVoiceKey(signingPublicJwk, pqSigningPublicKeyB64, sig, pqSig, fields, requirePq = false) {
    try {
      const msg = voiceSignInput(fields);
      const ok = await subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, await importVerifyKey(signingPublicJwk), unb64(sig), msg);
      if (!ok) return false;
      if (requirePq && !pqSig) return false;
      if (pqSig && pqSigningPublicKeyB64) {
        const pq = getPQ();
        return !!(pq && pq.mlDsa87.verify(unb64(pqSigningPublicKeyB64), msg, unb64(pqSig)));
      }
      return !requirePq;
    } catch { return false; }
  }
  const wrapVoiceKeyPQ = (rawMediaKey, ssEcdh, peerPqEkB64) => wrapRawKeyPQ(rawMediaKey, ssEcdh, peerPqEkB64, PQ_VOICE_WRAP_SALT, PQ_VOICE_WRAP_AAD);
  const unwrapVoiceKeyPQ = (wrapped, pairKey, pqOpts) => unwrapRawKey(wrapped, pairKey, pqOpts ? { ...pqOpts, salt: PQ_VOICE_WRAP_SALT, aad: PQ_VOICE_WRAP_AAD } : null);
  function verifyChain(envelopeHashes, messages) {
    const seen = new Set(envelopeHashes);
    const breaks = [];
    for (const m of messages) {
      if (!m.prev) continue;
      if (!seen.has(m.prev)) breaks.push({ id: m.id ?? null, missingPrev: m.prev });
    }
    return { ok: breaks.length === 0, breaks };
  }
  return {
    generateSigningKeyPair, exportPublicJwk,
    generateEpochKey, wrapEpochKey, wrapEpochKeyPQ, wrapRawKeyPQ, unwrapEpochKey, unwrapRawKey,
    sign, verify, signPQ, verifyPQ, signingInput,
    encryptGroupMessage, decryptGroupMessage, envelopeHash,
    rosterDigest, pqRosterDigest, verifyChain,
    epochKeyCommit, epochInput, pqEpochInput, signEpoch, verifyEpoch, signEpochPQ, verifyEpochPQ,
    voiceSignInput, signVoiceKey, verifyVoiceKey, wrapVoiceKeyPQ, unwrapVoiceKeyPQ,
    keyHashB64, pqKeyFingerprint, deriveHybridAesKey,
    _b64: b64, _unb64: unb64,
  };
});
