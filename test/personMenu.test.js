'use strict';

// The menu on a person leaves out what can't be done to someone ranked higher.

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const element = () => ({ children: [], className: '', classList: { add() {} }, style: {}, addEventListener() {}, appendChild(el) { this.children.push(el); }, set innerHTML(html) { this.html = html; } });
const labels = (el) => [el.html, ...el.children.flatMap(labels)].filter(Boolean);

test('staff actions are only offered on people ranked below', async () => {
  globalThis.t = (key) => key;
  globalThis.document = { createElement: element };
  const { default: menus } = await import(pathToFileURL(path.join(__dirname, '../public/js/modules/app-context.js')));
  const { default: members } = await import(pathToFileURL(path.join(__dirname, '../public/js/modules/app-channel-add-members.js')));
  const open = ({ perms, outranks, user = {} }) => {
    let menu;
    const app = {
      ...menus, ...members, user: { id: 1, isAdmin: false, ...user }, currentChannel: 'here', channels: [{ code: 'here', canManageAccess: perms.includes('manage_access') }],
      serverSettings: { admin_password_reset_enabled: 'true' }, _lastOnlineUsers: [],
      _hideUserContextMenu() {}, _closeProfilePopup() {}, _outranks: () => outranks,
      _hasGlobalPerm: () => !!user.isAdmin, _hasPerm: (p) => !!user.isAdmin || perms.includes(p), _hasPermHere: (p) => !!user.isAdmin || perms.includes(p), _canManageBadges: () => !!user.isAdmin || perms.includes('manage_badges'),
      _addGroupMemberActions() {}, _placeUserContextMenu(el) { menu = el; },
    };
    app._showUserContextMenu({}, 2, 'someone');
    return labels(menu).filter((label) => /edit_roles|badges|remove_from_channel|gear_menu.(un)?mute|warn|sessions|ban|delete_user|reset_password|mod_note|history|logs/.test(label));
  };
  const perms = ['manage_access', 'mute_user', 'ban_user', 'promote_user', 'manage_badges', 'view_audit_log'];
  assert.equal(open({ perms, outranks: true }).length, 10);
  assert.deepEqual(open({ perms, outranks: false }).map((label) => /mod_cases\.[a-z]+/.exec(label)[0]), ['mod_cases.history', 'mod_cases.logs'], 'what they may read stays');
  assert.equal(open({ perms: [], outranks: true, user: { isAdmin: true } }).length, 12, 'an administrator');
  assert.equal(open({ perms: [], outranks: false, user: { isAdmin: true } }).length, 2, 'on someone above');
  assert.deepEqual(open({ perms: [], outranks: true }), []);
});
