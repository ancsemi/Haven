'use strict';

// Who is asking an admin-only route, on SQLite and PostgreSQL.

const { signedIn } = require('./uploadRequest');

/** The signed-in admin, or null. On PostgreSQL db/postgres/http.js has read
 *  the account; on SQLite `verifyAdminFromDb` does. */
function adminOf(req, verifyAdminFromDb) {
  const user = signedIn(req);
  return user && (req.postgresUser ? req.postgresUser.isAdmin : verifyAdminFromDb(user)) ? user : null;
}

module.exports = { adminOf };
