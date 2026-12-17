'use strict';

const express = require('express');
const path = require('node:path');
const { loadAndCleanData, buildDashboardPayload } = require('./src/dataProcessor');

/**
 * Create the Express application serving static files and /api/usage.
 * @param {string} [baseDir]
 */
function createApp(baseDir = process.cwd()) {
  const app = express();
  const cleanedData = loadAndCleanData(baseDir);
  const publicDir = path.join(baseDir, 'public');

  app.get('/api/usage', (req, res) => {
    const query = {
      service: typeof req.query.service === 'string' ? req.query.service : '',
      startDate: typeof req.query.startDate === 'string' ? req.query.startDate : '',
      endDate: typeof req.query.endDate === 'string' ? req.query.endDate : '',
      q: typeof req.query.q === 'string' ? req.query.q : '',
    };

    const payload = buildDashboardPayload(cleanedData, query);
    res.setHeader('Cache-Control', 'no-store');
    res.json(payload);
  });

  app.use('/', express.static(publicDir));

  return app;
}

if (require.main === module) {
  const port = Number(process.env.PORT) || 3000;
  const app = createApp(process.cwd());
  app.listen(port, () => {
    console.log(`Dashboard running at http://localhost:${port}`);
  });
}

module.exports = { createApp };
