'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const vm = require('node:vm');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { io } = require('socket.io-client');
const Database = require('better-sqlite3');

const ROOT = path.join(__dirname, '..');
const HavenPQ = require(path.join(ROOT, 'public/js/pq-crypto.js'));
globalThis.HavenPQ = HavenPQ;
const HavenGroupCrypto = require(path.join(ROOT, 'public/js/e2e-group.js'));
globalThis.HavenGroupCrypto = HavenGroupCrypto;
const HavenE2E = require(path.join(ROOT, 'public/js/e2e.js'));
const HavenVoiceE2EE = require(path.join(ROOT, 'public/js/voice-e2ee.js'));
const pqKeys = require(path.join(ROOT, 'src/pqKeys.js'));
if (!process.env.JWT_SECRET) process.env.JWT_SECRET = 'pq-security-hardening-test-secret';
const { createPostgresPosting } = require(path.join(ROOT, 'src/socketHandlers/postgresPosting.js'));
const { createPostgresMessageActions } = require(path.join(ROOT, 'src/socketHandlers/postgresMessageActions.js'));
const subtle = crypto.webcrypto.subtle;
const b64 = (u) => Buffer.from(u).toString('base64');

function packKemPair(c0, c1) {
  return [c0 & 0xff, ((c0 >>> 8) & 0x0f) | ((c1 & 0x0f) << 4), (c1 >>> 4) & 0xff];
}

function makeKemEkWithCoeff(pairIndex, c0, c1, fillRho = 0xff) {
  const buf = Buffer.alloc(1568, 0);
  const [b0, b1, b2] = packKemPair(c0, c1);
  const off = pairIndex * 3;
  buf[off] = b0;
  buf[off + 1] = b1;
  buf[off + 2] = b2;
  buf.fill(fillRho, 1536, 1568);
  return buf;
}

function makeStorage() {
  const data = new Map();
  return {
    getItem: (k) => (data.has(k) ? data.get(k) : null),
    setItem: (k, v) => data.set(k, String(v)),
    removeItem: (k) => data.delete(k),
    _map: data,
  };
}

function loadClientModule(relPath, extra = {}) {
  const src = fs.readFileSync(path.join(ROOT, relPath), 'utf8').replace(/^export default/m, 'module.exports =');
  const storage = extra.localStorage || makeStorage();
  const ctx = vm.createContext({
    module: { exports: {} },
    HavenPQ,
    HavenGroupCrypto,
    HavenE2E,
    HavenVoiceE2EE,
    crypto: crypto.webcrypto,
    Buffer,
    TextEncoder,
    TextDecoder,
    console,
    setTimeout,
    clearTimeout,
    localStorage: storage,
    sessionStorage: makeStorage(),
    t: (key, vars) => (vars ? `${key}:${JSON.stringify(vars)}` : key),
    ...extra,
  });
  vm.runInContext(src, ctx, { filename: path.basename(relPath) });
  return { exports: ctx.module.exports, localStorage: storage };
}

function loadVoiceManager(extra = {}) {
  const src = fs.readFileSync(path.join(ROOT, 'public/js/voice.js'), 'utf8');
  const ctx = vm.createContext({
    HavenPQ,
    HavenGroupCrypto,
    HavenVoiceE2EE,
    crypto: crypto.webcrypto,
    Buffer,
    TextEncoder,
    TextDecoder,
    console,
    setTimeout,
    clearTimeout,
    localStorage: makeStorage(),
    window: {},
    document: extra.document || undefined,
    ...extra,
  });
  vm.runInContext(`${src}\nthis.__VoiceManager = VoiceManager;`, ctx, { filename: 'voice.js' });
  return ctx.__VoiceManager;
}

async function makeUser(seedByte, id) {
  const e2e = new HavenE2E();
  e2e._keyPair = await subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveKey', 'deriveBits']);
  e2e._publicKeyJwk = await subtle.exportKey('jwk', e2e._keyPair.publicKey);
  e2e._signingPair = await HavenGroupCrypto.generateSigningKeyPair();
  e2e._signingPublicJwk = await HavenGroupCrypto.exportPublicJwk(e2e._signingPair.publicKey);
  const kemSeed = new Uint8Array(64).map((_, i) => (seedByte * 19 + i * 7 + 3) & 0xff);
  const dsaSeed = new Uint8Array(32).map((_, i) => (seedByte * 31 + i * 11 + 5) & 0xff);
  e2e._setPQSeeds(kemSeed, dsaSeed);
  e2e._ready = true;
  e2e.id = id;
  return e2e;
}

// ── Finding 6: FIPS 203 ML-KEM-1024 ByteDecode_12 modulus check ─────────────

test('Finding 6: isValidKemEk enforces FIPS 203 coefficient < 3329 across all 1536 polynomial bytes', () => {
  const validKp = HavenPQ.mlKem1024.keygen(crypto.randomBytes(64));
  assert.equal(pqKeys.isValidKemEk(b64(validKp.publicKey)), true);

  const maxValid = Buffer.alloc(1568, 0);
  const [v0, v1, v2] = packKemPair(3328, 3328);
  for (let i = 0; i < 1536; i += 3) {
    maxValid[i] = v0;
    maxValid[i + 1] = v1;
    maxValid[i + 2] = v2;
  }
  maxValid.fill(0xff, 1536, 1568);
  assert.equal(pqKeys.isValidKemEk(b64(maxValid)), true, '3328 (q-1) and unrestricted 0xff rho seed must pass');

  assert.equal(pqKeys.isValidKemEk(b64(makeKemEkWithCoeff(0, 3329, 0))), false, 'c0 === 3329 at offset 0 must fail');
  assert.equal(pqKeys.isValidKemEk(b64(makeKemEkWithCoeff(0, 0, 3329))), false, 'c1 === 3329 at offset 0 must fail');
  assert.equal(pqKeys.isValidKemEk(b64(makeKemEkWithCoeff(255, 4095, 100))), false, 'mid-polynomial coeff 4095 must fail');
  assert.equal(pqKeys.isValidKemEk(b64(makeKemEkWithCoeff(511, 0, 3329))), false, 'final coeff (pair 511 c1) === 3329 must fail');
  assert.equal(pqKeys.isValidKemEk(b64(Buffer.alloc(1568, 0xff))), false, 'all-0xff key must fail');
});

