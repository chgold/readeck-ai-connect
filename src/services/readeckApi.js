'use strict';
/**
 * Readeck upstream client (Readeck REST API, verified live on 0.23.6). READ ONLY: GET requests to a fixed allow-list of paths, nothing else is ever sent.
 *
 * ENV (operator only, never taken from a tool call):
 *   READECK_BASE_URL        e.g. https://readeck.example.com
 *   READECK_TOKEN           an API token of a NORMAL Readeck user, created with the READ-ONLY scope (bookmarks:read). A Readeck user sees only its OWN bookmarks through the API (verified live: another user's
 *                           bookmark id answers 404). The sidecar asks /api/profile once a minute and REFUSES a token that carries any role other than a "...:read" one (a write-capable token is never used when a
 *                           read-only one can be made). Memory only, never returned or logged.
 *   READECK_HIDDEN_LABELS   optional, comma separated label names or globs (private, secret-*): bookmarks with such a label do not exist for the agent, the labels are not listed
 *   READECK_HIDDEN_SITES    optional, comma separated host names or globs (bank.example.com, *.corp.test): bookmarks of these sites do not exist for the agent
 *
 * ISOLATION (verified live, Deep Research round):
 *   1. Operator hide-lists above (a hidden bookmark is dropped from every list and answers "not found" - the same as a missing id or another user's id). Collections and annotations that belong to hidden bookmarks / name a hidden label are dropped too.
 *   2. Redaction: secret-like URL query parameters and credentials in the URL are masked, note / annotation / article lines that look like a credential are replaced (the article text is read as Markdown).
 *   3. No search oracle: Readeck matches the search text against the whole article, so a hit is kept only when every plain word also appears in the text the agent may see (metadata + redacted article).
 *   4. Never requested: every write route, GET /bookmarks/{id}/share/link (a GET that CREATES a public link, verified live), /cookbook/extract (server-side fetch of any URL), export, import, sync, resources, tokens, users.
 * Redirects are never followed; answers are size-capped; timeouts everywhere.
 */
const fetch = require('node-fetch');

const TIMEOUT_MS = 15000;
const MAX_BYTES = 8 * 1024 * 1024;
const MAX_PAGES = 10;
const fail = (message, code, statusCode) => Object.assign(new Error(message), { code, statusCode });
const bad = (m) => fail(m, 'validation_error', 422);
const notFound = () => fail('Not found', 'not_found', 404);

