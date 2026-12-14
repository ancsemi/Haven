'use strict';

// Preloaded with `node -r` by the PostgreSQL app tests to lift the startup
// block in src/database.js. Kept out of the Docker image by .dockerignore.
require('../src/database').allowPostgresPreview();