// ── Findings 1A & 3: Full SHA-256 TOFU PQ pinning & 1:1 DM anti-downgrade ────

test('Findings 1A & 3: 1:1 DM PQ pinning uses full SHA-256 digests, detects tail tampering, and blocks downgrade', async () => {
  const alice = await makeUser(1, 1);
  const bob = await makeUser(2, 2);
  const storage = makeStorage();
  const { exports: platform } = loadClientModule('public/js/modules/app-platform.js', { localStorage: storage });

  const asked = [];
  const app = Object.assign(Object.create(null), platform, {
    user: { id: 1 },
    e2e: alice,
    channels: [{ id: 10, code: 'dm111111', is_dm: 1, dm_target: { id: 2, username: 'bob' } }],
    currentChannel: 'dm111111',
    _dmPublicKeys: { 2: bob.publicKeyJwk },
    _dmPqPublicKeys: { 2: bob.pqPublicKeyB64 },
    _dmPqSigningKeys: { 2: bob.pqSigningKeyB64 },
    _e2eNoKey: new Set(),
    _e2eKeyNotices: new Map(),
    _dmGateAsking: new Map(),
    _plainDmOk: new Set(),
    _fmtDateTime: () => 'now',
    _updateE2EIndicator: async () => {},
    _showE2EVerification: () => {},
    _askChoice: async (title, body, buttons) => { asked.push({ title, body, buttons }); return 'cancel'; },
  });

  // First sight pins full SHA-256 hex digest (NOT 64-char base64 prefix)
  assert.equal(await app._e2ePqPinCheck(2, bob.pqPublicKeyB64, bob.pqSigningKeyB64), 'new');
  const stored = app._e2ePqPins()[2];
  assert.match(stored, /^sha256:[0-9a-f]{64}\|sha256:[0-9a-f]{64}$/);
  assert.equal(await app._e2ePqPinCheck(2, bob.pqPublicKeyB64, bob.pqSigningKeyB64), 'same');

  // Flipping ONLY the final byte (byte 1567 of KEM or 2591 of DSA — identical first 64 base64 chars!) MUST be caught
  const tailKem = Buffer.from(bob.pqPublicKeyB64, 'base64');
  tailKem[tailKem.length - 1] ^= 0x01;
  const tailKemB64 = tailKem.toString('base64');
  assert.equal(tailKemB64.slice(0, 64), bob.pqPublicKeyB64.slice(0, 64));
  assert.equal(await app._e2ePqPinCheck(2, tailKemB64, bob.pqSigningKeyB64), 'changed');

  const tailDsa = Buffer.from(bob.pqSigningKeyB64, 'base64');
  tailDsa[tailDsa.length - 1] ^= 0x01;
  const tailDsaB64 = tailDsa.toString('base64');
  assert.equal(tailDsaB64.slice(0, 64), bob.pqSigningKeyB64.slice(0, 64));
  assert.equal(await app._e2ePqPinCheck(2, bob.pqPublicKeyB64, tailDsaB64), 'changed');

  // Legacy 64-char prefix pin compatibility + automatic upgrade
  storage.setItem(app._e2ePqPinStore(), JSON.stringify({
    ...app._e2ePqPins(),
    3: `${bob.pqPublicKeyB64.slice(0, 64)}|${bob.pqSigningKeyB64.slice(0, 64)}`,
  }));
  assert.equal(await app._e2ePqPinCheck(3, bob.pqPublicKeyB64, bob.pqSigningKeyB64), 'same');
  assert.match(app._e2ePqPins()[3], /^sha256:[0-9a-f]{64}\|sha256:[0-9a-f]{64}$/);

  // Stripping PQ key for a pinned peer MUST return 'downgraded' (NEVER 'none')
  assert.equal(await app._e2ePqPinCheck(2, null, null), 'downgraded');
  assert.equal(await app._e2ePqPinCheck(2, bob.pqPublicKeyB64, null), 'downgraded');
  assert.equal(await app._e2ePqPinCheck(999, null, null), 'none');

  // _dmSendGateAsk MUST fail closed (return null) when pinned peer's PQ key is stripped
  app._e2ePinCheck(2, bob.publicKeyJwk);
  delete app._dmPqPublicKeys[2];
  delete app._dmPqSigningKeys[2];
  const gateResult = await app._dmSendGateAsk(app.channels[0]);
  assert.equal(gateResult, null, 'DM send gate must block when pinned PQ key is missing');
  assert.equal(asked.length, 1);
  assert.match(asked[0].title, /Downgrade/i);
  assert.equal(asked[0].buttons.some(b => b.id === 'trust'), false, 'downgrade warning must not allow silent bypass');
});

// ── Findings 1B & 3: Group epoch/message PQ anti-downgrade & full SHA-256 pins ─

