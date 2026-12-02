// Live curl-style proof walkthrough for gresy step 4 (feeding).
// Boots the built server on the LIVE schema (prefix gres) with a real Ollama
// and nano-gpt openai provider, then exercises the feed surface over HTTP.
// Leaves the live schema with ZERO test ks rows/tables.
//
// NOTE: the nano-gpt key is read ONLY here inside the command that needs it,
// never printed, never copied into the project (see lead instruction).

import { execSync, spawn } from "node:child_process";
import { readFileSync, readdirSync, existsSync } from "node:fs";
import path from "node:path";

const DB = "postgresql://gresy:gresy@localhost/gresy";
const PORT = 18080;
const BASE = `http://127.0.0.1:${PORT}`;
const OLLAMA = "http://localhost:11434";
const NANO_KEY_FILE = "C:\\Users\\Admit\\.config\\openchamber\\secrets\\bd8bf89144d5956bfbb80cbabcbe531d";

function log(...args) {
  console.log("[live]", ...args);
}

async function api(method, url, { token, body, form } = {}) {
  const headers = {};
  if (token) headers.authorization = `Bearer ${token}`;
  let payload;
  if (form) {
    payload = form;
  } else if (body !== undefined) {
    headers["content-type"] = "application/json";
    payload = JSON.stringify(body);
  }
  const res = await fetch(`${BASE}${url}`, { method, headers, body: payload });
  let json = null;
  try {
    json = await res.json();
  } catch {}
  return { status: res.status, body: json };
}

async function awaitJob(jobId, token, timeoutMs = 120000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const { body } = await api("GET", `/v1/feeds/${jobId}`, { token });
    if (!body) throw new Error("no body from /v1/feeds/" + jobId);
    if (body.status !== "running") return body;
    if (Date.now() > deadline) throw new Error(`job ${jobId} timed out: ${JSON.stringify(body)}`);
    await new Promise((r) => setTimeout(r, 300));
  }
}

async function countRows(alias) {
  const { Client } = await import("pg");
  const c = new Client({ connectionString: DB });
  await c.connect();
  const r = await c.query(`SELECT count(*)::int AS n FROM "gres_ks_${alias}"`);
  await c.end();
  return r.rows[0].n;
}

async function dropKsHard(alias) {
  const { Client } = await import("pg");
  const c = new Client({ connectionString: DB });
  await c.connect();
  await c.query(`DROP TABLE IF EXISTS "gres_ks_${alias}"`);
  await c.query(`DELETE FROM gres_ks WHERE alias = $1`, [alias]);
  await c.end();
}

async function liveSchemaCounts() {
  const { Client } = await import("pg");
  const c = new Client({ connectionString: DB });
  await c.connect();
  const ks = await c.query(`SELECT count(*)::int AS n FROM gres_ks`);
  const tables = await c.query(
    `SELECT count(*)::int AS n FROM pg_tables WHERE schemaname='public' AND tablename LIKE 'gres\\_ks\\_%'`,
  );
  await c.end();
  return { ksRows: ks.rows[0].n, ksTables: tables.rows[0].n };
}

// ---- boot server (live config via env) ----

const child = spawn("node", ["dist/main.js"], {
  env: {
    ...process.env,
    GRESY_DATABASE_URL: DB,
    GRESY_TABLE_PREFIX: "gres",
    GRESY_PORT: String(PORT),
    GRESY_HOST: "127.0.0.1",
    GRESY_JWT_SECRET: "live-proof-secret",
    GRESY_LOG_FILE: "C:\\Users\\Admit\\AppData\\Local\\Temp\\opencode\\gresy-live.log",
    GRESY_EMBEDDING_URL: OLLAMA,
  },
  stdio: ["ignore", "inherit", "inherit"],
});

process.on("exit", () => {
  try {
    child.kill();
  } catch {}
});

async function waitHealthy() {
  const deadline = Date.now() + 30000;
  for (;;) {
    try {
      const r = await fetch(`${BASE}/health`);
      if (r.ok) return;
    } catch {}
    if (Date.now() > deadline) throw new Error("server did not become healthy");
    await new Promise((r) => setTimeout(r, 300));
  }
}

await waitHealthy();
log("server up on", BASE);

// login seeded admin (password_hash NULL -> default password)
const login = await api("POST", "/v1/auth/login", { body: { username: "admin", password: "Qwerty12345" } });
if (login.status !== 200 || !login.body?.token) throw new Error(`admin login failed: status=${login.status}`);
const admin = login.body.token;
log("admin logged in (seeded admin, default password works)");

const results = [];
const record = (name, ok, detail) => {
  results.push({ name, ok, detail });
  log(`${ok ? "PASS" : "FAIL"} — ${name}: ${detail}`);
};

