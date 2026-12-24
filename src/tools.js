'use strict';
/**
 * Readeck AI Connect - core (free) tools. READ ONLY: every tool has required_scope 'read'. Creating / updating / deleting bookmarks, labels, collections and annotations, sharing and importing belong to the Pro package
 * (separate; user confirmation there). Built against Readeck 0.23.6 - every route was called live (curl-verify file).
 * ISOLATION: a normal Readeck user sees only its own bookmarks; on top of that: read-only token required, GET-only allow-list, hide-lists for labels and sites, URL / note / article redaction, no search oracle, hidden = not found (see services/readeckApi.js).
 */
const { v, bad } = require('./services/readeckApi');

const intIn = (p, k, def, min, max) => (p[k] === undefined || p[k] === null || p[k] === '' ? def : v.int(p[k], k, min, max));
const opt = (p, k) => (p[k] === undefined || p[k] === null || p[k] === '' ? undefined : p[k]);
const S = {
  id: { type: 'string', description: 'bookmark id as the list tools return it (letters and digits)' },
  page: { type: 'integer', description: 'page number, 1-based (default 1)' },
  pageSize: (def) => ({ type: 'integer', description: `items per page (default ${def}, max 100)` }),
  label: { type: 'string', description: 'only bookmarks with this label (name as listLabels returns it)' },
};

