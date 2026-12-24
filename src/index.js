'use strict';
/**
 * Readeck AI Connect - Servio sidecar for Readeck (self-hosted read-it-later), over its REST API.
 *
 * 2.0.0 is a rewrite (Deep Research round, 2026-12-24). 1.x had no inbound auth (anyone who reached the port could read, change and DELETE every bookmark with the API token from the environment), listened on 0.0.0.0,
 * returned raw answers and put 7 write / delete tools in the free package. Now:
 *   - inbound: OAuth 2 + PKCE, scope check, per-user rate limit, 127.0.0.1 bind (servio-sidecar-kit 1.2.0, vendored in src/lib);
 *   - upstream: src/services/readeckApi.js - GET only on a fixed allow-list, a READ-ONLY Readeck token is required (checked against /api/profile), operator hide-lists (labels, sites), URL / note / article redaction, no search oracle;
 *   - core = 10 READ tools (src/tools.js). Every write: Pro.
 * Run: READECK_BASE_URL=... READECK_TOKEN=... [READECK_HIDDEN_LABELS=private,secret-*] [READECK_HIDDEN_SITES=bank.example.com]
 *      SERVIO_PUBLIC_URL=https://... SERVIO_USERS_FILE=... node src/index.js   (listens on 127.0.0.1:${PORT:-3240})
 */
const express = require('express');
const { createServio, listen } = require('./lib/servio-sidecar-kit');
const { createClient } = require('./services/readeckApi');
const { tools } = require('./tools');

const PORT = 3240;

function createApp(opts = {}) {
  const api = opts.api || createClient(opts.upstreamEnv || process.env);
  const servio = createServio({
    slug: 'readeck-ai-connect',
    name: 'Readeck AI Connect',
    version: require('../package.json').version,
    description: 'Readeck (self-hosted read-it-later): bookmarks, article text, labels, collections and annotations as read-only Servio tools',
    tools: tools(api),
    port: PORT,
    env: opts.env,
    dataDir: opts.dataDir,
    users: opts.users,
    clients: opts.clients,
    execute: async (tool, params) => tool.handler(params || {}),
  });
  return servio.mount(express(), express);
}

if (require.main === module) {
  listen(createApp(), { port: Number(process.env.PORT || PORT), label: 'Readeck AI Connect' });
}

module.exports = { createApp };
