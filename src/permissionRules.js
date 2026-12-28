'use strict';

// How permissions relate to each other. The app has the same lists for the
// locks it shows (public/js/modules/perm-catalog.js); the answers come from
// src/access.js either way.

const POSTING = ['send_messages', 'post_in_threads'];

// What a channel alone decides, in its own permission settings. Roles and
// exceptions for a person don't have these, and where a channel says nothing
// the answer is yes.
const CHANNEL_ONLY = ['see_channel', 'send_messages', 'post_in_threads', 'create_threads'];

// Worth nothing without one of these. In a channel, everything also takes
// seeing it.
const NEEDS = {
  create_threads: ['post_in_threads'],
  edit_own_messages: POSTING,
  upload_files: POSTING,
  mention_everyone: POSTING,
  send_self_destruct: POSTING,
  highlight_messages: POSTING,
  manage_music_queue: ['use_voice'],
};

// Comes along with a larger one.
const PART_OF = { delete_lower_messages: 'delete_message' };

// What read-only closes.
const READ_ONLY = ['send_messages', 'post_in_threads', 'create_threads'];

// Acts on people or what they wrote, so only on those ranked below.
const BY_RANK = ['manage_access', 'remove_from_voice', 'mute_user', 'ban_user', 'promote_user', 'manage_roles', 'manage_badges', 'manage_display_names', 'delete_lower_messages'];

module.exports = { CHANNEL_ONLY, NEEDS, PART_OF, READ_ONLY, BY_RANK };