function tools(api) {
  const T = [];
  const add = (name, description, properties, required, handler) => T.push({
    name: `readeck.${name}`, description, required_scope: 'read',
    input_schema: { type: 'object', properties, required, additionalProperties: false },
    annotations: { readOnlyHint: true, destructiveHint: false },
    handler: async (params) => {
      const p = params || {};
      for (const k of Object.keys(p)) if (!Object.prototype.hasOwnProperty.call(properties, k) && k !== 'confirmation_id') throw bad(`unknown parameter: ${k}`);
      return handler(p);
    },
  });
  const paging = (p, def = 25) => ({ page: intIn(p, 'page', 1, 1, 100000), size: intIn(p, 'page_size', def, 1, 100) });
  const shape = (rows, pg, key, extra = {}) => { const part = rows.slice((pg.page - 1) * pg.size, pg.page * pg.size); return { page: pg.page, page_size: pg.size, total: rows.length, count: part.length, [key]: part, ...extra }; };
  const trunc = (x) => (x.truncated ? { truncated: true, note: 'only the first 1000 matches (or the first 30 article texts of a search) were examined' } : {});
  const bool = (p, k) => { if (p[k] !== undefined && typeof p[k] !== 'boolean') throw bad(`${k} must be true or false`); return p[k]; };
  const filters = (p) => ({
    label: opt(p, 'label') === undefined ? undefined : v.label(p.label), site: opt(p, 'site') === undefined ? undefined : v.site(p.site), marked: bool(p, 'marked'),
    readStatus: opt(p, 'read_status') === undefined ? undefined : v.oneOf(p.read_status, 'read_status', ['unread', 'reading', 'read']), type: opt(p, 'type') === undefined ? undefined : v.oneOf(p.type, 'type', ['article', 'photo', 'video']),
  });
  const hiddenFilter = (f) => (f.label && api.labelHidden(f.label)) || (f.site && api.siteHidden(f.site));   // a filter naming a hidden label / site = an unknown one: no rows
  const FILT = {
    label: S.label, site: { type: 'string', description: 'only bookmarks of this site (host name, e.g. example.com)' }, marked: { type: 'boolean', description: 'only marked (favorite) bookmarks (true) or only unmarked (false)' },
    read_status: { type: 'string', enum: ['unread', 'reading', 'read'], description: 'reading progress' }, type: { type: 'string', enum: ['article', 'photo', 'video'], description: 'bookmark type' },
  };

  add('getServerInfo', 'Check that Readeck answers: version, whether the API token works and is read-only, and how many bookmarks (all, archived, unread), labels and collections the agent may see. Settings, tokens and other users are not returned.', {}, [], async () => {
    const info = await api.info().catch(() => ({})); const pr = await api.guard();
    const [all, labels, cols] = await Promise.all([api.bookmarks({}), api.labels(), api.collections()]);
    return { reachable: true, version: info.version && info.version.canonical ? String(info.version.canonical).slice(0, 30) : undefined, token_ok: true, token_read_only: pr.read_only, bookmark_count: all.items.length, archived_count: all.items.filter((b) => b.archived).length,
      unread_count: all.items.filter((b) => !b.read_progress && !b.archived).length, label_count: labels.length, collection_count: cols.items.length, hide_lists_active: api.hiddenAny(api.cfg()) };
  });

  add('getProfile', 'The Readeck user behind the token: user name and the roles of the API token (a read-only token has only "...:read" roles). No e-mail, no other users, no settings.', {}, [], async () => {
    const p = await api.guard(); return { profile: { username: p.username, token_roles: p.roles, token_read_only: p.read_only } };
  });

  add('listBookmarks', 'List the bookmarks in pages, newest first: URL (secret-like parts masked), title, description, site, authors, labels, archived / marked flags, read progress, word count, dates. Archived bookmarks are left out unless archived=true. Optional filters label, site, marked, read_status, type. Hidden bookmarks are not listed.',
    { ...FILT, archived: { type: 'boolean', description: 'true = only archived bookmarks, false or omitted = only active ones' }, page: S.page, page_size: S.pageSize(25) }, [], async (p) => {
      const pg = paging(p); const f = filters(p); const archived = bool(p, 'archived') === true;
      if (hiddenFilter(f)) return shape([], pg, 'bookmarks');
      const r = await api.bookmarks({ ...f, archived }); return shape(r.items.filter((b) => b.archived === archived), pg, 'bookmarks', trunc(r));
    });

  add('searchBookmarks', 'Search the bookmarks (archived ones too). The words must appear in what you are allowed to see: title, description, site, authors, labels, notes, the URL with secrets masked, or the article text with credential lines masked - never in a masked or hidden part. Hidden bookmarks are not found.',
    { query: { type: 'string', description: 'search text (1-200 characters)' }, ...FILT, page: S.page, page_size: S.pageSize(25) }, ['query'], async (p) => {
      const pg = paging(p); const q = v.text(p.query, 'query', 200); const f = filters(p);
      if (hiddenFilter(f)) return shape([], pg, 'bookmarks');
      const r = await api.bookmarks({ ...f, search: q }); return shape(r.items, pg, 'bookmarks', trunc(r));
    });

  add('getBookmark', 'One bookmark by id (same fields as listBookmarks). A missing id, another user\'s bookmark and a hidden bookmark all answer "not found".', { id: S.id }, ['id'], async (p) => ({ bookmark: await api.bookmark(p.id) }));

  add('getBookmarkArticle', 'The saved article text of a bookmark as Markdown (lines that look like a credential are masked, secret-like URL parameters masked). Capped at max_chars (default 20000, max 50000); says when it was cut. A missing, other user\'s or hidden bookmark answers "not found".',
    { id: S.id, max_chars: { type: 'integer', description: 'maximum characters to return (1000-50000, default 20000)' } }, ['id'], async (p) => {
      const r = await api.article(p.id, intIn(p, 'max_chars', 20000, 1000, 50000)); return { bookmark: { id: r.bookmark.id, title: r.bookmark.title, url: r.bookmark.url }, format: 'markdown', length: r.length, truncated: r.truncated, text: r.text };
    });

  add('listLabels', 'List the labels with the number of bookmarks that use each, alphabetical. Hidden labels are not listed. Optional search (substring of the name).', { search: { type: 'string', description: 'part of a label name (1-64 characters)' }, page: S.page, page_size: S.pageSize(100) }, [], async (p) => {
    const pg = paging(p, 100); const s = opt(p, 'search') === undefined ? undefined : v.text(p.search, 'search', 64); const rows = await api.labels();
    return shape(rows.filter((l) => !s || l.name.toLowerCase().includes(s.toLowerCase())).sort((a, b) => a.name.localeCompare(b.name)), pg, 'labels');
  });

  add('listCollections', 'List the collections (saved filters of bookmarks): name, pinned flag and the stored filter (labels, site, read status, flags, date range). Collections that name a hidden label or site are not listed.', { page: S.page, page_size: S.pageSize(50) }, [], async (p) => {
    const pg = paging(p, 50); const r = await api.collections(); return shape(r.items, pg, 'collections', trunc(r));
  });

  add('listAnnotations', 'List the highlights and notes the user made in articles, newest first: highlighted text, note (credential lines masked), color, bookmark. Optional bookmark_id. Annotations of hidden bookmarks are not listed.',
    { bookmark_id: S.id, page: S.page, page_size: S.pageSize(25) }, [], async (p) => {
      const pg = paging(p); const id = opt(p, 'bookmark_id') === undefined ? undefined : v.id(p.bookmark_id, 'bookmark_id'); const r = await api.annotations(id);
      return shape(r.items.slice().sort((a, b) => String(b.created).localeCompare(String(a.created))), pg, 'annotations', trunc(r));
    });

  add('getBookmarkOverview', 'A summary of the collection: bookmark, archived, marked and unread counts, the ten most used labels, bookmarks without a label, counts by type, the number of annotations and the most recent additions. Hidden bookmarks and labels are not counted.', {}, [], async () => {
    const all = (await api.bookmarks({})).items; const active = all.filter((b) => !b.archived); const use = {}; const types = {};
    for (const b of all) { for (const t of b.labels) use[t] = (use[t] || 0) + 1; types[b.type || 'unknown'] = (types[b.type || 'unknown'] || 0) + 1; }
    const ann = (await api.annotations()).items.length;
    return { bookmarks: active.length, archived: all.length - active.length, marked: all.filter((b) => b.marked).length, unread: active.filter((b) => !b.read_progress).length, without_label: all.filter((b) => !b.labels.length).length, annotations: ann, by_type: types,
      top_labels: Object.entries(use).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 10).map(([name, count]) => ({ name, count })), latest: all.slice().sort((a, b) => String(b.created).localeCompare(String(a.created))).slice(0, 5).map((b) => ({ id: b.id, title: b.title, created: b.created })) };
  });

  return T;
}

module.exports = { tools };
