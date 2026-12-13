const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const HavenPQ = require('../public/js/pq-crypto.js');
globalThis.HavenPQ = HavenPQ;
const HavenGroupCrypto = require('../public/js/e2e-group.js');
globalThis.HavenGroupCrypto = HavenGroupCrypto;
const HavenE2E = require('../public/js/e2e.js');
const HavenVoiceE2EE = require('../public/js/voice-e2ee.js');
const subtle = crypto.webcrypto.subtle;
const b64 = (u) => Buffer.from(u).toString('base64');
async function makeUser(seedByte) {
  const e2e = new HavenE2E();
  e2e._keyPair = await subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveKey', 'deriveBits']);
  e2e._publicKeyJwk = await subtle.exportKey('jwk', e2e._keyPair.publicKey);
  e2e._privJwk = await subtle.exportKey('jwk', e2e._keyPair.privateKey);
  e2e._signingPair = await HavenGroupCrypto.generateSigningKeyPair();
  e2e._signingPublicJwk = await HavenGroupCrypto.exportPublicJwk(e2e._signingPair.publicKey);
  e2e._signingPrivJwk = await subtle.exportKey('jwk', e2e._signingPair.privateKey);
  const kemSeed = new Uint8Array(64).map((_, i) => (seedByte * 17 + i * 7 + 3) & 0xff);
  const dsaSeed = new Uint8Array(32).map((_, i) => (seedByte * 29 + i * 11 + 5) & 0xff);
  e2e._setPQSeeds(kemSeed, dsaSeed);
  e2e._ready = true;
  return e2e;
}
test('1:1 DM Hybrid P-256 + ML-KEM-1024 (v:4), self-decrypt, fk attachments, and PQ safety numbers', async () => {
  const alice = await makeUser(1);
  const bob = await makeUser(2);
  const dmCtx = { channelId: 42, senderId: 1, recipientId: 2 };
  const envStr = await alice.encrypt('Hello quantum-safe Haven!', 2, bob.publicKeyJwk, bob.pqPublicKeyB64, dmCtx);
  const env = JSON.parse(envStr);
  assert.equal(env.v, 4);
  assert.equal(Buffer.from(env.kem, 'base64').length, 1568);
  assert.equal(Buffer.from(env.sw, 'base64').length, 60);
  assert.equal(await bob.decrypt(envStr, 1, alice.publicKeyJwk, { channelId: 42, senderId: 1, recipientId: 2, isSelf: false }), 'Hello quantum-safe Haven!');
  assert.equal(await alice.decrypt(envStr, 2, bob.publicKeyJwk, { ...dmCtx, isSelf: true }), 'Hello quantum-safe Haven!');
  assert.equal(await alice.decrypt(envStr, 2, bob.publicKeyJwk, { ...dmCtx, isSelf: false }), null);
  assert.equal(await alice.decrypt(envStr, 2, bob.publicKeyJwk, { channelId: 99, senderId: 1, recipientId: 2, isSelf: true }), null);
  const badKem = Buffer.from(env.kem, 'base64');
  badKem[10] ^= 0xff;
  assert.equal(await bob.decrypt(JSON.stringify({ ...env, kem: badKem.toString('base64') }), 1, alice.publicKeyJwk), null);
  const legacyV2 = await alice.encrypt('Legacy DM', 2, bob.publicKeyJwk, null);
  assert.equal(JSON.parse(legacyV2).v, 2);
  assert.equal(await bob.decrypt(legacyV2, 1, alice.publicKeyJwk), 'Legacy DM');
  const rawImg = new TextEncoder().encode('fake-png-binary-payload-for-pq-fk-test');
  const { encrypted, fk } = await alice.encryptBytesWithRandomKey(rawImg);
  assert.equal(fk.length, 43);
  const decImg = new Uint8Array(await bob.decryptBytesWithKey(encrypted, fk));
  assert.deepEqual(decImg, rawImg);
  const snA = await alice.getVerificationCode(alice.publicKeyJwk, bob.publicKeyJwk, alice.pqPublicKeyB64, bob.pqPublicKeyB64, alice.pqSigningKeyB64, bob.pqSigningKeyB64);
  const snB = await bob.getVerificationCode(bob.publicKeyJwk, alice.publicKeyJwk, bob.pqPublicKeyB64, alice.pqPublicKeyB64, bob.pqSigningKeyB64, alice.pqSigningKeyB64);
  assert.equal(snA, snB);
  const eve = await makeUser(9);
  const snMitm = await alice.getVerificationCode(alice.publicKeyJwk, bob.publicKeyJwk, alice.pqPublicKeyB64, eve.pqPublicKeyB64, alice.pqSigningKeyB64, bob.pqSigningKeyB64);
  assert.notEqual(snA, snMitm);
});
test('Quantum-resistant symmetric PQ backup wraps and unwraps independently of P-256 ECDH', async () => {
  const alice = await makeUser(3);
  const wk = await HavenE2E.deriveWrappingKey('correct-horse-battery-staple');
  const { pqEncryptedKey, pqKeySalt } = await alice._wrapPQ(wk);
  const restored = await alice._unwrapPQ(wk, pqEncryptedKey, pqKeySalt);
  assert.deepEqual(restored.kemSeed, alice._pqKemSeed);
  assert.deepEqual(restored.dsaSeed, alice._pqDsaSeed);
  const wrongWk = await HavenE2E.deriveWrappingKey('wrong-password');
  await assert.rejects(() => alice._unwrapPQ(wrongWk, pqEncryptedKey, pqKeySalt));
});
test('Group/Channel Hybrid PQ epoch wrap (v:2), PQ roster digest, ML-DSA-87 signatures, and anti-downgrade', async () => {
  const alice = await makeUser(4);
  const bob = await makeUser(5);
  const epochKey = await HavenGroupCrypto.generateEpochKey();
  const ssAB = await alice.pairKeyRaw(2, bob.publicKeyJwk);
  const ssBA = await bob.pairKeyRaw(1, alice.publicKeyJwk);
  const wrapped = await HavenGroupCrypto.wrapEpochKeyPQ(epochKey, ssAB, bob.pqPublicKeyB64);
  assert.equal(JSON.parse(wrapped).v, 2);
  const unwrapped = await HavenGroupCrypto.unwrapEpochKey(wrapped, null, { ssEcdh: ssBA, myPqSecretKey: bob.pqKemSecretKey, myPqPublicKey: bob.pqKemPublicKey });
  assert.equal(await HavenGroupCrypto.epochKeyCommit(epochKey), await HavenGroupCrypto.epochKeyCommit(unwrapped));
  const members = [
    { id: 1, ecdhJwk: alice.publicKeyJwk, signJwk: alice.signingPublicJwk, pqPublicKey: alice.pqPublicKeyB64, pqSigningKey: alice.pqSigningKeyB64 },
    { id: 2, ecdhJwk: bob.publicKeyJwk, signJwk: bob.signingPublicJwk, pqPublicKey: bob.pqPublicKeyB64, pqSigningKey: bob.pqSigningKeyB64 },
  ];
  const rd = await HavenGroupCrypto.rosterDigest(members);
  const pqRd = await HavenGroupCrypto.pqRosterDigest(members);
  assert.equal(pqRd, await HavenGroupCrypto.pqRosterDigest([...members].reverse()));
  const epochFields = { channelId: 99, epoch: 1, publisherId: 1, keyCommit: await HavenGroupCrypto.epochKeyCommit(epochKey), roster: rd };
  const sig = await HavenGroupCrypto.signEpoch(alice.signingPrivateKey, epochFields);
  const pqSig = HavenGroupCrypto.signEpochPQ(alice.pqDsaSecretKey, epochFields, pqRd);
  assert.equal(await HavenGroupCrypto.verifyEpoch(alice.signingPublicJwk, sig, epochFields), true);
  assert.equal(HavenGroupCrypto.verifyEpochPQ(alice.pqSigningKeyB64, pqSig, epochFields, pqRd), true);
  assert.equal(HavenGroupCrypto.verifyEpochPQ(bob.pqSigningKeyB64, pqSig, epochFields, pqRd), false);
  const msgEnv = await HavenGroupCrypto.encryptGroupMessage('PQ encrypted channel hello!', {
    epochKey, epoch: 1, channelId: 99, senderId: 1, prev: null,
    signingPrivateKey: alice.signingPrivateKey, pqSigningSecretKey: alice.pqDsaSecretKey,
  });
  assert.ok(msgEnv.pqSig);
  const ok = await HavenGroupCrypto.decryptGroupMessage(msgEnv, {
    epochKey: unwrapped, channelId: 99, senderId: 1,
    signingPublicJwk: alice.signingPublicJwk, pqSigningPublicKey: alice.pqSigningKeyB64, requirePq: true,
  });
  assert.equal(ok.ok, true);
  assert.equal(ok.pqVerified, true);
  assert.equal(ok.plaintext, 'PQ encrypted channel hello!');
  const downgraded = { ...msgEnv };
  delete downgraded.pqSig;
  const rej = await HavenGroupCrypto.decryptGroupMessage(downgraded, {
    epochKey: unwrapped, channelId: 99, senderId: 1,
    signingPublicJwk: alice.signingPublicJwk, pqSigningPublicKey: alice.pqSigningKeyB64, requirePq: true,
  });
  assert.equal(rej.ok, false);
  assert.equal(rej.reason, 'pq-downgrade');
});
test('PQ-keyed Voice/Video SFrame wrap/sign/verify + audio/video frame encryption & exports interop vectors', async () => {
  const alice = await makeUser(11);
  const bob = await makeUser(12);
  const mediaKey = new Uint8Array(32).map((_, i) => (i * 13 + 7) & 0xff);
  const ssAB = await alice.pairKeyRaw(2, bob.publicKeyJwk);
  const ssBA = await bob.pairKeyRaw(1, alice.publicKeyJwk);
  const wrapped = await HavenGroupCrypto.wrapVoiceKeyPQ(mediaKey, ssAB, bob.pqPublicKeyB64);
  const vFields = { channelId: 77, senderId: 1, targetUserId: 2, keyId: 3, wrapped };
  const { sig, pqSig } = await HavenGroupCrypto.signVoiceKey(alice.signingPrivateKey, alice.pqDsaSecretKey, vFields);
  assert.equal(await HavenGroupCrypto.verifyVoiceKey(alice.signingPublicJwk, alice.pqSigningKeyB64, sig, pqSig, vFields, true), true);
  assert.equal(await HavenGroupCrypto.verifyVoiceKey(alice.signingPublicJwk, alice.pqSigningKeyB64, sig, null, vFields, true), false);
  const unwrappedKey = await HavenGroupCrypto.unwrapVoiceKeyPQ(wrapped, null, { ssEcdh: ssBA, myPqSecretKey: bob.pqKemSecretKey, myPqPublicKey: bob.pqKemPublicKey });
  assert.deepEqual(unwrappedKey, mediaKey);
  const sframe = await HavenVoiceE2EE.deriveSFrameKeys(unwrappedKey);
  const keysById = new Map([[3, sframe]]);
  const audioFrame = new TextEncoder().encode('opus-audio-frame-payload-48khz');
  const encAudio = await HavenVoiceE2EE.encryptFrame(audioFrame, { encKey: sframe.encKey, baseIv: sframe.baseIv, senderId: 1, keyId: 3, counter: 42, isVideo: false });
  assert.equal(encAudio[encAudio.length - 2], 0x50);
  assert.equal(encAudio[encAudio.length - 1], 0x51);
  assert.deepEqual(await HavenVoiceE2EE.decryptFrame(encAudio, { keysById, senderId: 1, isVideo: false, allowPlaintext: false }), audioFrame);
  const badAudio = new Uint8Array(encAudio);
  badAudio[5] ^= 0x01;
  assert.equal(await HavenVoiceE2EE.decryptFrame(badAudio, { keysById, senderId: 1, isVideo: false, allowPlaintext: false }), null);
  const videoKeyFrame = new Uint8Array(64).map((_, i) => i + 1);
  const encVid = await HavenVoiceE2EE.encryptFrame(videoKeyFrame, { encKey: sframe.encKey, baseIv: sframe.baseIv, senderId: 1, keyId: 3, counter: 99, isVideo: true, frameType: 'key' });
  assert.deepEqual(encVid.slice(0, 10), videoKeyFrame.slice(0, 10));
  assert.deepEqual(await HavenVoiceE2EE.decryptFrame(encVid, { keysById, senderId: 1, isVideo: true, frameType: 'key', allowPlaintext: false }), videoKeyFrame);
  const dmV4 = await alice.encrypt('Cross-platform PQ DM v4!', 2, bob.publicKeyJwk, bob.pqPublicKeyB64);
  const epochKey = await HavenGroupCrypto.generateEpochKey();
  const rawEpochKey = new Uint8Array(await subtle.exportKey('raw', epochKey));
  const wrappedEpochV2 = await HavenGroupCrypto.wrapEpochKeyPQ(epochKey, ssAB, bob.pqPublicKeyB64);
  const roster = [
    { id: 1, ecdhJwk: { kty: 'EC', crv: 'P-256', x: alice.publicKeyJwk.x, y: alice.publicKeyJwk.y }, signJwk: alice.signingPublicJwk, pqPublicKey: alice.pqPublicKeyB64, pqSigningKey: alice.pqSigningKeyB64 },
    { id: 2, ecdhJwk: { kty: 'EC', crv: 'P-256', x: bob.publicKeyJwk.x, y: bob.publicKeyJwk.y }, signJwk: bob.signingPublicJwk, pqPublicKey: bob.pqPublicKeyB64, pqSigningKey: bob.pqSigningKeyB64 },
  ];
  const rd = await HavenGroupCrypto.rosterDigest(roster);
  const pqRd = await HavenGroupCrypto.pqRosterDigest(roster);
  const eFields = { channelId: 77, epoch: 1, publisherId: 1, keyCommit: await HavenGroupCrypto.epochKeyCommit(epochKey), roster: rd };
  const eSig = await HavenGroupCrypto.signEpoch(alice.signingPrivateKey, eFields);
  const ePqSig = HavenGroupCrypto.signEpochPQ(alice.pqDsaSecretKey, eFields, pqRd);
  const grpMsg = await HavenGroupCrypto.encryptGroupMessage('Cross-platform PQ group/channel v3!', {
    epochKey, epoch: 1, channelId: 77, senderId: 1, prev: null,
    signingPrivateKey: alice.signingPrivateKey, pqSigningSecretKey: alice.pqDsaSecretKey,
  });
  const fileRaw = new TextEncoder().encode('Cross-platform PQ fk attachment bytes');
  const fkEnc = await alice.encryptBytesWithRandomKey(fileRaw);
  const wk = await HavenE2E.deriveWrappingKey('interop-backup-pass');
  const pqBackup = await alice._wrapPQ(wk);
  const vectors = {
    alice: { id: 1, ecdhPrivJwk: alice._privJwk, ecdhPubJwk: { kty: 'EC', crv: 'P-256', x: alice.publicKeyJwk.x, y: alice.publicKeyJwk.y }, signPubJwk: alice.signingPublicJwk, kemSeed: b64(alice._pqKemSeed), dsaSeed: b64(alice._pqDsaSeed), pqPublicKey: alice.pqPublicKeyB64, pqSigningKey: alice.pqSigningKeyB64 },
    bob: { id: 2, ecdhPrivJwk: bob._privJwk, ecdhPubJwk: { kty: 'EC', crv: 'P-256', x: bob.publicKeyJwk.x, y: bob.publicKeyJwk.y }, signPubJwk: bob.signingPublicJwk, kemSeed: b64(bob._pqKemSeed), dsaSeed: b64(bob._pqDsaSeed), pqPublicKey: bob.pqPublicKeyB64, pqSigningKey: bob.pqSigningKeyB64 },
    dmV4: { envelope: dmV4, plaintext: 'Cross-platform PQ DM v4!' },
    fkAttachment: { fk: fkEnc.fk, ciphertext: b64(fkEnc.encrypted), plaintext: 'Cross-platform PQ fk attachment bytes' },
    pqBackup: { wrappingKeyHex: wk, pqEncryptedKey: pqBackup.pqEncryptedKey, pqKeySalt: pqBackup.pqKeySalt },
    groupEpoch: { channelId: 77, epoch: 1, publisherId: 1, rawEpochKey: b64(rawEpochKey), wrappedForBobV2: wrappedEpochV2, roster, rosterDigest: rd, pqRosterDigest: pqRd, keyCommit: eFields.keyCommit, sig: eSig, pqSig: ePqSig },
    groupMsg: { envelope: JSON.stringify(grpMsg), plaintext: 'Cross-platform PQ group/channel v3!' },
    voice: { channelId: 77, senderId: 1, targetUserId: 2, keyId: 3, mediaKey: b64(mediaKey), wrapped, sig, pqSig, audioPlain: b64(audioFrame), audioEnc: b64(encAudio), audioCounter: 42, videoPlain: b64(videoKeyFrame), videoEnc: b64(encVid), videoCounter: 99 },
  };
  const outDir = path.join(__dirname, 'fixtures');
  fs.mkdirSync(outDir, { recursive: true });
  const outFile = path.join(outDir, 'pq-vectors-web.json');
  if (!fs.existsSync(outFile) || process.env.UPDATE_PQ_VECTORS === '1') fs.writeFileSync(outFile, JSON.stringify(vectors, null, 2));
});
