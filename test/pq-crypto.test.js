const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const HavenPQ = require('../public/js/pq-crypto.js');
const hex = (b) => Buffer.from(b).toString('hex');
const unhex = (s) => new Uint8Array(Buffer.from(s, 'hex'));
const sha256Hex = (b) => crypto.createHash('sha256').update(b).digest('hex');
const derSpkiKem = (ek) => Buffer.concat([Buffer.from('30820632300b06096086480165030404030382062100', 'hex'), Buffer.from(ek)]);
const derPkcs8KemSeed = (seed) => Buffer.concat([Buffer.from('3054020100300b060960864801650304040304428040', 'hex'), Buffer.from(seed)]);
const derSpkiDsa = (pk) => Buffer.concat([Buffer.from('30820a32300b060960864801650304031303820a2100', 'hex'), Buffer.from(pk)]);
const derPkcs8DsaSeed = (seed) => Buffer.concat([Buffer.from('3034020100300b060960864801650304031304228020', 'hex'), Buffer.from(seed)]);
test('SHA3-256 and SHA3-512 match OpenSSL vectors', () => {
  assert.equal(hex(HavenPQ.sha3_256(new Uint8Array(0))), 'a7ffc6f8bf1ed76651c14756a061d662f580ff4de43b49fa82d80a4b80f8434a');
  assert.equal(hex(HavenPQ.sha3_512(Buffer.from('haven-pqe-level5-kat-v1'))), '82545c014b6d66216e86b27002283fcf1907849f6ebf2adf8796410cb61ce3ff7dedaa2a8ecd43ddfba038a4cf4d0e13bfb6fb41bb604518e279984cccfa1959');
});
test('ML-KEM-1024 matches deterministic OpenSSL KAT vectors and native OpenSSL interop', () => {
  const seed = unhex('030a11181f262d343b424950575e656c737a81888f969da4abb2b9c0c7ced5dce3eaf1f8ff060d141b222930373e454c535a61686f767d848b9299a0a7aeb5bc');
  const m = unhex('05101b26313c47525d68737e89949faab5c0cbd6e1ecf7020d18232e39444f5a');
  const kp = HavenPQ.mlKem1024.keygen(seed);
  assert.equal(kp.publicKey.length, 1568);
  assert.equal(sha256Hex(kp.publicKey), '71f4ab9675c0ec887309db0112b7399947cf5c08fdb1c235e9d3285ce35346c6');
  const enc = HavenPQ.mlKem1024.encaps(kp.publicKey, m);
  assert.equal(enc.ciphertext.length, 1568);
  assert.equal(sha256Hex(enc.ciphertext), '23d832cecc46d80dcc5abf032a22edc35a6c5135a6d7d75fb5c9092f5a29b5ba');
  assert.equal(hex(enc.sharedSecret), '06bc45cc66989f7853c3155f504328c92a61fcaf305e42b0608087830f4d8f16');
  assert.equal(hex(HavenPQ.mlKem1024.decaps(kp.secretKey, enc.ciphertext)), hex(enc.sharedSecret));
  const badCt = new Uint8Array(enc.ciphertext);
  badCt[77] ^= 0x55;
  assert.equal(hex(HavenPQ.mlKem1024.decaps(kp.secretKey, badCt)), '3fc6b1198918068ff2b07e9dced2f3688888a203d9fc60a20038800335e9416c');
  if (typeof crypto.encapsulate === 'function') {
    const pub = crypto.createPublicKey({ key: derSpkiKem(kp.publicKey), format: 'der', type: 'spki' });
    const priv = crypto.createPrivateKey({ key: derPkcs8KemSeed(seed), format: 'der', type: 'pkcs8' });
    const oEnc = crypto.encapsulate(pub);
    assert.equal(hex(HavenPQ.mlKem1024.decaps(kp.secretKey, new Uint8Array(oEnc.ciphertext))), hex(oEnc.sharedKey));
    assert.equal(hex(crypto.decapsulate(priv, Buffer.from(enc.ciphertext))), hex(enc.sharedSecret));
    assert.equal(hex(crypto.decapsulate(priv, Buffer.from(badCt))), '3fc6b1198918068ff2b07e9dced2f3688888a203d9fc60a20038800335e9416c');
  }
});
test('ML-DSA-87 matches deterministic OpenSSL KAT vectors and native OpenSSL interop', () => {
  const seed = unhex('091623303d4a5764717e8b98a5b2bfccd9e6f3000d1a2734414e5b6875828f9c');
  const rnd = unhex('0112233445566778899aabbccddeef00112233445566778899aabbccddeeff10');
  const msg = Buffer.from('haven-pqe-level5-kat-v1');
  const kp = HavenPQ.mlDsa87.keygen(seed);
  assert.equal(kp.publicKey.length, 2592);
  assert.equal(sha256Hex(kp.publicKey), '16b76beb559754d7c2d8ad0832d2d760fd214e8d0c4a4eb8239384efd439bcae');
  const sig = HavenPQ.mlDsa87.sign(kp.secretKey, msg, rnd);
  assert.equal(sig.length, 4627);
  assert.equal(sha256Hex(sig), 'a6560f5a6fd8323d945eac51a12f2a4568e923de4742b90a6cdbe0b985aa376c');
  assert.equal(HavenPQ.mlDsa87.verify(kp.publicKey, msg, sig), true);
  assert.equal(HavenPQ.mlDsa87.verify(kp.publicKey, Buffer.from('tampered'), sig), false);
  const badSig = new Uint8Array(sig);
  badSig[100] ^= 1;
  assert.equal(HavenPQ.mlDsa87.verify(kp.publicKey, msg, badSig), false);
  const pub = crypto.createPublicKey({ key: derSpkiDsa(kp.publicKey), format: 'der', type: 'spki' });
  const priv = crypto.createPrivateKey({ key: derPkcs8DsaSeed(seed), format: 'der', type: 'pkcs8' });
  assert.equal(crypto.verify(null, msg, pub, Buffer.from(sig)), true);
  const oSig = crypto.sign(null, msg, priv);
  assert.equal(HavenPQ.mlDsa87.verify(kp.publicKey, msg, new Uint8Array(oSig)), true);
});
