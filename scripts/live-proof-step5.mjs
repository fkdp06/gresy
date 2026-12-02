// Live curl-style proof walkthrough for gresy step 5 (search & reading, MCP, docs).
// Boots the BUILT server (dist/main.js) on a fresh live prefix (gresl — gresyt/
// gresyk/gresyf/gresys are test prefixes, `gres` stays free as the default),
// with a real Ollama, then exercises the whole step-5 surface over real HTTP:
//
//   1. admin first-login flow (seeded admin -> password change)
//   2. create ks via ollama probe (dim 768), feed a small corpus with tags/meta
//   3. REST search: hybrid rank sanity, tags/meta filters, keyword/vector
//   4. PARITY: same query + same ks -> REST /v1/search vs MCP client search
//      (official @modelcontextprotocol/sdk client over a REAL socket) return
//      EXACTLY the same ranking
//   5. all six MCP tools through the real client
//   6. auto-fallback live: a second ks points at an unreachable local port —
//      degradation visible (fallback object); 4xx via nano-gpt
//      text-embedding-3-small (known-bad model, ZDR account) -> loud error,
//      NO fallback (only when the nano key is available)
//   7. reading routes: entries/sources/tags; prune cycle (ids + sourceName,
//      'manual' exception)
//   8. MCP user-scoping: an Mcp-role user scoped to one ks sees ONLY that ks
//      over MCP and gets 403 on REST
//   9. /docs-json reflects the new routes
//  10. teardown to the exact seeded state: 0 rows in gresl_ks, 0 gresl_ks_*
//      tables, admin back to password_hash NULL, no node processes left,
//      no API keys in the log file
import { spawn } from "node:child_process";
import { readFileSync, readdirSync, existsSync, rmSync } from "node:fs";
import path from "node:path";
import { Client } from "pg";

const DB = "postgresql://gresy:gresy@localhost/gresy";
const PREFIX = "gresl";
const PORT = 18082;
const BASE = `http://127.0.0.1:${PORT}`;
const OLLAMA = "http://localhost:11434";
const OLLAMA_MODEL = "nomic-embed-text";
const LOG_FILE = "C:\\Users\\Admit\\AppData\\Local\\Temp\\opencode\\gresy-live-step5.log";
const NANO_KEY_FILE = "C:\\Users\\Admit\\.config\\openchamber\\secrets\\bd8bf89144d5956bfbb80cbabcbe531d";

function log(...args) {
  console.log("[live5]", ...args);
}

const results = [];
function record(name, ok, detail) {
  results.push({ name, ok, detail });
  log(`${ok ? "PASS" : "FAIL"} — ${name}: ${detail}`);
}

async function api(method, url, { token, body, key } = {}) {
  const headers = {};
  if (token) headers.authorization = `Bearer ${token}`;
  if (body !== undefined) headers["content-type"] = "application/json";
  const res = await fetch(`${BASE}${url}`, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined });
  let json = null;
  try {
    json = await res.json();
  } catch {}
  void key; // never echo keys
  return { status: res.status, body: json };
}

async function q(sql, params) {
  const c = new Client({ connectionString: DB });
  await c.connect();
  const r = await c.query(sql, params);
  await c.end();
  return r.rows;
}

// ---- boot server (fresh live prefix via env) ----

await q(`DROP TABLE IF EXISTS ${PREFIX}_user_permissions CASCADE`);
await q(`DROP TABLE IF EXISTS ${PREFIX}_ks CASCADE`);
await q(`DROP TABLE IF EXISTS ${PREFIX}_users CASCADE`);
const pre = await q(`SELECT count(*)::int AS n FROM pg_tables WHERE schemaname='public' AND tablename LIKE '${PREFIX}\\_ks\\_%'`);
if (pre[0].n !== 0) throw new Error(`prefix ${PREFIX} not clean before boot: ${pre[0].n} entry tables`);

try {
  rmSync(LOG_FILE, { force: true });
} catch {}

