# AGENTS.md

Guidance for AI coding agents working in this repository.

## Project overview

**gresy** — a Postgres-backed **knowledge source (ks) server**: a Fastify web API that manages knowledge sources and serves them to AI tools over an MCP endpoint. It is the API-first port of [`gresmcp`](https://gitea.com/fairking/gresmcp) (code is copied from `C:\Code\gresmcp` during implementation — the CLI and its argument parsing are **dropped**). The full contract lives in [PLAN.md](PLAN.md); when a detail is not covered here, PLAN.md wins.

- **Stack**: Node.js >= 20, TypeScript (ESM), **Fastify** (+ `@fastify/swagger`, `@fastify/swagger-ui`, `@fastify/multipart`, `@fastify/jwt`), `pg` + `pgvector`, `zod` (via `fastify-type-provider-zod`), `bcrypt`
- **Requirements**: PostgreSQL with the `pgvector` extension (>= 0.5.0 for HNSW); an embedding provider — Ollama (local/remote) or any OpenAI-compatible API (nano-gpt.com first); Postgres tables use the configurable prefix `{PREFIX}` (1–6 chars, from `config.json`)
- **Surface**: REST under `/v1` (**GET = read, POST = write only**), Swagger UI at `/docs`, OpenAPI JSON at `/docs-json`, MCP (streamable HTTP) at `/mcp`, health at `/health`

## Commands

```sh
npm install
npm run build        # tsup -> dist/main.js (required before running the server)
npm run typecheck    # tsc --noEmit
npm test             # vitest run (DB integration tests skip gracefully without Postgres)
npm run test:watch   # vitest
npm run dev          # run the server from source (tsx) during development
```

## Architecture rules

- **No CLI, no UI.** Management lives only in the REST API. Do not add binaries or frontend code in v1.
- **HTTP methods: GET and POST only.** Every mutation is a POST route (`.../update`, `.../rename`, `.../delete`, `.../password`, `.../permissions`). Never introduce PATCH/PUT/DELETE. **Every POST runs inside one DB transaction** (single shared pattern — see PLAN.md §5); failed requests leave no partial writes. **Every GET uses read-only DB access** (`BEGIN READ ONLY` / read-only sessions) — a bug on a read path can never write.
- **Table naming is centralized.** All Postgres tables get the `{PREFIX}` prefix (`{PREFIX}_ks`, `{PREFIX}_ks_{alias}`, `{PREFIX}_users`, `{PREFIX}_user_permissions`). Entry tables are named `{PREFIX}_ks_<alias>` — one per ks, alias-based (not uuid-based like gresmcp). Validate prefix once at boot; re-validate every generated table name before use; never string-interpolate user input into SQL table names.
- **Alias rules**: slug `^[a-z0-9]+(-[a-z0-9]+)*$`, 1–20 chars, unique. A valid alias is always a safe table suffix.
- **Embedding model + provider + dimension are immutable per ks** (locked at create via provider probe; `dim` skips the probe). Changing models requires deleting and recreating the ks.
- **Auth & RBAC**: users live in `{PREFIX}_users` (username, nullable `password_hash`, `full_name`, soft delete via `is_active`, one `api_key_hash`), roles in `{PREFIX}_user_permissions` (`Admin` / `Editor` / `Reader` / `Mcp`, `ks_id NULL` = every ks). The seeded `admin` (empty `password_hash`) accepts the configured `defaultAdminPassword` **only until the hash is set**. Password changes require no current password. Admins can manage users, assignments, and set others' passwords; Editors can feed/prune/edit but not delete/rename; Readers read; Mcp-only users reach only `/mcp` (all other roles reach `/mcp` by default).
- **Audit columns**: `{PREFIX}_ks` and every `{PREFIX}_ks_{alias}` carry `created_by`/`updated_by`/`created_at`/`updated_at` — set them on every write.
- **UUIDv7 ids**: user-facing tables use UUIDv7 primary keys, generated **client-side by the app (host), never the DB** — one `uuidv7()` helper, every id passed explicitly in INSERTs; no DB-side UUID defaults.
- **Transactions wrap every POST**: each mutating (POST) HTTP request runs inside a single database transaction (Fastify `preHandler`-level `BEGIN`/`COMMIT`/`ROLLBACK`, or an explicit transaction per route through the db module). A failed request leaves no partial writes; GET requests stay read-only.
- **Errors go to the log file**: every error (request handler, startup check, feed job, MCP tool) is written to the resolved log file (§4) with request id + stack — structured JSON lines, rotation enabled, no secrets in logs. Log location follows platform best practice: `%LOCALAPPDATA%\gresy\logs\gresy.log` on Windows, `${XDG_STATE_HOME:-$HOME/.local/state}/gresy/gresy.log` on Linux/macOS; overridable with `GRESY_LOG_FILE`. **Logger = pino** (Fastify's built-in one) + `pino-roll` for rotation; optionally mirror errors to the system log (eventlog/syslog, best effort). Never add a second logging framework.
- **Config**: resolved at boot from `GRESY_CONFIG` path → `./config.json` → platform dir (`%APPDATA%\gresy\config.json` on Windows, `${XDG_CONFIG_HOME:-$HOME/.config}/gresy/config.json` otherwise); `GRESY_*` env vars override fields. Startup runs the ENV checks (Node, Postgres, pgvector, embedding provider, schema init + admin seeding) **before** the server listens; provider failure is a warning unless `strictStartup`.
- **Feeding**: uploads only (`feed/text`, `feed/file` incl. `.zip` archives) + `feed/url` crawling. Idempotent: chunks with an existing `(source, chunk_index, content_hash)` are skipped; `replace` forces clean re-ingest. Feed jobs are **in-memory** (single instance); progress polled via `GET /v1/feeds/{jobId}`.
- **Search parity**: REST `POST /v1/search` and MCP `search` must behave identically (hybrid pgvector + tsvector via RRF, `auto` mode degrades to keyword per ks on network-level provider failures only). Shared helpers live in the search core — never fork the logic.
- **MCP `/mcp`** is read-only, scoped to the authenticated user's ks permissions per call. Its six tools (`search`, `get_entry`, `list_entries`, `list_sources`, `list_tags`, `list_ks`) reuse the same db/search modules as REST.
- **OpenAPI**: every route declares its zod schema; `/docs-json` must always reflect the live API. Keep request/response shapes in sync with PLAN.md §7.

## Conventions & gotchas

- TypeScript ESM (`"type": "module"`, import with `.js` extensions in src).
- gresmcp code is copied, not imported: on copy, strip CLI/progress-bar specifics, keep pure conversion logic (chunk/doc/pdf/epub/html/text) untouched so future bugfixes can be re-diffed against the upstream source.
- Postgres text/JSONB cannot store NUL — keep the sanitize path from gresmcp's ingest for every input source.
- Never log or return plaintext API keys or passwords; only hashes are stored, plaintext API keys are shown once at generation.
- `gresmcp`'s knowledge of ks `name` maps to gresy `alias` everywhere; do not keep both.
- Run `npm run typecheck` and `npm test` before considering work done.