const SECRET_PARAM_RE = /(pass(?:word|wd)?|secret|token|api[_-]?key|apikey|private[_-]?key|credential|signature|sig|auth|session|jwt|otp|code|key)$/i;
const SECRET_LINE_RE = /(pass(?:word|wd)?|secret|token|api[_ -]?key|private[_ -]?key|credential|recovery[_ -]?code|seed phrase)/i;
const SECRET_QS_IN_TEXT_RE = /([?&](?:[A-Za-z0-9_.-]*(?:pass(?:word|wd)?|secret|token|api[_-]?key|apikey|credential|signature|auth|session|jwt|otp)[A-Za-z0-9_.-]*)=)[^&\s)"'<>\]]+/gi;
const arr = (x) => (Array.isArray(x) ? x : x === undefined || x === null ? [] : [x]);
const cap = (s, n) => (typeof s === 'string' && s.length > n ? s.slice(0, n) + '…' : s);
const globRe = (g) => new RegExp('^' + g.split('*').map((p) => p.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$', 'i');
const list = (s) => String(s || '').split(',').map((x) => x.trim()).filter(Boolean);

const v = {
  id(val, k = 'id') { if (typeof val !== 'string' || !/^[A-Za-z0-9]{10,40}$/.test(val)) throw bad(`${k} must be a Readeck id (letters and digits) as the list tools return it`); return val; },
  text(val, k, max = 200, min = 1) {
    if (typeof val !== 'string' || val.length < min || val.length > max) throw bad(`${k} must be a string of ${min} to ${max} characters`);
    if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(val)) throw bad(`${k} contains control characters`); // eslint-disable-line no-control-regex
    return val;
  },
  int(val, k, min, max) { const n = typeof val === 'string' && /^-?\d{1,9}$/.test(val) ? Number(val) : val; if (!Number.isInteger(n) || n < min || n > max) throw bad(`${k} must be an integer ${min}..${max}`); return n; },
  label(val, k = 'label') { if (typeof val !== 'string' || !/^[^\s,"'<>\\]{1,64}$/.test(val)) throw bad(`${k} must be a label name (no spaces, 1-64 characters)`); return val; },
  site(val, k = 'site') { if (typeof val !== 'string' || !/^[A-Za-z0-9._*-]{1,100}$/.test(val)) throw bad(`${k} must be a host name`); return val; },
  oneOf(val, k, set) { if (!set.includes(val)) throw bad(`${k} must be one of: ${set.join(', ')}`); return val; },
};

/** a URL as the agent may see it: no user:password@, secret-like query parameter values and secret-like fragment parameters masked. Not parseable = '[unparseable url]'. */
function safeUrl(u) {
  try {
    const p = new URL(u); p.username = ''; p.password = '';
    for (const k of [...p.searchParams.keys()]) if (SECRET_PARAM_RE.test(k)) p.searchParams.set(k, '[redacted]');
    if (p.hash && /(token|key|secret|password|auth|code)=/i.test(p.hash)) p.hash = '#[redacted]';
    return decodeURIComponent(p.toString()).slice(0, 2048);
  } catch (_e) { return '[unparseable url]'; }
}
/** free text (note, annotation, article): a line that mentions a credential keyword is replaced as a whole, secret-like query values inside URLs are masked. */
function safeText(t) {
  return String(t || '').split('\n').map((l) => (SECRET_LINE_RE.test(l) ? '[line redacted: looks like a credential]' : l.replace(SECRET_QS_IN_TEXT_RE, '$1[redacted]'))).join('\n');
}

function createClient(env = process.env) {
  const cfg = () => ({ base: String(env.READECK_BASE_URL || '').replace(/\/+$/, ''), token: env.READECK_TOKEN || '', hiddenLabels: list(env.READECK_HIDDEN_LABELS).map(globRe), hiddenSites: list(env.READECK_HIDDEN_SITES).map(globRe) });
  const hiddenAny = (c) => c.hiddenLabels.length > 0 || c.hiddenSites.length > 0;
  const labelHidden = (c, t) => c.hiddenLabels.some((re) => re.test(String(t)));
  const host = (u) => { try { return new URL(u).hostname; } catch (_e) { return ''; } };
  const siteHidden = (c, b) => c.hiddenSites.some((re) => [b.site, b.site_name, host(b.url)].filter(Boolean).some((s) => re.test(String(s))));
  const bmHidden = (c, b) => arr(b.labels).some((t) => labelHidden(c, t)) || siteHidden(c, b);

  // /api/bookmarks/{id}/article.md is the readable text; every other id route is metadata. NOTHING with share / export / cookbook / sync / x / import.
  const ALLOWED = [/^\/api\/info$/, /^\/api\/profile$/, /^\/api\/bookmarks$/, /^\/api\/bookmarks\/[A-Za-z0-9]{10,40}$/, /^\/api\/bookmarks\/[A-Za-z0-9]{10,40}\/article\.md$/, /^\/api\/bookmarks\/annotations$/, /^\/api\/bookmarks\/labels$/, /^\/api\/bookmarks\/collections$/];
  async function get(p, query, { anonymous = false, text = false } = {}) {
    if (!ALLOWED.some((re) => re.test(p))) throw fail('internal: path not allowed', 'internal_error', 500);
    const c = cfg();
    if (!c.base) throw fail('READECK_BASE_URL is not configured', 'config_error', 500);
    if (!anonymous && !c.token) throw fail('READECK_TOKEN is not configured', 'config_error', 500);
    const q = new URLSearchParams();
    for (const [k, val] of Object.entries(query || {})) if (val !== undefined && val !== null && val !== '') q.set(k, String(val));
    const baseUrl = new URL(c.base); const parsed = new URL(c.base + p + (q.toString() ? `?${q}` : ''));
    if (parsed.pathname !== baseUrl.pathname.replace(/\/+$/, '') + p || parsed.origin !== baseUrl.origin) throw bad('refused: the request path would leave the intended API endpoint');
    const headers = { Accept: text ? 'text/markdown, text/plain' : 'application/json' }; if (!anonymous) headers.Authorization = `Bearer ${c.token}`;
    const ctl = new AbortController(); const timer = setTimeout(() => ctl.abort(), TIMEOUT_MS);
    let res;
    try { res = await fetch(parsed.toString(), { method: 'GET', redirect: 'manual', signal: ctl.signal, headers }); } catch (e) { clearTimeout(timer); throw fail(e.name === 'AbortError' ? 'Readeck did not answer in time' : 'Readeck is not reachable', 'readeck_unreachable', 502); }
    try {
      if ([301, 302, 303, 307, 308].includes(res.status)) throw fail(`Readeck answered a redirect (${res.status})`, 'readeck_error', 502);
      const chunks = []; let n = 0; let over = false;
      await new Promise((resolve, reject) => {
        res.body.on('data', (d) => { if (over) return; if (n + d.length > MAX_BYTES) { over = true; res.body.destroy(); reject(fail(`Readeck answer is larger than ${MAX_BYTES} bytes`, 'too_large', 413)); return; } n += d.length; chunks.push(d); });
        res.body.on('end', resolve); res.body.on('close', resolve); res.body.on('error', (e) => (over ? resolve() : reject(e)));
      });
      const body = Buffer.concat(chunks).toString('utf8'); let json = null;
      if (!text) { try { json = body ? JSON.parse(body) : null; } catch (_e) { json = null; } }
      return { status: res.status, json, text: text ? body : undefined, total: res.headers.get('total-count') };
    } catch (e) { if (e.code) throw e; throw fail('Readeck answer could not be read', 'readeck_error', 502); } finally { clearTimeout(timer); }
  }
  const upstream = (r) => {
    if (r.status === 200) return r.text !== undefined ? r.text : r.json;
    if (r.status === 400 || r.status === 422) throw bad('Readeck refused the parameters');
    if (r.status === 401 || r.status === 403) throw fail('Readeck refused the API token', 'upstream_auth_error', 502);
    if (r.status === 404) throw notFound();
    throw fail(`Readeck answered HTTP ${r.status}`, 'readeck_error', 502);
  };
  /** the token must be read-only: every role must end in ":read". Cached 60 s (also the failure, so a refused token does not hammer Readeck). */
  let tokenCheck = { at: 0, ok: null, info: null, key: '' };
  async function profile() {
    const c = cfg(); const now = Date.now();
    if (tokenCheck.key === c.token + c.base && now - tokenCheck.at < 60000 && tokenCheck.info) return tokenCheck.info;
    const j = upstream(await get('/api/profile')) || {}; const prov = j.provider || {}; const roles = arr(prov.roles);
    const readOnly = roles.length > 0 && roles.every((r) => /:read$/.test(String(r)));
    tokenCheck = { at: now, key: c.token + c.base, info: { username: j.user && j.user.username ? String(j.user.username).slice(0, 80) : undefined, roles: roles.map(String).slice(0, 10), read_only: readOnly } };
    return tokenCheck.info;
  }
  async function guard() { const p = await profile(); if (!p.read_only) throw fail('The configured Readeck API token is not read-only (roles: ' + p.roles.join(', ') + '). Create a token with the read-only scope (bookmarks:read) and configure that one.', 'token_not_read_only', 403); return p; }
  async function fetchAll(p, query = {}) {
    await guard(); const items = []; let truncated = false;
    for (let page = 0; page < MAX_PAGES; page++) {
      const r = await get(p, { ...query, limit: 100, offset: page * 100 }); const j = upstream(r);
      const rows = arr(j); items.push(...rows); const total = Number(r.total); if (!rows.length || rows.length < 100 || (Number.isFinite(total) && items.length >= total)) break; if (page === MAX_PAGES - 1) truncated = true;
    }
    return { items, truncated };
  }
  const bookmarkOut = (c, b) => ({
    id: b.id, url: safeUrl(b.url), title: cap(b.title || '', 300), description: cap(b.description || '', 1000), site: cap(b.site_name || b.site || '', 120), authors: arr(b.authors).slice(0, 5).map((a) => cap(String(a), 100)), lang: b.lang || undefined,
    type: b.type || b.document_type || undefined, labels: arr(b.labels).filter((t) => !labelHidden(c, t)), archived: !!b.is_archived, marked: !!b.is_marked, read_progress: b.read_progress, word_count: b.word_count, reading_time: b.reading_time,
    note: cap(safeText(b.note), 2000) || undefined, created: b.created, updated: b.updated, has_article: !!b.has_article,
  });
  const visibleText = (o) => [o.url, o.title, o.description, o.site, o.authors.join(' '), o.labels.join(' '), o.note || ''].join(' \n ').toLowerCase();
  const plainTerms = (q) => String(q || '').split(/\s+/).filter(Boolean).map((t) => t.replace(/^"|"$/g, '').toLowerCase()).filter(Boolean);

  async function articleText(id) { await guard(); return safeText(upstream(await get(`/api/bookmarks/${v.id(id)}/article.md`, null, { text: true }))); }
  const api = {
    cfg, hiddenAny, bookmarkOut, visibleText, plainTerms, safeUrl, safeText, labelHidden: (t) => labelHidden(cfg(), t), siteHidden: (s) => cfg().hiddenSites.some((re) => re.test(String(s))), profile, guard, articleText,
    info: async () => upstream(await get('/api/info', null, { anonymous: true })) || {},
    /** visible bookmarks (hide-lists applied, search checked against the visible text incl. the redacted article). */
    bookmarks: async ({ search, label, site, archived, marked, readStatus, type } = {}) => {
      const c = cfg(); const query = { search, labels: label ? `"${label}"` : undefined, site, is_archived: archived, is_marked: marked, type, read_status: readStatus, sort: '-created' };
      const { items, truncated } = await fetchAll('/api/bookmarks', query); const terms = plainTerms(search);
      let out = items.filter((b) => !bmHidden(c, b)).map((b) => bookmarkOut(c, b)); let partial = false;
      if (terms.length) {
        const kept = []; let fetches = 0;
        for (const o of out) {
          let t = visibleText(o); if (terms.every((x) => t.includes(x))) { kept.push(o); continue; }
          if (fetches >= 30) { partial = true; continue; }
          fetches += 1; try { t += ' \n ' + (await articleText(o.id)).toLowerCase(); } catch (_e) { continue; } if (terms.every((x) => t.includes(x))) kept.push(o);
        }
        out = kept;
      }
      return { items: out, truncated: truncated || partial };
    },
    bookmark: async (id) => { v.id(id); const c = cfg(); await guard(); const b = upstream(await get(`/api/bookmarks/${v.id(id)}`)); if (!b || bmHidden(c, b)) throw notFound(); return bookmarkOut(c, b); },
    /** article text of a visible bookmark; hidden / unknown = not found. */
    article: async (id, max) => { v.id(id); const c = cfg(); await guard(); const b = upstream(await get(`/api/bookmarks/${v.id(id)}`)); if (!b || bmHidden(c, b)) throw notFound(); const t = await articleText(id); return { bookmark: bookmarkOut(c, b), text: t.length > max ? t.slice(0, max) : t, truncated: t.length > max, length: t.length }; },
    /** labels with counts COMPUTED from the visible bookmarks: Readeck's own counts include hidden bookmarks, and a label that only hidden bookmarks carry must not show up. */
    labels: async () => { const use = {}; for (const b of (await api.bookmarks({})).items) for (const t of b.labels) use[t] = (use[t] || 0) + 1; return Object.entries(use).map(([name, count]) => ({ name, count })); },
    collections: async () => {
      const c = cfg(); const { items, truncated } = await fetchAll('/api/bookmarks/collections');
      const words = (t) => String(t || '').replace(/["]/g, ' ').split(/[\s,]+/).filter(Boolean);
      const collHidden = (x) => words(x.labels).some((t) => labelHidden(c, t)) || words(x.search).some((t) => labelHidden(c, t.replace(/^labels?:/i, ''))) || (x.site && c.hiddenSites.some((re) => re.test(String(x.site))));
      const out = items.filter((x) => !x.is_deleted && !collHidden(x))
        .map((x) => ({ id: x.id, name: cap(x.name, 200), pinned: !!x.is_pinned, filters: Object.fromEntries(['search', 'title', 'author', 'site', 'lang', 'labels', 'type', 'read_status', 'is_marked', 'is_archived', 'has_labels', 'has_notes', 'range_start', 'range_end'].filter((k) => x[k] !== undefined && x[k] !== null && x[k] !== '' && !(Array.isArray(x[k]) && !x[k].length)).map((k) => [k, x[k]])) }));
      return { items: out, truncated };
    },
    /** annotations of visible bookmarks only; optional bookmark id. */
    annotations: async (bookmarkId) => {
      const c = cfg(); const vis = new Set((await api.bookmarks({})).items.map((b) => b.id));
      const { items, truncated } = await fetchAll('/api/bookmarks/annotations');
      const out = items.filter((a) => vis.has(a.bookmark_id) && (!bookmarkId || a.bookmark_id === bookmarkId)).map((a) => ({ id: a.id, bookmark_id: a.bookmark_id, bookmark_title: cap(a.bookmark_title || '', 200), text: cap(safeText(a.text), 1000), note: cap(safeText(a.note), 1000) || undefined, color: a.color, created: a.created }));
      return { items: out, truncated };
    },
  };
  return api;
}

module.exports = { createClient, v, fail, bad, arr, cap, safeUrl, safeText };