test('Findings 1B & 3: group epoch & message decrypt fail closed on stripped PQ sigs and verify local SHA-256 pins', async () => {
  const alice = await makeUser(4, 1);
  const bob = await makeUser(5, 2);
  const storage = makeStorage();
  const { exports: platform } = loadClientModule('public/js/modules/app-platform.js', { localStorage: storage });
  const { exports: groups } = loadClientModule('public/js/modules/app-groups.js', { localStorage: storage });

  const serverView = {
    1: { jwk: alice.publicKeyJwk, sign: [alice.signingPublicJwk], pqPub: alice.pqPublicKeyB64, pqSign: [alice.pqSigningKeyB64] },
    2: { jwk: bob.publicKeyJwk, sign: [bob.signingPublicJwk], pqPub: bob.pqPublicKeyB64, pqSign: [bob.pqSigningKeyB64] },
  };
  let rosterHasPq = true;
  const bobApp = Object.assign(Object.create(null), platform, groups, {
    user: { id: 2 },
    e2e: bob,
    channels: [{ id: 55, code: 'grp12345', is_dm: 1, is_group: 1 }],
    currentChannel: 'grp12345',
    _dmPublicKeys: {},
    _dmPqPublicKeys: {},
    _dmPqSigningKeys: {},
    toasts: [],
    _showToast(m) { this.toasts.push(m); },
    _getNickname: (id, name) => name,
    _askChoice: async () => 'cancel',
    _groupReq: async (ev, payload) => {
      if (ev === 'get-signing-key') {
        const v = serverView[payload.userId];
        return { ev: 'signing-key-result', data: { userId: payload.userId, jwk: v.sign[0], keys: v.sign, pqSigningKey: v.pqSign[0] || null, pqKeys: v.pqSign } };
      }
      if (ev === 'get-group-roster') {
        return {
          ev: 'group-roster',
          data: {
            code: 'grp12345', id: 55, epoch: 1,
            members: [1, 2].map(id => ({
              id, username: `u${id}`, publicKey: serverView[id].jwk, signingKey: serverView[id].sign[0],
              ...(rosterHasPq ? { pqPublicKey: serverView[id].pqPub, pqSigningKey: serverView[id].pqSign[0] } : {}),
            })),
            pending: [],
          },
        };
      }
      return null;
    },
  });

  // Build genuine PQ-signed epoch 1 from Alice
  const epochKey = await HavenGroupCrypto.generateEpochKey();
  const ssAB = await alice.pairKeyRaw(2, bob.publicKeyJwk);
  const wrappedForBob = await HavenGroupCrypto.wrapEpochKeyPQ(epochKey, ssAB, bob.pqPublicKeyB64);
  const roll = [
    { id: 1, ecdhJwk: alice.publicKeyJwk, signJwk: alice.signingPublicJwk, pqPublicKey: alice.pqPublicKeyB64, pqSigningKey: alice.pqSigningKeyB64 },
    { id: 2, ecdhJwk: bob.publicKeyJwk, signJwk: bob.signingPublicJwk, pqPublicKey: bob.pqPublicKeyB64, pqSigningKey: bob.pqSigningKeyB64 },
  ];
  const fields = {
    channelId: 55, epoch: 1, publisherId: 1,
    keyCommit: await HavenGroupCrypto.epochKeyCommit(epochKey),
    roster: await HavenGroupCrypto.rosterDigest(roll),
  };
  const sig = await HavenGroupCrypto.signEpoch(alice.signingPrivateKey, fields);
  const pqRosterDigest = await HavenGroupCrypto.pqRosterDigest(roll);
  const pqSig = HavenGroupCrypto.signEpochPQ(alice.pqDsaSecretKey, fields, pqRosterDigest);
  const roster = (await bobApp._groupReq('get-group-roster', { code: 'grp12345' })).data;

  // Genuine PQ epoch succeeds and pins Alice's full SHA-256 PQ signing key
  const opened = await bobApp._groupOpenEpochKey('grp12345', {
    epoch: 1, wrappedKey: wrappedForBob, wrappedBy: 1, publishedBy: 1, sig, roster: roll, pqSig, pqRosterDigest,
  }, roster);
  assert.ok(opened, 'valid PQ-signed epoch opens');
  assert.match(bobApp._pqSigPins()[1][0], /^sha256:[0-9a-f]{64}$/);
  bobApp._groupState('grp12345').keys.set(1, opened);
  bobApp._groupState('grp12345').epoch = 1;
  bobApp._groupState('grp12345').fresh = true;

  // Stripping BOTH pqSig and pqRosterDigest MUST fail closed even if server also strips pqSigningKey from get-signing-key
  serverView[1].pqSign = [];
  bobApp._pqSignerKeys?.delete(1);
  const strippedEpoch = await bobApp._groupOpenEpochKey('grp12345', {
    epoch: 1, wrappedKey: wrappedForBob, wrappedBy: 1, publishedBy: 1, sig,
    roster: roll.map(({ id, ecdhJwk, signJwk }) => ({ id, ecdhJwk, signJwk })),
    pqSig: null, pqRosterDigest: null,
  }, roster);
  assert.equal(strippedEpoch, null, 'stripping both pqSig and pqRosterDigest must fail closed for PQ-pinned publisher');

  // Restoring Alice's PQ key on server: valid message decrypts with pqVerified = true
  serverView[1].pqSign = [alice.pqSigningKeyB64];
  bobApp._pqSignerKeys?.delete(1);
  const pqMsg = await HavenGroupCrypto.encryptGroupMessage('secret PQ group msg', {
    epochKey, epoch: 1, channelId: 55, senderId: 1, prev: null,
    signingPrivateKey: alice.signingPrivateKey, pqSigningSecretKey: alice.pqDsaSecretKey,
  });
  const okDec = await bobApp._groupDecrypt('grp12345', JSON.stringify(pqMsg), 1, 10);
  assert.equal(okDec.ok, true);
  assert.equal(okDec.pqVerified, true);

  // Server strips pqSigningKey from st.roster AND attacker strips env.pqSig -> MUST STILL FAIL CLOSED against local _pqSigPins()
  rosterHasPq = false;
  bobApp._groupState('grp12345').roster = (await bobApp._groupReq('get-group-roster', { code: 'grp12345' })).data;
  const downgradedEnv = { ...pqMsg };
  delete downgradedEnv.pqSig;
  const badDec = await bobApp._groupDecrypt('grp12345', JSON.stringify(downgradedEnv), 1, 11);
  assert.equal(badDec.ok, false);
  assert.equal(badDec.reason, 'pq-downgrade');

  // Tail-byte mutation on ML-DSA-87 signing key (same first 64 base64 chars!) is rejected by _groupPartitionPqSigners
  const tailDsa = Buffer.from(alice.pqSigningKeyB64, 'base64');
  tailDsa[tailDsa.length - 1] ^= 0x01;
  const part = await bobApp._groupPartitionPqSigners(1, [tailDsa.toString('base64')]);
  assert.equal(part.accepted.length, 0);
  assert.equal(part.unaccepted.length, 1);
});

// ── Finding 5: v:4 o.sw AAD + isSelf restriction & badge spoofing ────────────

