'use strict';

// Polls as messages.js create-poll and its history show them, for the
// PostgreSQL preview (socketHandlers/postgresPolls.js and get-messages in
// postgresPreview.js). The SQLite handlers keep their own copies.

const { sanitizeText } = require('./socketHandlers/helpers');

// An upload on this server, as messages.js UPLOAD_PATH_EXACT_RE.
const UPLOAD_PATH_EXACT_RE = /^\/uploads\/((?!(?:bot-audio|deleted-attachments|stickers)\/)(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_.-]+)$/;

// The poll a create-poll request asks for, or null when it is not one Haven
// takes: a question of up to 300 characters and 2 to maxOptions answers of
// up to 100 characters each. Pictures (one per answer, an upload on this
// server) and their columns are kept only when valid (#5648).
function pollRequest(data, maxOptions) {
  if (!data || typeof data !== 'object') return null;
  const question = typeof data.question === 'string' ? data.question.trim() : '';
  if (!question || question.length > 300) return null;
  const options = Array.isArray(data.options) ? data.options : [];
  if (options.length < 2 || options.length > maxOptions) return null;
  const cleanOptions = options.map(o => (typeof o === 'string' ? sanitizeText(o.trim()) : '')).filter(Boolean);
  if (cleanOptions.length < 2 || cleanOptions.length > maxOptions) return null;
  if (cleanOptions.some(o => o.length > 100)) return null;
  const rawImages = Array.isArray(data.images) ? data.images : [];
  const images = options.map((_, i) => {
    const u = typeof rawImages[i] === 'string' ? rawImages[i].trim() : '';
    return UPLOAD_PATH_EXACT_RE.test(u) ? u : null;
  }).filter((_, i) => options[i] && typeof options[i] === 'string' && options[i].trim());
  const hasImages = images.some(Boolean);
  const columns = hasImages ? Math.min(5, Math.max(0, parseInt(data.columns, 10) || 0)) : 0;
  return {
    question, options: cleanOptions, multiVote: !!data.multiVote, anonymous: !!data.anonymous,
    ...(hasImages && { images }), ...(columns > 1 && { columns }),
  };
}

// A poll's votes as one person sees them, as messages.js pollVotesView().
// In an anonymous poll everyone else's vote is a blank entry: the counts
// stay right and your own vote still shows as yours, but no names or ids
// leave the server.
function pollVotesView(poll, votes, viewerId) {
  const out = {};
  poll.options.forEach((_, i) => { out[i] = []; });
  for (const v of votes) {
    if (!out[v.option_index]) out[v.option_index] = [];
    out[v.option_index].push(poll.anonymous && v.user_id !== viewerId
      ? { user_id: 0, username: '' }
      : { user_id: v.user_id, username: v.username });
  }
  return out;
}

// The stored poll, or null when poll_data does not parse.
function parsePoll(raw) {
  try {
    const poll = JSON.parse(raw);
    return poll && Array.isArray(poll.options) ? poll : null;
  } catch {
    return null;
  }
}

module.exports = { pollRequest, pollVotesView, parsePoll };
