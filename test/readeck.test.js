'use strict';
// node --test test/   - unit tests against a fake Readeck (no network). Live run: /workspace/platforms/sidecar-instances/qa/plans/readeck.js
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const kit = require('../src/lib/servio-sidecar-kit');
const { createApp } = require('../src/index');
const { v, safeUrl, safeText } = require('../src/services/readeckApi');
const { tools } = require('../src/tools');
const { testUsers, listen, token, call } = require('./helpers');

const seen = []; const TOK = 'rdtoken_SECRETVALUE'; const UK = 'URLSECRETKEY123'; const NS = 'ARTICLESECRETXYZ'; let ROLES = ['bookmarks:read'];
const mk = (id, url, title, labels, extra = {}) => ({ id, url, title, description: `about ${title}`, site_name: new URL(url).hostname, site: new URL(url).hostname, authors: [], labels, is_archived: false, is_marked: false, read_progress: 0, type: 'article', has_article: true, created: `2026-12-0${id}T10:00:00Z`, updated: '2026-12-10T10:00:00Z', note: '', resources: { article: { src: 'http://x/api/internal' } }, ...extra });
const B = [mk('aaaaaaaaaa1', 'https://docs.python.org/3/', 'Python docs', ['python']), mk('aaaaaaaaaa2', `https://dash.example.test/r?api_key=${UK}&view=1`, 'Dashboard', ['tools']), mk('aaaaaaaaaa3', 'https://wiki.example.test/run', 'Runbook', ['work'], { note: 'line one\npassword hunter2\nline three' }),
  mk('aaaaaaaaaa4', 'https://bank.example.test/acc', 'Bank', ['finance']), mk('aaaaaaaaaa5', 'https://example.test/diary', 'Diary', ['private', 'reading']), mk('aaaaaaaaaa6', 'https://example.test/old', 'Old page', ['python'], { is_archived: true }), mk('aaaaaaaaaa7', 'https://u:pw@example.test/x', 'Userinfo', [])];
const ARTICLES = { aaaaaaaaaa3: `# Runbook\n\nstep one\nadmin password: ${NS}\nlast line\n[link](https://x.test/a?token=${UK}&b=1)`, aaaaaaaaaa1: '# Python\n\nonly in the article: zebra stripes' };
function upstream() {
  const srv = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x'); seen.push({ method: req.method, path: u.pathname, search: u.search, auth: req.headers.authorization });
    const send = (st, b, h = {}) => { res.writeHead(st, { 'content-type': 'application/json', ...h }); res.end(JSON.stringify(b)); };
    if (u.pathname === '/api/info') return send(200, { version: { canonical: '0.23.6' } });
    if (req.headers.authorization !== `Bearer ${TOK}`) return send(401, { message: 'no' });
    if (u.pathname === '/api/profile') return send(200, { provider: { roles: ROLES, permissions: ['api:bookmarks:share'] }, user: { username: 'ai-reader' } });
    const list = (rows) => { const off = Number(u.searchParams.get('offset') || 0); const lim = Number(u.searchParams.get('limit') || 100); return send(200, rows.slice(off, off + lim), { 'total-count': String(rows.length) }); };
    if (u.pathname === '/api/bookmarks') { const s = (u.searchParams.get('search') || '').toLowerCase(); const lab = (u.searchParams.get('labels') || '').replace(/"/g, ''); const arch = u.searchParams.get('is_archived');
      return list(B.filter((b) => (!s || JSON.stringify(b).toLowerCase().includes(s) || (ARTICLES[b.id] || '').toLowerCase().includes(s)) && (!lab || b.labels.includes(lab)) && (arch === null || String(b.is_archived) === arch))); }
    if (u.pathname === '/api/bookmarks/labels') return send(200, [{ name: 'python', count: 5 }, { name: 'private', count: 1 }, { name: 'finance', count: 1 }]);
    if (u.pathname === '/api/bookmarks/collections') return list([{ id: 'c1', name: 'Py', labels: 'python', is_deleted: false }, { id: 'c2', name: 'Priv', labels: 'private', is_deleted: false }, { id: 'c3', name: 'Bank site', site: 'bank.example.test', labels: '' }]);
    if (u.pathname === '/api/bookmarks/annotations') return list([{ id: 'n1', bookmark_id: 'aaaaaaaaaa1', text: 'hl', note: 'ok note', color: 'yellow', created: '2026-12-02T00:00:00Z' }, { id: 'n2', bookmark_id: 'aaaaaaaaaa5', text: 'diary hl', note: 'secret thoughts', color: 'yellow', created: '2026-12-03T00:00:00Z' }, { id: 'n3', bookmark_id: 'aaaaaaaaaa1', text: 'x', note: 'password hunter2', color: 'red', created: '2026-12-04T00:00:00Z' }]);
    let m = /^\/api\/bookmarks\/([A-Za-z0-9]+)\/article\.md$/.exec(u.pathname); if (m) { res.writeHead(200, { 'content-type': 'text/markdown' }); return res.end(ARTICLES[m[1]] || 'plain'); }
    m = /^\/api\/bookmarks\/([A-Za-z0-9]+)$/.exec(u.pathname); if (m) { const b = B.find((x) => x.id === m[1]); return b ? send(200, b) : send(404, { message: 'nf' }); }
    return send(404, {});
  });
  return new Promise((r) => srv.listen(0, '127.0.0.1', () => r({ srv, url: `http://127.0.0.1:${srv.address().port}` })));
}
async function setup(extra = {}) {
  const up = await upstream(); ROLES = ['bookmarks:read'];
  const app = createApp({ upstreamEnv: { READECK_BASE_URL: up.url, READECK_TOKEN: TOK, ...extra }, env: {}, dataDir: null, users: testUsers(kit), clients: kit.loadClients({}) });
  const s = await listen(app); const tok = await token(s.base, { user: 'reader', scope: 'read' });
  return { up, s, tok, close: () => { s.srv.close(); up.srv.close(); } };
}
const run = async (x, name, body) => { const r = await call(x.s.base, `readeck.${name}`, x.tok, body); return { status: r.status, text: await r.text() }; };
const data = (r) => JSON.parse(r.text).data;