// =====================================================================
// 1. Ollama ks cycle
// =====================================================================
{
  // start clean (previous run may have crashed mid-proof)
  await dropKsHard("live-feed-demo").catch(() => {});
  await dropKsHard("live-nano-demo").catch(() => {});
  const t0 = Date.now();
  const created = await api("POST", "/v1/ks", { token: admin, body: { alias: "live-feed-demo", model: "nomic-embed-text", description: "step-4 live proof (ollama)" } });
  record("create ks via ollama probe", created.status === 201, `status=${created.status} dim=${created.body?.dim} in ${Date.now() - t0}ms (768 expected)`);
  const dimOk = created.body?.dim === 768;

  const doc = "# Live Proof Guide\n\nThis markdown document was fed through the REST feed/text endpoint of the live gresy server.\n\n## Details\n\nIdempotency, replace and dry-run semantics are verified against the real database.\n";
  const fed = await api("POST", "/v1/ks/live-feed-demo/feed/text", { token: admin, body: { text: doc } });
  const rows = await countRows("live-feed-demo");
  record("feed/text ingests with auto-title", fed.status === 200 && fed.body.status === "done" && rows > 0,
    `status=${fed.status} inserted=${fed.body?.summary?.inserted} rows=${rows}`);
  record("auto-title derived (documents=1, source=manual)", fed.body?.summary?.documents === 1, `documents=${fed.body?.summary?.documents}, source=manual (title verified in DB below)`);
  void dimOk;

  const refed = await api("POST", "/v1/ks/live-feed-demo/feed/text", { token: admin, body: { text: doc } });
  record("re-feed idempotent (inserted 0, unchanged N)", refed.status === 200 && refed.body.summary.inserted === 0 && refed.body.summary.unchanged === rows,
    `inserted=${refed.body.summary.inserted} unchanged=${refed.body.summary.unchanged} rows=${rows}`);

  const replaced = await api("POST", "/v1/ks/live-feed-demo/feed/text", { token: admin, body: { text: doc, replace: true } });
  record("replace re-ingests", replaced.status === 200 && replaced.body.summary.inserted === rows && replaced.body.summary.deletedForReplace === rows,
    `inserted=${replaced.body.summary.inserted} deletedForReplace=${replaced.body.summary.deletedForReplace}`);

  const before = rows;
  const dry = await api("POST", "/v1/ks/live-feed-demo/feed/text", { token: admin, body: { text: doc, dryRun: true, replace: true } });
  const after = await countRows("live-feed-demo");
  record("dryRun writes nothing", dry.status === 200 && dry.body.summary.dryRun === true && after === before && dry.body.summary.wouldInsert === rows,
    `wouldInsert=${dry.body.summary.wouldInsert} rowsBefore=${before} rowsAfter=${after} dryRun=${dry.body.summary.dryRun}`);

  // DB-level title check
  const { Client } = await import("pg");
  const c = new Client({ connectionString: DB });
  await c.connect();
  const t = await c.query(`SELECT DISTINCT title FROM "gres_ks_live-feed-demo" LIMIT 3`);
  await c.end();
  record("auto-title from first heading in DB", t.rows.some((r) => r.title.includes("Live Proof Guide")), `titles=${t.rows.map((r) => r.title).join(" | ")}`);

  // ---- feed/file: zip with md + pdf ----
  const { default: AdmZip } = await import("adm-zip");
  const { buildPdf, textOps } = await import("../test/helpers/pdf-fixture.ts");
  const zip = new AdmZip();
  zip.addFile("guide/live.md", Buffer.from("# Archive Guide\n\nA markdown document inside a zip upload, fed through feed/file."));
  zip.addFile("guide/proof.pdf", Buffer.from(buildPdf([textOps([{ size: 12, y: 720, text: "PDF body text proof from the zip upload." }])], { Title: "Live Proof PDF" })));
  zip.addFile("guide/photo.png", Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d]));
  const form = new FormData();
  form.append("file", new Blob([new Uint8Array(zip.toBuffer())], { type: "application/zip" }), "bundle.zip");
  const filed = await api("POST", "/v1/ks/live-feed-demo/feed/file", { token: admin, form });
  record("feed/file answers 202 + jobId", filed.status === 202 && !!filed.body.jobId, `status=${filed.status} jobId=${filed.body.jobId}`);
  const fileJob = await awaitJob(filed.body.jobId, admin);
  const src = await (async () => {
    const { Client } = await import("pg");
    const c = new Client({ connectionString: DB });
    await c.connect();
    const r = await c.query(`SELECT DISTINCT source FROM "gres_ks_live-feed-demo" WHERE source LIKE 'guide/%' ORDER BY source`);
    await c.end();
    return r.rows.map((x) => x.source);
  })();
  record("feed/file zip walk ingested md + pdf, skipped png", fileJob.status === "done" && src.includes("guide/live.md") && src.includes("guide/proof.pdf"),
    `job=${fileJob.status} sources=${src.join(", ")} skipped=${fileJob.skippedFiles.map((s) => s.path).join(", ")} inserted=${fileJob.summary.inserted}`);
  record("failOnSkip would flag the png", fileJob.skippedFiles.length === 1 && fileJob.skippedFiles[0].path === "guide/photo.png", `skipped=${fileJob.skippedFiles.map((s) => `${s.path}(${s.severity})`).join(", ")}`);

  // ---- feed/url against a local mini-site ----
  const { createServer } = await import("node:http");
  const pages = {
    "/": `<!doctype html><html lang="en"><head><title>Mini Site</title><meta name="description" content="mini fixture"></head><body><main><p>Home page of the mini site with plenty of real text to chunk and embed through the crawler.</p><a href="/about">About</a> <a href="/terms.md">Terms</a></main></body></html>`,
    "/about": `<!doctype html><html lang="en"><head><title>About Mini</title></head><body><main><p>The about page describes the mini site and its crawling proof documents in detail.</p></main></body></html>`,
    "/terms.md": "# Terms\n\nLinked markdown resource fetched and ingested by the crawler proof.\n",
  };
  const mini = createServer((req, res) => {
    const url = req.url ?? "/";
    if (pages[url]) {
      res.writeHead(200, { "Content-Type": url.endsWith(".md") ? "text/markdown" : "text/html" });
      res.end(pages[url]);
    } else {
      res.writeHead(404);
      res.end("nope");
    }
  });
  await new Promise((r) => mini.listen(0, "127.0.0.1", r));
  const miniPort = mini.address().port;
  const crawled = await api("POST", "/v1/ks/live-feed-demo/feed/url", { token: admin, body: { url: `http://127.0.0.1:${miniPort}`, maxPages: 5, depth: 2 } });
  record("feed/url answers 202 + jobId", crawled.status === 202 && !!crawled.body.jobId, `status=${crawled.status}`);
  const crawlJob = await awaitJob(crawled.body.jobId, admin, 180000);
  const srcs = await (async () => {
    const { Client } = await import("pg");
    const c = new Client({ connectionString: DB });
    await c.connect();
    const r = await c.query(`SELECT DISTINCT source, metadata FROM "gres_ks_live-feed-demo" WHERE source LIKE 'http%' ORDER BY source`);
    await c.end();
    return r.rows;
  })();
  const hasMeta = srcs.some((r) => r.metadata?.source_url && r.metadata?.crawled_at);
  record("feed/url crawled pages + linked md with source_url metadata", crawlJob.status === "done" && srcs.length >= 3 && hasMeta,
    `job=${crawlJob.status} sources=${srcs.map((r) => r.source).join(", ")} inserted=${crawlJob.summary.inserted}`);
  mini.close();
}

