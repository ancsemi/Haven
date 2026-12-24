'use strict';

// Preloaded with `node -r` by uploads.integration.test.js. The PostgreSQL
// preview keeps the chat upload routes closed until messages with files can
// be sent there; this opens them, so the routes themselves are tested.
const { writes } = require('../src/db/postgres/http');
for (const route of ['/api/upload', '/api/upload-file']) writes?.add('POST ' + route);
