const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { io } = require('socket.io-client');
const HavenPQ = require('../public/js/pq-crypto.js');
const PORT = 3744;
const BASE = `http://localhost:${PORT}`;
const DATA = path.join(os.tmpdir(), `haven-pq-e2e-srv-${Date.now()}`);
let server;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const reqJson = (method, p, body) => new Promise((res, rej) => {
  const d = body ? JSON.stringify(body) : null;
  const r = http.request({ host: 'localhost', port: PORT, path: p, method, headers: d ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(d) } : {} },
    (x) => { let b = ''; x.on('data', (c) => (b += c)); x.on('end', () => { try { res(JSON.parse(b)); } catch { res({ raw: b }); } }); });
  r.on('error', rej);
  if (d) r.write(d);
  r.end();
});
const register = (username) => reqJson('POST', '/api/auth/register', { username, password: 'pqtestpassword1', eulaVersion: '1.0', ageVerified: true });
const connect = (token) => new Promise((res, rej) => {
  const s = io(BASE, { auth: { token }, transports: ['websocket'], forceNew: true });
  s.on('connect', () => res(s));
  s.on('connect_error', rej);
});
const next = (sock, events, ms = 4000) => new Promise((res) => {
  const t = setTimeout(() => { clean(); res({ event: null, data: null }); }, ms);
  const hs = events.map((e) => { const h = (data) => { clean(); res({ event: e, data }); }; sock.on(e, h); return [e, h]; });
  function clean() { clearTimeout(t); hs.forEach(([e, h]) => sock.off(e, h)); }
});
const jwk = (x) => ({ kty: 'EC', crv: 'P-256', x, y: `y${x}` });
const b64 = (u) => Buffer.from(u).toString('base64');
test.before(async () => {
  fs.mkdirSync(DATA, { recursive: true });
  server = spawn(process.execPath, ['server.js'], {
    cwd: path.join(__dirname, '..'),
    env: { ...process.env, PORT: String(PORT), HAVEN_DATA_DIR: DATA, FORCE_HTTP: 'true', ADMIN_USERNAME: 'pqadmin' },
    stdio: 'ignore',
  });
  for (let i = 0; i < 60; i++) {
    try {
      await new Promise((res, rej) => http.get(`${BASE}/api/health`, (r) => (r.statusCode === 200 ? res() : rej())).on('error', rej));
      return;
    } catch { await wait(300); }
  }
  throw new Error('server did not start');
});
test.after(() => { server?.kill(); try { fs.rmSync(DATA, { recursive: true, force: true }); } catch {} });
test('PQ server keys, encrypted channels, epochs, and voice-e2ee-key relay', async (t) => {
  const cfg = await reqJson('GET', '/api/public-config');
  assert.equal(cfg.pqe_version, 1);
  const alice = await register('pqadmin');
  const bob = await register('pqbob');
  const eve = await register('pqeve');
  const A = await connect(alice.token);
  const B = await connect(bob.token);
  const E = await connect(eve.token);
  for (const [s, tag] of [[A, 'a'], [B, 'b'], [E, 'e']]) {
    s.emit('publish-public-key', { jwk: jwk(tag) });
    s.emit('publish-signing-key', { jwk: jwk(`s${tag}`) });
  }
  await wait(400);
  const kpA1 = { kem: HavenPQ.mlKem1024.keygen(crypto.randomBytes(64)), dsa: HavenPQ.mlDsa87.keygen(crypto.randomBytes(32)) };
  const kpA2 = { kem: HavenPQ.mlKem1024.keygen(crypto.randomBytes(64)), dsa: HavenPQ.mlDsa87.keygen(crypto.randomBytes(32)) };
  const kpB = { kem: HavenPQ.mlKem1024.keygen(crypto.randomBytes(64)), dsa: HavenPQ.mlDsa87.keygen(crypto.randomBytes(32)) };
  await t.test('rejects malformed PQ keys and enforces conflict protection + signing history', async () => {
    const bad = next(A, ['error-msg', 'pq-keys-published']);
    A.emit('publish-pq-keys', { pqPublicKey: 'AAAA', pqSigningKey: 'BBBB' });
    assert.equal((await bad).event, 'error-msg');
    const ok1 = next(A, ['pq-keys-published', 'error-msg']);
    A.emit('publish-pq-keys', { pqPublicKey: b64(kpA1.kem.publicKey), pqSigningKey: b64(kpA1.dsa.publicKey), pqEncryptedKey: 'pq-enc-1', pqKeySalt: 'pq-salt-1', rid: 'pq1' });
    const r1 = await ok1;
    assert.equal(r1.event, 'pq-keys-published');
    assert.equal(r1.data.rid, 'pq1');
    const conflict = next(A, ['pq-keys-conflict', 'pq-keys-published']);
    A.emit('publish-pq-keys', { pqPublicKey: b64(kpA2.kem.publicKey), pqSigningKey: b64(kpA2.dsa.publicKey), rid: 'pq2' });
    assert.equal((await conflict).event, 'pq-keys-conflict');
    const forced = next(A, ['pq-keys-published', 'pq-keys-conflict']);
    A.emit('publish-pq-keys', { pqPublicKey: b64(kpA2.kem.publicKey), pqSigningKey: b64(kpA2.dsa.publicKey), pqEncryptedKey: 'pq-enc-2', pqKeySalt: 'pq-salt-2', force: true, rid: 'pq3' });
    assert.equal((await forced).event, 'pq-keys-published');
    const encRes = next(A, ['encrypted-key-result']);
    A.emit('get-encrypted-key');
    const enc = (await encRes).data;
    assert.equal(enc.pqPublicKey, b64(kpA2.kem.publicKey));
    assert.equal(enc.pqSigningKey, b64(kpA2.dsa.publicKey));
    assert.equal(enc.pqEncryptedKey, 'pq-enc-2');
    assert.equal(enc.pqKeySalt, 'pq-salt-2');
    const pkRes = next(B, ['public-key-result']);
    B.emit('get-public-key', { userId: alice.user.id });
    const pk = (await pkRes).data;
    assert.equal(pk.pqPublicKey, b64(kpA2.kem.publicKey));
    assert.equal(pk.pqSigningKey, b64(kpA2.dsa.publicKey));
    const skRes = next(B, ['signing-key-result']);
    B.emit('get-signing-key', { userId: alice.user.id });
    const sk = (await skRes).data;
    assert.equal(sk.pqSigningKey, b64(kpA2.dsa.publicKey));
    assert.equal(sk.pqKeys.length, 2);
    assert.ok(sk.pqKeys.includes(b64(kpA1.dsa.publicKey)));
    assert.ok(sk.pqKeys.includes(b64(kpA2.dsa.publicKey)));
    const bPub = next(B, ['pq-keys-published']);
    B.emit('publish-pq-keys', { pqPublicKey: b64(kpB.kem.publicKey), pqSigningKey: b64(kpB.dsa.publicKey) });
    assert.equal((await bPub).event, 'pq-keys-published');
    const bkRes = next(B, ['pq-backup-stored']);
    B.emit('store-pq-backup', { pqEncryptedKey: 'b-enc', pqKeySalt: 'b-salt' });
    assert.equal((await bkRes).event, 'pq-backup-stored');
  });
  let encCode = null;
  await t.test('opt-in PQE server channel enforces E2EE, PQ epochs, and blocks threads & webhooks', async () => {
    const badForum = next(A, ['error-msg', 'channel-created']);
    A.emit('create-channel', { name: 'bad-enc-forum', isForum: true, encrypted: true });
    assert.equal((await badForum).event, 'error-msg');
    const created = next(A, ['channel-created', 'error-msg']);
    A.emit('create-channel', { name: 'pq-vault', encrypted: true, addAllMembers: true });
    const ch = (await created).data;
    assert.equal(ch.encrypted, 1);
    encCode = ch.code;
    const whErr = next(A, ['error-msg', 'webhook-created']);
    A.emit('create-webhook', { channelCode: encCode, name: 'Bot' });
    assert.equal((await whErr).event, 'error-msg');
    const plainErr = next(A, ['error-msg', 'new-message']);
    A.emit('send-message', { code: encCode, content: 'hello plaintext' });
    assert.equal((await plainErr).event, 'error-msg');
    const rosterP = next(A, ['group-roster']);
    A.emit('get-group-roster', { code: encCode });
    const roster = (await rosterP).data;
    assert.equal(roster.encrypted, true);
    assert.equal(roster.members.length, 3);
    const aliceR = roster.members.find((m) => m.id === alice.user.id);
    assert.equal(aliceR.pqPublicKey, b64(kpA2.kem.publicKey));
    const pqSig = b64(HavenPQ.mlDsa87.sign(kpA2.dsa.secretKey, Buffer.from('epoch1'), crypto.randomBytes(32)));
    const pubP = next(A, ['group-epoch-published', 'error-msg']);
    A.emit('publish-group-epoch', {
      code: encCode,
      epoch: 1,
      keys: roster.members.map((m) => ({ recipientId: m.id, wrappedKey: JSON.stringify({ v: 2, kem: b64(crypto.randomBytes(1568)), iv: 'AAAAAAAAAAAAAAAA', ct: 'Y3Q=' }) })),
      sig: 'c2ln',
      pqSig,
      pqRosterDigest: b64(crypto.randomBytes(32)),
      roster: roster.members.map((m) => ({ id: m.id, ecdhJwk: m.publicKey, signJwk: m.signingKey, pqPublicKey: m.pqPublicKey, pqSigningKey: m.pqSigningKey })),
    });
    assert.equal((await pubP).event, 'group-epoch-published');
    const gkP = next(B, ['group-keys']);
    B.emit('get-group-keys', { code: encCode, sinceEpoch: 0 });
    const gk = (await gkP).data;
    assert.equal(gk.currentEpoch, 1);
    assert.equal(gk.keys.length, 1);
    assert.equal(gk.keys[0].pqSig, pqSig);
    assert.ok(gk.keys[0].pqRosterDigest);
    assert.equal(gk.needsRotation, false);
    const msgPqSig = b64(HavenPQ.mlDsa87.sign(kpA2.dsa.secretKey, Buffer.from('msg1'), crypto.randomBytes(32)));
    const env = JSON.stringify({ v: 3, e: 1, prev: null, iv: 'AAAAAAAAAAAAAAAA', ct: 'Y2lwaGVy', sig: 'c2ln', pqSig: msgPqSig });
    const sentP = next(A, ['new-message', 'error-msg']);
    A.emit('send-message', { code: encCode, content: env });
    const sent = await sentP;
    assert.equal(sent.event, 'new-message');
    const msgId = sent.data.message.id;
    assert.ok(Number.isInteger(msgId));
    const threadErr = next(A, ['error-msg', 'new-thread-message']);
    A.emit('send-thread-message', { parentId: msgId, content: 'thread reply' });
    assert.equal((await threadErr).event, 'error-msg');
    const editErr = next(A, ['error-msg', 'message-edited']);
    A.emit('edit-message', { channelCode: encCode, messageId: msgId, content: 'plaintext edit' });
    assert.equal((await editErr).event, 'error-msg');
  });
  await t.test('voice-join advertises voiceE2ee and voice-e2ee-key relays strictly inside voice room', async () => {
    const aJoin = next(A, ['voice-existing-users']);
    A.emit('voice-join', { code: encCode, voiceE2ee: true });
    assert.equal((await aJoin).event, 'voice-existing-users');
    const bExisting = next(B, ['voice-existing-users']);
    B.emit('voice-join', { code: encCode, voiceE2ee: true });
    const ex = (await bExisting).data;
    assert.equal(ex.users.length, 1);
    assert.equal(ex.users[0].voiceE2ee, true);
    const recvB = next(B, ['voice-e2ee-key']);
    const fakeKey = JSON.stringify({ v: 2, kem: b64(crypto.randomBytes(1568)), iv: 'AAAAAAAAAAAAAAAA', ct: 'a2V5' });
    A.emit('voice-e2ee-key', { channelCode: encCode, targetUserId: bob.user.id, keyId: 1, wrapped: fakeKey, sig: 'c2ln', pqSig: 'cHFzaWc=' });
    const got = await recvB;
    assert.equal(got.event, 'voice-e2ee-key');
    assert.equal(got.data.fromUserId, alice.user.id);
    assert.equal(got.data.keyId, 1);
    const eveBlocked = next(B, ['voice-e2ee-key'], 400);
    E.emit('voice-e2ee-key', { channelCode: encCode, targetUserId: bob.user.id, keyId: 2, wrapped: fakeKey, sig: 'c2ln' });
    assert.equal((await eveBlocked).event, null);
  });
  A.close(); B.close(); E.close();
});
