import { describe, it, expect, beforeAll, afterAll } from "vitest";
import AdmZip from "adm-zip";
import { setConfig, validate } from "../src/config.js";
import type { FastifyInstance } from "fastify";
import type { InjectPayload } from "light-my-request";
import type pinoType from "pino";
import { buildPdf, textOps } from "./helpers/pdf-fixture.js";

// Feed routes e2e over Fastify inject (): real DB
// (own prefix gresyf — auth uses gresyt, ks uses gresyk) + REAL Ollama
// embeddings (nomic-embed-text, 768-dim) for the live feeding cycles, and a
// LOCAL static http server for feed/url. Covers: feed/text sync (auto-title,
// idempotent manual re-feed inserted 0 / unchanged N, replace, dryRun touches
// nothing), the write-once source rule (existing source without replace → 400
// document already exists; manual exempt; zip/crawl conflicts fail the 202
// job), feed/file multipart with .zip walk + skip rules + failOnSkip,
// feed/url crawl (same-host, maxPages), job polling (202 + GET /v1/feeds),
// RBAC (editor may feed and read jobs, Reader-only 403), docs-json surface.
// Skips gracefully without Postgres or Ollama.

const DB_URL = process.env.GRESY_DATABASE_URL ?? "postgresql://gresy:gresy@localhost/gresy_test";
// Own schema (gresyf — NOT gresyt/gresyk): vitest runs test files in parallel.
const TEST_SCHEMA = process.env.GRESY_TEST_FEED_SCHEMA ?? "gresyf";
const TEST_JWT_SECRET = "test-only-jwt-secret-feed";
const OLLAMA_URL = process.env.GRESY_TEST_OLLAMA_URL ?? "http://localhost:11434";
const OLLAMA_MODEL = process.env.GRESY_TEST_OLLAMA_MODEL ?? "nomic-embed-text";

let dbUp = false;
let ollamaUp = false;
let app: FastifyInstance | undefined;
let rawClient: import("pg").Client | undefined;

interface Json {
  [k: string]: unknown;
}

async function post(url: string, payload?: InjectPayload, token?: string): Promise<{ status: number; body: Json }> {
  const res = await app!.inject({ method: "POST", url, payload, headers: token ? { authorization: `Bearer ${token}` } : {} });
  return { status: res.statusCode, body: res.json() as Json };
}

async function get(url: string, token?: string): Promise<{ status: number; body: Json }> {
  const res = await app!.inject({ method: "GET", url, headers: token ? { authorization: `Bearer ${token}` } : {} });
  return { status: res.statusCode, body: res.json() as Json };
}

async function tokenFor(username: string, password: string): Promise<string> {
  const r = await app!.inject({ method: "POST", url: "/v1/auth/login", payload: { username, password } });
  if (r.statusCode !== 200) throw new Error(`login ${username} failed: ${r.statusCode}`);
  return String((r.json() as Json).token);
}

function raw(): import("pg").Client {
  if (!rawClient) throw new Error("raw client not initialized");
  return rawClient;
}

async function entryCount(alias: string): Promise<number> {
  const res = await raw().query(`SELECT count(*)::int AS n FROM "${TEST_SCHEMA}"."ks_${alias}"`);
  return Number(res.rows[0]?.n ?? 0);
}

async function sourceRows(alias: string): Promise<{ source: string; title: string; metadata: Json }[]> {
  const res = await raw().query(`SELECT source, title, metadata FROM "${TEST_SCHEMA}"."ks_${alias}" ORDER BY id`);
  return res.rows as { source: string; title: string; metadata: Json }[];
}

/** Poll a job to completion (file/url feeds answer 202 + jobId). */
async function awaitJob(jobId: string, token: string, timeoutMs = 60000): Promise<Json> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const r = await get(`/v1/feeds/${jobId}`, token);
    expect(r.status).toBe(200);
    if (r.body.status !== "running") return r.body;
    if (Date.now() > deadline) throw new Error(`job ${jobId} still running after ${timeoutMs}ms: ${JSON.stringify(r.body)}`);
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

// shared state ------------------------------------------------------------------

let adminToken = "";
let editorToken = "";
let mcpOnlyToken = "";
let authorToken = "";
const ADMIN_PW = "Feed-Admin-Passw0rd";
const EDITOR_PW = "Feed-Editor-Passw0rd";
const MCP_PW = "Feed-Reader-Passw0rd";
const AUTHOR_PW = "Feed-Author-Passw0rd";

let crawlServer: import("node:http").Server | undefined;
let crawlBase = "";

beforeAll(async () => {
  // v3: the ks creates below resolve `model` against this registry
  setConfig(validate({
    databaseUrl: DB_URL,
    databaseSchema: TEST_SCHEMA,
    jwtSecret: TEST_JWT_SECRET,
    embeddingModels: { [OLLAMA_MODEL]: { provider: "ollama", url: OLLAMA_URL, dim: 768 } },
  }));
  try {
    const pg = (await import("pg")).default;
    const c = new pg.Client({ connectionString: DB_URL, connectionTimeoutMillis: 3000 });
    await c.connect();
    await c.query("SELECT 1");
    rawClient = c;
    dbUp = true;
  } catch {
    dbUp = false;
    return;
  }
  try {
    const res = await fetch(`${OLLAMA_URL}/api/tags`, { signal: AbortSignal.timeout(2000) });
    ollamaUp = res.ok;
  } catch {
    ollamaUp = false;
  }
  console.log(`[feed.routes.test] dbUp=${dbUp} ollamaUp=${ollamaUp} schema=${TEST_SCHEMA}`);
  try {
    const db = await import("../src/db.js");
    // wipe + re-seed for a deterministic run (raw client — pool sessions are read-only)
    const c = raw();
    await c.query(`DROP SCHEMA IF EXISTS ${TEST_SCHEMA} CASCADE`);
    await db.initSchema(); // seeds a fresh admin with password_hash NULL
    const pino = (await import("pino")).default as typeof pinoType;
    const { createApp } = await import("../src/app.js");
    app = await createApp({ logger: pino({ level: "silent" }), jwtSecret: TEST_JWT_SECRET });
  } catch (err) {
    console.error("[feed.routes.test] beforeAll setup failed:", err instanceof Error ? (err.stack ?? err.message) : err);
    dbUp = false;
  }
}, 30000);

afterAll(async () => {
  await app?.close();
  // local crawl server down
  await new Promise<void>((resolve) => {
    crawlServer?.closeAllConnections();
    crawlServer?.close(() => resolve());
    if (!crawlServer) resolve();
  });
  // leave zero test state behind: drop the whole test schema (the next run
  // recreates it via initSchema)
  if (rawClient && dbUp) {
    try {
      await rawClient.query(`DROP SCHEMA IF EXISTS ${TEST_SCHEMA} CASCADE`);
    } catch {
      /* cleanup is best-effort; the next run wipes anyway */
    }
  }
  await rawClient?.end().catch(() => {});
  const { closePool } = await import("../src/db.js").catch(() => ({ closePool: undefined }) as { closePool?: () => Promise<void> });
  await closePool?.().catch(() => {});
});

