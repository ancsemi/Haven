'use strict';

// Channel functions on PostgreSQL. SQLite's toggle-channel-permission
// (channels.js) covers eleven more, which wait for voice, media and the other
// features they switch. Every other channel setting is in channelSettings.js.

const { roomChanges, canChangeSettings, settingAudit } = require('./channelSettings');
const { roomCode, updateRoomSettings } = require('../db/channelSettings');
const { COLUMN } = require('../channelTypes');
const { setReadOnly } = require('../accessLists');

const postingFunctions = { text: 'Text chat', read_only: 'Read-only mode', reactions: 'Reactions' };

module.exports = function register(socket, ctx, on) {
  const changeRoom = roomChanges(socket, ctx);
  const refuse = text => socket.emit('error-msg', text);

  on('toggle-channel-permission', data => {
    const code = roomCode(data?.code);
    if (!code) return;
    const permission = typeof data.permission === 'string' ? data.permission.trim() : '';
    if (!Object.hasOwn(postingFunctions, permission)) return refuse('This channel function is not available on this server yet');
    return changeRoom(code, 'Failed to toggle permission', function* (tx, room, perms) {
      if (!(yield* canChangeSettings(socket.user, perms, room))) {
        return () => refuse('You don\'t have permission to toggle channel permissions');
      }
      const column = COLUMN[permission];
      const enabled = !room[column];
      const values = {};
      if (permission === 'read_only') yield* setReadOnly(tx, room.id, enabled);
      else values[column] = enabled ? 1 : 0;
      // A manual function change takes the room out of its channel type.
      if (room.type_id) values.type_id = null;
      if (Object.keys(values).length) yield updateRoomSettings(tx, room.id, values);
      return {
        audit: settingAudit(permission, enabled), event: 'channel-permission-updated', payload: { permission, enabled },
        toast: `${postingFunctions[permission]} ${enabled ? 'enabled' : 'disabled'} for this channel`,
      };
    });
  });
};
