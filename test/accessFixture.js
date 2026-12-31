'use strict';

// Shared by the tests about losing access: makes channels, people and roles on
// a throwaway server. Loading this file on its own does nothing.

const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const Database = require('better-sqlite3');
const { createHarness, wait } = require('./socketServerHarness');

// Starts the server before the file's tests and stops it after them. What is
// only known once it runs (db, admin, A, roles) is read from the returned
// object inside a test.
module.exports = function accessFixture(PORT, name) {
  const h = createHarness(PORT, name);
  const f = { h };
  let n = 0;

  test.before(async () => {
    await h.start();
    f.admin = await h.register('admin');
    f.A = await h.connect(f.admin.token);
    f.db = new Database(path.join(h.dataDir, 'haven.db'));
    f.db.pragma('busy_timeout = 5000');
    f.roles = Object.fromEntries((await h.ask(f.A, 'get-roles', {})).roles.map((r) => [r.name, r.id]));
  });
  test.after(async () => { f.db?.close(); await h.stop(); });

  const channelRow = (id) => f.db.prepare('SELECT * FROM channels WHERE id = ?').get(id);
  const isMember = (id, userId) => !!f.db.prepare('SELECT 1 FROM channel_members WHERE channel_id = ? AND user_id = ?').get(id, userId);

  async function until(check, what) {
    for (let i = 0; i < 40; i++) { const v = check(); if (v) return v; await wait(75); }
    throw new Error('timed out: ' + what);
  }
  async function channel(name, { hidden = false, isPrivate = false, parent = null } = {}) {
    const full = `${name}-${++n}`;
    if (parent) f.A.emit('create-sub-channel', { parentCode: channelRow(parent).code, name: full, isPrivate });
    else f.A.emit('create-channel', { name: full, isPrivate });
    const id = (await until(() => f.db.prepare('SELECT id FROM channels WHERE name = ?').get(full), 'channel ' + full)).id;
    if (hidden) {
      f.A.emit('update-channel-code-settings', { channelId: id, code_visibility: 'private' });
      await until(() => channelRow(id).code_visibility === 'private', 'hidden code');
    }
    return id;
  }
  async function person(name, ...roleNames) {
    const p = await h.register(`${name}${++n}`);
    p.sock = await h.connect(p.token);
    p.heard = [];
    p.sock.onAny((event, data) => p.heard.push([event, data]));
    for (const r of roleNames) assert.ok((await h.ask(f.A, 'assign-role', { userId: p.id, roleId: f.roles[r] })).success);
    return p;
  }
  async function join(p, id) {
    p.sock.emit('join-channel', { code: channelRow(id).code });
    await until(() => isMember(id, p.id), 'joined');
  }
  const say = (id, text) => Number(f.db.prepare('INSERT INTO messages (channel_id, user_id, content) VALUES (?, ?, ?)').run(id, f.admin.id, text).lastInsertRowid);
  const knows = (p, code) => JSON.stringify(p.heard).includes(code);
  async function role(name, permissions, level = 5) {
    const made = await h.ask(f.A, 'create-role', { name: `${name}${++n}`, level, scope: 'server', permissions });
    assert.ok(made && !made.error, JSON.stringify(made));
    return f.db.prepare('SELECT id FROM roles WHERE name = ?').get(`${name}${n}`).id;
  }
  const assign = async (userId, roleId, channelId) => assert.ok((await h.ask(f.A, 'assign-role', { userId, roleId, ...(channelId ? { channelId } : {}) })).success);
  const http = async (method, url, token, body) => {
    const r = await fetch(`http://localhost:${PORT}${url}`, { method,
      headers: { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body && JSON.stringify(body) });
    return r.json();
  };

  return Object.assign(f, { channelRow, isMember, until, channel, person, join, say, knows, role, assign, http });
};