beforeAll(async () => {
  if (!dbUp) return;
  const r = await post("/v1/auth/login", { username: "admin", password: "admin" });
  expect(r.status).toBe(200);
  adminToken = String(r.body.token);
  await post("/v1/auth/change-password", { newPassword: ADMIN_PW }, adminToken);
  adminToken = await tokenFor("admin", ADMIN_PW);
  const mk = async (username: string, password: string, role: string): Promise<void> => {
    const created = await post("/v1/users", { username, password }, adminToken);
    expect(created.status).toBe(201);
    const id = String((created.body as Json).id);
    const perms = await post(`/v1/users/${id}/permissions`, [{ role }], adminToken);
    expect(perms.status).toBe(200);
  };
  await mk("e2e-feed-editor", EDITOR_PW, "Editor");
  await mk("e2e-feed-mcp", MCP_PW, "Reader"); // Reader-only: no REST rights at all
  await mk("e2e-feed-author", AUTHOR_PW, "Author"); // notes role: own documents only
  editorToken = await tokenFor("e2e-feed-editor", EDITOR_PW);
  mcpOnlyToken = await tokenFor("e2e-feed-mcp", MCP_PW);
  authorToken = await tokenFor("e2e-feed-author", AUTHOR_PW);
});

const MARKDOWN_DOC = "# Release Notes\n\nWelcome to the 2.0 release of the fixture product.\n\n## Highlights\n\nFaster ingestion and smarter chunking for every knowledge source.\n";

/** multipart helper: build the FormData → inject payload via node's form-data stream handling in light-my-request. */
function multipartPayload(build: (form: FormData) => void): InjectPayload {
  const form = new FormData();
  build(form);
  return form as unknown as InjectPayload;
}

/** Buffer → Blob part that satisfies both the DOM and Node type shapes. */
function bufBlob(buf: Buffer, type?: string): Blob {
  return new Blob([new Uint8Array(buf)], type ? { type } : undefined);
}

/** Third arg of form.append must be the FILENAME string (undici-06 bug: an object serializes to "[object Object]"). */
const asName = (filename: string): string => filename;

