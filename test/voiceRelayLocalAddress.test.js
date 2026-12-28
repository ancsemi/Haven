'use strict';

// The relay's address on the server's own network (#6048): which of the
// machine's addresses it listens on, and the one the admin enters because
// Docker hides it.
//
//   node --test test/voiceRelayLocalAddress.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const { lanAddress, withLocalAddress } = require('../src/voiceRelay/mediasoup');

const ip = (address, internal = false) => [{ family: 'IPv4', address, internal }];

test('the relay listens on the network, not on a container bridge', () => {
  const machine = { lo: ip('127.0.0.1', true), docker0: ip('172.17.0.1'), 'vEthernet (WSL)': ip('172.20.0.1'), eth0: ip('192.168.1.50'), tailscale0: ip('100.64.0.2') };
  assert.equal(lanAddress('', machine), '192.168.1.50');
  assert.equal(lanAddress('100.64.0.2', machine), '100.64.0.2', 'one of its own, picked by the admin');
  assert.equal(lanAddress('192.168.9.9', machine), '192.168.1.50', 'not its own, so it cannot listen there');
  assert.equal(lanAddress('', { docker0: ip('172.17.0.1') }), '172.17.0.1');
  assert.equal(lanAddress('', { lo: ip('127.0.0.1', true) }), null);
});

test('browsers are offered the local address too, after the public one', () => {
  const candidate = (protocol, address, priority) => ({ foundation: protocol + 'candidate', priority, ip: address, address, protocol, port: 40000, type: 'host' });
  const inDocker = [candidate('udp', '203.0.113.5', 9000), candidate('udp', '172.17.0.2', 8000), candidate('tcp', '203.0.113.5', 5000), candidate('tcp', '172.17.0.2', 4000)];
  const offered = withLocalAddress(inDocker, '192.168.1.50');
  assert.deepEqual(offered.slice(0, 4), inDocker);
  assert.deepEqual(offered.slice(4).map(c => [c.protocol, c.address, c.ip, c.port, c.priority]), [
    ['udp', '192.168.1.50', '192.168.1.50', 40000, 8000], ['tcp', '192.168.1.50', '192.168.1.50', 40000, 4000],
  ]);
  assert.ok(offered.slice(4).every(c => !inDocker.some(other => other.foundation === c.foundation)));
  assert.equal(withLocalAddress(inDocker, ''), inDocker);
  assert.equal(withLocalAddress(inDocker, '172.17.0.2'), inDocker, 'already offered');
});
