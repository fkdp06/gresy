# gresy

![gresy logo](docs/img/logo.png)

*From raw docs to refined answers — Gresy fires your documents into solid knowledge, entirely local, your MCP.*

**gresy is a private knowledge server for you and your AI tools.** Feed it your documents — PDFs, Word files, e-books, whole websites, notes — and it turns them into a searchable knowledge base stored in your own PostgreSQL database. Ask questions on the built-in web chat, search everything instantly, and connect AI assistants (Claude Desktop, OpenCode, any MCP client) so they can answer from *your* knowledge, not the internet's.

Everything runs on your machine: your documents stay in your database, embeddings are computed by your chosen provider (local Ollama or any OpenAI-compatible API), and nothing leaves unless you say so.

- **Your knowledge, organized** — create knowledge sources (e.g. `team-docs`, `product-manual`), each an independent, searchable space with its own MCP endpoint.
- **Feed anything** — drag & drop files (PDF, Word `.docx`/`.doc`, EPUB, HTML, Markdown, code, plain text, whole `.zip` archives), crawl a website, or paste text.
- **Instant hybrid search** — semantic + keyword search fused into one ranking, filterable by tags.
- **Web chat** — pin one or more knowledge sources on the home page and ask questions; answers stream in with their references (bring your own chat model).
- **AI tools over MCP** — every knowledge source is a read-only MCP endpoint your assistants can search and read, governed by per-user permissions.
- **Multi-user with roles** — Admins, Editors, Authors (may only touch their own documents) and Readers; personal API keys for devices and bots.
- **AI long-term memory** — an agent with a write-capable key can save notes, specs, decisions and work summaries into a knowledge source, searchable and shared across sessions.

## Screenshots

**Feeding — three ways in.** Drop files or whole `.zip` archives, crawl a website (sitemap-aware, with crawler and filter options), or paste text — with live job progress and a Documents tab to browse what was ingested.

![Feeding a source](docs/screenshots/source-feeding.png)

**Sources — your knowledge sources at a glance.** Create, edit and delete sources; see entry counts, the public flag and when each was last updated.

![Sources page](docs/screenshots/sources.png)

**Home page — chat with your knowledge sources.** Pin one or more sources, ask a question, and the answer streams in with the references it was grounded on. The side panel lists every source with its MCP endpoint, ready to copy into your AI tool.

![Home page chat](docs/screenshots/home-chat.png)

## Requirements