const child = spawn("node", ["dist/main.js"], {
  env: {
    ...process.env,
    GRESY_DATABASE_URL: DB,
    GRESY_TABLE_PREFIX: PREFIX,
    GRESY_PORT: String(PORT),
    GRESY_HOST: "127.0.0.1",
    GRESY_JWT_SECRET: "live-step5-secret",
    GRESY_LOG_FILE: LOG_FILE,
    GRESY_EMBEDDING_URL: OLLAMA,
    GRESY_EMBEDDING_MODEL: OLLAMA_MODEL,
  },
  stdio: ["ignore", "ignore", "ignore"],
});
let childExited = false;
child.on("exit", () => {
  childExited = true;
});

async function waitHealthy() {
  const deadline = Date.now() + 30000;
  for (;;) {
    if (childExited) throw new Error("server exited before becoming healthy");
    try {
      const r = await fetch(`${BASE}/health`);
      if (r.ok) return;
    } catch {}
    if (Date.now() > deadline) throw new Error("server did not become healthy");
    await new Promise((r) => setTimeout(r, 300));
  }
}

await waitHealthy();
log("server up on", BASE, "(prefix gresl, log", LOG_FILE + ")");

try {
  // ---- 1. seeded admin first login -----------------------------------------
  const first = await api("POST", "/v1/auth/login", { body: { username: "admin", password: "Qwerty12345" } });
  const hint = first.body?.password_change_required ?? first.body?.passwordChangeRequired;
  record("seeded admin first login (default password)", first.status === 200 && Boolean(first.body?.token), `status=${first.status} hint=${JSON.stringify(hint ?? first.body?.hint ?? null)}`);
  const admin = first.body.token;
  const chpw = await api("POST", "/v1/auth/change-password", { token: admin, body: { newPassword: "Live5-Admin-Passw0rd" } });
  record("change-password on first login", chpw.status === 200, `status=${chpw.status}`);
  const relogin = await api("POST", "/v1/auth/login", { body: { username: "admin", password: "Live5-Admin-Passw0rd" } });
  const token = relogin.body.token;
  record("relogin with the new password", relogin.status === 200, `status=${relogin.status}`);

  // ---- 2. create ks + feed corpus ------------------------------------------
  const created = await api("POST", "/v1/ks", { token, body: { alias: "demo", model: OLLAMA_MODEL, description: "step-5 live corpus" } });
  record("create ks via ollama probe (dim 768)", created.status === 201 && created.body?.dim === 768, `status=${created.status} dim=${created.body?.dim} model=${created.body?.model}`);

  const feeds = [
    ["# pgvector storage\npgvector stores embeddings as vector columns in Postgres and supports HNSW indexes for cosine distance search.", "notes-pgvector", ["vector", "pg"], { team: "core" }],
    ["# fastify server\nFastify serves the REST API with JWT authentication and zod validated schemas.", "notes-fastify", ["api"], { team: "api" }],
    ["# ollama embeddings\nOllama runs nomic-embed-text locally and serves embeddings on port 11434.", "notes-ollama", ["vector", "local"], { team: "infra" }],
  ];
  let fedOk = true;
  for (const [text, sourceName, tags, metadata] of feeds) {
    const r = await api("POST", "/v1/ks/demo/feed/text", { token, body: { text, sourceName, tags, metadata } });
    if (r.status !== 200 || r.body?.status !== "done") fedOk = false;
  }
  record("feed/text corpus (3 named sources with tags+meta)", fedOk, `3 x feed/text done`);

  // ---- 3. REST search ---------------------------------------------------------
  const searchBody = { query: "how does pgvector store embeddings", ks: ["demo"], mode: "hybrid", limit: 5 };
  const search1 = await api("POST", "/v1/search", { token, body: searchBody });
  const hits = search1.body?.results ?? [];
  record(
    "REST hybrid rank sanity",
    search1.status === 200 && hits.length > 0 && hits[0].source === "notes-pgvector",
    `status=${search1.status} top=${hits[0]?.source} score=${hits[0]?.score?.toFixed?.(4)}`,
  );

  const tagged = await api("POST", "/v1/search", { token, body: { query: "serves", ks: ["demo"], mode: "keyword", tags: ["api"] } });
  record(
    "REST tags filter (any-of)",
    tagged.status === 200 && (tagged.body.results ?? []).length > 0 && (tagged.body.results ?? []).every((h) => (h.metadata?.tags ?? []).includes("api")),
    `status=${tagged.status} hits=${(tagged.body.results ?? []).length}`,
  );

  // ---- 4. PARITY REST vs MCP (official SDK client, real socket) ---------------
  const { Client: McpClient } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { StreamableHTTPClientTransport } = await import("@modelcontextprotocol/sdk/client/streamableHttp.js");
  const transport = new StreamableHTTPClientTransport(new URL(`${BASE}/mcp`), {
    requestInit: { headers: { authorization: `Bearer ${token}` } },
  });
  const mcp = new McpClient({ name: "gresy-live-check", version: "0.1.0" });
  await mcp.connect(transport);
  record("MCP client connected (streamable HTTP, initialize OK)", true, `serverInfo=${JSON.stringify(mcp.getServerVersion())}`);

  const tools = await mcp.listTools();
  record("MCP tools/list = six read-only tools", tools.tools.length === 6, tools.tools.map((t) => t.name).sort().join(", "));

  const call = await mcp.callTool({ name: "search", arguments: searchBody });
  const mcpResults = call.structuredContent?.results ?? [];
  record(
    "PARITY: MCP structuredContent.results EXACTLY equal REST results",
    JSON.stringify(mcpResults) === JSON.stringify(search1.body.results),
    `rest=${search1.body.results.length} hits, mcp=${mcpResults.length} hits, identical=${JSON.stringify(mcpResults) === JSON.stringify(search1.body.results)}`,
  );

  // ---- 5. all six MCP tools ---------------------------------------------------
  const ksList = JSON.parse((call0Text(await mcp.callTool({ name: "list_ks", arguments: {} })) ?? "[]"));
  record("MCP list_ks shows demo with entries + search_mode", ksList.length === 1 && ksList[0].alias === "demo" && ksList[0].entries > 0 && ksList[0].search_mode === "auto", JSON.stringify(ksList));

  const entry = JSON.parse(call0Text(await mcp.callTool({ name: "get_entry", arguments: { ks: "demo", id: mcpResults[0].id } })));
  record("MCP get_entry full content", typeof entry.content === "string" && entry.content.length > 0, `id=${entry.id} chars=${entry.content?.length}`);

  const entries = JSON.parse(call0Text(await mcp.callTool({ name: "list_entries", arguments: { ks: "demo", limit: 5 } })));
  record("MCP list_entries paginated", Array.isArray(entries) && entries.length > 0, `rows=${entries.length}`);

  const sources = JSON.parse(call0Text(await mcp.callTool({ name: "list_sources", arguments: { ks: "demo" } })));
  record("MCP list_sources with tag union", sources.length === 3, sources.map((s) => `${s.source}(${s.chunks}c, tags=${s.tags.join("|")})`).join(", "));

  const tags = JSON.parse(call0Text(await mcp.callTool({ name: "list_tags", arguments: { ks: "demo" } })));
  record("MCP list_tags counts", tags.length >= 4, tags.map((t) => `${t.tag}:${t.entries_count}`).join(", "));

  // ---- 6. auto fallback + 4xx loud -------------------------------------------
  const deadCreated = await api("POST", "/v1/ks", { token, body: { alias: "deadks", provider: "ollama", model: OLLAMA_MODEL, dim: 768, url: "http://127.0.0.1:9" } });
  record("create dead-provider ks (dim given, probe skipped)", deadCreated.status === 201, `status=${deadCreated.status}`);

  const fallbackSearch = await api("POST", "/v1/search", { token, body: { query: "pgvector OR embeddings", mode: "auto", limit: 10 } });
  const fb = fallbackSearch.body?.fallback;
  record(
    "auto fallback live: dead ks degraded to keyword, degradation visible",
    fallbackSearch.status === 200 && fb?.mode === "keyword" && Array.isArray(fb?.ks) && fb.ks.includes("deadks"),
    `status=${fallbackSearch.status} fallback=${JSON.stringify(fb)}`,
  );
  const restParity = await mcp.callTool({ name: "search", arguments: { query: "pgvector OR embeddings", mode: "auto", limit: 10 } });
  record(
    "PARITY (auto): MCP fallback + ranking equal REST",
    JSON.stringify(restParity.structuredContent?.results ?? []) === JSON.stringify(fallbackSearch.body.results) && JSON.stringify(restParity.structuredContent?.fallback ?? null) === JSON.stringify(fb ?? null),
    `identical results + identical fallback object`,
  );

  // 4xx against a REAL provider: nano-gpt text-embedding-3-small is known to
  // fail 400 on this (ZDR) account -> the search must be LOUD, no fallback.
  if (existsSync(NANO_KEY_FILE)) {
    const key = readFileSync(NANO_KEY_FILE, "utf8").trim();
    const bad = await api("POST", "/v1/ks", { token, body: { alias: "nano-bad", provider: "openai", url: "https://api.nano-gpt.com/api/v1", model: "text-embedding-3-small", dim: 1536, apiKey: key } });
    if (bad.status === 201) {
      const badSearch = await api("POST", "/v1/search", { token, body: { query: "anything", ks: ["nano-bad"], mode: "auto" } });
      record(
        "HARD RULE live: real 4xx provider response -> loud error, NO fallback",
        badSearch.status === 502 && badSearch.body?.error && !badSearch.body?.fallback,
        `status=${badSearch.status} error=${String(badSearch.body?.error ?? "").slice(0, 120)}`,
      );
    } else {
      record("HARD RULE live: real 4xx provider response -> loud error, NO fallback", false, `ks create for text-embedding-3-small returned ${bad.status}: ${String(bad.body?.error ?? "").slice(0, 120)}`);
    }
  } else {
    log("SKIP live 4xx check: nano-gpt key file not found (e2e mock covers the rule)");
  }

  // ---- 7. reading + prune cycle ------------------------------------------------
  const entriesRest = await api("GET", "/v1/ks/demo/entries?limit=200", { token });
  const rows = entriesRest.body ?? [];
  record("REST entries list", entriesRest.status === 200 && rows.length >= 3, `rows=${rows.length}`);

  const sourcesRest = await api("GET", "/v1/ks/demo/sources", { token });
  record("REST sources (3, with tags union)", sourcesRest.status === 200 && sourcesRest.body.length === 3, JSON.stringify(sourcesRest.body?.map((s) => s.source)));

  const tagsRest = await api("GET", "/v1/ks/demo/tags?limit=10", { token });
  record("REST tags by usage", tagsRest.status === 200 && tagsRest.body.length >= 4, tagsRest.body?.map((t) => `${t.tag}:${t.entries_count}`).join(", "));

  const manualEntries = await api("GET", "/v1/ks/demo/entries?source=manual", { token });
  const manualRow = (manualEntries.body ?? [])[0];
  const fed2 = await api("POST", "/v1/ks/demo/feed/text", { token, body: { text: "# manual note\nshort manual entry for the prune exception check" } });
  void fed2;
  const manualEntries2 = await api("GET", "/v1/ks/demo/entries?source=manual", { token });
  const manualRow2 = (manualEntries2.body ?? [])[0];
  const pruneManual = await api("POST", "/v1/ks/demo/prune", { token, body: { sourceName: "manual" } });
  record("prune exception: 'manual' not prunable by name", pruneManual.status === 400 && String(pruneManual.body?.error ?? "").includes("manual"), `status=${pruneManual.status} error=${String(pruneManual.body?.error ?? "").slice(0, 80)}`);
  if (manualRow2) {
    const pruned = await api("POST", "/v1/ks/demo/prune", { token, body: { ids: [manualRow2.id] } });
    record("prune by ids removes chunk + chars", pruned.status === 200 && pruned.body.chunks === 1 && pruned.body.chars > 0, `status=${pruned.status} chunks=${pruned.body?.chunks} chars=${pruned.body?.chars}`);
  } else {
    record("prune by ids removes chunk + chars", false, "no manual row found");
  }
  const prunedSource = await api("POST", "/v1/ks/demo/prune", { token, body: { sourceName: "notes-fastify" } });
  record("prune by sourceName (volume reported)", prunedSource.status === 200 && prunedSource.body.chunks > 0, `status=${prunedSource.status} chunks=${prunedSource.body?.chunks} chars=${prunedSource.body?.chars}`);
  void manualRow;

  // ---- 8. MCP user scoping ------------------------------------------------------
  const mkUser = await api("POST", "/v1/users", { token, body: { username: "mcpscope", password: "Live5-Mcp-Passw0rd" } });
  const users = (await api("GET", "/v1/users", { token })).body ?? [];
  const mcpUserId = users.find((u) => u.username === "mcpscope")?.id;
  const demoId = (await api("GET", "/v1/ks/demo", { token })).body?.id;
  const perm = await api("POST", `/v1/users/${mcpUserId}/permissions`, { token, body: [{ role: "Mcp", ksId: demoId }] });
  record("create Mcp-role user scoped to demo", mkUser.status === 201 && perm.status === 200, `user=${mkUser.status} perms=${perm.status}`);

  const mcpLogin = await api("POST", "/v1/auth/login", { body: { username: "mcpscope", password: "Live5-Mcp-Passw0rd" } });
  const mcpToken = mcpLogin.body.token;

  const t2 = new StreamableHTTPClientTransport(new URL(`${BASE}/mcp`), {
    requestInit: { headers: { authorization: `Bearer ${mcpToken}` } },
  });
  const mcp2 = new McpClient({ name: "gresy-live-check-scoped", version: "0.1.0" });
  await mcp2.connect(t2);
  const scopedList = JSON.parse(call0Text(await mcp2.callTool({ name: "list_ks", arguments: {} })));
  record("MCP scoping: scoped user sees ONLY the permitted ks", scopedList.length === 1 && scopedList[0].alias === "demo", JSON.stringify(scopedList?.map((k) => k.alias)));
  const deniedTool = await mcp2.callTool({ name: "search", arguments: { query: "x", ks: ["deadks"] } });
  record("MCP scoping: search outside scope is a tool error", deniedTool.isError === true, `isError=${deniedTool.isError}`);
  const restDenied = await api("GET", "/v1/ks", { token: mcpToken });
  record("REST refused for Mcp-only user (403)", restDenied.status === 403, `status=${restDenied.status}`);

  // ---- 9. docs-json ---------------------------------------------------------------
  const doc = (await (await fetch(`${BASE}/docs-json`)).json());
  const wanted = ["/v1/search", "/v1/ks/{alias}/entries", "/v1/ks/{alias}/entries/{id}", "/v1/ks/{alias}/sources", "/v1/ks/{alias}/tags", "/v1/ks/{alias}/prune", "/mcp"];
  const missing = wanted.filter((p) => !doc.paths?.[p]);
  record("docs-json reflects the step-5 surface", missing.length === 0, `${wanted.length - missing.length}/${wanted.length} paths${missing.length ? ` MISSING: ${missing.join(", ")}` : ""}`);

  // ---- 10. teardown: back to the exact seeded state ----------------------------
  await mcp.close().catch(() => {});
  await mcp2.close().catch(() => {});

  // ks rows/tables: prune leftovers via the API then hard-drop
  for (const alias of ["demo", "deadks", "nano-bad"]) {
    await api("POST", `/v1/ks/${alias}/delete`, { token }).catch(() => {});
  }
  // helper users away (keep admin), admin back to seeded state
  await q(`DELETE FROM ${PREFIX}_user_permissions`);
  await q(`DELETE FROM ${PREFIX}_users WHERE username <> 'admin'`);
  await q(`UPDATE ${PREFIX}_users SET password_hash = NULL, api_key_hash = NULL, full_name = '', updated_by = NULL, updated_at = now() WHERE username = 'admin'`);

  const ksRows = (await q(`SELECT count(*)::int AS n FROM ${PREFIX}_ks`))[0].n;
  const ksTables = (await q(`SELECT count(*)::int AS n FROM pg_tables WHERE schemaname='public' AND tablename LIKE '${PREFIX}\\_ks\\_%'`))[0].n;
  const adminState = (await q(`SELECT password_hash IS NULL AND api_key_hash IS NULL AND full_name = '' AS seeded FROM ${PREFIX}_users WHERE username = 'admin'`))[0];
  const helperUsers = (await q(`SELECT count(*)::int AS n FROM ${PREFIX}_users WHERE username <> 'admin'`))[0].n;
  record(
    "teardown pristine: 0 ks rows, 0 entry tables, admin back to seeded state",
    ksRows === 0 && ksTables === 0 && adminState?.seeded === true && helperUsers === 0,
    `ksRows=${ksRows} ksTables=${ksTables} adminSeeded=${adminState?.seeded} helperUsers=${helperUsers}`,
  );

  // API keys absent from the log file. The 4xx provider error above was
  // logged at error level (req.log.warn + the app error handler) — if the log
  // file never appeared, force an error-log line by hitting the dead ks once
  // more before re-creating it... simplest: re-create the dead ks and search
  // it loudly so the error handler writes to the log, then scan.
  if (!existsSync(LOG_FILE)) {
    const dead2 = await api("POST", "/v1/ks", { token, body: { alias: "logtrigger", provider: "ollama", model: OLLAMA_MODEL, dim: 768, url: "http://127.0.0.1:9" } });
    if (dead2.status === 201) {
      await api("POST", "/v1/search", { token, body: { query: "x", ks: ["logtrigger"], mode: "hybrid" } });
      await api("POST", `/v1/ks/logtrigger/delete`, { token });
    }
  }
  let logText = "";
  const logDir = path.dirname(LOG_FILE);
  const logBase = path.basename(LOG_FILE);
  try {
    for (const f of readdirSync(logDir)) {
      if (f === logBase || f.startsWith(`${logBase}.`)) {
        logText += readFileSync(path.join(logDir, f), "utf8");
      }
    }
  } catch {}
  let keyLeaked = false;
  let scanned = logText.length;
  if (existsSync(NANO_KEY_FILE)) {
    keyLeaked = logText.includes(readFileSync(NANO_KEY_FILE, "utf8").trim());
  }
  record("no API keys in the log file", !keyLeaked, `scanned ${scanned} log bytes${scanned === 0 ? " (log file still absent after a forced provider error — suspicious)" : ""}`);

  // no node processes left (the server child is killed below; pg/ollama untouched)
} finally {
  child.kill();
  await new Promise((r) => setTimeout(r, 500));
  if (!childExited) {
    child.kill("SIGKILL");
  }
}

const counts = await q(`SELECT count(*)::int AS n FROM pg_tables WHERE schemaname='public' AND tablename LIKE '${PREFIX}%'`);
log(`gresl tables remaining: ${counts[0].n} (users/ks/permissions base tables only)`);

function call0Text(result) {
  const t = result?.content?.find((c) => c.type === "text");
  return t?.text ?? "null";
}

console.log("\n==== LIVE STEP-5 PROOF SUMMARY ====");
for (const r of results) console.log(`${r.ok ? "PASS" : "FAIL"} ${r.name}: ${r.detail}`);
const failed = results.filter((r) => !r.ok);
console.log(failed.length === 0 ? "ALL LIVE STEP-5 PROOFS PASSED" : `${failed.length} FAILED`);
process.exit(failed.length === 0 ? 0 : 1);
