const express = require('express');
const fetch = require('node-fetch');

/**
 * Readeck sidecar over the REST API. Verified gotchas from codeberg.org/readeck:
 *  - Auth is "Authorization: Bearer <token>" — a static API token from the UI
 *    (/profile/tokens) or an OAuth2 device-code flow. There is NO
 *    POST /api/auth username+password endpoint. Base /api.
 *  - List pagination is HEADER-based: the body is a bare array and the total is in
 *    the "Total-Count" response header (+ RFC5988 Link header) — NOT a wrapper.
 *  - createBookmark returns 202 Accepted (async fetch); the id is in the
 *    "Bookmark-Id" response header / Location. The body may be empty.
 *  - updateBookmark (PATCH) supports labels (replace all) OR add_labels /
 *    remove_labels (incremental). read_progress is 0-100.
 *  - labels + collections filter by ?name= / by uid path; annotations are nested
 *    under a bookmark.
 *
 * Env:
 *   READECK_BASE_URL   e.g. https://readeck.example.com
 *   READECK_TOKEN      an API token
 */
function baseUrl() {
  const u = process.env.READECK_BASE_URL;
  if (!u) throw new Error('READECK_BASE_URL not set');
  return u.replace(/\/$/, '');
}
function token() {
  const t = process.env.READECK_TOKEN;
  if (!t) throw new Error('READECK_TOKEN not set');
  return t;
}

async function readeck(path, opts = {}) {
  const headers = { Authorization: `Bearer ${token()}`, Accept: opts.accept || 'application/json', ...(opts.headers || {}) };
  let body;
  if (opts.json !== undefined) { headers['Content-Type'] = 'application/json'; body = JSON.stringify(opts.json); }
  const res = await fetch(`${baseUrl()}/api${path}`, { method: opts.method || 'GET', headers, body });
  const text = await res.text();
  if (!res.ok) {
    let msg = text ? text.slice(0, 200) : `Readeck ${res.status}`;
    try { const j = JSON.parse(text); msg = j.message || (j.errors && JSON.stringify(j.errors)) || msg; } catch (_e) { /* */ }
    const err = new Error(msg); err.statusCode = res.status; err.code = 'readeck_error';
    throw err;
  }
  const totalCount = res.headers.get('total-count');
  const bookmarkId = res.headers.get('bookmark-id');
  if (opts.rawText) return { content: text, bookmarkId };
  if (!text) return { ok: true, bookmarkId };
  let json;
  try { json = JSON.parse(text); } catch (_e) { return { content: text }; }
  if (Array.isArray(json) && totalCount != null) return { items: json, totalCount: Number(totalCount) };
  return json;
}