- **Node.js** >= 22.15
- **PostgreSQL** with the [`pgvector`](https://github.com/pgvector/pgvector) extension installed (>= 0.5.0)
- **An embedding provider**, reachable from the server:
  - [Ollama](https://ollama.com) with a pulled model, e.g. `ollama pull nomic-embed-text`, or
  - any OpenAI-compatible API (base URL + API key, e.g. nano-gpt.com with `BAAI/bge-m3`)

Database privileges: on a fresh database the server role needs `CREATE` (gresy creates its schema, tables and the first admin user automatically; `databaseSchema` defaults to `public`, a custom schema is created if missing), and the `vector` extension must already exist — pgvector ships untrusted, so only a superuser can install it (`CREATE EXTENSION vector`); gresy never elevates. On a DBA-provisioned database (schema, tables and extension created up front) the role additionally needs `CREATE` on the database and ownership of the provisioned tables. When a privilege is missing, gresy names the denied statement and the superuser command that fixes it.

## Installation & first boot

Two ways to install: the **installer** (recommended — guided setup, runs as a service) or **manual installation** from source. Both need the [requirements](#requirements) above: Node.js ≥ 22.15, PostgreSQL with pgvector, and a reachable embedding provider.

### Option A — Installer (guided, runs as a service)

Download the archive for your OS from the [latest release](https://github.com/fkdp06/gresy/releases) — `gresy-<version>-windows-x64.zip` or `gresy-<version>-linux-x64.tar.gz` — and extract it.

**Windows** (elevated PowerShell, from the extracted folder):

```powershell
powershell -ExecutionPolicy Bypass -File installer\install.ps1
```

The installer asks a few questions and verifies each answer live (it re-asks with the real error until the check passes; `skip` defers, `abort` quits with nothing written): your PostgreSQL connection string (probes the connection and pgvector), the embedding provider (Ollama or any OpenAI-compatible API), optionally the web-chat model, the HTTP port, and a crawler backend for URL feeding (`none` by default; `playwright`/`puppeteer` download a browser, ~170 MB). It then writes the config, registers a Windows service **`gresy`** (automatic start on boot, restart-on-failure), starts it and health-checks. Re-running the same script later **updates** an existing install in place (config kept, seconds of downtime); `.\installer\install.ps1 -Uninstall` removes the service but keeps your data.

**Linux** (root/sudo, systemd required):

```sh
# download the latest release, extract it and run the installer from the extracted folder
VER=$(curl -fsSLI -o /dev/null -w '%{url_effective}' https://github.com/fkdp06/gresy/releases/latest | sed 's|.*/tag/||')
curl -fsSL -O "https://github.com/fkdp06/gresy/releases/download/$VER/gresy-${VER#v}-linux-x64.tar.gz"
tar xzf "gresy-${VER#v}-linux-x64.tar.gz"
cd "gresy-${VER#v}"
sudo ./installer/install.sh
```

Same guided questions and live checks; registers a systemd unit `gresy.service` (enabled for boot), creates a `gresy` system user, config in `/etc/gresy/config.jsonc` (0600), app in `/opt/gresy`. Re-run to update; `sudo ./installer/install.sh --uninstall` keeps your data.

Both scripts can run fully unattended — every question has a flag (`-DatabaseUrl`, `--db-url`, `-Crawler`, …, see the header of each script).

After the installer finishes: open `http://localhost:8080` and continue with [First steps in the web UI](#first-steps-in-the-web-ui) (the URL and port are shown in the installer's summary).

### Option B — Manual installation (from source)

```sh
git clone https://github.com/fkdp06/gresy
cd gresy
npm install          # installs the server and the web UI workspaces
npm run build        # builds the server
npm run build:ui     # builds the web UI
```

Create your `config.jsonc` next to the app (copy [config.example.jsonc](config.example.jsonc)) and fill in the two things that matter — your database and your embedding model:

```jsonc
{
  // your PostgreSQL database (gresy creates everything it needs inside it)
  "databaseUrl": "postgresql://gresy:gresy@localhost/gresy",
  // the embedding provider — this local-first default needs zero setup
  // when Ollama is running with nomic-embed-text pulled:
  "embeddingModels": {
    "nomic-embed-text": {
      "provider": "ollama",
      "url": "http://localhost:11434",
      "dim": 768
    }
  },
  // serve the web UI at http://localhost:8080/
  "uiDist": "./ui/dist"
}
```

Then start the server:

```sh
npm run dev          # from source, during setup
# or, for a built install:
cd server && node dist/main.js
```

gresy checks its environment on boot (Postgres reachable, pgvector present, embedding provider reachable) and tells you plainly what is missing before it starts listening. Verify with `curl http://localhost:8080/health` → `{"status":"ok"}`.

## Troubleshooting first boot

- **`pgvector is not installed on this database and the server role may not create extensions`** — pgvector ships untrusted, so only a superuser can install it. Connect as a superuser (`sudo -u postgres psql -d <database>`) and run `CREATE EXTENSION IF NOT EXISTS vector;`, then start gresy again. This happens once per database; gresy never elevates on its own.
- **`permission denied for database …` / `permission denied for table …` at boot** — the server role is missing `CREATE` or ownership; see [Database privileges](#requirements) above for the exact rights per setup (fresh vs DBA-provisioned).
- **`schema init failed — relation "…" does not exist` on an empty schema** — fixed in this release; a DBA-pre-created *empty* schema used to crash the boot. Update if you provision schemas up front.

> Running it as a service by hand instead: on Windows register a WinSW wrapper (`gresy-service.exe` + `gresy-service.xml` pointing at `node …\server\dist\main.js`), on Linux a systemd unit (`ExecStart=/usr/bin/node /path/to/gresy/server/dist/main.js`, `Environment=GRESY_CONFIG=/path/to/config.jsonc`). The installer does exactly this for you — Option A is the same thing with the details filled in.

## First steps in the web UI

Open **http://localhost:8080** and:

1. **Log in** — the first account is `admin` / `admin`. The app asks you to set a real password right away; from then on `admin` / `admin` stops working.
2. **Create a source** — Sources page → **Create**: pick a name (e.g. `team-docs`), a short description, and the embedding model (the one from your config).
3. **Feed it** — open the source → **Feeding** tab:
   - **File** — drop one document or a whole `.zip` archive (it's unpacked server-side, folder structure becomes tags),
   - **URL** — give a page or site URL and gresy crawls it (it finds pages via the site's sitemap when available),
   - **Text** — paste a note, it gets titled automatically.
   Watch the live progress; finished documents appear in the **Documents** tab.
4. **Search & read** — search the source at any time, open documents, delete a document you no longer want.
5. **Chat with it** — on the home page, pin the source and ask a question.
6. **Add the source to your AI agent** — connect Claude, OpenCode or any MCP client to the source's MCP endpoint (see [the next section](#connect-your-ai-tools-mcp)); then ask your agent things like *"What does team-docs say about deployment?"* and it answers from your own documents.

Feeding rules, in plain words:

- Every document has a **name** (the filename, the page URL, or the name you gave a note). A name is used **once per source**: feeding the same name again answers "document already exists" instead of silently duplicating it. To re-feed a changed document, tick **Replace** — the old version is removed and the new one ingested cleanly.
- An interrupted feed can be **resumed**: run it again with **Skip existing** and only the missing documents are processed.
- A feed that writes anything marks the source as updated, so the Sources list always shows when a source last changed.
- Crawled page sources ignore session parameters (`sid`, PHP session ids), so re-crawling a site is idempotent — the same pages map to the same document names.
- Website crawls accept a **crawl delay** (API: `crawlDelay` on the URL feed, milliseconds, default 0) to stay polite with small sites — requests are spaced at least that far apart.

## Users, roles and API keys

Everyone signs in at the web UI; what they may do depends on their role:

| Role | Can do |
| --- | --- |
| **Admin** | Everything: manage sources, users, permissions, and every document |
| **Editor** | Read and search everything; feed, replace and prune documents; edit sources — but not create/delete/rename sources or manage users |
| **Author** | Read and search; feed and remove **only the documents they created themselves** — the personal-notes role |
| **Reader** | Chat on the home page, use the source's MCP endpoint, see the source list — read-only everywhere |

Admins manage users and role assignments on the **Admin** pages (create users, set passwords, assign roles per source or globally).

**API keys** are self-service: Profile → **API keys** → Create. Give every device or bot its own key, optionally limited to specific sources/roles and with an expiry date; the key value is shown once, revoke anytime without touching your password. Keys authenticate the MCP endpoints and the REST API — send them as `Authorization: Bearer <key>` or `X-API-Key: <key>`.

## Connect your AI tools (MCP)

Every knowledge source is also an **MCP endpoint**: `http://<host>:<port>/mcp/ks/<alias>`. Point your AI client at it and the assistant can search and read that source's documents with your permissions — nothing more. The five tools it gets: `search`, `get_entry`, `list_entries`, `list_sources`, `list_tags` (writers additionally get `feed` and `remove_document` for notes).

**First create an API key** in the web UI: Profile → **API keys** → Create (the value is shown once). Then add the endpoint to your client.

**Claude Desktop** — Settings → Developer → Edit Config → `claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "gresy-team-docs": {
      "url": "http://localhost:8080/mcp/ks/team-docs",
      "headers": { "Authorization": "Bearer <api-key>" }
    }
  }
}
```

**OpenCode** — `opencode.json` (the `{env:GRESY_API_KEY}` form keeps the plaintext key out of the file):

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "mcp": {
    "servers": {
      "gresy-team-docs": {
        "type": "remote",
        "url": "http://localhost:8080/mcp/ks/team-docs",
        "oauth": false,
        "headers": { "Authorization": "Bearer {env:GRESY_API_KEY}" }
      }
    }
  }
}
```

- **Public sources**: a source marked *Public* (Sources → Edit) is served on its MCP endpoint **without any credentials** — handy for shared or machine-local knowledge; no API key needed in that case.
- **Discovery**: `GET /mcp` lists the endpoints a caller may see; the home page uses the same list. Tools surface in your client as `gresy_team_docs_search`, `gresy_team_docs_list_sources`, …
- Tip: mention in your `AGENTS.md` which knowledge sources your instance serves, so agents know what to look for and where.

## Taking notes by AI

The connection is not just read-only: give the API key write permission (Editor on that source, or the **Author** role) and your AI agent gets two more tools — `feed` (write a document) and `remove_document` (delete one it wrote). This turns gresy into the agent's **long-term memory**: knowledge that survives sessions, is searchable by hybrid search, and is shared with every other agent and user on the instance.

Create a source for it (e.g. `agent-notes`), connect as shown above, and tell your agent what to do. Typical uses:

- **Work history / session summaries** — at the end of a task the agent writes what was done, decisions taken and why; the next session reads it back instead of starting blind.
- **Specs and design decisions** — the agent drafts the spec while discussing with you, saves it as `specs/auth-design`, and keeps updating it with `replace` as the design evolves.
- **Learned facts and preferences** — "remember: this project deploys with `npm run deploy`" becomes a note the agent (and every other agent) can retrieve later.
- **Documentation from code** — the agent reads the codebase and feeds a summary of each module back into the knowledge base, keeping docs in step with the code.

A note the agent writes is an ordinary gresy document: it appears on the source's **Documents** tab immediately, shows up in web-chat answers and searches, and can be edited or deleted by a human at any time. Names are write-once per source — to update a note the agent passes the same name with `replace: true`, so nothing is silently duplicated.

Two small guardrails to know: an **Author**-role key can only remove documents it wrote itself (your notes stay yours), and any write lands as the feeding user on the **Documents** tab — so you always see who (or which bot) wrote what.

Tip: each source's `instructions` field is appended to what every connecting agent is told on connect — a line like *"This is the agent's notebook: record session summaries, decisions and learned facts; keep notes short and one topic per document."* teaches the agent how you want notes written, with no per-client prompt.

## Web chat

The home page can answer questions **from your documents**: pin one or more knowledge sources, ask, and the answer streams in together with the references it used. Configuration lives in the config file's `chat` section:

```jsonc
"chat": {
  "enabled": true,                                   // off by default — the home page renders without it
  "chatModel": {                                     // the LLM that writes the answers
    "provider": "ollama",                            // or "openai" (any OpenAI-compatible API + apiKey)
    "url": "http://localhost:11434",
    "model": "qwen2.5-coder"
  },
  "anonymousChat": false,                            // true = visitors may chat without signing in (public sources only)
  "historyLength": 6,                                // memory: the last 3 questions + answers
  "mode": "rag"                                      // "rag" (default): retrieve + answer; "tools": let the model call the source tools
}
```

- With `rag` (default), every question runs a hybrid search over the pinned sources first; the answer is grounded in what was found. Works with any chat model.
- With `tools`, the model drives the same read-only tools an MCP client would use and answers from them (needs a tool-capable model).
- The chat is stateless: the transcript lives in your browser, the **Clear** button wipes it, nothing is stored server-side.

## Configuration

One config file, fully commented — copy [config.example.jsonc](config.example.jsonc) and keep what you need. gresy looks for it at `GRESY_CONFIG` → `./config.jsonc` → `./config.json` → the platform config dir (`%APPDATA%\gresy\` on Windows, `~/.config/gresy/` otherwise). Every field is optional; `GRESY_*` environment variables override file values one by one (full list in [Environment variables](#environment-variables)).

The fields you'll actually touch:

| Field | What it does |
| --- | --- |
| `databaseUrl` | your PostgreSQL connection string |
| `embeddingModels` | your embedding provider(s); each knowledge source picks one and keeps it for life |
| `port` / `host` | where the server listens (default `8080`, all interfaces) |
| `uiDist` | where the built web UI lives — set it to serve the UI at `/` (omit = API only) |
| `chat` | the home-page web chat (off unless enabled) |
| `mcpDiscovery` | who can list MCP endpoints at `GET /mcp`: `public` (default), `all`, `off` |
| `searchMode` | default search strategy: `auto` (default), `hybrid`, `vector`, `keyword` |
| `jwtSecret` | set it in production so sign-ins survive restarts |

Two behaviors worth knowing:

- **The embedding model is chosen per source and permanent for that source.** Switching a model's URL or API key later is free; changing its dimension is not — sources stamped with it must be re-fed. gresy warns loudly rather than serving mixed vectors.
- **Logging just works**: errors go to a rotating log file (`%LOCALAPPDATA%\gresy\logs\gresy.log` on Windows, `~/.local/state/gresy/gresy.log` elsewhere, or point `logFile` anywhere) — every failed request has an id you can find in there. Secrets never land in the log.

## Environment variables

| Variable | Purpose |
| --- | --- |
| `GRESY_CONFIG` | explicit config path (`config.jsonc` / `config.json`) |
| `GRESY_DATABASE_URL` | Postgres connection string |
| `GRESY_DATABASE_SCHEMA` | Postgres schema holding all tables (default `public`) |
| `GRESY_EMBEDDING_MODELS` | the embedding model registry as one JSON object (overrides the file map wholesale) |
| `GRESY_PORT` / `GRESY_HOST` | listen address |
| `GRESY_SEARCH_MODE` | `auto` (default) / `hybrid` / `vector` / `keyword` |
| `GRESY_MCP_DISCOVERY` | `public` (default) / `off` / `all` — MCP endpoint discovery at `GET /mcp` |
| `GRESY_CHAT` / `GRESY_CHAT_ENABLED` / `GRESY_CHAT_MODEL` / `GRESY_CHAT_ANONYMOUS` / `GRESY_CHAT_HISTORY_LENGTH` / `GRESY_CHAT_MODE` | the chat section and its fields (JSON objects where noted) |
| `GRESY_STRICT_STARTUP` | make an unreachable embedding provider fatal at boot (default: warning) |
| `GRESY_JWT_SECRET` | fixed JWT secret (sessions survive restarts) |
| `GRESY_LOG_FILE` / `GRESY_LOG_LEVEL` / `GRESY_LOG_MAX_SIZE` / `GRESY_LOG_MAX_FILES` | log file location and rotation |

## Deployment

- Build (`npm run build`, plus `npm run build:ui` for the web UI) → the server is a single `server/dist/main.js`; run it with Node directly or under any process manager / service (systemd, NSSM, pm2, …) that can set the two or three `GRESY_*` env vars above.
- Works on a local machine (loopback) or a remote server (LAN/VPN/reverse proxy). `/health` for monitoring; sign-ins need a fixed `jwtSecret` in production.
- Serve the web UI from the same process by pointing `uiDist` at the built `ui/dist`; otherwise the server is API-only and the UI runs separately in dev.
- Run one instance per deployment (feed-job progress is kept in memory).

## For API users

Everything the UI does is also a documented HTTP API — open **`/docs`** on your instance for the interactive reference (raw OpenAPI at `/docs-json`). Two conventions: reads are GET, writes are POST (`.../update`, `.../rename`, `.../delete`, `.../prune`, `.../password`, `.../permissions`), and everything lives under `/v1`.

## Development

```sh
npm install          # repo root (npm workspaces: server + ui)
npm run build        # server bundle
npm run build:ui     # web UI bundle
npm run typecheck    # server + ui
npm test             # all suites (DB tests skip gracefully without Postgres)
npm run dev          # server from source
npm run dev:ui       # web UI dev server (proxies the API to :8080)
```

The development specification — architecture rules, database layout, conventions and gotchas for working on this repo — lives in [AGENTS.md](AGENTS.md).

## License

[MIT](LICENSE) — gresy is free and open source. Issues and PRs are welcome at [gresy/issues](https://github.com/fkdp06/gresy/issues).

## Contributors - THANK YOU

`gresy` is built on top of these great projects and tools:

| Contributor | Description |
| --- | --- |
| [Fastify](https://fastify.dev) | Fast and low overhead web framework for Node.js |
| [PostgreSQL](https://www.postgresql.org) | The world's most advanced open source database |
| [pgvector](https://github.com/pgvector/pgvector) | Open-source vector similarity search for Postgres |
| [Zod](https://zod.dev) | TypeScript-first schema validation library with static type inference |
| [OpenVue](https://openvue.dev) | Vue 3 UI component library (community PrimeVue fork) powering the web UI |
| [UnoCSS](https://unocss.dev) | The instant on-demand atomic CSS engine |
| [Ollama](https://ollama.com) | The easiest way to automate your work using open models, while keeping your data safe |
| [NanoGPT](https://nano-gpt.com) | Subscription-free, pay-as-you-go access to huge selection of AI models with strict retention policy, privacy and server location |
| [Crawlee](https://crawlee.dev/) | Crawlee helps you build and maintain your crawlers. It's open source, but built by developers who scrape millions of pages every day for a living. |
| [Turndown](https://github.com/mixmark-io/turndown) | An HTML to Markdown converter written in JavaScript |
| [pdf2md](https://github.com/opengovsg/pdf2md) | Amazing JavaScript npm library to parse PDF files and convert them into Markdown |
| [Mammoth](https://github.com/mwilliamson/mammoth.js) | Convert .docx documents, such as those created by Microsoft Word, Google Docs and LibreOffice, and convert them to HTML. |
| [word-extractor](https://github.com/morungos/node-word-extractor) | Read data from Word .doc files (97-2003) in pure Node.js — no Office installation required |
| [office-crypto](https://www.npmjs.com/package/office-crypto) | Decrypt password-protected MS Office files (DOCX/DOC), a TypeScript port of msoffcrypto-tool |
| [epub2](https://www.npmjs.com/package/epub2) | Parse EPUB ebook files in Node.js — metadata, spine order and chapter extraction |
| [pino](https://getpino.io) | Super fast, all natural JSON logger for Node.js |
| [Model Context Protocol](https://modelcontextprotocol.io) | The open standard that connects AI tools to your data |
| [OpenCode](https://opencode.ai) | The open source AI coding agent |
| [OpenChamber](https://openchamber.dev) | Agentic development environment for AI coding across desktop, browser, phone, and VS Code |
| {{ YOU }} | This could be you — issues and PRs welcome at [gresy/issues](https://github.com/fkdp06/gresy/issues) |
