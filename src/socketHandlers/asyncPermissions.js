'use strict';

// The permission checks (src/access.js) for the handlers converted to
// PostgreSQL. Legacy write handlers keep permissions.js synchronous so their
// checks and writes do not gain a yield.
module.exports = require('../access').async;
