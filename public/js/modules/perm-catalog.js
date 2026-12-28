// Every permission a role can have, in the order the role menu shows them, the
// ones a channel can answer for itself, how they go together, and the starting
// points for a new role. Names and explanations are in the locale files.
// Mirrors VALID_ROLE_PERMS in socketHandlers/helpers.js.
export const PERM_GROUPS = [
  { key: 'server', perms: ['administrator', 'manage_server', 'manage_roles', 'promote_user', 'view_as_role', 'view_audit_log', 'manage_bots', 'use_ferry'] },
  { key: 'people', perms: ['invite_users', 'mute_user', 'ban_user', 'ban_ip', 'view_all_members', 'view_channel_members', 'manage_display_names', 'manage_badges'] },
  { key: 'channels', perms: ['manage_access', 'create_channel', 'create_temp_channel', 'view_all_channels', 'manage_channel_settings', 'rename_channel', 'rename_sub_channel', 'set_channel_topic', 'manage_sub_channels', 'delete_channel', 'manage_webhooks'] },
  { key: 'text', perms: ['view_history', 'edit_own_messages', 'delete_own_messages', 'upload_files', 'send_self_destruct', 'mention_everyone', 'highlight_messages', 'skip_slow_mode', 'skip_link_filter', 'delete_message', 'delete_lower_messages', 'move_messages', 'pin_message', 'archive_messages'] },
  { key: 'voice', perms: ['use_voice', 'use_tts', 'manage_music_queue', 'remove_from_voice'] },
  { key: 'content', perms: ['manage_emojis', 'manage_stickers', 'manage_soundboard', 'manage_tags'] },
];

// What only a channel decides, in its own permission settings.
export const CHANNEL_ONLY = ['see_channel', 'send_messages', 'post_in_threads', 'create_threads'];

// The permission settings of a channel. Mirrors CHANNEL_PERMS in
// src/accessLists.js.
export const CHANNEL_GROUPS = [
  { key: 'channel_basic', perms: [...CHANNEL_ONLY] },
  { key: 'text', perms: ['view_history', 'edit_own_messages', 'delete_own_messages', 'upload_files', 'send_self_destruct', 'mention_everyone', 'highlight_messages', 'use_ferry', 'skip_slow_mode', 'skip_link_filter'] },
  { key: 'voice', perms: ['use_voice', 'manage_music_queue', 'remove_from_voice'] },
  { key: 'channel_moderate', perms: ['delete_message', 'delete_lower_messages', 'move_messages', 'pin_message', 'archive_messages', 'manage_tags', 'view_channel_members'] },
  { key: 'channel_manage', perms: ['manage_access', 'manage_channel_settings', 'rename_channel', 'rename_sub_channel', 'set_channel_topic', 'manage_sub_channels', 'create_channel', 'delete_channel'] },
];
export const CHANNEL_PERMS = CHANNEL_GROUPS.flatMap(g => g.perms);

// A forum has topics and a calendar has events where other channels have
// messages. named and presets go by a name of their own there
// (channel_permissions.forum and .calendar in the locale files), idle ones
// have nothing to do there. What a permission allows is the same everywhere.
export const CHANNEL_KINDS = {
  forum: {
    named: ['see_channel', 'send_messages', 'post_in_threads', 'view_history', 'edit_own_messages', 'delete_own_messages', 'delete_message', 'delete_lower_messages', 'move_messages', 'pin_message', 'archive_messages'],
    presets: ['threads', 'talk'],
    idle: ['create_threads'],
  },
  calendar: {
    named: ['see_channel', 'send_messages', 'delete_message'],
    presets: ['talk'],
    idle: ['post_in_threads', 'create_threads', 'view_history', 'edit_own_messages', 'delete_own_messages', 'upload_files', 'send_self_destruct', 'mention_everyone', 'highlight_messages', 'use_ferry', 'skip_slow_mode',
      'delete_lower_messages', 'move_messages', 'pin_message', 'archive_messages', 'manage_tags'],
  },
};

// How they go together, the same as in src/permissionRules.js: worth nothing
// without one of these, and coming along with a larger one.
const POSTING = ['send_messages', 'post_in_threads'];
export const NEEDS = {
  create_threads: ['post_in_threads'],
  edit_own_messages: POSTING,
  upload_files: POSTING,
  mention_everyone: POSTING,
  send_self_destruct: POSTING,
  highlight_messages: POSTING,
  manage_music_queue: ['use_voice'],
};
export const PART_OF = { delete_lower_messages: 'delete_message' };

// Why a permission can't be chosen right now: { on, by } when it is on or off
// whatever is picked for it, by the permission that decides that. What was
// picked stays, and counts again once that is over.
// has: perm => whether it is on. inChannel: whether a channel's settings ask,
// where nothing counts for someone who can't see it.
export function lockOf(perm, has, inChannel = false) {
  if (perm !== 'administrator' && has('administrator')) return { on: true, by: 'administrator' };
  if (inChannel && perm !== 'see_channel' && !has('see_channel')) return { on: false, by: 'see_channel' };
  if (PART_OF[perm] && has(PART_OF[perm])) return { on: true, by: PART_OF[perm] };
  const needs = (NEEDS[perm] || []).filter(p => inChannel || !CHANNEL_ONLY.includes(p));
  if (needs.length && (inChannel || needs.length === NEEDS[perm].length) && !needs.some(has)) return { on: false, by: needs[needs.length - 1] };
  return null;
}

// kind: what sort of channel it is about, when that is a forum or a calendar.
const named = (perm, kind) => !!CHANNEL_KINDS[kind]?.named.includes(perm);
export const permName = (perm, kind) => t(named(perm, kind) ? `channel_permissions.${kind}.names.${perm}` : `permissions.${perm}`);
export const permHint = (perm, kind) => t(named(perm, kind) ? `channel_permissions.${kind}.hints.${perm}` : `permission_hints.${perm}`);

const MEMBER = ['edit_own_messages', 'delete_own_messages', 'send_self_destruct', 'upload_files', 'use_voice', 'use_tts', 'view_history', 'view_channel_members'];

export const ROLE_TEMPLATES = [
  { key: 'member', color: '#95a5a6', perms: MEMBER },
  { key: 'moderator', color: '#3498db',
    perms: [...MEMBER, 'delete_message', 'delete_lower_messages', 'pin_message', 'archive_messages', 'remove_from_voice', 'mute_user', 'ban_user',
      'rename_channel', 'rename_sub_channel', 'set_channel_topic', 'manage_sub_channels', 'manage_channel_settings', 'manage_access', 'create_channel', 'create_temp_channel',
      'invite_users', 'mention_everyone', 'view_all_members', 'manage_music_queue', 'promote_user', 'view_audit_log'] },
  { key: 'helper', color: '#2ecc71',
    perms: [...MEMBER, 'delete_lower_messages', 'pin_message', 'mute_user', 'set_channel_topic', 'create_temp_channel', 'invite_users', 'manage_music_queue'] },
  { key: 'trusted', color: '#f1c40f', perms: [...MEMBER, 'create_temp_channel', 'invite_users', 'manage_music_queue'] },
  { key: 'event_host', color: '#9b59b6',
    perms: [...MEMBER, 'create_temp_channel', 'set_channel_topic', 'mention_everyone', 'manage_music_queue', 'manage_soundboard'] },
  { key: 'media_poster', color: '#e67e22', perms: MEMBER, maxUploadMb: 100 },
];