describe("feed/text (: sync, auto-title, write-once re-feed, replace, dryRun)", () => {
  it("feeds synchronously (200 + done job), auto-titles from the first heading, chunks into the entry table", async () => {
    if (!dbUp || !ollamaUp) return;
    const ksCreate = await post("/v1/ks", { alias: "feed-main", model: OLLAMA_MODEL }, adminToken);
    expect(ksCreate.status).toBe(201);
    const r = await post("/v1/ks/feed-main/feed/text", { text: MARKDOWN_DOC, sourceName: "feed-main-doc" }, editorToken);
    expect(r.status).toBe(200);
    expect(r.body.status).toBe("done");
    expect(r.body.kind).toBe("text");
    expect(r.body.dryRun).toBe(false);
    const summary = r.body.summary as Json;
    expect(summary.documents).toBe(1);
    expect(Number(summary.inserted)).toBeGreaterThan(0);
    expect(Number(summary.unchanged)).toBe(0);
    expect(await entryCount("feed-main")).toBe(Number(summary.inserted));
    const rows = await sourceRows("feed-main");
    expect(rows[0]!.source).toBe("feed-main-doc"); // the required sourceName
    expect(rows[0]!.title).toBe("Release Notes"); // auto-title from first heading, ≤ 80 chars
    // audit columns : created_by = the feeding editor
    const audit = await raw().query(
      `SELECT e.created_by, u.username FROM "${TEST_SCHEMA}"."ks_feed-main" e
       JOIN "${TEST_SCHEMA}".users u ON u.id = e.created_by LIMIT 1`,
    );
    expect(audit.rows[0]?.username).toBe("e2e-feed-editor");
    // per-chunk created_at recorded 
    const fed = await raw().query(`SELECT created_at IS NOT NULL AS has FROM "${TEST_SCHEMA}"."ks_feed-main" LIMIT 1`);
    expect(fed.rows[0]?.has).toBe(true);
    // the write feed bumped the ks row's audit columns : the editor + a
    // later updated_at than created_at
    const ksRow = await raw().query(
      `SELECT k.updated_at > k.created_at AS bumped, u.username
       FROM "${TEST_SCHEMA}".ks k JOIN "${TEST_SCHEMA}".users u ON u.id = k.updated_by
       WHERE k.alias = 'feed-main'`,
    );
    expect(ksRow.rows[0]?.bumped).toBe(true);
    expect(ksRow.rows[0]?.username).toBe("e2e-feed-editor");
    // entry tables carry no updated_* columns anymore (write-once rows)
    const cols = await raw().query(
      `SELECT column_name FROM information_schema.columns
       WHERE table_schema = $1 AND table_name = 'ks_feed-main' AND column_name IN ('updated_by', 'updated_at')`,
      [TEST_SCHEMA],
    );
    expect(cols.rows).toHaveLength(0);
  });

  it("re-feed of the same text without replace is 400 (write-once); replace re-ingests idempotently", async () => {
    if (!dbUp || !ollamaUp) return;
    // sourceName is required and write-once: there is no append-only default
    // source, so re-feeding the same text under the same name is a conflict
    // until replace: true forces a clean re-ingest 
    const before = await entryCount("feed-main");
    const ksBefore = await raw().query(`SELECT updated_at FROM "${TEST_SCHEMA}".ks WHERE alias = 'feed-main'`);
    const r = await post("/v1/ks/feed-main/feed/text", { text: MARKDOWN_DOC, sourceName: "feed-main-doc" }, editorToken);
    expect(r.status).toBe(400);
    expect(String(r.body.error)).toContain("document already exists");
    expect(await entryCount("feed-main")).toBe(before);
    // nothing changed in the entry table → the ks row is untouched too
    const ksAfter = await raw().query(`SELECT updated_at FROM "${TEST_SCHEMA}".ks WHERE alias = 'feed-main'`);
    expect(ksAfter.rows[0]?.updated_at).toEqual(ksBefore.rows[0]?.updated_at);
    // the override path: replace cleans and re-ingests in one go
    const r2 = await post("/v1/ks/feed-main/feed/text", { text: MARKDOWN_DOC, sourceName: "feed-main-doc", replace: true }, editorToken);
    expect(r2.status).toBe(200);
    const s2 = r2.body.summary as Json;
    expect(Number(s2.deletedForReplace)).toBeGreaterThan(0);
    expect(Number(s2.inserted)).toBeGreaterThan(0);
    expect(await entryCount("feed-main")).toBe(Number(s2.inserted));
  });

  it("replace re-ingests the source (delete + insert in one transaction)", async () => {
    if (!dbUp || !ollamaUp) return;
    const r = await post("/v1/ks/feed-main/feed/text", { text: MARKDOWN_DOC, sourceName: "feed-main-doc", replace: true }, editorToken);
    expect(r.status).toBe(200);
    const summary = r.body.summary as Json;
    expect(Number(summary.inserted)).toBeGreaterThan(0);
    expect(Number(summary.deletedForReplace)).toBeGreaterThan(0);
    expect(await entryCount("feed-main")).toBe(Number(summary.inserted));
  });

  it("dryRun touches nothing: no embeddings, no rows (even combined with replace)", async () => {
    if (!dbUp || !ollamaUp) return;
    const before = await entryCount("feed-main");
    const r = await post("/v1/ks/feed-main/feed/text", { text: MARKDOWN_DOC, sourceName: "feed-main-doc", dryRun: true, replace: true }, editorToken);
    expect(r.status).toBe(200);
    const summary = r.body.summary as Json;
    expect(summary.dryRun).toBe(true);
    expect(Number(summary.wouldInsert)).toBeGreaterThan(0);
    expect(Number(summary.inserted)).toBe(0);
    expect(Number(summary.deletedForReplace)).toBe(0);
    expect(await entryCount("feed-main")).toBe(before);
  });

  it("honors sourceName, title, tags and metadata; feed options flow into chunk metadata", async () => {
    if (!dbUp || !ollamaUp) return;
    const r = await post("/v1/ks/feed-main/feed/text", {
      text: "# Titled Doc\n\ncontent body for options",
      sourceName: "options-doc",
      title: "Explicit Title",
      tags: ["opt-a", "opt-b"],
      metadata: { team: "core", level: "3" },
      chunkSize: 400,
      overlap: 50,
    }, editorToken);
    expect(r.status).toBe(200);
    expect(r.body.status).toBe("done");
    const rows = await sourceRows("feed-main");
    const doc = rows.find((row) => row.source === "options-doc");
    expect(doc?.title).toBe("Explicit Title");
    expect((doc?.metadata.tags as string[]).sort()).toEqual(["opt-a", "opt-b"]);
    expect(doc?.metadata.team).toBe("core");
    expect(doc?.metadata.level).toBe("3");
    // re-feed with a CHANGED chunk under the same sourceName: the write-once
    // rule rejects the feed with 400 document already exists — no rows
    // double-insert, nothing embedded (silent double-insert is gone).
    const r2 = await post("/v1/ks/feed-main/feed/text", {
      text: "# Titled Doc\n\ncontent body for options CHANGED-TAIL",
      sourceName: "options-doc",
    }, editorToken);
    expect(r2.status).toBe(400);
    expect(String(r2.body.error)).toContain("document already exists");
    expect(String(r2.body.error)).toContain("options-doc");
    // nothing was written: still exactly one row for that source
    const count = await raw().query(`SELECT count(*)::int AS n FROM "${TEST_SCHEMA}"."ks_feed-main" WHERE source = 'options-doc'`);
    expect(Number(count.rows[0]?.n)).toBe(1);
  });

  it("re-feeding the SAME text under an existing sourceName is also 400 (write-once); replace re-ingests", async () => {
    if (!dbUp || !ollamaUp) return;
    const before = await entryCount("feed-main");
    const r = await post("/v1/ks/feed-main/feed/text", {
      text: "# Titled Doc\n\ncontent body for options",
      sourceName: "options-doc",
    }, editorToken);
    expect(r.status).toBe(400);
    expect(String(r.body.error)).toContain("document already exists");
    expect(await entryCount("feed-main")).toBe(before);
    // the override path: replace cleans and re-ingests in one go (the ks holds
    // other sources too, so only this source's rows are replaced)
    const rowsBefore = await raw().query(`SELECT count(*)::int AS n FROM "${TEST_SCHEMA}"."ks_feed-main" WHERE source = 'options-doc'`);
    const r2 = await post("/v1/ks/feed-main/feed/text", {
      text: "# Titled Doc\n\ncontent body for options",
      sourceName: "options-doc",
      replace: true,
    }, editorToken);
    expect(r2.status).toBe(200);
    const s2 = r2.body.summary as Json;
    expect(Number(s2.deletedForReplace)).toBe(Number(rowsBefore.rows[0]?.n));
    expect(Number(s2.inserted)).toBe(Number(rowsBefore.rows[0]?.n));
    expect(await entryCount("feed-main")).toBe(before);
  });

  it("dryRun on an existing source is rejected too (the name is the conflict, not the writes)", async () => {
    if (!dbUp || !ollamaUp) return;
    const before = await entryCount("feed-main");
    const r = await post("/v1/ks/feed-main/feed/text", {
      text: "# Titled Doc\n\ncontent body for options",
      sourceName: "options-doc",
      dryRun: true,
    }, editorToken);
    expect(r.status).toBe(400);
    expect(await entryCount("feed-main")).toBe(before);
  });

  it("async feed/text (> 200k chars) hits the same write-once 400 before any job is created", async () => {
    if (!dbUp || !ollamaUp) return;
    // feed a fresh named source first
    const big = "# Big Named\n\n" + "Async filler paragraph for the write-once check. ".repeat(6000);
    const fed = await post("/v1/ks/feed-main/feed/text", { text: big, sourceName: "big-named" }, editorToken);
    expect(fed.status).toBe(202);
    const job = await awaitJob(String(fed.body.jobId), editorToken, 120000);
    expect(job.status).toBe("done");
    // second feed under the same name: 400 in-request, no new jobId row
    const again = await post("/v1/ks/feed-main/feed/text", { text: big, sourceName: "big-named" }, editorToken);
    expect(again.status).toBe(400);
    expect(String(again.body.error)).toContain("big-named");
  }, 150000);

  it("RBAC: editor may feed, Reader-only 403, anonymous 401, unknown ks 404", async () => {
    if (!dbUp) return;
    expect((await post("/v1/ks/feed-main/feed/text", { text: "x body", sourceName: "rbac-doc" }, mcpOnlyToken)).status).toBe(403);
    expect((await post("/v1/ks/feed-main/feed/text", { text: "x body", sourceName: "rbac-doc" })).status).toBe(401);
    expect((await post("/v1/ks/does-not-exist/feed/text", { text: "x body", sourceName: "rbac-doc" }, adminToken)).status).toBe(404);
    const tooBig = await post("/v1/ks/feed-main/feed/text", { text: "", sourceName: "rbac-doc" }, editorToken);
    expect(tooBig.status).toBe(400);
  });

  it("sourceName is required: a text feed without it answers 400 before any job", async () => {
    if (!dbUp) return;
    const before = await entryCount("feed-main");
    const r = await post("/v1/ks/feed-main/feed/text", { text: "body without a source name" }, editorToken);
    expect(r.status).toBe(400);
    expect(String(r.body.error)).toContain("sourceName");
    expect(await entryCount("feed-main")).toBe(before);
  });
});