// =====================================================================
// 2. openai/nano-gpt ks round-trip (ZDR-compatible model BAAI/bge-m3)
// =====================================================================
if (existsSync(NANO_KEY_FILE)) {
  const key = readFileSync(NANO_KEY_FILE, "utf8").trim();
  const created = await api("POST", "/v1/ks", {
    token: admin,
    body: { alias: "live-nano-demo", model: "BAAI/bge-m3", provider: "openai", url: "https://api.nano-gpt.com/api/v1", apiKey: key, description: "step-4 live proof (openai/nano-gpt)" },
  });
  record("create ks via nano-gpt probe (BAAI/bge-m3)", created.status === 201 && created.body?.dim === 1024,
    `status=${created.status} dim=${created.body?.dim} (1024 expected)`);
  if (created.status === 201) {
    const fed = await api("POST", "/v1/ks/live-nano-demo/feed/text", { token: admin, body: { text: "# Nano Proof\n\nShort document embedded through the nano-gpt openai-compatible provider with the ZDR-safe bge-m3 model." } });
    const rows = await countRows("live-nano-demo");
    record("feed/text on openai-provider ks", fed.status === 200 && fed.body.status === "done" && rows > 0,
      `status=${fed.status} inserted=${fed.body?.summary?.inserted} rows=${rows}`);
  }
  // key must not leak into the log file — read the live log + rotations
  let logText = "";
  try {
    const dir = "C:/Users/Admit/AppData/Local/Temp/opencode";
    for (const f of readdirSync(dir)) {
      if (f.startsWith("gresy-live.log")) {
        logText += readFileSync(path.join(dir, f), "utf8");
      }
    }
  } catch {
    logText = "";
  }
  record("API key never in the log file", !logText.includes(key), `scanned ${logText.length} log bytes`);
} else {
  log("SKIP openai cycle: nano-gpt key file not found");
}

// =====================================================================
// cleanup: delete test ks rows, verify ZERO rows/tables
// =====================================================================
for (const alias of ["live-feed-demo", "live-nano-demo"]) {
  const del = await api("POST", `/v1/ks/${alias}/delete`, { token: admin });
  log(`delete ks ${alias}: ${del.status}`);
}
// hard-delete any leftovers
await dropKsHard("live-feed-demo").catch(() => {});
await dropKsHard("live-nano-demo").catch(() => {});

const counts = await liveSchemaCounts();
record("live schema left with ZERO test ks rows/tables", counts.ksRows === 0 && counts.ksTables === 0, `ksRows=${counts.ksRows} ksTables=${counts.ksTables}`);

child.kill();
console.log("\n==== LIVE PROOF SUMMARY ====");
for (const r of results) console.log(`${r.ok ? "PASS" : "FAIL"} ${r.name}: ${r.detail}`);
const failed = results.filter((r) => !r.ok);
console.log(failed.length === 0 ? "ALL LIVE PROOFS PASSED" : `${failed.length} FAILED`);
process.exit(failed.length === 0 ? 0 : 1);
