'use strict';

// Channel Functions, the switches in a channel's right-click menu, for both
// backends:
//
//   toggle-channel-permission { code, permission }
//
// PostgreSQL has the ones whose feature works there. The rest wait for voice
// and private channels. Every other channel setting is in
// channelSettings.js.

const { roomChanges, canChangeSettings, settingAudit } = require('./channelSettings');
const { roomCode, updateRoomSettings } = require('../db/channelSettings');
const { FUNCTIONS, COLUMN } = require('../channelTypes');

const COLUMNS = {
  ...COLUMN, forum: 'is_forum', calendar: 'is_calendar', private: 'is_private', nsfw: 'is_nsfw',
  forum_blog: 'forum_blog', forum_blog_pics_only: 'forum_blog_pics_only',
};
const LABELS = {
  streams: 'Screen sharing', music: 'Music sharing', media: 'Media uploads', voice: 'Voice chat', text: 'Text chat',
  read_only: 'Read-only mode', soundboard: 'Soundboard', forum: 'Forum mode', private: 'Private', nsfw: 'NSFW',
  reactions: 'Reactions', forum_blog: 'Blog mode', forum_blog_pics_only: 'Comments on pictures only', calendar: 'Calendar',
};
const ON_POSTGRES = ['text', 'media', 'reactions', 'read_only', 'nsfw', 'forum', 'calendar', 'forum_blog', 'forum_blog_pics_only'];

// ctx.functionChanged(room, permission, enabled), when there is one, runs
// after the change is saved and before anyone is told.
module.exports = function register(socket, ctx, on = socket.on.bind(socket)) {
  const pg = ctx.db.kind === 'postgres';
  const changeRoom = roomChanges(socket, ctx);
  const tell = text => socket.emit('error-msg', text);

  on('toggle-channel-permission', data => {
    const code = roomCode(data?.code);
    if (!code) return;
    const permission = typeof data.permission === 'string' ? data.permission.trim() : '';
    if (!Object.hasOwn(COLUMNS, permission)) return tell('Invalid permission');
    if (pg && !ON_POSTGRES.includes(permission)) return tell('This channel function is not available on this server yet');

    return changeRoom(code, 'Failed to toggle permission', function* (tx, room, perms) {
      if (!(yield* canChangeSettings(tx, socket.user, perms, room))) {
        return () => tell('You don\'t have permission to toggle channel permissions');
      }
      const column = COLUMNS[permission];
      const enabled = !room[column];
      if (enabled && (permission === 'streams' || permission === 'music') && room.voice_enabled === 0) {
        return () => tell('Enable voice first: streams and music require voice');
      }
      const values = { [column]: enabled ? 1 : 0 };
      // A channel is a forum or a calendar, not both: turning one on turns
      // the other off.
      if (enabled && permission === 'forum') values.is_calendar = 0;
      if (enabled && permission === 'calendar') values.is_forum = 0;
      if (!enabled && permission === 'voice') Object.assign(values, { streams_enabled: 0, music_enabled: 0 });
      // Changing a function by hand takes the channel out of its type
      // (src/channelTypes.js), so the type's icon stops showing for it.
      if (room.type_id && FUNCTIONS.includes(permission)) values.type_id = null;
      yield updateRoomSettings(tx, room.id, values);
      return {
        saved: () => ctx.functionChanged?.(room, permission, enabled),
        audit: settingAudit(permission, enabled), event: 'channel-permission-updated', payload: { permission, enabled },
        toast: `${LABELS[permission]} ${enabled ? 'enabled' : 'disabled'} for this channel`,
      };
    });
  });
};
