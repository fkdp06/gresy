# gresy
From raw docs to refined answers — Gresy fires your documents into solid knowledge, entirely local, your MCP.

gresy is a **Postgres-backed knowledge source (ks) server with a web API and an MCP endpoint**, built with Fastify. It is the API-first evolution of [`gresmcp`](https://gitea.com/fairking/gresmcp): the same ingestion pipeline, hybrid search and MCP tooling, served over HTTP instead of a CLI + stdio binary. The full specification lives in [PLAN.md](PLAN.md).

- **Storage**: PostgreSQL + [pgvector](https://github.com/pgvector/pgvector) — one entry table per knowledge source, embeddings immutable per ks.
- **Embedding providers**: your own [Ollama](https://ollama.com) (local or remote) or any OpenAI-compatible API (nano-gpt.com is the reference target). Provider/model/dimension are locked per ks at create.
- **Two surfaces**: a REST management API (`/v1`, Swagger UI at `/docs`) and a read-only MCP endpoint at `/mcp` — both served from one process.

## Requirements

- Node.js >= 20
- PostgreSQL with the `vector` extension (pgvector >= 0.5.0 for HNSW)
- An embedding provider reachable from the server:
  - Ollama with a pulled model, e.g. `ollama pull nomic-embed-text` (768-dim), or
  - an OpenAI-compatible API key (e.g. nano-gpt.com, model `BAAI/bge-m3`)

## Quickstart

### 1. Configure

gresy resolves one config file: `GRESY_CONFIG` → `./config.json` → platform dir (`%APPDATA%\gresy\config.json` on Windows, `~/.config/gresy/config.json` otherwise). Every field is optional; `GRESY_*` env vars override file values field by field.

```json
{
  "databaseUrl": "postgresql://gresy:gresy@localhost/gresy",
  "tablePrefix": "gres",
  "embeddingProvider": "ollama",
  "embeddingUrl": "http://localhost:11434",
  "embeddingApiKey": "",
  "embeddingModel": "nomic-embed-text",
  "port": 8080,
  "host": "::",
  "searchMode": "auto",
  "defaultAdminPassword": "Qwerty12345"
}
```

Notes:

- `tablePrefix` (1–6 chars, `^[a-z][a-z0-9_]{0,5}$`) names every table: `{PREFIX}_ks`, `{PREFIX}_users`, `{PREFIX}_user_permissions`, `{PREFIX}_ks_{alias}` per knowledge source. Instances can run side by side with different prefixes.
- `embeddingApiKey` is only used by `openai`-compatible providers; per-ks keys can be set at ks create/update instead (never returned, stored as a hash-less override but masked in every response and redacted in logs).
- `defaultAdminPassword` works **only** for the seeded `admin` whose password hash is still empty (first login answers `password_change_required`; set a real password with `POST /v1/auth/change-password`).
- Log file: `%LOCALAPPDATA%\gresy\logs\gresy.log` on Windows, `${XDG_STATE_HOME:-$HOME/.local/state}/gresy/gresy.log` otherwise; override with `GRESY_LOG_FILE` (empty/`stderr` = stderr only).

### 2. Boot

```sh
npm install
npm run build        # tsup -> dist/main.js
node dist/main.js    # or: npm run dev (tsx)
```

Startup runs the environment checks **before** listening: config → Node ≥ 20 → Postgres → pgvector → embedding provider (non-fatal warning unless `strictStartup`) → schema init (tables + seeded `admin` + entry-table repair) → listen. `/health` answers `{"status":"ok"}`.

```sh
curl http://localhost:8080/health
# {"status":"ok"}
```

### 3. Log in (seeded admin, first login)

```sh
TOKEN=$(curl -s -X POST http://localhost:8080/v1/auth/login \
  -H 'content-type: application/json' \
  -d '{"username":"admin","password":"Qwerty12345"}' | jq -r .token)

# the seeded admin must set a real password before doing anything else:
curl -X POST http://localhost:8080/v1/auth/change-password \
  -H "authorization: Bearer $TOKEN" \
  -H 'content-type: application/json' \
  -d '{"newPassword":"My-Str0ng-Passw0rd"}'
TOKEN=$(curl -s -X POST http://localhost:8080/v1/auth/login \
  -H 'content-type: application/json' \
  -d '{"username":"admin","password":"My-Admin-Passw0rd"}' | jq -r .token)
```

### 4. Create a knowledge source

The provider is probed at create to validate the model and detect the embedding dimension (skip the probe by passing `dim`). Provider/model/dim are immutable afterwards.

```sh
# Ollama (probed, dim detected = 768 for nomic-embed-text):
curl -X POST http://localhost:8080/v1/ks \
  -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"alias":"team-docs","model":"nomic-embed-text","description":"internal notes"}'

# nano-gpt.com (OpenAI-compatible; key comes from config or the per-ks apiKey):
curl -X POST http://localhost:8080/v1/ks \
  -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"alias":"nano-docs","provider":"openai","url":"https://api.nano-gpt.com/api/v1","model":"BAAI/bge-m3","apiKey":"sk-..."}'
```

### 5. Feed it

Exactly one input per request: `feed/text` (synchronous by default), `feed/file` (single file or `.zip`, walked server-side), `feed/url` (crawl). Long-running feeds answer `202 + jobId`; poll `GET /v1/feeds/{jobId}`.

```sh
curl -X POST http://localhost:8080/v1/ks/team-docs/feed/text \
  -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"text":"# pgvector\npgvector stores embeddings as vector columns ...","sourceName":"notes-1","tags":["rag"],"metadata":{"team":"core"}}'

curl -X POST http://localhost:8080/v1/ks/team-docs/feed/file \
  -H "authorization: Bearer $TOKEN" \
  -F file=@./handbook.pdf -F tagsFromPath=true

curl -X POST http://localhost:8080/v1/ks/team-docs/feed/url \
  -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"url":"https://example.com/docs","maxPages":20}'
```

Feeding is idempotent: re-feeding an unchanged source reports `inserted: 0, unchanged: N`. `replace: true` forces a clean re-ingest; `dryRun` parses and chunks without embeddings or writes.

### 6. Search (REST)

```sh
curl -X POST http://localhost:8080/v1/search \
  -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"query":"how are embeddings stored","ks":["team-docs"],"mode":"hybrid","limit":5,"tags":["rag"]}'
```

```json
{
  "results": [
    { "ks": "team-docs", "id": 3, "source": "notes-1", "title": "pgvector",
      "chunk_index": 0, "score": 0.0305, "snippet": "…[embeddings]…",
      "metadata": {"team": "core", "tags": ["rag"]}, "created_at": "2026-12-02T20:00:00.000Z" }
  ]
}
```

Modes: `auto` (default — hybrid, per-ks keyword fallback **only** on a network-level provider failure, reported in the `fallback` object), `hybrid` (pgvector cosine ⊕ tsvector via RRF), `vector`, `keyword`. A provider HTTP error (401/400/…), missing key or wrong dimension is a **loud** error — never a silent degradation.

### 7. Read & prune

```sh
curl -H "authorization: Bearer $TOKEN" http://localhost:8080/v1/ks/team-docs/entries?limit=20
curl -X POST http://localhost:8080/v1/ks/team-docs/prune \
  -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"sourceName":"notes-1"}'
```

Reading: `GET /v1/ks/{alias}/entries?source=&limit=&offset=`, `GET /v1/ks/{alias}/entries/{id}`, `GET /v1/ks/{alias}/sources`, `GET /v1/ks/{alias}/tags?limit=`. Prune (Editor+) takes exactly one of `ids` / `sourceName`; the default `manual` source is not prunable by name — pass ids instead.

### 8. Point AI tools at /mcp

The MCP endpoint is mounted on the same server at `http://localhost:8080/mcp` (streamable HTTP, stateless, JSON or SSE responses). It is **read-only** and scoped per call to the authenticated user's ks permissions. Tools: `search`, `get_entry`, `list_entries`, `list_sources`, `list_tags`, `list_ks`.

Authenticate like the REST API — Bearer JWT or the user's API key:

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

Generate an API key (plaintext shown once, only its sha-256 hash is stored):

```sh
curl -X POST http://localhost:8080/v1/auth/api-key \
  -H "authorization: Bearer $TOKEN"
```

Quick protocol sanity check with curl (initialize + tools/list):

```sh
curl -X POST http://localhost:8080/mcp \
  -H "authorization: Bearer $TOKEN" \
  -H 'accept: application/json, text/event-stream' \
  -H 'content-type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"curl","version":"0"}}}'
```

## Roles & permissions

Roles live in `{PREFIX}_user_permissions`: **Admin** (everything), **Editor** (feed/prune/edit, no delete/rename/create), **Reader** (read + search), **Mcp** (`/mcp` only — no REST). `ks_id NULL` = every ks; effective per-ks role = highest matching row, Admin overrides. The whole matrix is one constant (`ACCESS_MATRIX` in `src/auth/guard.ts`). Users are managed via `/v1/users` (create, set password, soft delete, permission assignments) — admin only.

## API surface

- Swagger UI: **`/docs`** — interactive, every route documented.
- OpenAPI JSON: **`/docs-json`** — always reflects the live API.
- `GET /health` — liveness. `GET /v1/system/check` — the full gresmcp check suite as JSON (Node, Postgres, pgvector, schema, provider + per-ks model checks; `?probe=1` verifies dimensions, `?model=`/`?url=` override the default target; always answers 200 with per-check results). `POST /v1/system/init` (admin) repairs the schema.
- Methods are **GET (read) and POST (write) only**; mutations are `.../update`, `.../rename`, `.../delete`, `.../prune`, `.../password`, `.../permissions`.

## Environment variables

| Variable | Purpose |
| --- | --- |
| `GRESY_CONFIG` | explicit config.json path |
| `GRESY_DATABASE_URL` | Postgres connection string |
| `GRESY_TABLE_PREFIX` | table prefix (1–6 chars) |
| `GRESY_EMBEDDING_PROVIDER` / `_URL` / `_API_KEY` / `_MODEL` | default provider settings |
| `GRESY_PORT` / `GRESY_HOST` | listen address |
| `GRESY_SEARCH_MODE` | `auto` (default) / `hybrid` / `vector` / `keyword` |
| `GRESY_STRICT_STARTUP` | fatal provider failure at boot |
| `GRESY_JWT_SECRET` | fixed JWT secret (sessions survive restarts) |
| `GRESY_DEFAULT_ADMIN_PASSWORD` | seeded admin bootstrap password |
| `GRESY_LOG_FILE` / `GRESY_LOG_LEVEL` / `GRESY_LOG_MAX_SIZE` / `GRESY_LOG_MAX_FILES` | log file (platform default: `%LOCALAPPDATA%\gresy\logs\gresy.log` on Windows) |

See PLAN.md §4 for the full table.

## Development

```sh
npm install
npm run build        # bundle to dist/main.js
npm run typecheck    # tsc --noEmit
npm test             # vitest — DB tests skip gracefully without Postgres
npm run dev          # tsx src/main.ts (dev server)
```

Point AI tools at `http://localhost:8080/mcp` and mention which knowledge sources the instance serves, so agents know what to look for (PLAN.md §11).
