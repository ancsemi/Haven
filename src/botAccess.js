'use strict';

// A bot acts for the person who made it, so it reaches no further than they
// do: nothing at all once they are banned, and only channels they could open
// themselves. Every path that looks a bot up by token or by channel applies
// these, not only the main token lookup.
const access = require('./access');
const viewAs = require('./viewAs');

// For queries that alias the webhooks table as `w`.
const CREATOR_NOT_BANNED_SQL = 'NOT EXISTS (SELECT 1 FROM active_bans b WHERE b.user_id = w.created_by)';

function isCreatorBanned(db, createdBy) {
  if (!createdBy) return false;
  return !!db.prepare('SELECT 1 FROM active_bans WHERE user_id = ?').get(createdBy);
}

// Whether the creator could still read this channel: an admin always can;
// anyone else needs to be in it, the same test the Bot Manager applies when a
// bot is made. A creator who
// is gone, or a bot with no creator on record, reaches nothing.
function creatorCanReachChannel(db, createdBy, channel) {
  if (!createdBy || !channel || channel.is_dm) return false;
  const creator = db.prepare('SELECT id FROM users WHERE id = ?').get(createdBy);
  if (!creator || isCreatorBanned(db, creator.id)) return false;
  const { isAdministrator, openRefusal } = access.sync(db);
  return viewAs.asThemselves(() => !openRefusal({ id: creator.id, isAdmin: isAdministrator(creator.id) }, channel.id));
}

// A bot's token is good only while the person who made the bot could still
// open its channel. Someone who was kicked, or lost the role that opens the
// channel, does not keep a working way to post there. A bot with no creator
// on record (made before creators were recorded, or by an account since
// deleted) is left as it is: nobody's lost access is behind it.
// row: { created_by, channel_id }.
function tokenStillReaches(db, row) {
  if (!row) return false;
  if (!row.created_by || !row.channel_id) return true;
  return creatorCanReachChannel(db, row.created_by, { id: row.channel_id, is_dm: 0 });
}

module.exports = { CREATOR_NOT_BANNED_SQL, isCreatorBanned, creatorCanReachChannel, tokenStillReaches };