test('Finding 5: v:4 o.sw rejects cross-conversation replay and sender spoofing; plaintext/v:2 cannot spoof PQ badge', async () => {
  const alice = await makeUser(7, 1);
  const bob = await makeUser(8, 2);

  const envStr = await alice.encrypt('Top secret to Bob', 2, bob.publicKeyJwk, bob.pqPublicKeyB64, {
    channelId: 100, senderId: 1, recipientId: 2,
  });
  // Bob decrypts via KEM
  assert.equal(await bob.decrypt(envStr, 1, alice.publicKeyJwk, { channelId: 100, senderId: 1, recipientId: 2, isSelf: false }), 'Top secret to Bob');
  // Alice decrypts her own message via o.sw ONLY with isSelf: true and exact matching (channelId, senderId, recipientId)
  assert.equal(await alice.decrypt(envStr, 2, bob.publicKeyJwk, { channelId: 100, senderId: 1, recipientId: 2, isSelf: true }), 'Top secret to Bob');
  // Sender spoofing: attacker replays Alice's sent ciphertext claiming Bob sent it (isSelf: false)
  assert.equal(await alice.decrypt(envStr, 2, bob.publicKeyJwk, { channelId: 100, senderId: 2, recipientId: 1, isSelf: false }), null);
  assert.equal(await alice.decrypt(envStr, 2, bob.publicKeyJwk), null, 'omitting isSelf must fail closed on o.sw');
  // Cross-conversation replay: different channelId or recipientId or senderId
  assert.equal(await alice.decrypt(envStr, 2, bob.publicKeyJwk, { channelId: 200, senderId: 1, recipientId: 2, isSelf: true }), null);
  assert.equal(await alice.decrypt(envStr, 3, bob.publicKeyJwk, { channelId: 100, senderId: 1, recipientId: 3, isSelf: true }), null);
  assert.equal(await alice.decrypt(envStr, 2, bob.publicKeyJwk, { channelId: 100, senderId: 9, recipientId: 2, isSelf: true }), null);

  // Badge spoofing test in app-platform.js _decryptMessages
  const { exports: platform } = loadClientModule('public/js/modules/app-platform.js');
  const app = Object.assign(Object.create(null), platform, {
    user: { id: 2 },
    e2e: bob,
    channels: [{ id: 100, code: 'dm000100', is_dm: 1, dm_target: { id: 1, username: 'alice' } }],
    currentChannel: 'dm000100',
    _dmPublicKeys: { 1: alice.publicKeyJwk },
  });

  // 1) Plaintext message containing literal '"v":4' must NOT get _pqVerified
  const plainSpoof = { id: 1, user_id: 1, content: 'look fake {"v":4,"kem":"x","sw":"y","iv":"z","ct":"w"} text' };
  // 2) Classical v:2 ciphertext smuggling '"v":4' in an extra JSON property must NOT get _pqVerified
  const v2Raw = JSON.parse(await alice.encrypt('classical msg', 2, bob.publicKeyJwk, null));
  v2Raw.spoof = '"v":4';
  const v2Spoof = { id: 2, user_id: 1, content: JSON.stringify(v2Raw) };
  // 3) Genuine v:4 message MUST get _pqVerified = true
  const realV4 = { id: 3, user_id: 1, content: envStr };

  await app._decryptMessages([plainSpoof, v2Spoof, realV4], 'dm000100');
  assert.equal(Boolean(plainSpoof._pqVerified), false, 'plaintext containing "v":4 must not spoof PQ badge');
  assert.equal(v2Spoof.content, 'classical msg');
  assert.equal(v2Spoof._e2e, true);
  assert.equal(v2Spoof._pqVerified, false, 'v:2 envelope smuggling "v":4 must not spoof PQ badge');
  assert.equal(realV4.content, 'Top secret to Bob');
  assert.equal(realV4._pqVerified, true);
});

// ── Findings 1C, 2, 7B, 7C: Voice E2EE TOFU pinning, replay & badge accuracy ─

