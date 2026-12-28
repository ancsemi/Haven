'use strict';
// A role given to someone twice in the same place shows once in the role
// assignment window (the SQLite handler grouped these before #6004).
const test = require('node:test');
const assert = require('node:assert');
const Database = require('better-sqlite3');
const { registerRoleViews } = require('../src/socketHandlers/roleViews');

test('duplicate role rows are listed once', async () => {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE users (id INTEGER PRIMARY KEY, username TEXT, display_name TEXT, avatar TEXT, avatar_shape TEXT, is_admin INTEGER DEFAULT 0, is_bot INTEGER DEFAULT 0, is_guest INTEGER DEFAULT 0);
    CREATE TABLE channels (id INTEGER PRIMARY KEY, name TEXT, code TEXT, parent_channel_id INTEGER, position INTEGER, is_dm INTEGER DEFAULT 0);
    CREATE TABLE channel_members (channel_id INTEGER, user_id INTEGER);
    CREATE TABLE roles (id INTEGER PRIMARY KEY, name TEXT, level INTEGER, scope TEXT, color TEXT, color2 TEXT, color_shimmer INTEGER);
    CREATE TABLE everyone_permissions (permission TEXT PRIMARY KEY);
    CREATE TABLE role_permissions (role_id INTEGER, permission TEXT, allowed INTEGER DEFAULT 1);
    CREATE TABLE user_roles (user_id INTEGER, role_id INTEGER, channel_id INTEGER, custom_level INTEGER);
    CREATE TABLE user_role_perms (id INTEGER PRIMARY KEY, user_id INTEGER, role_id INTEGER, channel_id INTEGER, permission TEXT, allowed INTEGER);
    INSERT INTO users (id, username, is_admin) VALUES (1, 'owner', 1), (2, 'member', 0);
    INSERT INTO channels (id, name, code) VALUES (10, 'general', 'aaaaaaaa');
    INSERT INTO channel_members VALUES (10, 1), (10, 2);
    INSERT INTO roles VALUES (5, 'Helper', 10, 'server', NULL, NULL, 0);
    INSERT INTO role_permissions VALUES (5, 'manage_tags', 1);
    INSERT INTO user_roles VALUES (2, 5, NULL, NULL), (2, 5, NULL, NULL), (2, 5, 10, NULL);
  `);
  const handlers = {};
  const socket = { user: { id: 1, isAdmin: true, isOwner: true }, emit() {} };
  const on = (event, fn) => { handlers[event] = fn; };
  const perms = { userHasPermission: () => true, getUserEffectiveLevel: () => 100, getUserPermissions: () => ['*'] };
  registerRoleViews(socket, on, db, perms);
  const result = await new Promise(resolve => handlers['get-role-assignment-data']({}, resolve));
  const member = result.users.find(u => u.id === 2);
  assert.deepStrictEqual(member.currentRoles.map(r => [r.role_id, r.channel_id]), [[5, null], [5, 10]]);
});
