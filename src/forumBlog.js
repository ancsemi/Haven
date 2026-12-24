'use strict';

/**
 * Blog mode for forum channels (#5742), kept out of database.js and
 * socketHandlers/messages.js, which are already past their size budget.
 *
 * channels.forum_blog is the per-forum switch (0 off, the default; 1 on).
 * With it on, a topic belongs to its author: the author's own follow-ups in
 * the topic's thread are shown as part of the post, and everyone else's
 * replies are its comments.
 *
 * Turning the switch on or off needs no migration and changes nothing on
 * disk. A thread reply counts as part of the post when all of these hold:
 *   - the topic has a real author (not a bot or relayed post),
 *   - the reply was written by that same account (messages.user_id, which
 *     the server sets from the signed-in socket, so nobody can claim it),
 *   - the reply is not a bot or relayed message,
 *   - the author did not write it as a comment (messages.blog_comment).
 * Everything else in the thread is a comment. The author writes a comment
 * by answering a comment, or by writing in a piece's open comments; that is
 * decided once, when the reply is sent, and stored, so a reply never moves
 * between the post and the comments later (deleting a comment clears
 * reply_to on its answers). The server works this out and hands the client
 * the answer; the client never decides it.
 */

const { blogSettings, isBlogPart, messagePlace, blogCommentCounts } = require('./db/forums');
const { runSync } = require('./db/transactionSteps');

function migrateForumBlog(addColumn) {
  addColumn('channels', 'forum_blog', 'INTEGER DEFAULT 0');
  // Comments on pictures only (#5765): no general Comments section, so a
  // comment has to be on one piece of the post.
  addColumn('channels', 'forum_blog_pics_only', 'INTEGER DEFAULT 0');
  // The topic's author answering a comment: a comment, not more of the post.
  addColumn('messages', 'blog_comment', 'INTEGER DEFAULT 0');
}

// Both switches of the channel this id names, as steps for either backend:
// is blog mode on, and are comments for pictures only?
function* blogMode(db, channelId) {
  const row = yield blogSettings(db, channelId);
  const on = !!(row && row.is_forum && !row.is_dm && Number(row.forum_blog) === 1);
  return { on, picsOnly: on && Number(row.forum_blog_pics_only) === 1 };
}

// SQLite only, for moving and merging messages.
function blogOn(db, channelId) {
  return runSync(blogMode(db, channelId)).on;
}

// With comments on pictures only, a reply from anyone but the author has to
// answer a piece of the post (the opening post or one of the author's
// additions), or a comment that is itself on a piece. The author's own
// replies are more of the post and always go through. parent is the topic,
// and replyTo already checked to be it or a reply in it.
function* commentAllowed(db, parent, { userId, replyTo }) {
  if (parent.user_id != null && parent.user_id === userId) return true;
  if (!replyTo) return false;
  if (replyTo === parent.id || (yield isBlogPart(db, replyTo))) return true;
  const target = yield messagePlace(db, replyTo);
  if (!target?.reply_to) return false;
  return target.reply_to === parent.id || !!(yield isBlogPart(db, target.reply_to));
}

// Whether a reply the topic's author is sending is a comment (1) rather than
// more of the post (0). An answer to anything in the thread is a comment.
// An answer to the topic itself is a comment only when the author wrote it
// in the topic's open comments (asComment): some clients point every reply
// at the topic, and those are additions to the post. Worked out with blog
// mode off too, so turning it on later sorts earlier answers the same way.
// parent and replyTo as in commentAllowed().
function authorComment(parent, { userId, replyTo, asComment }) {
  if (!replyTo || parent.user_id == null || parent.user_id !== userId) return 0;
  return replyTo !== parent.id || asComment === true ? 1 : 0;
}

// Extra fields for a 'thread-updated' broadcast: the comment count when the
// topic's forum is in blog mode, nothing otherwise.
function* threadExtras(db, channelId, parentId) {
  if (!(yield* blogMode(db, channelId)).on) return {};
  const [row] = yield blogCommentCounts(db, [parentId]);
  return { comments: row ? row.n : 0 };
}

module.exports = { migrateForumBlog, blogMode, blogOn, commentAllowed, authorComment, threadExtras };