test('Findings 1C, 2, 7B & 7C: SFrame sliding-window anti-replay, voice session binding, TOFU pinning & badge', async () => {
  // 1) SFrame 256-frame sliding-window anti-replay
  const mediaKey = crypto.randomBytes(32);
  const slot = await HavenVoiceE2EE.deriveSFrameKeys(mediaKey);
  const keysById = new Map([[1, slot]]);
  const enc = (ctr, txt = `frame-${ctr}`) => HavenVoiceE2EE.encryptFrame(
    new TextEncoder().encode(txt),
    { encKey: slot.encKey, baseIv: slot.baseIv, senderId: 7, keyId: 1, counter: ctr, isVideo: false }
  );
  const f10 = await enc(10);
  const f12 = await enc(12);
  const f11 = await enc(11);
  assert.equal(new TextDecoder().decode(await HavenVoiceE2EE.decryptFrame(f10, { keysById, senderId: 7, allowPlaintext: false })), 'frame-10');
  assert.equal(new TextDecoder().decode(await HavenVoiceE2EE.decryptFrame(f12, { keysById, senderId: 7, allowPlaintext: false })), 'frame-12');
  assert.equal(new TextDecoder().decode(await HavenVoiceE2EE.decryptFrame(f11, { keysById, senderId: 7, allowPlaintext: false })), 'frame-11', 'in-window out-of-order frame accepted');
  // Duplicate / replayed frame MUST be rejected
  assert.equal(await HavenVoiceE2EE.decryptFrame(f10, { keysById, senderId: 7, allowPlaintext: false }), null, 'replayed frame 10 rejected');
  assert.equal(await HavenVoiceE2EE.decryptFrame(f11, { keysById, senderId: 7, allowPlaintext: false }), null, 'replayed frame 11 rejected');
  assert.equal(await HavenVoiceE2EE.decryptFrame(f12, { keysById, senderId: 7, allowPlaintext: false }), null, 'replayed frame 12 rejected');

  // Unauthenticated forged high-counter packet must NOT advance window
  const forgedHigh = await enc(999999);
  forgedHigh[0] ^= 0xff;
  assert.equal(await HavenVoiceE2EE.decryptFrame(forgedHigh, { keysById, senderId: 7, allowPlaintext: false }), null);
  const f13 = await enc(13);
  assert.equal(new TextDecoder().decode(await HavenVoiceE2EE.decryptFrame(f13, { keysById, senderId: 7, allowPlaintext: false })), 'frame-13', 'forged high counter did not DoS replay window');

  // Frame older than REPLAY_WINDOW (256) behind max is rejected
  const f300 = await enc(300);
  const f40 = await enc(40);
  assert.ok(await HavenVoiceE2EE.decryptFrame(f300, { keysById, senderId: 7, allowPlaintext: false }));
  assert.equal(await HavenVoiceE2EE.decryptFrame(f40, { keysById, senderId: 7, allowPlaintext: false }), null, 'frame older than 256 window rejected');

  // 2) voiceSignInput binds sessionNonce & timestamp
  const alice = await makeUser(11, 1);
  const bob = await makeUser(12, 2);
  const mallory = await makeUser(13, 2);
  const ssAB = await alice.pairKeyRaw(2, bob.publicKeyJwk);
  const wrapped = await HavenGroupCrypto.wrapVoiceKeyPQ(mediaKey, ssAB, bob.pqPublicKeyB64);
  const now = Date.now();
  const baseFields = { channelId: 77, senderId: 1, targetUserId: 2, keyId: 1, wrapped, sessionNonce: 'room1:bobnonce1', timestamp: now };
  const signed = await HavenGroupCrypto.signVoiceKey(alice.signingPrivateKey, alice.pqDsaSecretKey, baseFields);
  assert.equal(await HavenGroupCrypto.verifyVoiceKey(alice.signingPublicJwk, alice.pqSigningKeyB64, signed.sig, signed.pqSig, baseFields, true), true);
  assert.equal(await HavenGroupCrypto.verifyVoiceKey(alice.signingPublicJwk, alice.pqSigningKeyB64, signed.sig, signed.pqSig, { ...baseFields, sessionNonce: 'room2:bobnonce2' }, true), false, 'cross-session nonce fails verification');
  assert.equal(await HavenGroupCrypto.verifyVoiceKey(alice.signingPublicJwk, alice.pqSigningKeyB64, signed.sig, signed.pqSig, { ...baseFields, timestamp: now + 1000 }, true), false, 'tampered timestamp fails verification');

  // 3) VoiceManager TOFU pinning, replay rejection, and truthful PQ E2EE badge
  const badgeEl = { id: 'voice-e2ee-badge', style: { cssText: '', display: '' }, textContent: '', title: '' };
  const fakeDoc = {
    getElementById: (id) => (id === 'voice-e2ee-badge' ? badgeEl : null),
    querySelector: () => null,
    createElement: () => badgeEl,
  };
  const VoiceManager = loadVoiceManager({ document: fakeDoc });
  const storage = makeStorage();
  const { exports: platform } = loadClientModule('public/js/modules/app-platform.js', { localStorage: storage });
  const { exports: groups } = loadClientModule('public/js/modules/app-groups.js', { localStorage: storage });

  const bobApp = Object.assign(Object.create(null), platform, groups, {
    user: { id: 2 },
    e2e: bob,
    channels: [{ id: 77, code: 'vc123456', encrypted: 1 }],
  });

  // Pre-pin Alice's genuine keys in Bob's local TOFU store
  bobApp._e2ePinCheck(1, alice.publicKeyJwk);
  await bobApp._e2ePqPinCheck(1, alice.pqPublicKeyB64, alice.pqSigningKeyB64);
  bobApp._sigPinAdd(1, [alice.signingPublicJwk]);
  await bobApp._pqSigPinAdd(1, [alice.pqSigningKeyB64]);

  const vmgr = Object.create(VoiceManager.prototype);
  const emitted = [];
  vmgr._app = bobApp;
  vmgr.localUserId = 2;
  vmgr.currentChannel = 'vc123456';
  vmgr.inVoice = true;
  vmgr._callTransport = 'direct';
  vmgr.socket = { emit: (ev, payload) => emitted.push({ ev, payload }), on() {}, off() {} };
  vmgr._e2eeSessionNonce = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
  vmgr._voiceSessionNonce = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  vmgr._e2eePeerNonces = new Map([[1, 'cccccccccccccccccccccccccccccccc']]);
  vmgr._e2eeSeenKeys = new Set();
  vmgr._e2eePeerLastTs = new Map();
  vmgr._e2eePeerKeys = new Map();
  vmgr._e2ee = new HavenVoiceE2EE.VoiceE2EESession(2, { strict: true });
  vmgr._e2ee.supported = true;
  vmgr._e2ee.mode = 'encoded-streams';
  await vmgr._e2ee.rotateSendKey();
  vmgr._e2ee.setPeerCapable(1, true);

  // MITM server serves Mallory's PQ keys for Alice (user 1) -> TOFU check MUST reject!
  let servedPeer = { jwk: alice.publicKeyJwk, pqPublicKey: mallory.pqPublicKeyB64, signingJwk: alice.signingPublicJwk, pqSigningKey: mallory.pqSigningKeyB64 };
  vmgr._voiceE2eePeerKeys = async () => servedPeer;

  const mitmFields = { channelId: 77, senderId: 1, targetUserId: 2, keyId: 1, wrapped, sessionNonce: `${vmgr._voiceSessionNonce}:${vmgr._e2eeSessionNonce}`, timestamp: Date.now() };
  const mitmSig = await HavenGroupCrypto.signVoiceKey(alice.signingPrivateKey, mallory.pqDsaSecretKey, mitmFields);
  await vmgr._handleVoiceE2eeKey({ channelCode: 'vc123456', fromUserId: 1, keyId: 1, wrapped, sig: mitmSig.sig, pqSig: mitmSig.pqSig, sessionNonce: mitmFields.sessionNonce, timestamp: mitmFields.timestamp });
  assert.equal(vmgr._e2ee.blocked, true, 'voice MITM key must block peer');
  assert.equal(vmgr._e2ee.pqActive, false);
  assert.notEqual(badgeEl.textContent, '🛡️ PQ E2EE');
  assert.match(badgeEl.textContent, /Mismatch/);

  // Clear block and serve genuine Alice keys
  vmgr._e2ee.clearPeerBlocked(1);
  vmgr._e2eeKeyMismatch = false;
  servedPeer = { jwk: alice.publicKeyJwk, pqPublicKey: alice.pqPublicKeyB64, signingJwk: alice.signingPublicJwk, pqSigningKey: alice.pqSigningKeyB64 };

  // Cross-session replay (wrong sessionNonce) MUST be rejected
  const wrongSessionFields = { ...mitmFields, sessionNonce: 'oldroom:oldnonce', timestamp: Date.now() };
  const wrongSessionSig = await HavenGroupCrypto.signVoiceKey(alice.signingPrivateKey, alice.pqDsaSecretKey, wrongSessionFields);
  await vmgr._handleVoiceE2eeKey({ channelCode: 'vc123456', fromUserId: 1, keyId: 2, wrapped, sig: wrongSessionSig.sig, pqSig: wrongSessionSig.pqSig, sessionNonce: wrongSessionFields.sessionNonce, timestamp: wrongSessionFields.timestamp });
  assert.equal(vmgr._e2ee._recvMap.has(1), false, 'wrong sessionNonce must be rejected');

  // Stale timestamp (>5 min old) MUST be rejected
  const staleFields = { ...mitmFields, timestamp: Date.now() - 400000 };
  const staleSig = await HavenGroupCrypto.signVoiceKey(alice.signingPrivateKey, alice.pqDsaSecretKey, staleFields);
  await vmgr._handleVoiceE2eeKey({ channelCode: 'vc123456', fromUserId: 1, keyId: 3, wrapped, sig: staleSig.sig, pqSig: staleSig.pqSig, sessionNonce: staleFields.sessionNonce, timestamp: staleFields.timestamp });
  assert.equal(vmgr._e2ee._recvMap.has(1), false, 'stale timestamp must be rejected');

  // Genuine PQ distribute + genuine PQ receive -> badge becomes '🛡️ PQ E2EE'
  await vmgr._voiceE2eeDistribute([1]);
  assert.equal(emitted.filter(e => e.ev === 'voice-e2ee-key').length, 1);
  const goodFields = { ...mitmFields, keyId: 4, timestamp: Date.now() };
  const goodSig = await HavenGroupCrypto.signVoiceKey(alice.signingPrivateKey, alice.pqDsaSecretKey, goodFields);
  await vmgr._handleVoiceE2eeKey({ channelCode: 'vc123456', fromUserId: 1, keyId: 4, wrapped, sig: goodSig.sig, pqSig: goodSig.pqSig, sessionNonce: goodFields.sessionNonce, timestamp: goodFields.timestamp });
  assert.equal(vmgr._e2ee.pqActive, true);
  assert.equal(badgeEl.textContent, '🛡️ PQ E2EE');

  // Exact replay of same key message is rejected
  const prevSeenSize = vmgr._e2eeSeenKeys.size;
  await vmgr._handleVoiceE2eeKey({ channelCode: 'vc123456', fromUserId: 1, keyId: 4, wrapped, sig: goodSig.sig, pqSig: goodSig.pqSig, sessionNonce: goodFields.sessionNonce, timestamp: goodFields.timestamp });
  assert.equal(vmgr._e2eeSeenKeys.size, prevSeenSize);

  // Relay transport MUST NEVER display '🛡️ PQ E2EE'
  vmgr._callTransport = 'relay';
  vmgr._e2eeRelayBlocked = true;
  vmgr._updateVoiceE2eeBadge();
  assert.notEqual(badgeEl.textContent, '🛡️ PQ E2EE');
  assert.match(badgeEl.textContent, /Relay/);
});

