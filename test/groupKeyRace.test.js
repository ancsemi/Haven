/**
 * Two devices make a new group key at the same moment. The server keeps the
 * first and tells the whole group, without saying whose it was. The device
 * that came second has to end up with the key the server kept.
 *
 *   node --test test/groupKeyRace.test.js
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { pathToFileURL } = require('node:url');
const path = require('node:path');

test('a device that publishes second takes the key the server kept', async (t) => {
  const groups = (await import(pathToFileURL(path.join(__dirname, '../public/js/modules/app-groups.js')))).default;
  const before = globalThis.HavenGroupCrypto;
  t.after(() => { globalThis.HavenGroupCrypto = before; });
  let made = 0;
  globalThis.HavenGroupCrypto = {
    generateEpochKey: async () => `key ${++made}`,
    wrapEpochKey: async (key) => key, unwrapEpochKey: async (wrapped) => wrapped,
    epochKeyCommit: async (key) => key, rosterDigest: async () => 'roster',
    signEpoch: async (_, fields) => fields.keyCommit, verifyEpoch: async (_, sig, fields) => sig === fields.keyCommit,
  };
  const jwk = (x) => ({ kty: 'EC', crv: 'P-256', x, y: x });
  const members = [1, 2].map(id => ({ id, publicKey: jwk(`e${id}`), signingKey: jwk(`s${id}`) }));

  // The server: one kept key per epoch, and the same word to everyone.
  const sockets = [], waiting = [];
  let kept = null;
  const publish = (socket, userId, d) => {
    if (kept) return socket.hear('group-epoch-conflict', { code: d.code, currentEpoch: 1 });
    kept = { epoch: 1, publishedBy: userId, wrappedBy: userId, sig: d.sig, roster: d.roster, keys: d.keys };
    for (const s of sockets) s.hear('group-epoch-published', { code: d.code, epoch: 1 });
  };
  const device = (userId) => {
    const ears = new EventEmitter();
    const socket = {
      on: (...a) => ears.on(...a), off: (...a) => ears.off(...a), hear: (...a) => ears.emit(...a),
      emit(event, d) {
        if (event === 'get-group-roster') setImmediate(() => ears.emit('group-roster', { code: d.code, id: 9, epoch: 0, members }));
        if (event === 'get-group-keys') {
          const keys = kept ? [{ ...kept, wrappedKey: kept.keys.find(k => k.recipientId === userId).wrappedKey }] : [];
          setImmediate(() => ears.emit('group-keys', { code: d.code, currentEpoch: kept ? 1 : 0, keys, needsRotation: !kept }));
        }
        // Both requests are on their way before the server answers either.
        if (event === 'publish-group-epoch') { waiting.push(() => publish(socket, userId, d)); if (waiting.length === 2) waiting.forEach(run => run()); }
      },
    };
    sockets.push(socket);
    return { ...groups, user: { id: userId }, socket, channels: [{ code: 'g', id: 9 }], _groups: new Map(),
      e2e: { ready: true, _publicKeyJwk: jwk(`e${userId}`), signingPrivateKey: 'yes', signingPublicJwk: jwk(`s${userId}`), pairKey: async () => 'pair' },
      _e2ePinCheck: () => 'same', _groupVerifyBy: async (_, check) => (await check() ? 'ok' : 'bad') };
  };
  const both = [device(1), device(2)];
  await Promise.all(both.map(d => d._groupEnsure('g')));
  const keys = both.map(d => d._groups.get('g').keys.get(1));
  assert.ok(keys[0], 'the first has a key');
  assert.equal(keys[1], keys[0], 'and the second has the same one');
  assert.ok(both.every(d => d._groups.get('g').ready), 'both can send');
});