test('manifest: 10 read-only tools, no write / share tool', () => {
  const t = tools({});
  assert.strictEqual(t.length, 10);
  for (const x of t) { assert.strictEqual(x.required_scope, 'read'); assert.strictEqual(x.input_schema.additionalProperties, false); assert.ok(x.annotations.readOnlyHint); assert.ok(/^readeck\.(get|list|search)[A-Z]/.test(x.name), x.name); }
  assert.ok(!t.some((x) => /(create|update|delete|share|import|export|extract)/i.test(x.name)));
});

test('no token -> 401; with token tools answer', async () => {
  const x = await setup();
  try { assert.strictEqual((await call(x.s.base, 'readeck.listBookmarks', null, {})).status, 401); const ok = await run(x, 'listBookmarks', {}); assert.strictEqual(ok.status, 200); assert.strictEqual(data(ok).total, 6); } finally { x.close(); }
});

test('token / URL secret / note secret / article secret / userinfo leave the sidecar only masked', async () => {
  const x = await setup();
  try {
    for (const [n, b] of [['listBookmarks', {}], ['getBookmark', { id: 'aaaaaaaaaa2' }], ['getBookmark', { id: 'aaaaaaaaaa3' }], ['getBookmark', { id: 'aaaaaaaaaa7' }], ['getBookmarkArticle', { id: 'aaaaaaaaaa3' }], ['searchBookmarks', { query: 'dashboard' }], ['getBookmarkOverview', {}], ['listAnnotations', {}], ['getProfile', {}], ['getServerInfo', {}]]) {
      const r = await run(x, n, b); assert.strictEqual(r.status, 200, n);
      for (const bad of [TOK, UK, NS, 'hunter2', ':pw@', '/api/internal']) assert.ok(!r.text.includes(bad), n + ' leaks ' + bad);
    }
    assert.ok(data(await run(x, 'getBookmark', { id: 'aaaaaaaaaa2' })).bookmark.url.includes('api_key=[redacted]'));
    const nb = data(await run(x, 'getBookmark', { id: 'aaaaaaaaaa3' })).bookmark.note; assert.ok(nb.includes('line one') && nb.includes('line three') && nb.includes('[line redacted'));
    const art = data(await run(x, 'getBookmarkArticle', { id: 'aaaaaaaaaa3' })); assert.ok(art.text.includes('step one') && art.text.includes('last line') && (art.text.match(/\[line redacted/g) || []).length === 2);
  } finally { x.close(); }
});

test('hide-lists: labels and sites vanish, hidden = missing; labels counts, collections and annotations follow', async () => {
  const x = await setup({ READECK_HIDDEN_LABELS: 'private,secret-*', READECK_HIDDEN_SITES: 'bank.*' });
  try {
    assert.deepStrictEqual(data(await run(x, 'listBookmarks', {})).bookmarks.map((b) => b.id).sort(), ['aaaaaaaaaa1', 'aaaaaaaaaa2', 'aaaaaaaaaa3', 'aaaaaaaaaa7']);
    for (const id of ['aaaaaaaaaa4', 'aaaaaaaaaa5', 'zzzzzzzzzz9']) { assert.strictEqual((await run(x, 'getBookmark', { id })).status, 404, id); assert.strictEqual((await run(x, 'getBookmarkArticle', { id })).status, 404, id); }
    assert.strictEqual(data(await run(x, 'listBookmarks', { label: 'private' })).total, 0); assert.strictEqual(data(await run(x, 'listBookmarks', { site: 'bank.example.test' })).total, 0);
    const labs = data(await run(x, 'listLabels', {})).labels; assert.ok(!labs.some((l) => ['private', 'finance'].includes(l.name))); assert.strictEqual(labs.find((l) => l.name === 'python').count, 2, 'counts come from the visible bookmarks (the Readeck count 5 is not trusted)');
    assert.deepStrictEqual(data(await run(x, 'listCollections', {})).collections.map((c) => c.name), ['Py']);
    assert.deepStrictEqual(data(await run(x, 'listAnnotations', {})).annotations.map((a) => a.id).sort(), ['n1', 'n3']);
    assert.strictEqual(data(await run(x, 'listAnnotations', { bookmark_id: 'aaaaaaaaaa5' })).total, 0);
    assert.strictEqual(data(await run(x, 'getBookmarkOverview', {})).bookmarks, 4);
  } finally { x.close(); }
});

test('search oracle closed: a term that only occurs in a masked URL part or a redacted article line finds nothing; article text is searchable', async () => {
  const x = await setup();
  try {
    assert.strictEqual(data(await run(x, 'searchBookmarks', { query: UK })).total, 0); assert.strictEqual(data(await run(x, 'searchBookmarks', { query: NS })).total, 0);
    assert.strictEqual(data(await run(x, 'searchBookmarks', { query: 'dashboard' })).total, 1);
    assert.deepStrictEqual(data(await run(x, 'searchBookmarks', { query: 'zebra' })).bookmarks.map((b) => b.id), ['aaaaaaaaaa1']);
    assert.strictEqual(data(await run(x, 'searchBookmarks', { query: 'api_key' })).total, 1, 'the visible (masked) URL still contains the parameter name');
  } finally { x.close(); }
});

test('a write-capable token is refused before any bookmark is read', async () => {
  const x = await setup();
  try {
    ROLES = ['bookmarks:read', 'bookmarks:write']; seen.length = 0;
    const r = await run(x, 'listBookmarks', {}); assert.strictEqual(r.status, 502); assert.ok(r.text.includes('token_not_read_only') || r.text.includes('not read-only')); assert.ok(!r.text.includes(TOK));
    assert.ok(!seen.some((s) => s.path.startsWith('/api/bookmarks')), 'no bookmark route was called');
  } finally { x.close(); }
});

test('only GET reaches the upstream, only allow-listed paths, with the Bearer header', async () => {
  const x = await setup();
  try {
    seen.length = 0;
    for (const [n, b] of [['listBookmarks', {}], ['getBookmark', { id: 'aaaaaaaaaa1' }], ['getBookmarkArticle', { id: 'aaaaaaaaaa1' }], ['listLabels', {}], ['listCollections', {}], ['listAnnotations', {}], ['searchBookmarks', { query: 'a' }], ['getServerInfo', {}], ['getProfile', {}], ['getBookmarkOverview', {}]]) await run(x, n, b);
    for (const s of seen) { assert.strictEqual(s.method, 'GET'); assert.ok(/^\/api\/(info|profile|bookmarks(\/(annotations|labels|collections|[A-Za-z0-9]+(\/article\.md)?))?)$/.test(s.path), s.path); assert.ok(!/share|export|cookbook|sync|import/.test(s.path)); if (s.path !== '/api/info') assert.strictEqual(s.auth, `Bearer ${TOK}`); }
  } finally { x.close(); }
});

test('validation refused before any upstream call', async () => {
  const x = await setup();
  try {
    seen.length = 0;
    for (const [n, b] of [['getBookmark', {}], ['getBookmark', { id: 'abc' }], ['getBookmark', { id: '../x' }], ['getBookmark', { id: 'aaaaaaaaaa1', evil: 1 }], ['getBookmarkArticle', { id: 'aaaaaaaaaa1', max_chars: 5 }], ['listBookmarks', { label: 'a b' }], ['listBookmarks', { marked: 'y' }], ['listBookmarks', { read_status: 'x' }], ['listBookmarks', { page_size: 101 }],
      ['searchBookmarks', {}], ['searchBookmarks', { query: 'x'.repeat(201) }], ['listLabels', { search: 'x'.repeat(65) }], ['listAnnotations', { bookmark_id: '../x' }], ['getServerInfo', { x: 1 }]]) assert.strictEqual((await run(x, n, b)).status, 422, JSON.stringify([n, b]));
    assert.strictEqual(seen.length, 0, JSON.stringify(seen));
  } finally { x.close(); }
});

test('wrong token / unreachable upstream: generic errors without the token', async () => {
  const y = await setup({ READECK_TOKEN: 'wrong-xyz' });
  try { const r = await run(y, 'listBookmarks', {}); assert.strictEqual(r.status, 502); assert.ok(!r.text.includes('wrong-xyz')); } finally { y.close(); }
  const z = await setup({ READECK_BASE_URL: 'http://127.0.0.1:9' });
  try { assert.strictEqual((await run(z, 'listLabels', {})).status, 502); } finally { z.close(); }
});

test('helpers: safeUrl / safeText / validators', () => {
  assert.strictEqual(safeUrl('https://u:p@x.test/a?token=Z&b=1#f'), 'https://x.test/a?token=[redacted]&b=1#f'); assert.strictEqual(safeUrl('nonsense'), '[unparseable url]');
  assert.strictEqual(safeText('a\npassword x\nb'), 'a\n[line redacted: looks like a credential]\nb'); assert.strictEqual(safeText('see https://x.test/p?session=ZZ&a=1 now'), 'see https://x.test/p?session=[redacted]&a=1 now'); assert.throws(() => v.id('x')); assert.throws(() => v.label('a b'));
});
