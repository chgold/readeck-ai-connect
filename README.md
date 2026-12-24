# Readeck AI Connect (2.0.0)

Servio sidecar that lets an AI agent (goldnat, Claude, ChatGPT ...) **read** a self-hosted [Readeck](https://readeck.org) read-it-later instance (verified live on 0.23.6) through its REST API.
Free core = **10 read-only tools** (`readeck.*`): server info, profile, bookmarks (list, search, one), article text, labels, collections, annotations, collection overview.
Creating, updating, deleting, sharing and importing belong to the Pro package (user confirmation needed there).

## Security
- Inbound: OAuth 2 + PKCE and a scope check (servio-sidecar-kit 1.2.0), per-user rate limit, binds `127.0.0.1` (put a TLS reverse proxy in front).
- Create the Readeck API token with the **read-only scope** (`bookmarks:read`). The sidecar checks `/api/profile` and **refuses** a token that carries any role other than a `...:read` one. A Readeck user sees only its **own** bookmarks through the API (verified live) - use a dedicated normal user, not an admin.
- GET only, on a fixed allow-list of paths. Never requested: every write route, `GET /bookmarks/{id}/share/link` (it **creates** a public link, verified live even with a read-only token), `/cookbook/extract` (server-side fetch of any URL), export, import, sync, resources, tokens, users.
- Operator hide-lists: `READECK_HIDDEN_LABELS` (names or globs) and `READECK_HIDDEN_SITES` (host names or globs). A hidden bookmark answers 404 exactly like a missing id or another user's id; filters naming a hidden label / site return nothing; hidden labels are not listed, label counts are computed from the visible bookmarks; collections that name a hidden label / site and annotations of hidden bookmarks are dropped.
- Redaction: secret-like URL query parameters and `user:password@` are masked; note, annotation and article lines that mention a credential are replaced.
- No search oracle: Readeck searches the whole article, so a hit is kept only when every plain word of the query appears in the text the agent may see (metadata + the redacted article).
- Upstream: redirects refused, answers size-capped, timeouts; no tool takes a URL.

## Run
```
READECK_BASE_URL=https://readeck.example.com READECK_TOKEN=... [READECK_HIDDEN_LABELS='private,secret-*'] [READECK_HIDDEN_SITES='bank.example.com']
SERVIO_PUBLIC_URL=https://your-host/sidecars/readeck-ai-connect SERVIO_USERS_FILE=users.json node src/index.js
```
Listens on `127.0.0.1:3240`. `npm test` runs the unit tests against a fake Readeck.
