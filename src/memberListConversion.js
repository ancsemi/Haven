'use strict';

// One-time: a switch used to say whether View Channel Members counted outside
// the Members window, off unless the admin turned it on. Where it was off,
// Everyone gets the permission, so people go on seeing each other. Hiding the
// list from all was a setting next to it, and is the permission too now.
//
// It runs before the access lists are made (accessConversion.js), which
// compare what people could do before and after.
function convertMemberSwitch(db) {
  const setting = (key) => db.prepare('SELECT value FROM server_settings WHERE key = ?').get(key)?.value;
  if (setting('member_switch_converted')) return;
  const needed = setting('member_list_needs_permission'), hidden = setting('member_visibility') === 'none';
  db.transaction(() => {
    if (hidden) {
      for (const table of ['everyone_permissions', 'role_permissions']) db.prepare(`DELETE FROM ${table} WHERE permission = 'view_channel_members'`).run();
      db.prepare("UPDATE server_settings SET value = 'online' WHERE key = 'member_visibility'").run();
    } else if (needed !== 'true') db.prepare("INSERT OR IGNORE INTO everyone_permissions (permission) VALUES ('view_channel_members')").run();
    db.prepare("DELETE FROM server_settings WHERE key = 'member_list_needs_permission'").run();
    db.prepare("INSERT INTO server_settings (key, value) VALUES ('member_switch_converted', '1')").run();
  })();
}

module.exports = { convertMemberSwitch };
