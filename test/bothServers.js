'use strict';

// Run one scenario against the real server on SQLite and on PostgreSQL, for
// handlers both backends share. Each pass gets its own data folder (and
// PostgreSQL schema), and `db`, a second connection to the server's database
// whose calls are awaited on either backend. The PostgreSQL pass needs
// HAVEN_TEST_POSTGRES_URL. Loading this file on its own does nothing.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const net = require('node:net');
const { spawn } = require('node:child_process');
const { setTimeout: wait } = require('node:timers/promises');
const jwt = require('jsonwebtoken');
const { io } = require('socket.io-client');

const JWT_SECRET = 'both-servers-test-secret';

// The next matching event. An error message from the server rejects it.
function packet(socket, event, matches = () => true) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { cleanup(); reject(new Error('Timed out waiting for ' + event)); }, 10000);
    const done = data => { if (matches(data)) { cleanup(); resolve(data); } };
    const failed = error => { cleanup(); reject(new Error(String(error))); };
    function cleanup() { clearTimeout(timer); socket.off(event, done); if (event !== 'error-msg') socket.off('error-msg', failed); }
    socket.on(event, done);
    if (event !== 'error-msg') socket.on('error-msg', failed);
  });
}
function emit(socket, event, response, data) {
  const result = packet(socket, response);
  socket.emit(event, data);
  return result;
}

async function openDatabase(kind, data, cleanup) {
  if (kind === 'sqlite') {
    return { env: {}, open: () => {
      const db = new (require('better-sqlite3'))(path.join(data, 'haven.db'));
      db.pragma('busy_timeout = 5000');
      cleanup.push(() => db.close());
      return db;
    } };
  }
  process.env.HAVEN_DATA_DIR = data; // where the pg add-on is installed
  const { Client } = require('../src/db/pgAddon').loadPg();
  const admin = new Client({ connectionString: process.env.HAVEN_TEST_POSTGRES_URL });
  await admin.connect();
  const schema = 'haven_both_' + crypto.randomBytes(8).toString('hex');
  await admin.query(`CREATE SCHEMA "${schema}"`);
  cleanup.push(async () => { await admin.query(`DROP SCHEMA "${schema}" CASCADE`); await admin.end(); });
  const url = new URL(process.env.HAVEN_TEST_POSTGRES_URL);
  url.searchParams.set('options', '-c search_path=' + schema);
  return { env: { HAVEN_DATABASE_URL: url.href, HAVEN_POSTGRES_PREVIEW: '1' }, open: () => {
    const { PostgresDatabase } = require('../src/db/postgres');
    const db = new PostgresDatabase({ url: url.href });
    cleanup.push(() => db.close());
    return db;
  } };
}

async function startServer(kind, t) {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), `haven-both-${kind}-`));
  const cleanup = [];
  const sockets = [];
  let server, output = '';
  t.after(async () => {
    if (process.env.HAVEN_TEST_LOG) t.diagnostic(output); // what the server printed
    for (const socket of sockets) socket.disconnect();
    if (server && server.exitCode === null) {
      const exited = new Promise(resolve => server.once('exit', resolve));
      const timer = setTimeout(() => server.kill('SIGKILL'), 6000);
      server.kill();
      await exited;
      clearTimeout(timer);
    }
    for (const step of cleanup.reverse()) await step();
    fs.rmSync(data, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });

  const backend = await openDatabase(kind, data, cleanup);
  const port = await new Promise(resolve => {
    const probe = net.createServer();
    probe.listen(0, '127.0.0.1', () => { const n = probe.address().port; probe.close(() => resolve(n)); });
  });
  const base = `http://127.0.0.1:${port}`;
  const env = { ...process.env, HAVEN_DATA_DIR: data, JWT_SECRET, ADMIN_USERNAME: 'admin', FORCE_HTTP: 'true', HOST: '127.0.0.1', PORT: String(port) };
  delete env.HAVEN_DATABASE_URL;
  async function launch() {
    server = spawn(process.execPath, ['-r', path.join(__dirname, 'allowPostgresPreview.js'), 'server.js'], {
      cwd: path.join(__dirname, '..'), env: { ...env, ...backend.env }, stdio: ['ignore', 'pipe', 'pipe'],
    });
    for (const stream of [server.stdout, server.stderr]) stream.on('data', chunk => { output += chunk; });
    for (let i = 0; ; i++) {
      if (server.exitCode !== null) throw new Error('Server exited: ' + output);
      if (i === 120) throw new Error('Server did not start: ' + output);
      try {
        if ((await fetch(base + '/api/health', { signal: AbortSignal.timeout(500) })).ok) break;
      } catch { /* starting */ }
      await wait(250);
    }
  }
  await launch();
  let db = backend.open();
  // Waits for the server to stop on its own, as it does to apply a restore,
  // and starts it again on the same data. Windows does not let the server
  // replace a SQLite file that is open here, so it is closed meanwhile.
  async function restarted() {
    if (kind === 'sqlite') db.close();
    if (server.exitCode === null) {
      const timer = setTimeout(() => server.kill('SIGKILL'), 20000);
      await new Promise(resolve => server.once('exit', resolve));
      clearTimeout(timer);
    }
    assert.equal(server.exitCode, 0, 'the server did not stop on its own: ' + output);
    await launch();
    if (kind === 'sqlite') db = backend.open();
  }

  async function account(username, { isAdmin = false } = {}) {
    const user = await db.prepare("INSERT INTO users (username, password_hash, is_admin) VALUES (?, 'fixture', ?) RETURNING id, username").get(username, isAdmin ? 1 : 0);
    return { ...user, token: jwt.sign({ id: user.id, username, pwv: 1 }, JWT_SECRET) };
  }
  async function connect(token) {
    const socket = io(base, { autoConnect: false, auth: { token }, transports: ['websocket'], forceNew: true, reconnection: false });
    sockets.push(socket);
    const session = packet(socket, 'session-info');
    socket.connect();
    await session;
    return socket;
  }
  // A channel these people are in, and a socket for each that has it open.
  async function channelWith(people, name, code, fields = {}) {
    const columns = Object.keys(fields);
    const channel = await db.prepare(`INSERT INTO channels (${['name', 'code', ...columns].join(', ')})
      VALUES (${['name', 'code', ...columns].map(() => '?').join(', ')}) RETURNING id, code, name`).get(name, code, ...Object.values(fields));
    for (const person of people) await db.prepare('INSERT INTO channel_members (channel_id, user_id) VALUES (?, ?)').run(channel.id, person.id);
    const clients = await Promise.all(people.map(person => connect(person.token)));
    for (const client of clients) await emit(client, 'enter-channel', 'online-users', { code });
    return { channel, clients };
  }
  // Resolves once the server has handled everything this socket sent.
  const drain = socket => socket.timeout(10000).emitWithAck('get-thread-read-state', { parentIds: [] });
  return { kind, db, base, data, account, connect, channelWith, drain, restarted, reopen: () => backend.open() };
}

function onBothServers(name, scenario) {
  for (const kind of ['sqlite', 'postgres']) {
    test(`${name} (${kind})`, { skip: kind === 'postgres' && !process.env.HAVEN_TEST_POSTGRES_URL, timeout: 90000 },
      async t => scenario(t, await startServer(kind, t)));
  }
}

module.exports = { onBothServers, packet, emit };
