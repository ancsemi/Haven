'use strict';

// Searching messages, for SQLite and PostgreSQL:
//
//   search-messages { query, page, sort, token } -> search-results, or
//     search-throttled { token }
//
// Covers every server channel the person can open, checked on every search.
// DMs are encrypted and searched in the browser. The queries are in
// src/db/messageSearch.js.

const { minQueryChars } = require('../searchIndex');
const { tokenizerOf, parseSearch, searchMessages } = require('../db/messageSearch');
const { deliverSteps, transactionSteps } = require('../db/transactionSteps');
const createPermissions = require('./asyncPermissions');
const { utcStamp } = require('./helpers');

const SORTS = ['newest', 'oldest', 'relevant'];
const readSteps = (db, work) => transactionSteps(db, work, { readOnly: true });

module.exports = function register(socket, ctx, on = socket.on.bind(socket)) {
  const { db } = ctx;
  const pg = db.kind === 'postgres';

  on('search-messages', data => {
    if (!data || typeof data !== 'object') return;
    const query = typeof data.query === 'string' ? data.query.trim().slice(0, 300) : '';
    if (!query) return;
    // Echoed back, so the client can drop answers that arrive out of order.
    const { token } = data;
    // The client stops its spinner and keeps the results it has.
    if (ctx.floodCheck('search')) return socket.emit('search-throttled', { token });

    const { text, filters } = parseSearch(query);
    const page = Number.isInteger(data.page) && data.page > 0 ? data.page : 1;
    const sort = SORTS.includes(data.sort) ? data.sort : 'newest';
    const empty = { results: [], total: 0, page: 1, query: data.query, filters, token };
    return deliverSteps(db, function* (tx) {
      const found = yield* searchMessages(tx, socket.user, pg ? createPermissions(tx) : ctx, { text, filters, page, sort });
      for (const result of found?.results || []) result.created_at = utcStamp(result.created_at);
      return () => socket.emit('search-results', found ? { ...found, page, query: data.query, filters, token } : empty);
    }, err => {
      console.warn('[search] query failed:', err.message);
      socket.emit('search-results', empty);
    }, readSteps);
  });

  // The shortest query that can match (trigram needs 3 characters, words 2),
  // so the search box asks for the same.
  const tokenizer = tokenizerOf(db);
  socket.emit('search-config', { minChars: minQueryChars(tokenizer), tokenizer });
};
