# PLAN.md — gresy specification

> From raw docs to refined answers — Gresy fires your documents into solid knowledge, entirely local, your MCP.

gresy is a **Postgres-backed knowledge source (ks) server with a web API and an MCP endpoint**, built with Fastify. It is the API-first evolution of [`gresmcp`](https://gitea.com/fairking/gresmcp): the same ingestion pipeline, hybrid search and MCP tooling, but served over HTTP from a local or remote server instead of a CLI + stdio binary. Code is copied from `gresmcp` during implementation.

Requirements: **PostgreSQL + pgvector** for storage and hybrid search; an **embedding provider** — your own [Ollama](https://ollama.com) (local or remote) or any OpenAI-compatible API such as [nano-gpt.com](https://nano-gpt.com).

---

## 1. Goals

- Expose **all gresmcp features** through a web API: knowledge source management, feeding (files, folders, URLs, manual text), hybrid search, entry browsing, tags, sources, pruning, environment check.
- Expose a **read-only MCP server** on the same HTTP server (streamable HTTP at `/mcp`), so AI tools can search the knowledge base locally or remotely.
- Keep the storage model of gresmcp: PostgreSQL + pgvector, one entry table per knowledge source, immutable embeddings per ks. Documents stay in your Postgres; embeddings go only to the provider you configure — your own [Ollama](https://ollama.com) (local or remote) or an OpenAI-compatible provider such as [nano-gpt.com](https://nano-gpt.com).
- **No CLI** — management lives entirely in the REST API; no UI either in v1: the API **is** the product. OpenAPI/Swagger documents it.

### Non-goals (v1)

- No web UI, **no CLI** — the API is the only management surface.
- No multi-node job queue (feed progress is in-memory; single-instance deployment).
- No managed control plane: no telemetry, no cloud storage — only the embedding provider you point it at sees text (chosen per ks).

---

## 2. Differences from gresmcp (the contract for this port)

| # | gresmcp | gresy |
| --- | --- | --- |
| 1 | CLI + stdio MCP binary | Web API served on a local or remote server (Fastify) |
| 2 | MCP server scoped by CLI args + a management CLI | API exposes **both** the MCP endpoint (`/mcp`) **and** knowledge source & user management (REST) — no CLI |
| 3 | ks identified by `name` (free text) | ks identified by **`alias`** — slug-style, lowercase, `-` in between, ≤ 20 chars, unique |
| 4 | Fixed table names (`ks`, `entry_<uuid>`) | All tables prefixed with **`{PREFIX}`** (1–6 chars) from the config file |
| 5 | Main table `ks` | Main table **`{PREFIX}_ks`**, with unique `alias` column |
| 6 | Entry tables `entry_<uuid>` | Entry tables **`{PREFIX}_ks_{alias}`** |
| 7 | No user concept | **`{PREFIX}_users`** + **`{PREFIX}_user_permissions`** — RBAC (Admin / Editor / Reader / Mcp), seeded `admin`, one API key per user |
| 8 | Plain TypeScript CLI | **Fastify** backend (small, no framework overhead); no UI (frontend) yet || 9 | No API docs | **OpenAPI/Swagger** integration (`@fastify/swagger` + `@fastify/swagger-ui`) |
| 10 | No users/permissions | RBAC users (`{PREFIX}_users` + `{PREFIX}_user_permissions`), seeded admin, JWT + one API key per user, audit columns on ks tables |
| 11 | Management CLI (`gresmcp ...`) | **No CLI** — REST-only management; API surface limited to **GET (read) and POST (write)** methods |

---

## 3. Stack & requirements

- Node.js >= 20, TypeScript, **Fastify** (`fastify` + `@fastify/swagger` + `@fastify/swagger-ui`, `@fastify/multipart` for uploads, `@fastify/jwt` for auth, `bcrypt` for password hashes)
- **Logging**: pino (Fastify's built-in logger — no extra framework), `pino-roll` for size-based file rotation, `pino-pretty` for dev output; optional system-log mirroring (Windows eventlog / syslog)
- **PostgreSQL** with the [`pgvector`](https://github.com/pgvector/pgvector) extension (>= 0.5.0 for HNSW)
- **An embedding provider** — either:
  - [Ollama](https://ollama.com), local or remote (`http://host:11434`), with a model pulled (e.g. `nomic-embed-text`, `bge-m3`), or
  - any OpenAI-compatible embeddings API (e.g. [nano-gpt.com](https://nano-gpt.com)) configured with a base URL + API key; the provider is stored **per ks** together with the model, so different ks can use different providers
- Libraries copied from gresmcp keep working as-is: `pg`, `pgvector`, `fastmcp` (or `@modelcontextprotocol/sdk` for the mounted endpoint), `@mozilla/readability`, `turndown`, `@opendocsg/pdf2md`, `unpdf`, `mammoth`, `word-extractor`, `office-crypto`, `epub2`, `crawlee`, `zod` — zod also validates REST DTOs via `fastify-type-provider-zod`, so schemas stay in one shape

---

## 4. Configuration

### Config file location (platform best-practice)

At startup gresy resolves one **config file** (`config.json`) and validates everything **before the HTTP server starts** (see §4.1). The file is looked up in this order — first found wins:

1. `GRESY_CONFIG` environment variable (explicit path)
2. `./config.json` in the working directory (convenience for local dev / containers with mounted config)
3. Platform default location (best practice, user-scoped so instances can run side by side):
   - **Windows**: `%APPDATA%\gresy\config.json` (typically `C:\Users\<user>\AppData\Roaming\gresy\config.json`)
   - **Linux/macOS**: `${XDG_CONFIG_HOME:-$HOME/.config}/gresy/config.json`
Missing file → all defaults apply (see the table); a file found is parsed and every field is optional. `GRESY_*` environment variables override file values field by field (12-factor deployments, secrets stay out of the file).

### Logging & log file (platform best-practice)

Errors — server faults, handler exceptions, failed startup checks, feed job failures, MCP tool errors — are captured by a **tiny logging framework** and written to a **log file**, in addition to stdout/stderr. Fastify ships **pino** natively (`fastify` instances carry a built-in pino logger), so the project adds **no new dependency**: pino (few small packages, JSON-lines, the fastest mainstream Node logger) is used for structured request logging, plus `pino-roll` for append-with-size-based rotation (truncate/keep N old files) and `pino-pretty` as a dev-only transport. The Fastify logger is reused for startup checks and feed/MCP error paths (child loggers per module) rather than introducing a second logger.

**Log file location** (resolved at boot, before any check runs so even early failures land in the file):

1. `GRESY_LOG_FILE` environment variable (explicit path)
2. Platform default (best practice, user-scoped, consistent with the config dir):
   - **Windows**: `%LOCALAPPDATA%\gresy\logs\gresy.log` (per-user machine-local state; e.g. `C:\Users\<user>\AppData\Local\gresy\logs\gresy.log`) — data, not roaming, since logs belong to the machine
   - **Linux/macOS**: `${XDG_STATE_HOME:-$HOME/.local/state}/gresy/gresy.log` (XDG state dir — logs are non-essential, machine-local data)
3. Fallback when neither is writable (e.g. read-only home): log to stderr only, with a one-line warning at boot.

**System log integration (optional, best effort):** additionally mirror `error`-level entries to the **system log** when available — `eventlog` on Windows (requires a registered event source, so it is attempted only when available) and **syslog** (`/dev/log` or `127.0.0.1:514`) on Linux/macOS. Failures to write the system log never crash the server and are ignored. This gives server operators their native tooling (`Event Viewer`, `journalctl`) alongside the file.

Rotation by size (default 10 MB, `logMaxSize`), keep N rotated files (default 5, `logMaxFiles`); structured JSON lines with timestamps, level, request id (`req.id`), route, user id and error stack. Every request gets a request id, so a client-reported failure can be matched to the exact log lines. The log file must never contain plaintext passwords, API keys, or embedding API keys (hashes/tail fragments only).

### Fields

| Config key | Env override | Default | Description |
| --- | --- | --- | --- |
| `databaseUrl` | `GRESY_DATABASE_URL` | `postgresql://gres:gres@localhost/gres` | Postgres connection string |
| `tablePrefix` | `GRESY_TABLE_PREFIX` | `gres` | Table prefix `{PREFIX}`: **1–6 characters**, `^[a-z][a-z0-9_]{0,5}$` |
| `embeddingProvider` | `GRESY_EMBEDDING_PROVIDER` | `ollama` | `ollama` or `openai` (any OpenAI-compatible embeddings API, incl. nano-gpt.com) |
| `embeddingUrl` | `GRESY_EMBEDDING_URL` | `http://localhost:11434` | Provider base URL (Ollama default; e.g. `https://api.nano-gpt.com/v1` for OpenAI-compatible) |
| `embeddingApiKey` | `GRESY_EMBEDDING_API_KEY` | – | API key for OpenAI-compatible providers (ignored for Ollama) |
| `embeddingModel` | `GRESY_EMBEDDING_MODEL` | `nomic-embed-text` | Default embedding model (probed/validated at ks create; per-ks override stored in DB) |
| `port` | `GRESY_PORT` | `8080` | HTTP port |
| `host` | `GRESY_HOST` | `::` | Bind address (dual-stack; falls back to `0.0.0.0` without IPv6, with a warning) |
| `searchMode` | `GRESY_SEARCH_MODE` | `auto` | Default search mode: `auto`, `hybrid`, `vector`, `keyword` |
| `strictStartup` | `GRESY_STRICT_STARTUP` | `false` | Fatal embedding-provider failure at boot (§4.1 step 5) |
| `jwtSecret` | `GRESY_JWT_SECRET` | random per boot (warning logged) | HMAC secret for JWTs; set it in production so sessions survive restarts |
| `defaultAdminPassword` | `GRESY_DEFAULT_ADMIN_PASSWORD` | `Qwerty12345` | Password of the seeded `admin` user — works **only** while the admin's `password_hash` is still empty (see §6) |
| `logFile` | `GRESY_LOG_FILE` | platform default (see above) | Error log file path; empty/`stderr` = stderr only |
| `logLevel` | `GRESY_LOG_LEVEL` | `info` | Minimum level in the log file (`error` recommended in production) |
| `logMaxSize` | `GRESY_LOG_MAX_SIZE` | `10485760` | Log rotation threshold in bytes (10 MB) |
| `logMaxFiles` | `GRESY_LOG_MAX_FILES` | `5` | Rotated log files kept |

```json
{
  "databaseUrl": "postgresql://gres:gres@localhost/gres",
  "tablePrefix": "gres",
  "embeddingProvider": "ollama",
  "embeddingUrl": "http://localhost:11434",
  "embeddingApiKey": "",
  "embeddingModel": "nomic-embed-text",
  "port": 8080,
  "host": "::",
  "searchMode": "auto",
  "strictStartup": false,
  "logFile": "",
  "logLevel": "info",
  "logMaxSize": 10485760,
  "logMaxFiles": 5,
  "jwtSecret": "change-me",
  "defaultAdminPassword": "Qwerty12345"
}
```

### 4.1 Startup sequence (init + ENV checks before listen)

The instance validates its environment **at boot, before accepting HTTP traffic** — the gresmcp `check` command moves from an on-demand CLI action into the startup path. Order (fail-fast, each step logged with ✔/✘):

1. **Config & logging** — resolve config file (§4), validate every field (prefix regex, URL shapes, provider name, port range), resolve the log file target and open it — from here on every failure (including the remaining steps) is also written to the log. Invalid config → exit 1 with the offending field named.
2. **Node** — verify Node >= 20.
3. **Postgres** — connect at `databaseUrl` (timeout 5 s) → exit 1 when unreachable.
4. **pgvector** — verify the `vector` extension exists and version >= 0.5.0 (warn below 0.5.0, required for HNSW).
5. **Embedding provider** — reach the provider URL (Ollama `/api/tags` or OpenAI-compatible `/models`) and validate the default `embeddingModel` is available (timeout 10 s). Failure is **non-fatal by default** (warning only) so a temporarily-down provider doesn't block boot — but `GRESY_STRICT_STARTUP=1` (config `strictStartup`) makes it fatal.
6. **Schema init** — run the zero-config schema init (§5): `CREATE EXTENSION IF NOT EXISTS vector`, `{PREFIX}_ks`, `{PREFIX}_users`, `{PREFIX}_user_permissions`, seed the `admin` user + Admin permission row, repair any missing `{PREFIX}_ks_{alias}` entry tables.
7. **Listen** — bind `host:port`, start serving `/health`, `/docs`, `/v1/*`, `/mcp`.

`POST /v1/system/init` re-runs step 6 on demand (repair after manual table drops). `GET /v1/system/check` exposes the full gresmcp `check` suite as JSON at runtime, including probing every existing ks's stored provider/model.

---

## 5. Database layout

`{PREFIX}` is interpolated from the config at startup and **validated once** (`^[a-z][a-z0-9_]{0,5}$`); every generated table name is re-validated before use (never string-interpolated from unvalidated input).

> Framework note: Fastify + zod schemas — one zod shape per endpoint reused for validation, OpenAPI generation and (where applicable) MCP tool schemas.

### `{PREFIX}_ks` — one row per knowledge source

Primary keys and user references use **UUIDv7** (time-ordered, index-friendly), generated **by the app (host), not the database server** — Node `crypto.randomUUID` is v4, so use a tiny `uuidv7()` helper (e.g. the well-known 30-line implementation) and pass every id explicitly in the INSERT. The DDL below therefore declares no UUID default (chunk `id bigserial` in entry tables is the DB's own):

```sql
CREATE TABLE IF NOT EXISTS {PREFIX}_ks (
  id uuid PRIMARY KEY,                     -- UUIDv7 generated by the app (host), not the DB — see §5 note
  alias text NOT NULL UNIQUE,              -- slug: ^[a-z0-9]+(-[a-z0-9]+)*$, 1-20 chars
  description text NOT NULL DEFAULT '',
  embedding_provider text NOT NULL DEFAULT 'ollama',  -- 'ollama' | 'openai' (immutable after create)
  embedding_model text NOT NULL,           -- immutable after create
  embedding_dim integer NOT NULL,          -- immutable after create
  embedding_url text NOT NULL DEFAULT '{default embedding url}',  -- provider base URL, per-ks overridable
  embedding_api_key text,                  -- for OpenAI-compatible providers; NULL = use config key
  created_by uuid REFERENCES {PREFIX}_users(id),
  updated_by uuid REFERENCES {PREFIX}_users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
)
```

### `{PREFIX}_ks_{alias}` — one entry table per knowledge source

Same shape as gresmcp's `entry_<uuid>`; per-ks tables allow different vector dimensions across models. Audit columns: `created_by`/`updated_by` (uuid of the feeding user) join `created_at`/`updated_at`:

```sql
CREATE TABLE IF NOT EXISTS {PREFIX}_ks_{alias} (
  id bigserial PRIMARY KEY,
  source text NOT NULL,
  title text NOT NULL DEFAULT '',
  chunk_index integer NOT NULL DEFAULT 0,
  content text NOT NULL,
  content_hash text NOT NULL,
  metadata jsonb NOT NULL DEFAULT '{}',
  tsv tsvector GENERATED ALWAYS AS (to_tsvector('english', content)) STORED,
  embedding vector({embedding_dim}) NOT NULL,
  created_by uuid REFERENCES {PREFIX}_users(id),
  updated_by uuid REFERENCES {PREFIX}_users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ... USING gin (tsv);
CREATE INDEX ... USING hnsw (embedding vector_cosine_ops);
CREATE INDEX ... ON ... (source);
```

### `{PREFIX}_users`

```sql
CREATE TABLE IF NOT EXISTS {PREFIX}_users (
  id uuid PRIMARY KEY,                     -- UUIDv7 generated by the app (host), not the DB — see §5 note
  username text NOT NULL UNIQUE,           -- login name (seeded admin: 'admin')
  password_hash text,                      -- NULL for the seeded admin until first change (see §6)
  full_name text NOT NULL DEFAULT '',
  is_active boolean NOT NULL DEFAULT true, -- soft delete: false = hidden & refused at login
  api_key_hash text,                       -- NULL until first regeneration; one key per user
  created_by uuid REFERENCES {PREFIX}_users(id),
  updated_by uuid REFERENCES {PREFIX}_users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
)
```

### `{PREFIX}_user_permissions` — RBAC assignments

Roles: `Admin` (everything: manage ks and users), `Editor` (modify ks — feed, prune, edit — but not delete or rename), `Reader` (read ks endpoints), `Mcp` (MCP endpoint only, no REST access to ks).

`ks_id` NULL means "every ks" (including ks created later); a concrete `ks_id` scopes the assignment to that ks. A user can hold several rows mixing scopes, as in the examples below. FKs: `user_id → {PREFIX}_users(id) ON DELETE CASCADE`, `ks_id → {PREFIX}_ks(id) ON DELETE CASCADE` (deleting a ks removes its scoped permissions; NULL-scoped rows stay).

```sql
CREATE TABLE IF NOT EXISTS {PREFIX}_user_permissions (
  id bigserial PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES {PREFIX}_users(id) ON DELETE CASCADE,
  role text NOT NULL CHECK (role IN ('Admin', 'Editor', 'Reader', 'Mcp')),
  ks_id uuid REFERENCES {PREFIX}_ks(id) ON DELETE CASCADE,
  UNIQUE (user_id, role, ks_id)            -- NULL ks_id: Postgres treats NULLs as distinct, so enforce in code too
)
```

Example rows:

| id | user_id | role | ks_id | meaning |
| --- | --- | --- | --- | --- |
| 1 | 1 | `Admin` | NULL | access to everything |
| 2 | 2 | `Editor` | 1 | edit access to ks 1 |
| 3 | 2 | `Reader` | 2 | same user: view access only to ks 2 |
| 4 | 3 | `Editor` | NULL | can edit every ks |

**Effective access** per user = union of their permission rows. `Mcp`-only users (no REST roles) authenticate but can only call `/mcp`. All other roles reach the MCP endpoint by default with the ks scope derived from their permissions.

### Transactions

**Every POST (mutating) request runs inside one database transaction.** Fastify wraps each mutating route in `BEGIN`/`COMMIT` (dedicated `preHandler`/hooks or a `withTransaction` helper in the db module — one pattern, applied everywhere): any error rolls back, so a failed request never leaves partial writes (e.g. ks row + entry table, user + permission rows, prune deletes).

**Every GET request uses a read-only transaction** (`BEGIN READ ONLY` — or connections/sessions marked read-only): Postgres rejects writes from within it, so a bug can never mutate data through a read path. GETs stay non-transactional one-statement reads where a single statement suffices; anything multi-statement runs under the read-only transaction. Requests that stream long-running external work (feed embeddings) are POST anyway — they keep only the *database writes* inside their transaction; chunks are inserted in batches after their embeddings exist, not held open for the whole crawl.

### Zero-config schema

Schema is created during **startup** (§4.1 step 6): `CREATE EXTENSION IF NOT EXISTS vector`, `{PREFIX}_ks`, `{PREFIX}_users`, `{PREFIX}_user_permissions`, seed `admin` + Admin permission row, repair missing entry tables. `POST /v1/system/init` re-runs the repair on demand (admin-only). Entry tables are created (and dropped) with their ks.

**Alias rules** (enforced in code and DB): regex `^[a-z0-9]+(-[a-z0-9]+)*$`, length 1–20. Digits are allowed inside slug segments (open question Q1). A valid alias is always a safe table-name suffix; gresmcp's `assertTableName` becomes `^{PREFIX}_ks_<valid-alias>$`.

**Update**: `POST /v1/ks/{alias}/update` may change `description` and embedding URL/API key. Renaming the alias is a separate operation (`POST .../rename`) that transactionally `ALTER TABLE ... RENAME TO`s the entry table and updates the row (parity with `gresmcp ks edit --rename`). Embedding provider/model/dim are immutable — creation probes the provider to validate the model and detect the dimension (skippable by passing `dim`).

---

## 6. Authentication, users & RBAC

### Credentials

- **JWT** — `POST /v1/auth/login` (username + password) → bearer JWT (`@fastify/jwt`) for the REST API.
- **API key** — each user has **at most one** API key: `POST /v1/auth/api-key` generates or rotates it (generating a new one revokes the old), only the sha-256 hash is stored (`{PREFIX}_users.api_key_hash`), the plaintext is returned once at generation. API keys work on `/mcp` and, for users with REST roles, as an alternative to the JWT.
- **Seeded admin** — schema init seeds the user `admin` (empty names, **`password_hash` NULL**) plus an `Admin` permission row with `ks_id NULL`. Logging in as `admin` with the configured `defaultAdminPassword` (default `Qwerty12345`) works **only while `password_hash` is empty**; that first login answers with a `password_change_required` hint, and `POST /v1/auth/change-password` sets the hash — from then on the default password stops working. Passwords are bcrypt-hashed.
- **Password changes need no current password** — a logged-in user sets their own password with `POST /v1/auth/change-password`; an Admin sets any user's password with `POST /v1/users/{id}/password` (e.g. to unlock a forgotten password). Username and role assignments are never editable after creation (names are, by Admin).

### Roles

Roles live in `{PREFIX}_user_permissions` (§5). `ks_id NULL` = every ks (including ks created later); a concrete `ks_id` scopes the row to that ks.

| Role | Can |
| --- | --- |
| `Admin` | Everything: manage ks (create/edit/rename/delete/feed/prune) **and** users + their assignments, system endpoints |
| `Editor` | Modify ks — feed, prune, edit (`description`, embedding URL/key) — **not** delete, rename (or create) |
| `Reader` | Read ks endpoints: list/get, stats, entries, sources, tags, search |
| `Mcp` | MCP endpoint **only** — no REST access to ks |

All roles except `Mcp` reach `/mcp` by default; `Mcp` users get it exclusively. Effective per-ks role = highest privilege among the user's rows matching that ks (`NULL` rows match all); `Admin` overrides everything.

The API surface is **GET + POST only** (§7): every "write" action is a POST route, so role checks reduce to route-level guards, not per-verb logic.

### Endpoint access matrix (defaults — one guard constant to change)

| Endpoint group | Admin | Editor | Reader | Mcp |
| --- | --- | --- | --- | --- |
| ks create / delete / rename | ✓ | — | — | — |
| ks edit / feed / prune | ✓ | ✓ | — | — |
| ks read, `/v1/search`, feed job status | ✓ | ✓ | ✓ | — |
| `/mcp` tools | ✓ | ✓ | ✓ | ✓ |
| users + permission assignments | ✓ | — | — | — |
| `POST /v1/system/init` | ✓ | — | — | — |
| `GET /v1/system/check` | ✓ | ✓ | ✓ | — |
| `/health`, `/docs`, `/docs-json` | public | public | public | public |

(ks create is counted as management → Admin; move it to Editor by flipping one guard.)

---

## 7. REST API (management)

Base path `/v1`. Documented via **`@fastify/swagger` + `@fastify/swagger-ui`**: interactive **Swagger UI at `/docs`**, raw **OpenAPI JSON at `/docs-json`**. DTOs are zod schemas wired through `fastify-type-provider-zod` (validation + serialization + OpenAPI from the same schema).

**HTTP methods: GET (read) and POST (write) only.** Mutations are `POST .../update`, `.../rename`, `.../delete` etc.; ids in the body or path. Simplifies auth (one verb = one guard) and clients.

### Auth & users

| Method & path | Description |
| --- | --- |
| `POST /v1/auth/login` | `{ username, password }` → JWT (+ `password_change_required` hint on the seeded admin's first login) |
| `POST /v1/auth/change-password` | Set own password (no current password required) |
| `POST /v1/auth/api-key` | Generate or rotate the caller's API key (plaintext returned once) |
| `GET /v1/auth/me` | Current user + effective roles |
| `GET /v1/users` | List users (admin) |
| `GET /v1/users/{id}` | One user (admin) |
| `POST /v1/users` | Create user: `{ username, password, fullName? }` (admin) |
| `POST /v1/users/{id}/update` | Edit **full name only** (admin) |
| `POST /v1/users/{id}/password` | Admin sets any user's password (no current password required) |
| `POST /v1/users/{id}/delete` | Soft delete: `is_active = false`; login refused, hidden from listings (admin) |
| `GET /v1/users/{id}/permissions` | List a user's role assignments (admin) |
| `POST /v1/users/{id}/permissions` | Replace the user's assignments: array of `{ role, ksId? \| null }` (admin) |
| `GET /v1/permissions` | List all assignments across users (admin) |

### Knowledge sources

| Method & path | Description |
| --- | --- |
| `POST /v1/ks` | Create: `{ alias, model, description?, dim?, provider?, url?, apiKey? }` — probes the provider to validate model & detect dimension (admin) |
| `GET /v1/ks` | List with provider, model, dim, URL, entry counts |
| `GET /v1/ks/{alias}` | One ks |
| `POST /v1/ks/{alias}/update` | Edit `description`, embedding `url`/`apiKey` (Editor+) |
| `POST /v1/ks/{alias}/rename` | `{ newAlias }` — renames row + entry table atomically (admin) |
| `POST /v1/ks/{alias}/delete` | Drop entry table + row (admin) |
| `GET /v1/ks/{alias}/stats` | Chunk count, distinct sources, total/avg/min/max chars, first/last fed, ks metadata |

### Feeding

Parity with `gresmcp feed`: uploads (single file or zip archive), URLs (crawl), manual text. Exactly one input per request. Long-running feeds return **202 + a job id**; progress (per-item bars in the CLI become job state) is polled:

| Method & path | Description |
| --- | --- |
| `POST /v1/ks/{alias}/feed/text` | `{ text, title?, sourceName?, ...opts }` — synchronous by default |
| `POST /v1/ks/{alias}/feed/file` | Multipart upload — single file or a `.zip` archive (walked like a folder on the server, skip rules apply) (+ `filePassword?`) |
| `POST /v1/ks/{alias}/feed/url` | `{ url, crawler?, sitemap?, maxPages?, depth?, urlFilter[]?, htmlFilter?, filePassword? }` |
| `GET /v1/feeds/{jobId}` | Job status: running/done/failed, progress %, ETA, summary (inserted/unchanged/skipped), skipped-file list |
| `GET /v1/feeds` | Recent jobs |

Feed options on all three variants (parity with the gresmcp feed flags): `title`, `sourceName`, `tags[]`, `metadata` (k=v pairs), `tagsFromPath`, `replace`, `dryRun`, `chunkSize` (default 1200), `overlap` (default 180), `batchSize`, `failOnSkip` (the `--strict` equivalent: job ends `failed` if anything was skipped or nothing was ingested).

Feeding semantics copied from gresmcp: idempotent (unchanged `(source, chunk_index, content hash)` chunks skipped on re-feed), `replace` forces clean re-ingest of a source, `dryRun` parses/chunks without embeddings or writes, per-chunk `created_at` recorded, manual entries auto-titled from the first heading/line (≤ 80 chars, `manual` default source, not prunable by name).

### Reading

| Method & path | Description |
| --- | --- |
| `POST /v1/search` | `{ query, ks[]?, mode?, limit?, tags[]?, meta? }` — same ranking as MCP `search`; returns hits with `ks, id, source, title, chunk_index, score, snippet, metadata, created_at` and the `auto`-mode `fallback` object when degradation happened |
| `GET /v1/ks/{alias}/entries?source=&limit=&offset=` | Paginated entries (`id, source, title, chunk_index, chars, created_at`) |
| `GET /v1/ks/{alias}/entries/{id}` | Full chunk: content, metadata, `created_at` |
| `GET /v1/ks/{alias}/sources` | Ingested documents with chunk counts, `first_fed_at`/`last_fed_at`, tag union |
| `GET /v1/ks/{alias}/tags?limit=` | Distinct tags with entry counts, sorted by usage |
| `POST /v1/ks/{alias}/prune` | `{ ids[] }` or `{ sourceName }` (default `manual` source not prunable by name); returns chunks + chars removed |

### System

| Method & path | Description |
| --- | --- |
| `GET /health` | Liveness (`✓ Ok`) |
| `GET /v1/system/check?model=&probe=` | The gresmcp `check` suite as JSON: Node ≥ 20, Postgres reachable, pgvector version, schema (all entry tables present), embedding provider reachable, models available (`probe` embeds a test string to verify dimension) |
| `POST /v1/system/init` | Create/repair schema (also seeds `admin` + permissions; admin-only) |

---

## 8. MCP endpoint

- Mounted on the same HTTP server at **`/mcp`** (MCP streamable HTTP), authenticated like the REST API. gresmcp's `FastMCP` server code is reused; its tool layer talks to the same db/search modules as REST. (Implementation detail: mount via the MCP SDK's Streamable HTTP transport on the Fastify server, or run FastMCP's HTTP transport alongside it — decided during implementation, contract is `/mcp` on the API port.)
- **Scoping** changes from gresmcp: instead of CLI args, the server serves **all ks the authenticated user can access**; per-call `ks` parameters narrow a request. No startup scoping, unknown ks error per call.
- Server default search mode from config (`searchMode`), per-call `mode` wins.
- Tools (parity, read-only):

| Tool | Description |
| --- | --- |
| `search` | `auto` (default) / `hybrid` / `vector` / `keyword`; returns ranked chunks (`[ks] id, score, fed=..., source#chunk, title` + snippet); supports `ks[]`, `mode`, `limit` (1–50, default 8), `tags` (any-of), `meta` (all-must-match), `format` (`text`/`json` — controls only the text payload; `structuredContent` conforming to the declared `outputSchema` is always returned) |
| `get_entry` | Full content, metadata, `created_at` of one chunk by id |
| `list_entries` | Paginated entry list, optional `source` filter |
| `list_sources` | Ingested documents with chunk counts, first/last fed, tag union |
| `list_tags` | Distinct tags with entry counts (default limit 50) |
| `list_ks` | The accessible knowledge sources with entry counts and effective `search_mode` |

- Server instructions list the accessible ks with descriptions/models, as in gresmcp.

### Search internals (copied unchanged)

- **Hybrid**: pgvector cosine ranking fused with `ts_rank_cd` full-text via Reciprocal Rank Fusion (`score = Σ 1/(60 + rank)`); comparable across ks with different embedding models.
- **`auto` degradation**: hybrid first; when a ks's embedding provider is unreachable (network-level failures only — HTTP errors and missing models fail loudly), that ks is re-searched with `keyword` (Postgres alone). Reported three ways: `fallback` in `structuredContent`, a notice prepended to the text payload, and a server-side warning log.
- Query embeddings cached per call; dead provider URLs remembered per call so later ks don't re-pay the timeout.

### Embedding providers (generalized from gresmcp's Ollama client)

gresmcp's `ollama.ts` becomes `src/core/embedding.ts` with a small provider interface — two implementations, chosen per ks:

- **`ollama`** — `POST {url}/api/embed` (or the legacy `/api/embeddings`) with `{ model, input }`; used for local/remote Ollama servers. Unreachable = network-level error → eligible for `auto` keyword fallback.
- **`openai`** — `POST {url}/embeddings` (OpenAI-compatible schema: `{ model, input }`, `Authorization: Bearer <key>`; works with nano-gpt.com and any compatible endpoint). Missing/invalid key = loud failure, not silent fallback.

Both normalize responses to `number[][]` and honor the per-ks immutable `embedding_dim` (dimension mismatch fails loudly). Batch embedding takes `batchSize` (default 32). The `check` suite probes the ks's provider with a test string when `--probe`/`?probe=1` is set.

---

## 9. Ingestion pipeline (copied from gresmcp)

- **Input types**: uploaded files (single or `.zip` archive walked server-side), whole websites (crawl), manual text.
- **Document conversion built in**: HTML (Readability main-content extraction), PDF (heading/list/table detection, page metadata, image-only detection), Word `.docx` (mammoth) and `.doc` (word-extractor), EPUB (epub2, chapters → Markdown), Markdown, code and plain text — all chunked as clean Markdown.
- **Encrypted files**: password-protected PDFs and Word documents (`filePassword`); owner-restricted PDFs without user password read without it; docx/doc magic-byte sniffing for mislabeled downloads.
- **Chunking**: `chunkSize` (default 1200 chars) + `overlap` (default 180), tunable per feed.
- **Website crawling**: same-host only; sitemap discovery modes `auto` (sitemap.xml → robots.txt sitemaps → HTML links), `sitemap-only`, `robots-only`, `html-only`, or any other value treated as a **CSS selector** for link scoping; `urlFilter` globs (`*` doesn't cross `/`, `**` does; repeatable, any-of; seed always fetched); `maxPages` (default 999), `depth` (default 5, n/a for sitemaps); crawler backends `auto`/`crawlee`/`playwright`/`puppeteer` with JS-shell retry; `htmlFilter` CSS-scoped content extraction (`a -> b` chaining, noise elements removed first, Readability bypassed when set); ingests linked markdown/plain/PDF/docx/doc/epub resources; per-page sources keyed by URL (idempotent re-feed); page metadata `source_url`, `crawled_at`, `description`, `author`, `lang`, tags.
- **Metadata & tags**: tags from feed options merged with document-harvested tags (HTML keywords, `og:article:tag`), `tagsFromPath` derives tags from folder segments + file stem; repeatable custom `metadata` k=v; MCP search filters by tags (any-of) and meta (all-must-match).
- **NUL sanitization** and binary detection as in gresmcp (Postgres text/JSONB cannot store NUL).
- **Concurrency**: 3 documents in flight during feed; embeddings batched (`batchSize`, default 32); dimension mismatch fails loudly.

---

## 10. Source-code mapping (gresmcp → gresy)

| gresmcp | gresy (Fastify) |
| --- | --- |
| `src/chunk.ts`, `src/text.ts` | `src/core/chunk.ts`, `src/core/text.ts` (copied as-is) |
| `src/doc.ts`, `src/pdf.ts`, `src/epub.ts`, `src/html.ts` | `src/core/*` (copied as-is) |
| `src/ingest.ts` | `src/core/ingest.ts` + `feed/jobs.ts` (job orchestration around it) |
| `src/scrape.ts` | `src/core/scrape.ts` (copied as-is; progress callback → job state) |
| `src/search.ts` | `src/core/search.ts` (copied as-is) |
| `src/ollama.ts`, `src/check.ts` | `src/core/embedding.ts` (provider interface + ollama/openai impls), `src/core/check.ts` (copied; JSON-over-HTTP wrapper) |
| `src/db.ts` | `src/db.ts` adapted (pg pool kept; `{PREFIX}`-aware table names; alias-based entry tables; users table) |
| `src/config.ts` | `src/config.ts` rewritten (platform config.json resolution + env overrides + `{PREFIX}` validation) |
| `src/progress.ts` | Adapted into in-memory `src/jobs.ts` (progress %, ETA, per-file state) |
| `src/mcp.ts` | `src/mcp.ts` (`/mcp` endpoint; same six tools, user-scoped) |
| `src/cli.ts` | Dropped — no CLI in gresy; option parsing rules move into zod schemas |
| `src/http.ts` | Host fallback logic reused for the Fastify server setup |

Route modules (plain Fastify plugins, each `register`ed with a `/v1` prefix): `config`, `db`, `auth`, `users` (+ permission assignments), `ks` (CRUD/stats), `feed` (text/file/url + jobs), `search` (search/entries/sources/tags/prune), `mcp`, `system` (health/check/init).

---

## 11. Using with AI tools

gresy is a remote MCP server; point clients at `/mcp`:

```json
{
  "mcpServers": {
    "gresy": {
      "url": "http://localhost:8080/mcp",
      "headers": { "Authorization": "Bearer <api-key-or-jwt>" }
    }
  }
}
```

As with gresmcp, mention in AGENTS.md which knowledge sources the gresy instance serves, so agents know what to look for and where.

---

## 12. Deployment

- `npm run build` → single Fastify bundle (`dist/main.js`), run with `node dist/main.js`; binds `host:port` from config (dual-stack default, IPv4 fallback with warning).
- Works on a local machine (loopback) or a remote server (LAN/VPN/reverse proxy); `/health` for monitoring, `/docs` for humans. Everything is driven through the API — no CLI ships with gresy.
- Single instance assumed (in-memory feed jobs, API-key auth). Horizontal scaling and persistent job storage are post-v1.

---

## 13. Testing

- Vitest (carried over from gresmcp): DB integration tests skip gracefully when Postgres/pgvector/embedding providers are unavailable.
- Fastify `inject()` e2e tests for the REST surface (auth, ks CRUD, feed jobs, prune) — no listening socket needed.
- Smoke script: boot the server, run check, create a ks, feed text, search via REST and via `/mcp`.

---

## 14. Implementation plan

1. **Scaffold** — Fastify app, config resolution (platform paths + env overrides, `{PREFIX}` validation), startup init & ENV checks (§4.1), db module (pool, `{PREFIX}_ks`/`{PREFIX}_users`/`{PREFIX}_user_permissions` init + `admin` seeding, alias/table-name validation), `/health`, Swagger setup (`/docs`, `/docs-json`).
2. **Auth & RBAC** — login/JWT, change-password, API keys, seeded-admin flow, roles/guards (GET+POST-only surface), users CRUD (soft delete), permission assignment endpoints.
3. **KS management** — create (provider probe + dimension detect), list/get, update, stats, rename (atomic table rename), delete, entry-table lifecycle, audit columns (`created_by`/`updated_by`).
4. **Feeding** — core copy (chunk/doc/pdf/epub/html/text/ingest), `feed/text`, `feed/file` (incl. zip archives), `feed/url`, idempotency/replace/dry-run, in-memory jobs + progress polling, `failOnSkip`.
5. **Search & reading** — search module (hybrid/vector/keyword/RRF/auto fallback), `POST /v1/search`, entries/sources/tags/prune endpoints.
6. **Embedding providers** — ollama + openai-compatible clients behind one interface, per-ks provider/model/dim, `check` integration.
7. **Crawling** — scrape.ts copy, `feed/url` with sitemap/urlFilter/htmlFilter/crawler backends, linked-document ingestion.
8. **MCP** — `/mcp` endpoint, six tools wired to the same modules, permission-scoped ks access, structured output + fallback reporting, server instructions.
9. **System** — `/v1/system/check` + `/v1/system/init` ports of `check.ts`.
10. **Hardening & docs** — e2e tests, README update, example curl walkthrough, release checklist.

Code is copied from `C:\Code\gresmcp` at each phase; only the adaptation points above (config, table naming, job orchestration, HTTP layer) are rewritten.

---

## 15. Open questions (defaults assumed, cheap to change)

- **Q1 — alias charset**: resolved (§5): digits allowed, slug regex `^[a-z0-9]+(-[a-z0-9]+)*$`, 1–20 chars.
- **Q3 — feed surface**: resolved (§7): uploads only — `feed/text`, `feed/file`; the server-local `feed/path` endpoint is dropped from v1 (folders arrive as archives/uploads or repeated file feeds).
- **Q4 — feed persistence**: resolved (§7, §12): in-memory jobs in v1; persistent job storage (`{PREFIX}_jobs`) is a post-v1 option.
- **Q5 — embedding provider normalization**: resolved (§8): implement against nano-gpt.com first; Ollama and nano-gpt share the same connection shape (base URL + model), payload differences normalized in `core/embedding.ts` as they surface.

---

## 16. TODO (post-v1)

Deferred during the v1 build (steps 4–5); none are part of the v1 API surface (§7, §8).

- [ ] **Crawler backends** — Playwright/puppeteer behind an optional dynamic import with an install-hint error, exactly as gresmcp; not added as dependencies (§14 step 7).
- [ ] **Persistent job storage** — `{PREFIX}_jobs` table so feed jobs survive restarts; v1 keeps in-memory jobs with finished-job pruning (§15 Q4, §12).
- [ ] **Feed progress server-push** — SSE/WebSocket progress updates instead of polling-only `GET /v1/feeds/{jobId}` (§7).
- [ ] **MCP sessions & SSE** — `GET /mcp` SSE stream (server-initiated notifications), `Mcp-Session-Id` sessions, resumability/eventStore; v1 is stateless request/response with GET/DELETE → 405 (§8).
- [ ] **Sitemap crawl e2e** — live fixture site serving `sitemap.xml` to exercise the sitemap-driven discovery path end-to-end; the discovery code is a verbatim gresmcp copy and urlFilter is unit-covered (§13).