const tools = [
  {
    name: 'readeck.listBookmarks',
    description: 'List bookmarks (returns {items,totalCount}). Filters: search, is_archived, is_marked, labels, collection.',
    input_schema: { type: 'object', properties: { search: { type: 'string' }, limit: { type: 'integer' }, offset: { type: 'integer' }, is_archived: { type: 'boolean' }, is_marked: { type: 'boolean' }, labels: { type: 'string' }, collection: { type: 'string' } } },
    required_scope: 'read',
    handler: (p) => { const q = new URLSearchParams(); for (const k of ['search', 'limit', 'offset', 'is_archived', 'is_marked', 'labels', 'collection']) if (p[k] != null) q.set(k, p[k]); return readeck(`/bookmarks${q.toString() ? `?${q}` : ''}`); },
  },
  {
    name: 'readeck.getBookmark',
    description: 'Get a bookmark by uid.',
    input_schema: { type: 'object', required: ['uid'], properties: { uid: { type: 'string' } } },
    required_scope: 'read',
    handler: (p) => readeck(`/bookmarks/${encodeURIComponent(p.uid)}`),
  },
  {
    name: 'readeck.createBookmark',
    description: 'Create a bookmark from a URL (async fetch; the new id is returned in bookmarkId). Optional title + labels.',
    input_schema: { type: 'object', required: ['url'], properties: { url: { type: 'string' }, title: { type: 'string' }, labels: { type: 'array' } } },
    required_scope: 'write',
    handler: (p) => readeck('/bookmarks', { method: 'POST', json: { url: p.url, title: p.title, labels: p.labels } }),
  },
  {
    name: 'readeck.updateBookmark',
    description: 'Update a bookmark (PATCH). labels replaces all; add_labels/remove_labels are incremental. read_progress 0-100.',
    input_schema: { type: 'object', required: ['uid'], properties: { uid: { type: 'string' }, title: { type: 'string' }, is_marked: { type: 'boolean' }, is_archived: { type: 'boolean' }, is_deleted: { type: 'boolean' }, read_progress: { type: 'integer' }, labels: { type: 'array' }, add_labels: { type: 'array' }, remove_labels: { type: 'array' } } },
    required_scope: 'write',
    handler: (p) => { const { uid, ...rest } = p; const body = Object.fromEntries(Object.entries(rest).filter(([, v]) => v !== undefined)); return readeck(`/bookmarks/${encodeURIComponent(uid)}`, { method: 'PATCH', json: body }); },
  },
  {
    name: 'readeck.deleteBookmark',
    description: 'Delete a bookmark by uid.',
    input_schema: { type: 'object', required: ['uid'], properties: { uid: { type: 'string' } } },
    required_scope: 'write',
    handler: async (p) => { await readeck(`/bookmarks/${encodeURIComponent(p.uid)}`, { method: 'DELETE' }); return { deleted: true, uid: p.uid }; },
  },
  {
    name: 'readeck.getArticle',
    description: 'Get the extracted article HTML of a bookmark.',
    input_schema: { type: 'object', required: ['uid'], properties: { uid: { type: 'string' } } },
    required_scope: 'read',
    handler: (p) => readeck(`/bookmarks/${encodeURIComponent(p.uid)}/article`, { accept: 'text/html', rawText: true }),
  },
  {
    name: 'readeck.listLabels',
    description: 'List labels with their counts.',
    input_schema: { type: 'object', properties: {} },
    required_scope: 'read',
    handler: () => readeck('/bookmarks/labels'),
  },
  {
    name: 'readeck.renameLabel',
    description: 'Rename a label.',
    input_schema: { type: 'object', required: ['name', 'newName'], properties: { name: { type: 'string' }, newName: { type: 'string' } } },
    required_scope: 'write',
    handler: (p) => readeck(`/bookmarks/labels?name=${encodeURIComponent(p.name)}`, { method: 'PATCH', json: { name: p.newName } }),
  },
  {
    name: 'readeck.deleteLabel',
    description: 'Delete a label by name.',
    input_schema: { type: 'object', required: ['name'], properties: { name: { type: 'string' } } },
    required_scope: 'write',
    handler: async (p) => { await readeck(`/bookmarks/labels?name=${encodeURIComponent(p.name)}`, { method: 'DELETE' }); return { deleted: true, name: p.name }; },
  },
  {
    name: 'readeck.listCollections',
    description: 'List collections (smart saved searches).',
    input_schema: { type: 'object', properties: {} },
    required_scope: 'read',
    handler: () => readeck('/bookmarks/collections'),
  },
  {
    name: 'readeck.createCollection',
    description: 'Create a collection. name required; the rest are filter criteria (search, labels, is_archived, ...).',
    input_schema: { type: 'object', required: ['name'], properties: { name: { type: 'string' }, search: { type: 'string' }, labels: { type: 'string' }, is_archived: { type: 'boolean' }, is_marked: { type: 'boolean' } } },
    required_scope: 'write',
    handler: (p) => { const body = Object.fromEntries(Object.entries(p).filter(([, v]) => v !== undefined)); return readeck('/bookmarks/collections', { method: 'POST', json: body }); },
  },
  {
    name: 'readeck.deleteCollection',
    description: 'Delete a collection by uid.',
    input_schema: { type: 'object', required: ['uid'], properties: { uid: { type: 'string' } } },
    required_scope: 'write',
    handler: async (p) => { await readeck(`/bookmarks/collections/${encodeURIComponent(p.uid)}`, { method: 'DELETE' }); return { deleted: true, uid: p.uid }; },
  },
  {
    name: 'readeck.listAnnotations',
    description: 'List a bookmark\'s annotations (highlights).',
    input_schema: { type: 'object', required: ['uid'], properties: { uid: { type: 'string' } } },
    required_scope: 'read',
    handler: (p) => readeck(`/bookmarks/${encodeURIComponent(p.uid)}/annotations`),
  },
  {
    name: 'readeck.createAnnotation',
    description: 'Create an annotation (highlight) on a bookmark. quote required; optional note.',
    input_schema: { type: 'object', required: ['uid', 'quote'], properties: { uid: { type: 'string' }, quote: { type: 'string' }, note: { type: 'string' } } },
    required_scope: 'write',
    handler: (p) => readeck(`/bookmarks/${encodeURIComponent(p.uid)}/annotations`, { method: 'POST', json: { quote: p.quote, note: p.note } }),
  },
  {
    name: 'readeck.getProfile',
    description: 'Get the authenticated user\'s profile.',
    input_schema: { type: 'object', properties: {} },
    required_scope: 'read',
    handler: () => readeck('/profile'),
  },
];

function loadPro() {
  try {
    const Pro = require('readeck-ai-connect-pro');
    return typeof Pro === 'function' ? Pro({ readeck }) : (Array.isArray(Pro) ? Pro : []);
  } catch (_e) { return []; }
}

function buildManifest(all) {
  return {
    protocol: 'servio/1.0',
    plugin: { slug: 'readeck-ai-connect', name: 'Readeck AI Connect', version: require('../package.json').version },
    tools: all.map((t) => ({ name: t.name, description: t.description, input_schema: t.input_schema, required_scope: t.required_scope })),
  };
}

function createApp() {
  const app = express();
  app.use(express.json({ limit: '3mb' }));
  const all = [...tools, ...loadPro()];
  const byName = Object.fromEntries(all.map((t) => [t.name, t]));
  app.get('/api/aiconnect-manifest', (req, res) => res.json(buildManifest(all)));
  app.post('/api/aiconnect-tools/:name', async (req, res) => {
    const t = byName[req.params.name];
    if (!t) return res.status(404).json({ success: false, code: 'not_found', error: 'Tool not found' });
    try { res.json({ success: true, data: await t.handler(req.body || {}) }); }
    catch (err) { res.status(err.statusCode || 500).json({ success: false, code: err.code || 'error', error: err.message }); }
  });
  app.get('/health', (req, res) => res.json({ ok: true, tools: all.length }));
  return app;
}

if (require.main === module) {
  const port = Number(process.env.PORT || 3240);
  createApp().listen(port, '0.0.0.0', () => console.log(`Readeck AI Connect on ${port}`));
}

module.exports = { createApp, readeck, tools };