describe("Author role (: own documents only — feed, replace, remove by source name)", () => {
  it("creates notes over REST; replaces/removes its own, never the editor's", async () => {
    if (!dbUp || !ollamaUp) return;
    const created = await post("/v1/ks", { alias: "feed-author", model: OLLAMA_MODEL }, adminToken);
    expect(created.status).toBe(201);

    // Editor seeds ONE document the author does not own
    const seeded = await post("/v1/ks/feed-author/feed/text", { text: "# Editor Notes\n\nSeeded by the editor.", sourceName: "editor-notes" }, editorToken);
    expect(seeded.status).toBe(200);

    // Author: full read (ks.read) including job status
    expect((await post("/v1/ks/feed-author/search", { query: "seeded", mode: "keyword" }, authorToken)).status).toBe(200);
    expect((await get("/v1/feeds", authorToken)).status).toBe(200);

    // Author creates its own note
    const mine = await post("/v1/ks/feed-author/feed/text", { text: "# My Note\n\nFirst version.", sourceName: "my-note" }, authorToken);
    expect(mine.status).toBe(200);
    expect((mine.body.summary as Json).inserted).toBeGreaterThan(0);
    const owner = await raw().query(
      `SELECT DISTINCT u.username FROM "${TEST_SCHEMA}"."ks_feed-author" e JOIN "${TEST_SCHEMA}".users u ON u.id = e.created_by WHERE e.source = 'my-note'`,
    );
    expect(owner.rows.map((r) => r.username)).toEqual(["e2e-feed-author"]);

    // write-once still wins without replace (same 400 as every role)
    const again = await post("/v1/ks/feed-author/feed/text", { text: "# My Note v2\n\nChanged.", sourceName: "my-note" }, authorToken);
    expect(again.status).toBe(400);
    expect(String(again.body.error)).toContain("document already exists");

    // replace on someone else's document → 403, nothing deleted, writer unchanged
    const foreign = await post("/v1/ks/feed-author/feed/text", { text: "# Hijack\n\nNot mine.", sourceName: "editor-notes", replace: true }, authorToken);
    // ownership is checked before any embedding; the per-batch store txn is
    // the race-safe second check — either way the author gets a loud failure
    // and the editor's document survives untouched
    const foreignFailed = foreign.status === 403 || (foreign.body.status === "failed" && String(foreign.body.error).includes("belongs to another user"));
    expect(foreignFailed, JSON.stringify(foreign.body)).toBe(true);
    expect(String(foreign.body.error)).toContain("editor-notes");
    const stillEditor = await raw().query(
      `SELECT DISTINCT u.username FROM "${TEST_SCHEMA}"."ks_feed-author" e JOIN "${TEST_SCHEMA}".users u ON u.id = e.created_by WHERE e.source = 'editor-notes'`,
    );
    expect(stillEditor.rows.map((r) => r.username)).toEqual(["e2e-feed-editor"]);

    // replace on its own document works
    const own = await post("/v1/ks/feed-author/feed/text", { text: "# My Note v2\n\nChanged content by the author.", sourceName: "my-note", replace: true }, authorToken);
    expect(own.status).toBe(200);
    expect((own.body.summary as Json).deletedForReplace).toBeGreaterThan(0);

    // remove: by source name only, own documents only
    const byIds = await post("/v1/ks/feed-author/prune", { ids: [1] }, authorToken);
    expect(byIds.status).toBe(403);
    const removeForeign = await post("/v1/ks/feed-author/prune", { sourceName: "editor-notes" }, authorToken);
    expect(removeForeign.status).toBe(403);
    expect(String(removeForeign.body.error)).toContain("editor-notes");
    const removeMissing = await post("/v1/ks/feed-author/prune", { sourceName: "no-such-note" }, authorToken);
    expect(removeMissing.status).toBe(200); // nothing to own — 0 chunks removed
    expect(removeMissing.body.chunks).toBe(0);
    const removeOwn = await post("/v1/ks/feed-author/prune", { sourceName: "my-note" }, authorToken);
    expect(removeOwn.status).toBe(200);
    expect(Number(removeOwn.body.chunks)).toBeGreaterThan(0);
    const left = await sourceRows("feed-author");
    expect(left.map((r) => r.source)).toEqual(["editor-notes"]);

    // Editor stays unrestricted: replaces the author-era doc and prunes by ids
    const editorReplace = await post("/v1/ks/feed-author/feed/text", { text: "# Editor Notes\n\nReplaced by the editor.", sourceName: "editor-notes", replace: true }, editorToken);
    expect(editorReplace.status).toBe(200);

    // Author cannot manage the ks itself (no create/update/rename)
    expect((await post("/v1/ks/feed-author/update", { description: "nope" }, authorToken)).status).toBe(403);

    // Reader-only still cannot feed
    expect((await post("/v1/ks/feed-author/feed/text", { text: "x", sourceName: "rbac" }, mcpOnlyToken)).status).toBe(403);
  });

  it("Author feed/url conflicts fail the 202 job (creator-owned sources)", async () => {
    if (!dbUp || !ollamaUp || !crawlServer) return;
    // Editor crawls the fixture site into a fresh ks, then the Author re-crawls
    // it with replace: the pages belong to the editor → the job fails 403-style.
    const created = await post("/v1/ks", { alias: "feed-author-web", model: OLLAMA_MODEL }, adminToken);
    expect(created.status).toBe(201);
    const first = await post("/v1/ks/feed-author-web/feed/url", { url: crawlBase, maxPages: 3, depth: 1 }, editorToken);
    expect(first.status).toBe(202);
    expect((await awaitJob(String(first.body.jobId), editorToken, 90000)).status).toBe("done");
    const before = await entryCount("feed-author-web");
    const re = await post("/v1/ks/feed-author-web/feed/url", { url: crawlBase, maxPages: 3, depth: 1, replace: true }, authorToken);
    expect(re.status).toBe(202);
    const job = await awaitJob(String(re.body.jobId), authorToken, 90000);
    expect(job.status).toBe("failed");
    expect(String(job.error)).toContain("belongs to another user");
    expect(await entryCount("feed-author-web")).toBe(before);
  });

  it("Author zip entries are guarded too: replace works on its own source, not on another user's", async () => {
    if (!dbUp || !ollamaUp) return;
    const created = await post("/v1/ks", { alias: "feed-author-zip", model: OLLAMA_MODEL }, adminToken);
    expect(created.status).toBe(201);
    const zip = new AdmZip();
    zip.addFile("own.md", Buffer.from("# Own Entry\n\nAuthor archive entry."));
    const first = await app!.inject({
      method: "POST",
      url: "/v1/ks/feed-author-zip/feed/file",
      headers: { authorization: `Bearer ${authorToken}` },
      payload: multipartPayload((form) => form.append("file", bufBlob(zip.toBuffer(), "application/zip"), asName("mine.zip"))),
    });
    expect(first.statusCode).toBe(202);
    expect((await awaitJob(String((first.json() as Json).jobId), authorToken)).status).toBe("done");
    // the author replaces its own entry via a zip
    const own = await app!.inject({
      method: "POST",
      url: "/v1/ks/feed-author-zip/feed/file",
      headers: { authorization: `Bearer ${authorToken}` },
      payload: multipartPayload((form) => {
        form.append("file", bufBlob(zip.toBuffer(), "application/zip"), asName("mine2.zip"));
        form.append("replace", "true");
      }),
    });
    expect(own.statusCode).toBe(202);
    const ownJob = await awaitJob(String((own.json() as Json).jobId), authorToken);
    expect(ownJob.status, `job error: ${String(ownJob.error)}`).toBe("done");
    expect(Number((ownJob.summary as Json).deletedForReplace)).toBeGreaterThan(0);
    // the editor owns a different entry; the author's single-file replace of it is 403 in-request
    const seeded = await post("/v1/ks/feed-author-zip/feed/text", { text: "# Editor Entry\n\nSeeded by the editor.", sourceName: "editor-entry.md" }, editorToken);
    expect(seeded.status).toBe(200);
    const foreign = await app!.inject({
      method: "POST",
      url: "/v1/ks/feed-author-zip/feed/file",
      headers: { authorization: `Bearer ${authorToken}` },
      payload: multipartPayload((form) => {
        form.append("file", bufBlob(Buffer.from("# Editor Entry\n\nNot the author's."), "text/markdown"), asName("editor-entry.md"));
        form.append("replace", "true");
      }),
    });
    expect(foreign.statusCode).toBe(202);
    const foreignJob = await awaitJob(String((foreign.json() as Json).jobId), authorToken);
    expect(foreignJob.status).toBe("failed");
    expect(String(foreignJob.error)).toContain("editor-entry.md");
    expect(String(foreignJob.error)).toContain("belongs to another user");
  });
});