// ── Finding 8: _wrappingKeyCache lifetime & PostgreSQL channel.encrypted ─────

test('Finding 8: _wrappingKeyCache is cleared on lock/reWrapKey/initPQ and PG posting/edit enforce channel.encrypted', async () => {
  const user = await makeUser(15, 1);
  user._wrappingKeyCache = 'deadbeef'.repeat(8);
  const fakeSocket = {
    once(ev, fn) { if (ev === 'encrypted-key-stored' || ev === 'pq-backup-stored') setImmediate(fn); },
    emit() {},
  };
  await user.reWrapKey(fakeSocket, 'cafebabe'.repeat(8));
  assert.equal(user._wrappingKeyCache, null, 'reWrapKey must not retain wrapping key');

  user._wrappingKeyCache = 'deadbeef'.repeat(8);
  await user.initPQ(fakeSocket);
  assert.equal(user._wrappingKeyCache, null, 'initPQ must clear _wrappingKeyCache when PQ ready');

  user._wrappingKeyCache = 'deadbeef'.repeat(8);
  const kemSeedRef = user._pqKemSeed;
  const dsaSeedRef = user._pqDsaSeed;
  user.lock();
  assert.equal(user._wrappingKeyCache, null);
  assert.equal(user.ready, false);
  assert.equal(user.pqReady, false);
  assert.equal(kemSeedRef.every(b => b === 0), true, 'lock() zeroes KEM seed');
  assert.equal(dsaSeedRef.every(b => b === 0), true, 'lock() zeroes DSA seed');

  // Mock Postgres DB for postgresPosting.send and postgresMessageActions.edit on channel.encrypted = 1
  const encChannel = {
    id: 9, code: 'aabbccdd', name: 'pg-vault', is_dm: 0, is_group: 0, is_forum: 0,
    encrypted: 1, role_gate: null, slow_mode_interval: 0, read_only: 0, text_enabled: 1,
  };
  const inserted = [];
  const mockDb = {
    kind: 'postgres',
    prepare(sql) {
      return {
        get: async () => {
          if (sql.includes("key = 'max_message_chars'")) return { value: '2000' };
          if (sql.includes('FROM channels c')) return encChannel;
          if (sql.includes('FROM channels WHERE')) return encChannel;
          if (sql.includes('FROM channel_members')) return { 1: 1 };
          if (sql.includes('FROM messages')) return { id: 42, channel_id: 9, user_id: 1, content: '{"v":3,"e":1,"iv":"AA","ct":"BB","sig":"CC"}', is_archived: 0, thread_id: null, role_menu: null, original_name: null };
          if (sql.includes('UPDATE messages')) return { edited_at: new Date().toISOString() };
          if (sql.includes('INSERT INTO messages')) { inserted.push(sql); return { lastInsertRowid: 43, created_at: new Date().toISOString() }; }
          return null;
        },
        all: async () => [],
        run: async () => {
          if (sql.includes('INSERT INTO messages')) inserted.push(sql);
          return { lastInsertRowid: 43 };
        },
      };
    },
    withTransaction: async (fn) => fn(mockDb),
  };
  const fakeIo = { sockets: { adapter: { rooms: new Map() }, sockets: new Map() }, to: () => ({ emit() {} }) };
  const posting = createPostgresPosting(fakeIo, mockDb, { advance: async () => {} }, async () => [{ id: 1 }]);
  const actions = createPostgresMessageActions(fakeIo, mockDb, async () => [{ id: 1 }]);
  const sock = { user: { id: 1, username: 'alice', displayName: 'Alice', isAdmin: true, isGuest: false, createdAt: '2020-01-01' }, currentChannel: 'aabbccdd', connected: true, join() {}, emit() {} };

  try {
    await assert.rejects(
      () => posting.send(sock, { code: 'aabbccdd', content: 'plaintext leak attempt' }),
      /end-to-end encrypted/i,
      'PG send must reject plaintext in encrypted server channel'
    );
    await posting.send(sock, { code: 'aabbccdd', content: JSON.stringify({ v: 3, e: 1, prev: null, iv: 'AAAAAAAAAAAAAAAA', ct: 'Y2lwaGVy', sig: 'c2ln' }) });
    assert.equal(inserted.length, 1, 'PG send accepts valid v:3 group envelope in encrypted channel');

    await assert.rejects(
      () => actions.edit(sock, { channelCode: 'aabbccdd', messageId: 42, content: 'plaintext edit leak' }),
      /end-to-end encrypted/i,
      'PG edit must reject plaintext in encrypted server channel'
    );
  } finally {
    posting.close();
  }
});

