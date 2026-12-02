import { describe, it, expect, beforeAll, afterAll } from "vitest";
import AdmZip from "adm-zip";
import { setConfig, validate } from "../src/config.js";
import type { FastifyInstance } from "fastify";
import type { InjectPayload } from "light-my-request";
import type pinoType from "pino";
import { buildPdf, textOps } from "./helpers/pdf-fixture.js";

// Feed routes e2e over Fastify inject() (PLAN.md §7 "Feeding", §13): real DB
// (own prefix gresyf — auth uses gresyt, ks uses gresyk) + REAL Ollama
// embeddings (nomic-embed-text, 768-dim) for the live feeding cycles, and a
// LOCAL static http server for feed/url. Covers: feed/text sync (auto-title,
// idempotent re-feed inserted 0 / unchanged N, replace, dryRun touches
// nothing), feed/file multipart with .zip walk + skip rules + failOnSkip,
// feed/url crawl (same-host, maxPages), job polling (202 + GET /v1/feeds),
// RBAC (editor may feed, reader 403, reader sees jobs), docs-json surface.
// Skips gracefully without Postgres or Ollama.

const DB_URL = process.env.GRESY_DATABASE_URL ?? "postgresql://gresy:gresy@localhost/gresy";
// Own prefix (gresyf — NOT gresyt/gresyk): vitest runs test files in parallel.
const TEST_PREFIX = process.env.GRESY_TEST_FEED_TABLE_PREFIX ?? "gresyf";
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
  const res = await raw().query(`SELECT count(*)::int AS n FROM "${TEST_PREFIX}_ks_${alias}"`);
  return Number(res.rows[0]?.n ?? 0);
}