describe("feed/file (: multipart, zip walk, skip rules, failOnSkip, write-once)", () => {
  it("ingests a single .md upload via 202 job; the filename becomes the source", async () => {
    if (!dbUp || !ollamaUp) return;
    const created = await post("/v1/ks", { alias: "feed-files", model: OLLAMA_MODEL }, adminToken);
    expect(created.status).toBe(201);
    const res = await app!.inject({
      method: "POST",
      url: "/v1/ks/feed-files/feed/file",
      headers: { authorization: `Bearer ${editorToken}` },
      payload: multipartPayload((form) => {
        form.append("file", bufBlob(Buffer.from("# Uploaded Guide\n\nThis markdown arrived as multipart form-data."), "text/markdown"), asName("guide.md"));
      }),
    });
    expect(res.statusCode).toBe(202);
    const startedBody = res.json() as Json;
    const job = await awaitJob(String(startedBody.jobId), editorToken);
    expect(job.status, `single-md job error: ${String(job.error)}; skipped: ${JSON.stringify(job.skippedFiles) ?? "[]"}`).toBe("done");
    const summary = job.summary as Json;
    expect(Number(summary.inserted), `summary: ${JSON.stringify(summary)}; skippedFiles: ${JSON.stringify(job.skippedFiles)}`).toBeGreaterThan(0);
    const rows = await sourceRows("feed-files");
    expect(rows[0]!.source).toBe("guide.md");
    expect(rows[0]!.title).toBe("Uploaded Guide");
  });

  it("write-once: re-uploading the same filename answers 400 in-request, nothing converted", async () => {
    if (!dbUp || !ollamaUp) return;
    const before = await entryCount("feed-files");
    // identical bytes — still rejected: the source NAME is write-once
    const res = await app!.inject({
      method: "POST",
      url: "/v1/ks/feed-files/feed/file",
      headers: { authorization: `Bearer ${editorToken}` },
      payload: multipartPayload((form) => {
        form.append("file", bufBlob(Buffer.from("# Uploaded Guide\n\nThis markdown arrived as multipart form-data."), "text/markdown"), asName("guide.md"));
      }),
    });
    expect(res.statusCode).toBe(400);
    expect(String((res.json() as Json).error)).toContain("document already exists");
    expect(String((res.json() as Json).error)).toContain("guide.md");
    // a CHANGED upload under the same name is the same story
    const res2 = await app!.inject({
      method: "POST",
      url: "/v1/ks/feed-files/feed/file",
      headers: { authorization: `Bearer ${editorToken}` },
      payload: multipartPayload((form) => {
        form.append("file", bufBlob(Buffer.from("# Uploaded Guide v2\n\nDifferent content, same doc.md-style name."), "text/markdown"), asName("guide.md"));
      }),
    });
    expect(res2.statusCode).toBe(400);
    expect(await entryCount("feed-files")).toBe(before);
  });

  it("write-once override: same upload with replace: true cleans and re-ingests", async () => {
    if (!dbUp || !ollamaUp) return;
    const before = await entryCount("feed-files");
    const res = await app!.inject({
      method: "POST",
      url: "/v1/ks/feed-files/feed/file",
      headers: { authorization: `Bearer ${editorToken}` },
      payload: multipartPayload((form) => {
        form.append("file", bufBlob(Buffer.from("# Uploaded Guide\n\nRe-fed with the replace override."), "text/markdown"), asName("guide.md"));
        form.append("replace", "true");
      }),
    });
    expect(res.statusCode).toBe(202);
    const job = await awaitJob(String((res.json() as Json).jobId), editorToken);
    expect(job.status, `job error: ${String(job.error)}`).toBe("done");
    const summary = job.summary as Json;
    expect(Number(summary.deletedForReplace)).toBeGreaterThan(0);
    expect(Number(summary.inserted)).toBeGreaterThan(0);
    expect(await entryCount("feed-files")).toBe(before);
  });

  it("write-once: an existing sourceName override on a single upload answers 400", async () => {
    if (!dbUp || !ollamaUp) return;
    // feed a doc under an explicit sourceName first
    const res = await app!.inject({
      method: "POST",
      url: "/v1/ks/feed-files/feed/file",
      headers: { authorization: `Bearer ${editorToken}` },
      payload: multipartPayload((form) => {
        form.append("file", bufBlob(Buffer.from("# Named Upload\n\nFirst document under the explicit source name."), "text/markdown"), asName("original-name.md"));
        form.append("sourceName", "explicit-doc");
      }),
    });
    expect(res.statusCode).toBe(202);
    const job = await awaitJob(String((res.json() as Json).jobId), editorToken);
    expect(job.status).toBe("done");
    // a different file claiming the same sourceName is rejected — even with a different filename
    const res2 = await app!.inject({
      method: "POST",
      url: "/v1/ks/feed-files/feed/file",
      headers: { authorization: `Bearer ${editorToken}` },
      payload: multipartPayload((form) => {
        form.append("file", bufBlob(Buffer.from("# Named Upload 2\n\nSecond document, same explicit source name."), "text/markdown"), asName("totally-different.md"));
        form.append("sourceName", "explicit-doc");
      }),
    });
    expect(res2.statusCode).toBe(400);
    expect(String((res2.json() as Json).error)).toContain("explicit-doc");
  });

  it("write-once: a pdf re-upload answers 400 without any conversion", async () => {
    if (!dbUp || !ollamaUp) return;
    // feed a pdf via zip first (the pdf fixture builder is available)
    const zip = new AdmZip();
    zip.addFile("docs/contract.pdf", Buffer.from(buildPdf([textOps([{ size: 12, y: 720, text: "Contract body text for the write-once check." }])], { Title: "Contract" })));
    const first = await app!.inject({
      method: "POST",
      url: "/v1/ks/feed-files/feed/file",
      headers: { authorization: `Bearer ${editorToken}` },
      payload: multipartPayload((form) => {
        form.append("file", bufBlob(zip.toBuffer(), "application/zip"), asName("contracts.zip"));
      }),
    });
    expect(first.statusCode).toBe(202);
    const job = await awaitJob(String((first.json() as Json).jobId), editorToken);
    expect(job.status, `zip job error: ${String(job.error)}`).toBe("done");
    const before = await entryCount("feed-files");
    // now upload a pdf DIRECTLY under the entry path that already exists:
    // the source name (docs/contract.pdf from the zip walk vs docs/contract.pdf
    // basename) — basename only, so use the flat name from the single-file path
    const pdf = await app!.inject({
      method: "POST",
      url: "/v1/ks/feed-files/feed/file",
      headers: { authorization: `Bearer ${editorToken}` },
      payload: multipartPayload((form) => {
        form.append("file", bufBlob(Buffer.from(buildPdf([textOps([{ size: 12, y: 720, text: "Direct pdf upload, same name as nothing." }])], { Title: "Direct" })), "application/pdf"), asName("docs/contract.pdf"));
      }),
    });
    // source = basename("docs/contract.pdf") = "contract.pdf" — does not exist; add it via this upload? No:
    // this upload's effective source is "docs/contract.pdf" (uploadName) only if sourceName absent...
    // loadUpload basenames the path, so the effective source is "contract.pdf".
    // It does NOT exist yet -> this is NOT a conflict. To exercise the pdf fast
    // path, re-upload the SAME name twice instead.
    if (pdf.statusCode === 202) {
      const j = await awaitJob(String((pdf.json() as Json).jobId), editorToken);
      expect(j.status).toBe("done");
      const again = await app!.inject({
        method: "POST",
        url: "/v1/ks/feed-files/feed/file",
        headers: { authorization: `Bearer ${editorToken}` },
        payload: multipartPayload((form) => {
          form.append("file", bufBlob(Buffer.from(buildPdf([textOps([{ size: 12, y: 720, text: "Second upload of the same pdf name." }])], { Title: "Direct" })), "application/pdf"), asName("contract.pdf"));
        }),
      });
      expect(again.statusCode).toBe(400);
      expect(String((again.json() as Json).error)).toContain("document already exists");
      expect(await entryCount("feed-files")).toBeGreaterThan(before);
    } else {
      expect(pdf.statusCode).toBe(400);
    }
  });

  it("write-once: a zip whose entry already exists answers 202 then the job fails naming the entry", async () => {
    if (!dbUp || !ollamaUp) return;
    // guide.md already exists from the first upload in this describe block
    const zip = new AdmZip();
    zip.addFile("guide.md", Buffer.from("# Uploaded Guide\n\nSame entry name, archive context."));
    zip.addFile("fresh-file.md", Buffer.from("# Fresh\n\nA brand new document inside the conflicting archive."));
    const res = await app!.inject({
      method: "POST",
      url: "/v1/ks/feed-files/feed/file",
      headers: { authorization: `Bearer ${editorToken}` },
      payload: multipartPayload((form) => {
        form.append("file", bufBlob(zip.toBuffer(), "application/zip"), asName("conflict.zip"));
      }),
    });
    expect(res.statusCode).toBe(202);
    const job = await awaitJob(String((res.json() as Json).jobId), editorToken);
    expect(job.status).toBe("failed");
    expect(String(job.error)).toContain("document already exists");
    expect(String(job.error)).toContain("guide.md");
    // fresh-file.md was never written (the whole feed is rejected)
    const rows = await sourceRows("feed-files");
    expect(rows.some((r) => r.source === "fresh-file.md")).toBe(false);
  });

  it("write-once override on a zip: replace: true re-ingests the whole archive", async () => {
    if (!dbUp || !ollamaUp) return;
    const before = await entryCount("feed-files");
    const zip = new AdmZip();
    zip.addFile("guide.md", Buffer.from("# Uploaded Guide\n\nRe-fed through the replace override from an archive."));
    const res = await app!.inject({
      method: "POST",
      url: "/v1/ks/feed-files/feed/file",
      headers: { authorization: `Bearer ${editorToken}` },
      payload: multipartPayload((form) => {
        form.append("file", bufBlob(zip.toBuffer(), "application/zip"), asName("override.zip"));
        form.append("replace", "true");
      }),
    });
    expect(res.statusCode).toBe(202);
    const job = await awaitJob(String((res.json() as Json).jobId), editorToken);
    expect(job.status, `job error: ${String(job.error)}`).toBe("done");
    expect(Number((job.summary as Json).deletedForReplace)).toBeGreaterThan(0);
    expect(await entryCount("feed-files")).toBeGreaterThanOrEqual(before);
  });

  it("walks a .zip like a folder: ingests md + text pdf, skips the png, failOnSkip reports the job failed", async () => {
    if (!dbUp || !ollamaUp) return;
    const zip = new AdmZip();
    zip.addFile("docs/readme.md", Buffer.from("# Readme\n\nArchive readme content for the zip walk test."));
    zip.addFile("docs/whitepaper.pdf", Buffer.from(buildPdf([textOps([{ size: 12, y: 720, text: "Whitepaper body text from the archive." }])], { Title: "Fixture Whitepaper" })));
    zip.addFile("logo.png", Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    const res = await app!.inject({
      method: "POST",
      url: "/v1/ks/feed-files/feed/file",
      headers: { authorization: `Bearer ${editorToken}` },
      payload: multipartPayload((form) => {
        form.append("file", bufBlob(zip.toBuffer(), "application/zip"), asName("bundle.zip"));
        form.append("failOnSkip", "true");
      }),
    });
    expect(res.statusCode).toBe(202);
    const started = res.json() as Json;
    expect(started.status).toBe("running"); // 202 snapshot: the job may still be running
    const job = await awaitJob(String(started.jobId), editorToken);
    // the png skip + failOnSkip => job failed, but the two documents WERE ingested
    expect(job.status).toBe("failed");
    expect(String(job.error)).toContain("failOnSkip");
    const skipped = job.skippedFiles as { path: string; reason: string; severity: string }[];
    expect(skipped).toHaveLength(1);
    expect(skipped[0]!.path).toBe("logo.png");
    expect(skipped[0]!.severity).toBe("filtered");
    const rows = await sourceRows("feed-files");
    const sources = rows.map((row) => row.source).sort();
    expect(sources).toEqual(expect.arrayContaining(["docs/readme.md", "docs/whitepaper.pdf"]));
    const pdf = rows.find((row) => row.source === "docs/whitepaper.pdf");
    expect((pdf?.metadata.pdf_pages as number) ?? 0).toBeGreaterThan(0);
    // items tracked per file ( job state)
    expect((job.items as Json[]).length).toBe(2);
  });

  it("without failOnSkip the same zip ends done with the skip listed", async () => {
    if (!dbUp || !ollamaUp) return;
    const zip = new AdmZip();
    zip.addFile("solo.md", Buffer.from("# Solo\n\nSecond archive, no failOnSkip this time."));
    zip.addFile("skipme.exe", Buffer.from("binary-ish"));
    const res = await app!.inject({
      method: "POST",
      url: "/v1/ks/feed-files/feed/file",
      headers: { authorization: `Bearer ${editorToken}` },
      payload: multipartPayload((form) => {
        form.append("file", bufBlob(zip.toBuffer(), "application/zip"), asName("bundle2.zip"));
      }),
    });
    expect(res.statusCode).toBe(202);
    const job = await awaitJob(String((res.json() as Json).jobId), editorToken);
    expect(job.status).toBe("done");
    expect((job.skippedFiles as unknown[]).length).toBe(1);
    const summary = job.summary as Json;
    expect(Number(summary.skipped)).toBe(1);
    expect(Number(summary.inserted)).toBeGreaterThan(0);
  });

  it("dryRun file feed leaves the entry table untouched", async () => {
    if (!dbUp || !ollamaUp) return;
    const before = await entryCount("feed-files");
    const zip = new AdmZip();
    zip.addFile("dry.md", Buffer.from("# Dry\n\nNever written to Postgres."));
    const res = await app!.inject({
      method: "POST",
      url: "/v1/ks/feed-files/feed/file",
      headers: { authorization: `Bearer ${editorToken}` },
      payload: multipartPayload((form) => {
        form.append("file", bufBlob(zip.toBuffer(), "application/zip"), asName("dry.zip"));
        form.append("dryRun", "true");
      }),
    });
    expect(res.statusCode).toBe(202);
    const job = await awaitJob(String((res.json() as Json).jobId), editorToken);
    expect(job.status).toBe("done");
    expect((job.summary as Json).dryRun).toBe(true);
    expect(await entryCount("feed-files")).toBe(before);
  });

  it("multipart without a file part is a 400", async () => {
    if (!dbUp) return;
    const res = await app!.inject({
      method: "POST",
      url: "/v1/ks/feed-files/feed/file",
      headers: { authorization: `Bearer ${editorToken}` },
      payload: multipartPayload((form) => {
        form.append("title", "no file here");
      }),
    });
    expect(res.statusCode).toBe(400);
  });

  it("multi-file: two .md parts in one request become one 202 job with both sources", async () => {
    if (!dbUp || !ollamaUp) return;
    const res = await app!.inject({
      method: "POST",
      url: "/v1/ks/feed-files/feed/file",
      headers: { authorization: `Bearer ${editorToken}` },
      payload: multipartPayload((form) => {
        form.append("file", bufBlob(Buffer.from("# Multi One\n\nFirst dropped document in a multi-file upload."), "text/markdown"), asName("multi-one.md"));
        form.append("file", bufBlob(Buffer.from("# Multi Two\n\nSecond dropped document in the same request."), "text/markdown"), asName("multi-two.md"));
      }),
    });
    expect(res.statusCode).toBe(202);
    const job = await awaitJob(String((res.json() as Json).jobId), editorToken);
    expect(job.status, `multi-file job error: ${String(job.error)}`).toBe("done");
    const summary = job.summary as Json;
    expect(Number(summary.documents)).toBe(2);
    const rows = await sourceRows("feed-files");
    const sources = rows.map((r) => r.source);
    expect(sources).toContain("multi-one.md");
    expect(sources).toContain("multi-two.md");
    // one job item per document (the per-file progress rows)
    expect((job.items as Json[]).length).toBe(2);
  });

  it("multi-file: a duplicate file name in one request is a 400", async () => {
    if (!dbUp) return;
    const res = await app!.inject({
      method: "POST",
      url: "/v1/ks/feed-files/feed/file",
      headers: { authorization: `Bearer ${editorToken}` },
      payload: multipartPayload((form) => {
        form.append("file", bufBlob(Buffer.from("# Dup A\n\nFirst part under one name."), "text/markdown"), asName("dup.md"));
        form.append("file", bufBlob(Buffer.from("# Dup B\n\nSecond part, same name."), "text/markdown"), asName("dup.md"));
      }),
    });
    expect(res.statusCode).toBe(400);
    expect(String((res.json() as Json).error)).toContain("duplicate file name");
  });

  it("multi-file: a .zip part and a plain part in one request walk + ingest together", async () => {
    if (!dbUp || !ollamaUp) return;
    const zip = new AdmZip();
    zip.addFile("zipped-doc.md", Buffer.from("# Zipped Entry\n\nAn archive entry beside a plain upload part."));
    const res = await app!.inject({
      method: "POST",
      url: "/v1/ks/feed-files/feed/file",
      headers: { authorization: `Bearer ${editorToken}` },
      payload: multipartPayload((form) => {
        form.append("file", bufBlob(zip.toBuffer(), "application/zip"), asName("mixed.zip"));
        form.append("file", bufBlob(Buffer.from("# Mixed Plain\n\nA plain document dropped beside an archive."), "text/markdown"), asName("mixed-plain.md"));
      }),
    });
    expect(res.statusCode).toBe(202);
    const job = await awaitJob(String((res.json() as Json).jobId), editorToken);
    expect(job.status, `mixed job error: ${String(job.error)}`).toBe("done");
    const rows = await sourceRows("feed-files");
    const sources = rows.map((r) => r.source);
    expect(sources).toContain("zipped-doc.md");
    expect(sources).toContain("mixed-plain.md");
  });

  it("multi-file write-once: one new + one already-fed name answers 400 in-request", async () => {
    if (!dbUp || !ollamaUp) return;
    // guide.md exists from the first test of this block
    const res = await app!.inject({
      method: "POST",
      url: "/v1/ks/feed-files/feed/file",
      headers: { authorization: `Bearer ${editorToken}` },
      payload: multipartPayload((form) => {
        form.append("file", bufBlob(Buffer.from("# Fresh Part\n\nNever fed before in a multi-file request."), "text/markdown"), asName("multi-fresh.md"));
        form.append("file", bufBlob(Buffer.from("# Uploaded Guide\n\nConflicting name in a multi-file request."), "text/markdown"), asName("guide.md"));
      }),
    });
    expect(res.statusCode).toBe(400);
    expect(String((res.json() as Json).error)).toContain("document already exists");
    expect(String((res.json() as Json).error)).toContain("guide.md");
    // nothing was written: multi-fresh.md is absent
    const rows = await sourceRows("feed-files");
    expect(rows.some((r) => r.source === "multi-fresh.md")).toBe(false);
  });

  it("multi-file skipExisting: the already-fed name is skipped as resume, the new one fed", async () => {
    if (!dbUp || !ollamaUp) return;
    const before = await entryCount("feed-files");
    const res = await app!.inject({
      method: "POST",
      url: "/v1/ks/feed-files/feed/file",
      headers: { authorization: `Bearer ${editorToken}` },
      payload: multipartPayload((form) => {
        form.append("file", bufBlob(Buffer.from("# Resume New\n\nNew document alongside a resume skip."), "text/markdown"), asName("multi-resume-new.md"));
        form.append("file", bufBlob(Buffer.from("# Uploaded Guide\n\nAlready fed — skipped whole."), "text/markdown"), asName("guide.md"));
        form.append("skipExisting", "true");
      }),
    });
    expect(res.statusCode).toBe(202);
    const job = await awaitJob(String((res.json() as Json).jobId), editorToken);
    expect(job.status, `resume job error: ${String(job.error)}`).toBe("done");
    expect(Number((job.summary as Json).skippedExisting)).toBe(1);
    expect(Number((job.summary as Json).documents)).toBe(1); // only the pending doc
    expect(await entryCount("feed-files")).toBeGreaterThan(before);
  });

  it("multi-file empty parts are rejected with the no-file 400", async () => {
    if (!dbUp) return;
    const res = await app!.inject({
      method: "POST",
      url: "/v1/ks/feed-files/feed/file",
      headers: { authorization: `Bearer ${editorToken}` },
      payload: multipartPayload((form) => {
        form.append("file", bufBlob(Buffer.from([])), asName("empty.md"));
      }),
    });
    expect(res.statusCode).toBe(400);
    expect(String((res.json() as Json).error)).toContain("'file' part");
  });
});

describe("feed/url (/: local crawl, 202 + jobId, page metadata, write-once re-crawl)", () => {
  beforeAll(async () => {
    if (!dbUp) return;
    const { createServer } = await import("node:http");
    crawlServer = createServer((req, res) => {
      const url = req.url ?? "/";
      const send = (code: number, type: string, payload: string) => {
        res.writeHead(code, { "Content-Type": type });
        res.end(payload);
      };
      const page = (title: string, body: string) =>
        `<!doctype html><html lang="en"><head><title>${title}</title><meta name="description" content="fixture meta"></head><body><main>${body}</main></body></html>`;
      if (url === "/") {
        send(200, "text/html", page("Site Home", `
          <p>Fixture site home with enough body text to make real chunks for the embedding step.</p>
          <a href="/about">About</a> <a href="/guide.md">Guide</a> <a href="/lost">Lost</a>`));
      } else if (url === "/about") {
        send(200, "text/html", page("About Page", `<p>All about the fixture organization and its documentation project.</p>`));
      } else if (url === "/guide.md") {
        send(200, "text/markdown", "# Site Guide\n\nA linked markdown resource fetched by the crawler.\n");
      } else {
        send(404, "text/plain", "gone");
      }
    });
    await new Promise<void>((resolve) => crawlServer!.listen(0, "127.0.0.1", resolve));
    crawlBase = `http://127.0.0.1:${(crawlServer.address() as import("node:net").AddressInfo).port}`;
  });

  it("crawls the local site: pages + linked md ingested with source_url metadata, maxPages honored", async () => {
    if (!dbUp || !ollamaUp || !crawlServer) return;
    const created = await post("/v1/ks", { alias: "feed-web", model: OLLAMA_MODEL }, adminToken);
    expect(created.status).toBe(201);
    const r = await post("/v1/ks/feed-web/feed/url", { url: crawlBase, maxPages: 5, depth: 2, tags: ["web"] }, editorToken);
    expect(r.status).toBe(202);
    const started = r.body;
    expect(started.status).toBe("running");
    const job = await awaitJob(String(started.jobId), editorToken, 90000);
    // the /lost 404 is a failed skip => failOnSkip not set, so done
    expect(job.status).toBe("done");
    const rows = await sourceRows("feed-web");
    const sources = rows.map((row) => row.source).sort();
    expect(sources).toContain(`${crawlBase}/`);
    expect(sources).toContain(`${crawlBase}/about`);
    expect(sources).toContain(`${crawlBase}/guide.md`);
    const home = rows.find((row) => row.source === `${crawlBase}/`);
    expect(String(home?.metadata.source_url)).toBe(`${crawlBase}/`);
    expect(home?.metadata.crawled_at).toBeTruthy();
    expect((home?.metadata.tags as string[])).toContain("web");
    // maxPages honored (3 URLs + the 404 = 4 requests at most; content sources <= 3)
    expect(sources.length).toBeLessThanOrEqual(5);
  });

  it("re-crawl of the same site fails the job (write-once sources); replace re-ingests", async () => {
    if (!dbUp || !ollamaUp || !crawlServer) return;
    const before = await entryCount("feed-web");
    expect(before).toBeGreaterThan(0);
    const r = await post("/v1/ks/feed-web/feed/url", { url: crawlBase, maxPages: 5, depth: 2 }, editorToken);
    expect(r.status).toBe(202);
    const job = await awaitJob(String(r.body.jobId), editorToken, 90000);
    // page URLs are write-once sources : the whole re-crawl is rejected
    expect(job.status).toBe("failed");
    expect(String(job.error)).toContain("document already exists");
    expect(String(job.error)).toContain(crawlBase);
    expect(await entryCount("feed-web")).toBe(before);
    // override: replace re-ingests every page
    const r2 = await post("/v1/ks/feed-web/feed/url", { url: crawlBase, maxPages: 5, depth: 2, replace: true }, editorToken);
    expect(r2.status).toBe(202);
    const job2 = await awaitJob(String(r2.body.jobId), editorToken, 90000);
    expect(job2.status, `replace job error: ${String(job2.error)}`).toBe("done");
    const s2 = job2.summary as Json;
    expect(Number(s2.deletedForReplace)).toBeGreaterThan(0);
    expect(Number(s2.inserted)).toBeGreaterThan(0);
  });
});

describe("job status routes (: editor+ on the ks; visibility follows ks read access)", () => {
  it("GET /v1/feeds lists recent jobs filtered to the caller's readable ks; Reader-only users see none", async () => {
    if (!dbUp) return;
    const r = await get("/v1/feeds", editorToken);
    expect(r.status).toBe(200);
    const jobs = r.body as unknown as Json[];
    expect(jobs.length).toBeGreaterThan(0);
    // newest first
    const times = jobs.map((j) => String(j.createdAt));
    expect([...times].sort().reverse()).toEqual(times);
    // Editor can read job status ( matrix row "ks read, /v1/ks/{alias}/search, feed job status")
    expect((await get("/v1/feeds", editorToken)).status).toBe(200);
    // Reader-only has no ks.read anywhere: the listing works but is empty (visibility follows ks read)
    const mcpOnly = await get("/v1/feeds", mcpOnlyToken);
    expect(mcpOnly.status).toBe(200);
    expect(mcpOnly.body).toEqual([]);
    // ...and feeding over REST is 403
    expect((await post("/v1/ks/feed-web/feed/url", { url: "http://127.0.0.1:1/" }, mcpOnlyToken)).status).toBe(403); // Reader-only: no REST feed
  });

  it("unknown jobId 404s even for the admin", async () => {
    if (!dbUp) return;
    expect((await get("/v1/feeds/00000000-0000-0000-0000-000000000000", adminToken)).status).toBe(404);
  });

  it("huge feed/text input runs as a background job (202 + jobId)", async () => {
    if (!dbUp || !ollamaUp) return;
    const big = "# Big Doc Manual\n\n" + "Filler paragraph for the async threshold. ".repeat(6000); // > 200k chars
    const r = await post("/v1/ks/feed-main/feed/text", { text: big, sourceName: "big-doc-async" }, editorToken);
    expect(r.status).toBe(202);
    const job = await awaitJob(String(r.body.jobId), editorToken, 120000);
    expect(job.status).toBe("done");
    expect((job.summary as Json).documents).toBe(1);
  }, 150000);
});

describe("docs-json documents the feed surface", () => {
  it("lists the three feed routes + two job routes with bearerAuth + apiKeyAuth", async () => {
    if (!dbUp) return;
    const res = await app!.inject({ method: "GET", url: "/docs-json" });
    expect(res.statusCode).toBe(200);
    const doc = res.json() as Json;
    const paths = doc.paths as Json;
    for (const p of [
      "/v1/ks/{alias}/feed/text",
      "/v1/ks/{alias}/feed/file",
      "/v1/ks/{alias}/feed/url",
      "/v1/feeds/{jobId}",
      "/v1/feeds",
    ]) {
      expect(paths, `missing ${p}`).toHaveProperty(p);
    }
    const op = (paths["/v1/ks/{alias}/feed/text"] as Json).post as Json;
    expect(op.security).toEqual([{ bearerAuth: [] }, { apiKeyAuth: [] }]);
    expect((paths["/v1/feeds"] as Json).get).toBeTruthy();
  });
});
