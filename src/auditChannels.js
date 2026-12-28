'use strict';

// Channels in the audit log. An entry holds a channel's code, its id or the
// name it had then, and whoever reads the log gets a name: "#general", or
// "a private channel" for one they can't open. The stored row is left as it
// is, so the same entry can read differently to two people.

const CODE = /^[a-f0-9]{8}$/i;
const PRIVATE = 'a private channel';
const DELETED = 'a deleted channel';

// Settings that hold a channel's code or a list of channel ids. The default
// channels are gone, but old entries still name them.
const CHANNEL_SETTINGS = new Set(['audit_events_channel', 'default_join_channels', 'guest_channels']);
// These once stored the code where the name goes.
const CODE_AS_NAME = new Set(['channel_role_gate', 'role_menu_update', 'user_kick']);
// These once stored the pairing's id as the channel's, with no name.
const PAIRING_AS_CHANNEL = new Set(['ferry_link_update', 'ferry_link_delete']);

function parsed(details) {
  if (typeof details !== 'string') return null;
  try {
    const value = JSON.parse(details);
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch { return null; } // Cut off or plain text: shown as it is.
}

// "[3,5]" or "3,5". A long list was cut off with "..." when it was logged,
// maybe halfway through an id, so the last one of those is left out.
function listText(value, show) {
  const cut = value.endsWith('...');
  const ids = value.replace(/[[\]\s]/g, '').split(',');
  if (cut) ids.pop();
  if (!ids.length || !ids.every(id => /^\d+$/.test(id))) return value;
  return ids.map(id => show({ id: Number(id) }).text).join(', ') + (cut ? ', ...' : '');
}

function settingText(key, value, show) {
  if (typeof value !== 'string') return value;
  if (key !== 'audit_events_channel') return listText(value, show);
  if (!value) return 'none';
  return CODE.test(value) ? show({ code: value }).text : value;
}

function readDetails(row, details, show, hidden) {
  const out = {};
  const setting = row.action === 'server_setting_update' && CHANNEL_SETTINGS.has(row.target_name);
  for (const [key, value] of Object.entries(details)) {
    if (key === 'channel' || key === 'channelId' || key === 'channelCode') {
      const { channel: name, channelId: id, channelCode: code } = details;
      const isCode = !id && CODE_AS_NAME.has(row.action) && CODE.test(name);
      if (name || id || code) out.channel = show(isCode ? { code: name } : { id, code, name }).text;
    } else if ((key === 'fromChannel' || key === 'parent') && typeof value === 'string') {
      out[key] = show({ name: value }).text;
    } else if (key === 'parent_channel_id') {
      if (value && !details.deleted_with_parent) out.parent = show({ id: value }).text;
    } else if (key === 'deleted_with_parent') {
      out[key] = show(CODE.test(value) ? { code: value } : { name: value }).text;
    } else if (key === 'sub_channels' && Array.isArray(value)) {
      out[key] = value.map(sub => show({ code: sub?.code, name: sub?.name }).text);
    } else if (key === 'channels' && row.target_type === 'invite_code' && typeof value === 'string') {
      out[key] = value === '[]' ? 'none' : listText(value, show);
    } else if (setting && (key === 'value' || key === 'from')) {
      out[key] = settingText(row.target_name, value, show);
    } else if (row.target_type === 'channel' && (key === 'code' || key === 'fromCode')) {
      continue; // Named already, by the target or fromChannel.
    } else if (hidden && (key === 'oldName' || key === 'newName')) {
      continue;
    } else {
      out[key] = value;
    }
  }
  return out;
}

// One row with its channels named by show({ id, code, name }).
function readRow(row, show) {
  const out = { ...row };
  const details = parsed(row.details);
  let hidden = false;
  const named = row.target_type === 'channel' && row.action !== 'dm_delete' && !details?.group
    && (row.target_name || !PAIRING_AS_CHANNEL.has(row.action));
  if (named && (row.target_id || row.target_name)) {
    const name = CODE_AS_NAME.has(row.action) && CODE.test(row.target_name) ? null : row.target_name;
    const target = show({ id: row.target_id, name });
    hidden = target.hidden;
    out.target_name = target.name;
    out.target_display = target.text;
  }
  if (details) out.details = JSON.stringify(readDetails(row, details, show, hidden));
  return out;
}

const marks = list => (list.length ? list.map(() => '?').join(',') : 'NULL');
const label = (text, hidden = false) => ({ text, name: text, hidden });

// mayOpen(channel) says whether the reader can open it.
function* nameChannels(db, rows, mayOpen) {
  const ids = new Set(), codes = new Set(), names = new Set();
  const collect = ({ id, code, name }) => {
    if (Number.isSafeInteger(id) && id > 0) ids.add(id);
    if (typeof code === 'string') codes.add(code);
    if (typeof name === 'string') names.add(name);
    return label('');
  };
  for (const row of rows) readRow(row, collect);
  const found = !ids.size && !codes.size && !names.size ? [] : yield db.prepare(`SELECT id, code, name, is_private, is_dm, is_group FROM channels
    WHERE id IN (${marks([...ids])}) OR code IN (${marks([...codes])}) OR (is_dm = 0 AND name IN (${marks([...names])}))`)
    .all(...ids, ...codes, ...names);
  const byId = new Map(), byCode = new Map(), byName = new Map();
  for (const channel of found) {
    channel.closed = !channel.is_dm && !(yield mayOpen(channel));
    byId.set(channel.id, channel);
    byCode.set(channel.code, channel);
    if (!channel.is_dm) byName.set(channel.name, [...(byName.get(channel.name) || []), channel]);
  }

  // By its name at the time, when the entry kept that, else the one it has.
  // An entry with only a name goes by the channels called that now: hidden
  // when the reader can open none of them.
  const show = ({ id, code, name }) => {
    const channel = byId.get(id) || byCode.get(code);
    if (channel?.is_dm) return label(channel.is_group ? 'a group chat' : 'a direct message');
    const closed = channel ? channel.closed : byName.get(name)?.every(c => c.closed);
    if (closed) return label(PRIVATE, true);
    const known = name || channel?.name;
    return known ? { text: `#${known}`, name: known, hidden: false } : label(DELETED);
  };
  return rows.map(row => readRow(row, show));
}

module.exports = { nameChannels };