async function sourceRows(alias: string): Promise<{ source: string; title: string; metadata: Json }[]> {
  const res = await raw().query(`SELECT source, title, metadata FROM "${TEST_PREFIX}_ks_${alias}" ORDER BY id`);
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
let readerToken = "";
const ADMIN_PW = "Feed-Admin-Passw0rd";
const EDITOR_PW = "Feed-Editor-Passw0rd";
const READER_PW = "Feed-Reader-Passw0rd";

let crawlServer: import("node:http").Server | undefined;
let crawlBase = "";

beforeAll(async () => {
  setConfig(validate({ databaseUrl: DB_URL, tablePrefix: TEST_PREFIX, jwtSecret: TEST_JWT_SECRET }));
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
  console.log(`[feed.routes.test] dbUp=${dbUp} ollamaUp=${ollamaUp} prefix=${TEST_PREFIX}`);
  try {
    const db = await import("../src/db.js");
    // wipe + re-seed for a deterministic run (raw client — pool sessions are read-only)
    const c = raw();
    await c.query(`DROP TABLE IF EXISTS ${TEST_PREFIX}_user_permissions CASCADE`);
    await c.query(`DROP TABLE IF EXISTS ${TEST_PREFIX}_ks CASCADE`);
    await c.query(`DROP TABLE IF EXISTS ${TEST_PREFIX}_users CASCADE`);
    const tables = await c.query(
      `SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename LIKE '${TEST_PREFIX}\\_ks\\_%'`,
    );
    for (const t of tables.rows as { tablename: string }[]) {
      await c.query(`DROP TABLE IF EXISTS "${t.tablename}" CASCADE`);
    }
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
  // leave zero test ks rows/tables behind
  if (rawClient && dbUp) {
    try {
      const tables = await rawClient.query(
        `SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename LIKE '${TEST_PREFIX}\\_ks\\_%'`,
      );
      for (const t of tables.rows as { tablename: string }[]) {
        await rawClient.query(`DROP TABLE IF EXISTS "${t.tablename}" CASCADE`);
      }
      await rawClient.query(`DELETE FROM ${TEST_PREFIX}_user_permissions`);
      await rawClient.query(`DELETE FROM ${TEST_PREFIX}_ks`);
      await rawClient.query(`DELETE FROM ${TEST_PREFIX}_users`);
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
  const r = await post("/v1/auth/login", { username: "admin", password: "Qwerty12345" });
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
  await mk("e2e-feed-reader", READER_PW, "Reader");
  editorToken = await tokenFor("e2e-feed-editor", EDITOR_PW);
  readerToken = await tokenFor("e2e-feed-reader", READER_PW);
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

describe("feed/text (§7: sync, auto-title, idempotency, replace, dryRun)", () => {
  it("feeds synchronously (200 + done job), auto-titles from the first heading, chunks into the entry table", async () => {
    if (!dbUp || !ollamaUp) return;
    const ksCreate = await post("/v1/ks", { alias: "feed-main", model: OLLAMA_MODEL }, adminToken);
    expect(ksCreate.status).toBe(201);
    const r = await post("/v1/ks/feed-main/feed/text", { text: MARKDOWN_DOC }, editorToken);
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
    expect(rows[0]!.source).toBe("manual"); // default source (§7)
    expect(rows[0]!.title).toBe("Release Notes"); // auto-title from first heading, ≤ 80 chars
    // audit columns (§5): created_by = the feeding editor
    const audit = await raw().query(`SELECT created_by FROM "${TEST_PREFIX}_ks_feed-main" LIMIT 1`);
    expect(audit.rows[0]?.created_by).toBeTruthy();
    // per-chunk created_at recorded (§9)
    const fed = await raw().query(`SELECT created_at IS NOT NULL AS has FROM "${TEST_PREFIX}_ks_feed-main" LIMIT 1`);
    expect(fed.rows[0]?.has).toBe(true);
  });

  it("re-feed of the same text is idempotent: inserted 0, unchanged N", async () => {
    if (!dbUp || !ollamaUp) return;
    const before = await entryCount("feed-main");
    const r = await post("/v1/ks/feed-main/feed/text", { text: MARKDOWN_DOC }, editorToken);
    expect(r.status).toBe(200);
    expect(r.body.status).toBe("done");
    const summary = r.body.summary as Json;
    expect(Number(summary.inserted)).toBe(0);
    expect(Number(summary.unchanged)).toBe(before);
    expect(await entryCount("feed-main")).toBe(before);
  });

  it("replace re-ingests the source (delete + insert in one transaction)", async () => {
    if (!dbUp || !ollamaUp) return;
    const r = await post("/v1/ks/feed-main/feed/text", { text: MARKDOWN_DOC, replace: true }, editorToken);
    expect(r.status).toBe(200);
    const summary = r.body.summary as Json;
    expect(Number(summary.inserted)).toBeGreaterThan(0);
    expect(Number(summary.deletedForReplace)).toBeGreaterThan(0);
    expect(await entryCount("feed-main")).toBe(Number(summary.inserted));
  });

  it("dryRun touches nothing: no embeddings, no rows (even combined with replace)", async () => {
    if (!dbUp || !ollamaUp) return;
    const before = await entryCount("feed-main");
    const r = await post("/v1/ks/feed-main/feed/text", { text: MARKDOWN_DOC, dryRun: true, replace: true }, editorToken);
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
    // re-feed with a CHANGED chunk: only the changed chunk is re-embedded.
    // The first feed produced 1 chunk for a 34-char doc (chunkSize 400), so
    // the changed tail lands on the SAME chunk_index — meaning inserted=0,
    // unchanged=0 on the idempotency check (same index, different hash), and
    // the insert overwrites nothing... Postgres would double-insert. Verify
    // the documented behavior: changed chunk at an existing index is skipped
    // by the in-txn re-check only when the hash matches; a hash change at the
    // same index inserts a second row for that index. gresmcp behaves the
    // same way (no unique constraint). Assert the summary exactly.
    const r2 = await post("/v1/ks/feed-main/feed/text", {
      text: "# Titled Doc\n\ncontent body for options CHANGED-TAIL",
      sourceName: "options-doc",
    }, editorToken);
    const s2 = r2.body.summary as Json;
    // 1 chunk total: hash differs from stored => re-embedded + re-inserted
    expect(Number(s2.inserted)).toBe(1);
    expect(Number(s2.unchanged)).toBe(0);
    // total rows for that source: original + changed (no unique constraint)
    const count = await raw().query(`SELECT count(*)::int AS n FROM "${TEST_PREFIX}_ks_feed-main" WHERE source = 'options-doc'`);
    expect(Number(count.rows[0]?.n)).toBe(2);
  });

  it("RBAC: editor may feed, reader 403, anonymous 401, unknown ks 404", async () => {
    if (!dbUp) return;
    expect((await post("/v1/ks/feed-main/feed/text", { text: "x body" }, readerToken)).status).toBe(403);
    expect((await post("/v1/ks/feed-main/feed/text", { text: "x body" })).status).toBe(401);
    expect((await post("/v1/ks/does-not-exist/feed/text", { text: "x body" }, adminToken)).status).toBe(404);
    const tooBig = await post("/v1/ks/feed-main/feed/text", { text: "" }, editorToken);
    expect(tooBig.status).toBe(400);
  });
});

describe("feed/file (§7: multipart, zip walk, skip rules, failOnSkip)", () => {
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
    // items tracked per file (§12 job state)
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
});

describe("feed/url (§7/§9: local crawl, 202 + jobId, page metadata)", () => {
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

  it("re-crawl of the same site is idempotent (sources keyed by URL)", async () => {
    if (!dbUp || !ollamaUp || !crawlServer) return;
    const before = await entryCount("feed-web");
    const r = await post("/v1/ks/feed-web/feed/url", { url: crawlBase, maxPages: 5, depth: 2 }, editorToken);
    expect(r.status).toBe(202);
    const job = await awaitJob(String(r.body.jobId), editorToken, 90000);
    expect(job.status).toBe("done");
    const summary = job.summary as Json;
    expect(Number(summary.inserted)).toBe(0);
    expect(Number(summary.unchanged)).toBe(before);
    expect(await entryCount("feed-web")).toBe(before);
  });
});

describe("job status routes (§6: reader+ on the ks; visibility follows ks read access)", () => {
  it("GET /v1/feeds lists recent jobs; reader sees them; per-ks scoping hides others' jobs", async () => {
    if (!dbUp) return;
    const r = await get("/v1/feeds", editorToken);
    expect(r.status).toBe(200);
    const jobs = r.body as unknown as Json[];
    expect(jobs.length).toBeGreaterThan(0);
    // newest first
    const times = jobs.map((j) => String(j.createdAt));
    expect([...times].sort().reverse()).toEqual(times);
    // reader can read job status (§6 matrix row "ks read, /v1/search, feed job status")
    const rr = await get("/v1/feeds", readerToken);
    expect(rr.status).toBe(200);
    // reader can still FEED nothing
    expect((await post("/v1/ks/feed-web/feed/url", { url: "http://127.0.0.1:1/" }, readerToken)).status).toBe(403);
  });

  it("unknown jobId 404s even for the admin", async () => {
    if (!dbUp) return;
    expect((await get("/v1/feeds/00000000-0000-0000-0000-000000000000", adminToken)).status).toBe(404);
  });

  it("huge feed/text input runs as a background job (202 + jobId)", async () => {
    if (!dbUp || !ollamaUp) return;
    const big = "# Big Doc\n\n" + "Filler paragraph for the async threshold. ".repeat(6000); // > 200k chars
    const r = await post("/v1/ks/feed-main/feed/text", { text: big }, editorToken);
    expect(r.status).toBe(202);
    const job = await awaitJob(String(r.body.jobId), editorToken, 120000);
    expect(job.status).toBe("done");
    expect((job.summary as Json).documents).toBe(1);
  }, 150000);
});

describe("docs-json documents the feed surface", () => {
  it("lists the three feed routes + two job routes with bearerAuth", async () => {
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
    expect(op.security).toEqual([{ bearerAuth: [] }]);
    expect((paths["/v1/feeds"] as Json).get).toBeTruthy();
  });
});