// ── Findings 4, 6, 7A, 7B, 7C: Live Server Integration Tests ────────────────

test('Findings 4, 6, 7: server enforces role_gate on encrypted channels, FIPS 203 KEM, voice-e2ee-key rate limit, and 64KB non-epoch cap', async (t) => {
  const PORT = 3749;
  const BASE = `http://localhost:${PORT}`;
  const DATA = path.join(os.tmpdir(), `haven-pq-sec-${Date.now()}`);
  fs.mkdirSync(DATA, { recursive: true });
  const srv = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(PORT), HAVEN_DATA_DIR: DATA, FORCE_HTTP: 'true', ADMIN_USERNAME: 'secadmin' },
    stdio: 'ignore',
  });
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const reqJson = (method, p, body) => new Promise((res, rej) => {
    const d = body ? JSON.stringify(body) : null;
    const r = http.request({ host: 'localhost', port: PORT, path: p, method, headers: d ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(d) } : {} },
      (x) => { let b = ''; x.on('data', (c) => (b += c)); x.on('end', () => { try { res(JSON.parse(b)); } catch { res({ raw: b }); } }); });
    r.on('error', rej);
    if (d) r.write(d);
    r.end();
  });
  const connect = (token) => new Promise((res, rej) => {
    const s = io(BASE, { auth: { token }, transports: ['websocket'], forceNew: true });
    s.on('connect', () => res(s));
    s.on('connect_error', rej);
  });
  const next = (sock, events, ms = 3000) => new Promise((res) => {
    const tmr = setTimeout(() => { clean(); res({ event: null, data: null }); }, ms);
    const hs = events.map((e) => { const h = (data) => { clean(); res({ event: e, data }); }; sock.on(e, h); return [e, h]; });
    function clean() { clearTimeout(tmr); hs.forEach(([e, h]) => sock.off(e, h)); }
  });
  const jwk = (x) => ({ kty: 'EC', crv: 'P-256', x, y: `y${x}` });

  const clients = [];
  t.after(async () => {
    clients.forEach((s) => s.close());
    if (srv && srv.exitCode === null) {
      const exited = new Promise((r) => srv.once('exit', r));
      srv.kill();
      await exited;
    }
    fs.rmSync(DATA, { recursive: true, force: true, maxRetries: 5 });
  });

  for (let i = 0; i < 60; i++) {
    try {
      await new Promise((res, rej) => http.get(`${BASE}/api/health`, (r) => (r.statusCode === 200 ? res() : rej())).on('error', rej));
      break;
    } catch { await wait(300); }
  }

  const reg = (u) => reqJson('POST', '/api/auth/register', { username: u, password: 'sectestpassword1', eulaVersion: '2.0', ageVerified: true });
  const admin = await reg('secadmin');
  const bob = await reg('secbob');
  const A = await connect(admin.token);
  const B = await connect(bob.token);
  clients.push(A, B);

  for (const [s, tag] of [[A, 'sa'], [B, 'sb']]) {
    s.emit('publish-public-key', { jwk: jwk(tag) });
    s.emit('publish-signing-key', { jwk: jwk(`ss${tag}`) });
  }
  await wait(300);

  // Finding 6 live server check: invalid ML-KEM-1024 modulus (>= 3329) rejected on publish-pq-keys
  const kpDsa = HavenPQ.mlDsa87.keygen(crypto.randomBytes(32));
  const badKemRes = next(A, ['error-msg', 'pq-keys-published']);
  A.emit('publish-pq-keys', { pqPublicKey: b64(makeKemEkWithCoeff(10, 3329, 0)), pqSigningKey: b64(kpDsa.publicKey) });
  assert.equal((await badKemRes).event, 'error-msg', 'server must reject ML-KEM key with coeff >= 3329');

  // Finding 4: encrypted server channel with role_gate
  const createdP = next(A, ['channel-created']);
  A.emit('create-channel', { name: 'gated-vault', encrypted: true, addAllMembers: true });
  const vault = (await createdP).data;
  assert.equal(vault.encrypted, 1);

  const db = new Database(path.join(DATA, 'haven.db'), { readonly: true, fileMustExist: true });
  const modRole = db.prepare("SELECT id FROM roles WHERE name = 'Mod'").get();
  db.close();
  const gateAck = await new Promise((r) => A.emit('set-channel-role-gate', { code: vault.code, mode: 'any', roles: [modRole.id] }, r));
  assert.ok(gateAck && !gateAck.error);
  await wait(200);

  // Bob is in channel_members (via addAllMembers) but lacks Mod role -> MUST be denied all groupE2E actions
  const bobRoster = next(B, ['group-roster'], 500);
  B.emit('get-group-roster', { code: vault.code });
  assert.equal((await bobRoster).event, null, 'gated-out member must not receive group-roster');

  const bobKeys = next(B, ['error-msg', 'group-keys']);
  B.emit('get-group-keys', { code: vault.code, sinceEpoch: 0 });
  assert.equal((await bobKeys).event, 'error-msg', 'gated-out member must be denied get-group-keys');

  const bobPub = next(B, ['error-msg', 'group-epoch-published']);
  B.emit('publish-group-epoch', { code: vault.code, epoch: 1, keys: [], sig: 'x', roster: [] });
  assert.equal((await bobPub).event, 'error-msg', 'gated-out member must be denied publish-group-epoch');

  // Admin's roster MUST exclude Bob (only admin passes role_gate!)
  const adminRosterP = next(A, ['group-roster']);
  A.emit('get-group-roster', { code: vault.code });
  const adminRoster = (await adminRosterP).data;
  assert.deepEqual(adminRoster.members.map(m => m.id), [admin.user.id], 'gated-out Bob must be excluded from e2eMemberIds');

  // Epoch published by Admin MUST NOT broadcast group-epoch-published to Bob
  const bobLeak = next(B, ['group-epoch-published'], 500);
  const adminPubP = next(A, ['group-epoch-published', 'error-msg']);
  A.emit('publish-group-epoch', {
    code: vault.code,
    epoch: 1,
    keys: [{ recipientId: admin.user.id, wrappedKey: JSON.stringify({ v: 1, iv: 'AAAAAAAAAAAAAAAA', ct: 'Y3Q=' }) }],
    sig: 'c2ln',
    roster: [{ id: admin.user.id, ecdhJwk: jwk('sa'), signJwk: jwk('sssa') }],
  });
  assert.equal((await adminPubP).event, 'group-epoch-published');
  assert.equal((await bobLeak).event, null, 'gated-out Bob must not receive group-epoch-published broadcast');

  // Finding 7A & 7B: voiceSessionNonce rotation & voice-e2ee-key rate limit
  const pubChP = next(A, ['channel-created']);
  A.emit('create-channel', { name: 'voice-sec', addAllMembers: true });
  const vch = (await pubChP).data;
  await wait(200);

  const aJoin1 = next(A, ['voice-existing-users']);
  A.emit('voice-join', { code: vch.code, voiceE2ee: true, voiceNonce: '11111111111111111111111111111111' });
  const j1 = (await aJoin1).data;
  assert.ok(typeof j1.voiceSessionNonce === 'string' && j1.voiceSessionNonce.length >= 16);

  const bJoin1 = next(B, ['voice-existing-users']);
  B.emit('voice-join', { code: vch.code, voiceE2ee: true, voiceNonce: '22222222222222222222222222222222' });
  const bj1 = (await bJoin1).data;
  assert.equal(bj1.voiceSessionNonce, j1.voiceSessionNonce, 'both call peers share room voiceSessionNonce');
  assert.equal(bj1.users[0].voiceNonce, '11111111111111111111111111111111');

  // Flood 55 voice-e2ee-key packets from A to B -> server MUST cap at 40 per 10s window
  let receivedKeys = 0;
  let lastRelayed = null;
  const onKey = (d) => { receivedKeys++; lastRelayed = d; };
  B.on('voice-e2ee-key', onKey);
  const tsNow = Date.now();
  for (let i = 0; i < 55; i++) {
    A.emit('voice-e2ee-key', {
      channelCode: vch.code, targetUserId: bob.user.id, keyId: (i % 255) + 1,
      wrapped: '{"v":2}', sig: 'c2ln', sessionNonce: `${j1.voiceSessionNonce}:22222222222222222222222222222222`, timestamp: tsNow + i,
    });
  }
  await wait(600);
  B.off('voice-e2ee-key', onKey);
  assert.ok(receivedKeys > 0 && receivedKeys <= 40, `expected voice-e2ee-key flood to be capped <= 40, got ${receivedKeys}`);
  assert.equal(lastRelayed.sessionNonce, `${j1.voiceSessionNonce}:22222222222222222222222222222222`);
  assert.ok(typeof lastRelayed.timestamp === 'number');

  // Leave call completely and rejoin -> voiceSessionNonce MUST rotate!
  A.emit('voice-leave', { code: vch.code });
  B.emit('voice-leave', { code: vch.code });
  await wait(250);
  const aJoin2 = next(A, ['voice-existing-users']);
  A.emit('voice-join', { code: vch.code, voiceE2ee: true, voiceNonce: '33333333333333333333333333333333' });
  const j2 = (await aJoin2).data;
  assert.notEqual(j2.voiceSessionNonce, j1.voiceSessionNonce, 'new call must get a fresh voiceSessionNonce');

  // Finding 7C: oversized non-epoch event payload (>64KB) rejected cleanly by per-event cap
  const oversizeAck = await new Promise((res) => {
    const tmr = setTimeout(() => res({ timeout: true }), 1500);
    A.emit('send-message', { code: vch.code, content: 'A'.repeat(80 * 1024) }, (ack) => { clearTimeout(tmr); res(ack); });
  });
  assert.equal(oversizeAck?.error, 'payload_too_large', 'non-epoch event > 64KB must be rejected with payload_too_large');
});
