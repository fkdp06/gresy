import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { toSql } from "pgvector";
import { setConfig, validate } from "../src/config.js";
import type { FastifyInstance } from "fastify";
import type { InjectPayload } from "light-my-request";
import type pinoType from "pino";
import { startMockHttp, closedPort, type MockServer } from "./helpers/mock-http.js";

// Search & reading e2e over Fastify inject() (PLAN.md §7 "Reading"/§8, §14
// step 5) — one app on prefix gresys (gresyt/gresyk/gresyf are taken):
//
//  - corpus: ks `alpha` fed through the REAL feed/text API with REAL Ollama
//    embeddings (nomic-embed-text 768-dim); `dead`/`dead2` (unreachable local
//    port, dim given -> probe skipped) seeded by direct SQL with constant
//    fake vectors; `bad400`/`bad401` (embedding provider = local mock HTTP
//    answering 400/401) created with dim to skip the probe;
//  - REST surface: POST /v1/search (hybrid/vector/keyword/tags/meta/limit),
//    entries list + detail, sources, tags, prune (ids / sourceName, manual
//    exception), RBAC per the §6 matrix, docs-json;
//  - `auto` fallback (hard rule): network-level failure -> keyword results +
//    fallback object; a 4xx provider response -> LOUD 502, NO fallback; an
//    openai ks without a key -> loud config error, NO fallback; keyword mode
//    on the same broken ks works (the provider is never contacted);
//  - MCP /mcp over inject (stateless JSON-RPC): initialize, tools/list,
//    tools/call for all six tools, user scoping (Mcp NULL vs ks-scoped),
//    parity: same query + same ks -> REST results EXACTLY equal the MCP
//    structuredContent.results (rankings and fallback object).
//
// Skips gracefully without Postgres; the alpha corpus needs Ollama
// (fallback/keyword/prune/protocol coverage still runs without it).

const DB_URL = process.env.GRESY_DATABASE_URL ?? "postgresql://gresy:gresy@localhost/gresy";
const TEST_PREFIX = process.env.GRESY_TEST_SEARCH_TABLE_PREFIX ?? "gresys";
const TEST_JWT_SECRET = "test-only-jwt-secret-search";
const OLLAMA_URL = process.env.GRESY_TEST_OLLAMA_URL ?? "http://localhost:11434";
const OLLAMA_MODEL = process.env.GRESY_TEST_OLLAMA_MODEL ?? "nomic-embed-text";

let dbUp = false;
let ollamaUp = false;
let app: FastifyInstance | undefined;
let rawClient: import("pg").Client | undefined;
let mockProvider: MockServer | undefined;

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
  const r = await post("/v1/auth/login", { username, password });
  if (r.status !== 200) throw new Error(`login ${username} failed: ${r.status}`);
  return String(r.body.token);
}

function raw(): import("pg").Client {
  if (!rawClient) throw new Error("raw client not initialized");
  return rawClient;
}

/** MCP JSON-RPC over inject (stateless, JSON responses). */
async function mcp(body: unknown, token?: string): Promise<{ status: number; body: Json }> {
  const res = await app!.inject({
    method: "POST",
    url: "/mcp",
    payload: body as InjectPayload,
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
    },
  });
  const empty = res.statusCode === 202 || res.statusCode === 204;
  return { status: res.statusCode, body: empty ? {} : (res.json() as Json) };
}

/** tools/call helper: returns the CallToolResult. */
async function callTool(name: string, args: Record<string, unknown>, token: string): Promise<Json> {
  const r = await mcp({ jsonrpc: "2.0", id: Math.floor(Math.random() * 1e9), method: "tools/call", params: { name, arguments: args } }, token);
  expect(r.status).toBe(200);
  return r.body.result as Json;
}

function toolText(result: Json): string {
  return String((result.content as { type: string; text: string }[])[0]?.text ?? "");
}

const ADMIN_PW = "Search-Admin-Passw0rd";
const EDITOR_PW = "Search-Editor-Passw0rd";
const READER_PW = "Search-Reader-Passw0rd";
const MCP_PW = "Search-Mcp-Passw0rd";

let adminToken = "";
let editorToken = "";
let readerToken = "";
let mcpAllToken = ""; // Mcp role, every ks
let mcpScopedToken = ""; // Mcp role scoped to ks `alpha` only

const QUERY = "how does pgvector store embeddings";
const ALPHA = "alpha";
const DEAD = "dead";
const DEAD2 = "dead2";
const BAD400 = "bad400";
const BAD401 = "bad401";
const OPENAI_DEAD = "oa-dead";
const OPENAI_NOKEY = "oa-nokey";

async function seedDeadChunk(alias: string, source: string, content: string, fake: number[]): Promise<void> {
  await raw().query(
    `INSERT INTO "${TEST_PREFIX}_ks_${alias}" (source, title, chunk_index, content, content_hash, metadata, embedding, created_by, updated_by)
     VALUES ($1, $2, 0, $3, md5($3), $4::jsonb, $5::vector, NULL, NULL)`,
    [source, source, content, JSON.stringify({ tags: ["seeded"], kind: "sql-seeded" }), toSql(fake)],
  );
}

/** Verify every expected ks row + entry table is present (the seeding steps are silent in beforeAll). */
async function assertSetupComplete(expectedAliases: string[]): Promise<void> {
  const missing: string[] = [];
  for (const alias of expectedAliases) {
    const row = await raw().query(`SELECT 1 FROM ${TEST_PREFIX}_ks WHERE alias = $1`, [alias]);
    if ((row.rowCount ?? 0) === 0) missing.push(`${alias} (row)`);
    const tbl = await raw().query(`SELECT 1 FROM pg_tables WHERE schemaname = 'public' AND tablename = $1`, [
      `${TEST_PREFIX}_ks_${alias}`,
    ]);
    if ((tbl.rowCount ?? 0) === 0) missing.push(`${alias} (table)`);
  }
  if (missing.length > 0) throw new Error(`setup incomplete, missing: ${missing.join(", ")}`);
}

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
  console.log(`[search.test] dbUp=${dbUp} ollamaUp=${ollamaUp} prefix=${TEST_PREFIX}`);
  try {
    const db = await import("../src/db.js");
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
    await db.initSchema(); // seeds a fresh admin with password_hash NULL — MUST run before createApp (boot does this in main.ts)
    const pino = (await import("pino")).default as typeof pinoType;
    const { createApp } = await import("../src/app.js");
    app = await createApp({ logger: pino({ level: "silent" }), jwtSecret: TEST_JWT_SECRET });
    await assertSetupComplete([]); // schema sanity: base tables only at this point

    // admin first login (seeded, password_hash NULL) -> change password
    const first = await post("/v1/auth/login", { username: "admin", password: "Qwerty12345" });
    expect(first.status).toBe(200);
    adminToken = String(first.body.token);
    const ch = await post("/v1/auth/change-password", { newPassword: ADMIN_PW }, adminToken);
    expect(ch.status).toBe(200);
    adminToken = await tokenFor("admin", ADMIN_PW);

    // helper users + roles
    for (const [username, password] of [
      ["editor", EDITOR_PW],
      ["reader", READER_PW],
      ["mcpall", MCP_PW],
      ["mcpscope", MCP_PW],
    ] as const) {
      const cu = await post("/v1/users", { username, password }, adminToken);
      expect(cu.status).toBe(201);
    }
    const users = (await get("/v1/users", adminToken)).body as unknown as { id: string; username: string }[];
    const idOf = (name: string): string => {
      const hit = users.find((u) => u.username === name);
      if (!hit) throw new Error(`user ${name} missing`);
      return hit.id;
    };
    const alphaCreated = await post("/v1/ks", { alias: ALPHA, model: OLLAMA_MODEL, description: "search test corpus" }, adminToken);
    expect(alphaCreated.status).toBe(201);
    const alphaId = String((alphaCreated.body as Json).id);

    const perm = async (userId: string, role: string, ksId: string | null): Promise<void> => {
      const r = await post(`/v1/users/${userId}/permissions`, [{ role, ...(ksId ? { ksId } : {}) }], adminToken);
      expect(r.status).toBe(200);
    };
    await perm(idOf("editor"), "Editor", null);
    await perm(idOf("reader"), "Reader", null);
    await perm(idOf("mcpall"), "Mcp", null);
    await perm(idOf("mcpscope"), "Mcp", alphaId);

    editorToken = await tokenFor("editor", EDITOR_PW);
    readerToken = await tokenFor("reader", READER_PW);
    mcpAllToken = await tokenFor("mcpall", MCP_PW);
    mcpScopedToken = await tokenFor("mcpscope", MCP_PW);

    // ---- broken-provider ks FIRST (dim given -> probe skipped) ---------------
    const deadPort = await closedPort();
    const deadUrl = `http://127.0.0.1:${deadPort}`;
    for (const [alias, provider, model, apiKey] of [
      [DEAD, "ollama", OLLAMA_MODEL, undefined],
      [DEAD2, "ollama", OLLAMA_MODEL, undefined],
      [OPENAI_DEAD, "openai", "fake-openai-model", "fake-key-1234567890"],
      [OPENAI_NOKEY, "openai", "fake-openai-model", undefined], // no per-ks key, no config key -> missing-key config error
    ] as const) {
      const body: Json = { alias, provider, model, dim: 768, url: deadUrl };
      if (apiKey) body.apiKey = apiKey;
      const r = await post("/v1/ks", body, adminToken);
      expect(r.status).toBe(201);
    }

    // mock provider answering 400/401 per model name (4xx-loud rule)
    mockProvider = await startMockHttp((req, res) => {
      const body = (req.body ?? {}) as { model?: string };
      const model = body.model ?? "";
      if (model.includes("bad400")) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "bad400-model rejected by provider" } }));
        return;
      }
      if (model.includes("bad401")) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "invalid api key" } }));
        return;
      }
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "unexpected model" } }));
    });
    for (const alias of [BAD400, BAD401]) {
      const r = await post("/v1/ks", { alias, provider: "ollama", model: `${alias}-model`, dim: 768, url: mockProvider.url }, adminToken);
      expect(r.status).toBe(201);
    }

    // dead ks corpus via direct SQL (their providers cannot embed)
    const v1 = Array.from({ length: 768 }, () => 0.1);
    const v2 = Array.from({ length: 768 }, () => 0.2);
    await seedDeadChunk(DEAD, "dead-doc-1", "Dead knowledge source chunk one talks about llamas and embeddings.", v1);
    await seedDeadChunk(DEAD, "dead-doc-2", "Dead knowledge source chunk two talks about alpacas.", v1);
    await seedDeadChunk(DEAD2, "dead2-doc-1", "Second dead knowledge source chunk about vicunas.", v2);
    await seedDeadChunk(BAD400, "bad400-doc-1", "Bad four hundred source chunk about guanacos.", v1);
    await seedDeadChunk(BAD401, "bad401-doc-1", "Bad four oh one source chunk about camels.", v2);
    await seedDeadChunk(OPENAI_DEAD, "oa-dead-doc-1", "Openai dead provider chunk about wombats.", v1);
    await seedDeadChunk(OPENAI_NOKEY, "oa-nokey-doc-1", "Openai missing key chunk about wombats.", v1);
    await assertSetupComplete([ALPHA, DEAD, DEAD2, BAD400, BAD401, OPENAI_DEAD, OPENAI_NOKEY]);

    // ---- alpha corpus (real embeddings through the feed API) ------------------
    if (ollamaUp) {
      const feeds: [string, string, string[], Record<string, string>][] = [
        [
          "# pgvector storage\npgvector stores embeddings as vector columns in Postgres and supports HNSW indexes for cosine distance search.",
          "notes-pgvector",
          ["vector", "pg"],
          { team: "core" },
        ],
        [
          "# fastify server\nFastify serves the REST API with JWT authentication and zod validated schemas.",
          "notes-fastify",
          ["api"],
          { team: "api" },
        ],
        [
          "# ollama embeddings\nOllama runs nomic-embed-text locally and serves embeddings on port 11434.",
          "notes-ollama",
          ["vector", "local"],
          { team: "infra" },
        ],
      ];
      for (const [text, sourceName, tags, metadata] of feeds) {
        const r = await post(`/v1/ks/${ALPHA}/feed/text`, { text, sourceName, tags, metadata }, adminToken);
        expect(r.status).toBe(200);
      }
      // the default `manual` source (not prunable by name — tested below)
      const manual = await post(
        `/v1/ks/${ALPHA}/feed/text`,
        { text: "# manual note\nA short manual entry used to verify the prune exception." },
        adminToken,
      );
      expect(manual.status).toBe(200);
    }
  } catch (err) {
    console.error("[search.test] beforeAll setup failed:", err instanceof Error ? (err.stack ?? err.message) : err);
    dbUp = false;
  }
}, 60000);

afterAll(async () => {
  await app?.close();
  await mockProvider?.close();
  // leave zero test ks rows/tables behind (deterministic for the next run)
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
      console.log(`[search.test] afterAll cleanup done (prefix ${TEST_PREFIX} left pristine)`);
    } catch (err) {
      console.error("[search.test] afterAll cleanup failed:", err instanceof Error ? err.message : err);
    }
  } else {
    console.log(`[search.test] afterAll cleanup SKIPPED dbUp=${dbUp} rawClient=${Boolean(rawClient)}`);
  }
  await rawClient?.end().catch(() => {});
  const { closePool } = await import("../src/db.js").catch(() => ({ closePool: undefined }) as { closePool?: () => Promise<void> });
  await closePool?.().catch(() => {});
});

describe("search & reading (REST + MCP)", () => {
  // ---- REST search ----------------------------------------------------------

  it("hybrid rank sanity: the pgvector chunk ranks first for the pgvector query", async () => {
    if (!dbUp || !ollamaUp) return;
    const r = await post("/v1/search", { query: QUERY, ks: [ALPHA], mode: "hybrid", limit: 5 }, adminToken);
    expect(r.status).toBe(200);
    const results = r.body.results as Json[];
    expect(results.length).toBeGreaterThan(0);
    expect(results[0]!.source).toBe("notes-pgvector");
    expect(results[0]!.ks).toBe(ALPHA);
    expect(results[0]!.score).toBeGreaterThan(0);
    // RRF score is bounded by 2/(60+1)
    expect(results[0]!.score).toBeLessThanOrEqual(2 / 61 + 1e-9);
    expect(String((results[0]!.metadata as Json).team)).toBe("core");
    expect(typeof results[0]!.created_at).toBe("string");
  });

  it("vector mode ranks the same chunk first (semantic)", async () => {
    if (!dbUp || !ollamaUp) return;
    const r = await post("/v1/search", { query: QUERY, ks: [ALPHA], mode: "vector", limit: 5 }, adminToken);
    expect(r.status).toBe(200);
    const results = r.body.results as Json[];
    expect(results[0]!.source).toBe("notes-pgvector");
    // vector snippets are plain text (no ts_headline markers)
    expect((results[0]!.snippet as string).startsWith("[")).toBe(false);
  });

  it("keyword mode returns ts_headline snippets", async () => {
    if (!dbUp || !ollamaUp) return;
    const r = await post("/v1/search", { query: "fastify", ks: [ALPHA], mode: "keyword", limit: 5 }, adminToken);
    expect(r.status).toBe(200);
    const results = r.body.results as Json[];
    expect(results.length).toBeGreaterThan(0);
    for (const hit of results) {
      expect(hit.source).toBe("notes-fastify");
      expect(hit.snippet as string).toContain("["); // headline StartSel/StopSel markers
    }
  });

  it("tags filter is any-of; meta filter is all-must-match", async () => {
    if (!dbUp || !ollamaUp) return;
    // "serves" matches the fastify AND the ollama docs (not the pgvector one)
    const tags = await post("/v1/search", { query: "serves", ks: [ALPHA], mode: "keyword", tags: ["api"] }, adminToken);
    expect(tags.status).toBe(200);
    const tagHits = tags.body.results as Json[];
    expect(tagHits.length).toBeGreaterThan(0);
    for (const h of tagHits) expect((h.metadata as Json).tags as string[]).toContain("api");

    const anyOf = await post("/v1/search", { query: "serves", ks: [ALPHA], mode: "keyword", tags: ["api", "local"] }, adminToken);
    const anyHits = anyOf.body.results as Json[];
    for (const h of anyHits) {
      const t = (h.metadata as Json).tags as string[];
      expect(t.some((x) => x === "api" || x === "local")).toBe(true);
    }

    const meta = await post("/v1/search", { query: "pgvector", ks: [ALPHA], mode: "keyword", meta: { team: "core" } }, adminToken);
    const metaHits = meta.body.results as Json[];
    expect(metaHits.length).toBeGreaterThan(0);
    for (const h of metaHits) expect((h.metadata as Json).team).toBe("core");

    const none = await post("/v1/search", { query: "pgvector", ks: [ALPHA], mode: "keyword", meta: { team: "nope" } }, adminToken);
    expect((none.body.results as Json[]).length).toBe(0);
  });

  it("limit is honored; unknown ks alias -> 404; REST search is 403 for ks-scoped Mcp users", async () => {
    if (!dbUp || !ollamaUp) return;
    const r = await post("/v1/search", { query: QUERY, ks: [ALPHA], limit: 2 }, adminToken);
    expect((r.body.results as Json[]).length).toBe(2);

    const unknown = await post("/v1/search", { query: QUERY, ks: ["nope"] }, adminToken);
    expect(unknown.status).toBe(404);

    // mcpscope user has a ks-scoped Mcp row only -> REST search refuses them (§6 matrix)
    const mcpRest = await post("/v1/search", { query: QUERY }, mcpScopedToken);
    expect(mcpRest.status).toBe(403);
  });

  it("auto mode: network-level provider failure falls back to keyword, degradation visible", async () => {
    if (!dbUp || !ollamaUp) return;
    // "pgvector" matches the alpha hybrid corpus; "OR alpacas" matches the
    // dead-ks keyword fallback corpus — both paths visible in one call.
    const r = await post("/v1/search", { query: "pgvector OR alpacas", ks: [ALPHA, DEAD, DEAD2], mode: "auto", limit: 10 }, adminToken);
    expect(r.status).toBe(200);
    const results = r.body.results as Json[];
    const fb = r.body.fallback as Json;
    expect(fb).toBeDefined();
    expect(fb.mode).toBe("keyword");
    expect((fb.ks as string[]).sort()).toEqual([DEAD, DEAD2].sort());
    expect(String(fb.reason)).toContain("cannot reach");
    // both paths returned data: alpha (hybrid) + dead ks (keyword fallback)
    const ksSet = new Set(results.map((h) => h.ks));
    expect(ksSet.has(ALPHA)).toBe(true);
    expect(ksSet.has(DEAD)).toBe(true);
  });

  it("auto mode: an openai ks with an unreachable provider also falls back (per-provider network detection)", async () => {
    if (!dbUp) return;
    // "wombats" matches the seeded openai-dead chunk (keyword fallback results)
    const r = await post("/v1/search", { query: "wombats", ks: [OPENAI_DEAD], mode: "auto", limit: 5 }, adminToken);
    expect(r.status).toBe(200);
    const fb = r.body.fallback as Json;
    expect(fb.mode).toBe("keyword");
    expect(fb.ks).toEqual([OPENAI_DEAD]);
    expect(String(fb.reason)).toContain("cannot reach embedding provider");
    expect((r.body.results as Json[]).length).toBeGreaterThan(0);
  });

  it("HARD RULE: a 4xx provider response is a loud error — no fallback, no keyword results", async () => {
    if (!dbUp) return;
    for (const [alias, needle] of [
      [BAD400, "provider returned 400"],
      [BAD401, "provider returned 401"],
    ] as const) {
      const r = await post("/v1/search", { query: QUERY, ks: [alias], mode: "auto", limit: 5 }, adminToken);
      expect(r.status).toBe(502);
      expect(String(r.body.error)).toContain(needle);
      expect(r.body.fallback).toBeUndefined();
      expect(r.body.results).toBeUndefined();
      // explicit hybrid is equally loud
      const h = await post("/v1/search", { query: QUERY, ks: [alias], mode: "hybrid" }, adminToken);
      expect(h.status).toBe(502);
    }
    // even mixed with a healthy ks, one loud 4xx fails the whole search — never a silent partial degradation
    if (ollamaUp) {
      const mixed = await post("/v1/search", { query: QUERY, ks: [ALPHA, BAD400], mode: "auto" }, adminToken);
      expect(mixed.status).toBe(502);
    }
  });

  it("HARD RULE: a missing openai API key is a loud config error — no fallback", async () => {
    if (!dbUp) return;
    const r = await post("/v1/search", { query: QUERY, ks: [OPENAI_NOKEY], mode: "auto" }, adminToken);
    expect(r.status).toBe(502);
    expect(String(r.body.error)).toContain("missing API key");
    expect(r.body.fallback).toBeUndefined();
  });

  it("keyword mode works on a broken-provider ks (the provider is never contacted)", async () => {
    if (!dbUp) return;
    const r = await post("/v1/search", { query: "alpacas", ks: [DEAD], mode: "keyword" }, adminToken);
    expect(r.status).toBe(200);
    expect(r.body.fallback).toBeUndefined();
    const hits = r.body.results as Json[];
    expect(hits.length).toBe(1);
    expect(hits[0]!.source).toBe("dead-doc-2");
    const bad = await post("/v1/search", { query: "guanacos", ks: [BAD400], mode: "keyword" }, adminToken);
    expect(bad.status).toBe(200);
    expect((bad.body.results as Json[])[0]!.source).toBe("bad400-doc-1");
  });

  it("REST search requires authentication; anonymous -> 401", async () => {
    if (!dbUp) return;
    const r = await post("/v1/search", { query: QUERY });
    expect(r.status).toBe(401);
  });

  // ---- parity: REST vs MCP --------------------------------------------------

  it("PARITY: same query + same ks -> REST results EXACTLY equal MCP structuredContent.results (hybrid)", async () => {
    if (!dbUp || !ollamaUp) return;
    const rest = await post("/v1/search", { query: QUERY, ks: [ALPHA], mode: "hybrid", limit: 5 }, adminToken);
    expect(rest.status).toBe(200);
    const tool = await callTool("search", { query: QUERY, ks: [ALPHA], mode: "hybrid", limit: 5 }, adminToken);
    const structured = tool.structuredContent as Json;
    expect(structured.results).toEqual(rest.body.results);
  });

  it("PARITY: auto-mode fallback object identical on both paths, rankings identical across ks", async () => {
    if (!dbUp || !ollamaUp) return;
    const args = { query: "pgvector OR alpacas", ks: [ALPHA, DEAD, DEAD2], mode: "auto", limit: 10 };
    const rest = await post("/v1/search", args, adminToken);
    expect(rest.status).toBe(200);
    const tool = await callTool("search", args, adminToken);
    const structured = tool.structuredContent as Json;
    expect(structured.results).toEqual(rest.body.results);
    expect(structured.fallback).toEqual(rest.body.fallback);
    // the MCP text payload carries the fallback notice
    expect(toolText(tool).startsWith("[auto] embedding provider unreachable for")).toBe(true);
  });

  // ---- reading routes ---------------------------------------------------------

  it("entries list: pagination, source filter, ordering", async () => {
    if (!dbUp || !ollamaUp) return;
    const all = await get(`/v1/ks/${ALPHA}/entries?limit=200`, adminToken);
    expect(all.status).toBe(200);
    const rows = all.body as unknown as { id: number; source: string; chunk_index: number; chars: number; created_at: string }[];
    expect(rows.length).toBeGreaterThan(3);
    for (let i = 1; i < rows.length; i++) {
      const prev = rows[i - 1]!;
      const cur = rows[i]!;
      expect(`${prev.source}#${prev.chunk_index}` <= `${cur.source}#${cur.chunk_index}`).toBe(true);
    }
    const page = await get(`/v1/ks/${ALPHA}/entries?limit=2&offset=2`, adminToken);
    const paged = page.body as unknown as { id: number }[];
    expect(paged.length).toBe(2);
    expect(paged[0]!.id).toBe(rows[2]!.id);

    const bySource = await get(`/v1/ks/${ALPHA}/entries?source=notes-fastify`, adminToken);
    const srcRows = bySource.body as unknown as { source: string }[];
    expect(srcRows.length).toBeGreaterThan(0);
    for (const row of srcRows) expect(row.source).toBe("notes-fastify");
  });

  it("entry detail: full content; unknown id -> 404; non-numeric id -> 400", async () => {
    if (!dbUp || !ollamaUp) return;
    const list = await get(`/v1/ks/${ALPHA}/entries?limit=1`, adminToken);
    const first = (list.body as unknown as { id: number }[])[0]!;
    const one = await get(`/v1/ks/${ALPHA}/entries/${first.id}`, adminToken);
    expect(one.status).toBe(200);
    expect(typeof one.body.content).toBe("string");
    expect((one.body.content as string).length).toBeGreaterThan(0);
    expect(one.body.metadata).toBeDefined();

    const missing = await get(`/v1/ks/${ALPHA}/entries/999999`, adminToken);
    expect(missing.status).toBe(404);
    const bad = await get(`/v1/ks/${ALPHA}/entries/abc`, adminToken);
    expect(bad.status).toBe(400);
  });

  it("sources: chunk counts, chars, tag union, first/last fed", async () => {
    if (!dbUp || !ollamaUp) return;
    const r = await get(`/v1/ks/${ALPHA}/sources`, adminToken);
    expect(r.status).toBe(200);
    const rows = r.body as unknown as { source: string; chunks: number; chars: number; tags: string[]; first_fed_at: string; last_fed_at: string }[];
    const pg = rows.find((s) => s.source === "notes-pgvector")!;
    expect(pg.chunks).toBeGreaterThan(0);
    expect(pg.chars).toBeGreaterThan(0);
    expect(pg.tags).toEqual(expect.arrayContaining(["vector", "pg"]));
    expect(new Date(pg.first_fed_at).getTime()).toBeLessThanOrEqual(new Date(pg.last_fed_at).getTime());
    expect(rows.find((s) => s.source === "manual")).toBeDefined();
  });

  it("tags: counts sorted by usage", async () => {
    if (!dbUp || !ollamaUp) return;
    const r = await get(`/v1/ks/${ALPHA}/tags?limit=10`, adminToken);
    expect(r.status).toBe(200);
    const rows = r.body as unknown as { tag: string; entries_count: number }[];
    expect(rows.length).toBeGreaterThan(0);
    for (let i = 1; i < rows.length; i++) {
      expect(rows[i - 1]!.entries_count).toBeGreaterThanOrEqual(rows[i]!.entries_count);
    }
    const vector = rows.find((t) => t.tag === "vector");
    expect(vector).toBeDefined();
    expect(vector!.entries_count).toBeGreaterThan(0);
  });

  // ---- prune ------------------------------------------------------------------

  it("prune rules: exactly one of ids/sourceName; 'manual' is not prunable by name", async () => {
    if (!dbUp || !ollamaUp) return;
    const both = await post(`/v1/ks/${ALPHA}/prune`, { ids: [1], sourceName: "notes-fastify" }, adminToken);
    expect(both.status).toBe(400);
    const neither = await post(`/v1/ks/${ALPHA}/prune`, {}, adminToken);
    expect(neither.status).toBe(400);
    const empty = await post(`/v1/ks/${ALPHA}/prune`, { ids: [] }, adminToken);
    expect(empty.status).toBe(400);
    const manual = await post(`/v1/ks/${ALPHA}/prune`, { sourceName: "manual" }, adminToken);
    expect(manual.status).toBe(400);
    expect(String(manual.body.error)).toContain("'manual' source cannot be pruned by name");
    // ...but prunable by id
    const entries = await get(`/v1/ks/${ALPHA}/entries?source=manual`, adminToken);
    const manualId = (entries.body as unknown as { id: number }[])[0]!.id;
    const byIds = await post(`/v1/ks/${ALPHA}/prune`, { ids: [manualId] }, adminToken);
    expect(byIds.status).toBe(200);
    expect(byIds.body.chunks).toBe(1);
    expect(byIds.body.chars).toBeGreaterThan(0);
  });

  it("prune by sourceName removes chunks + chars and reports the volume", async () => {
    if (!dbUp || !ollamaUp) return;
    const before = await get(`/v1/ks/${ALPHA}/entries?source=notes-ollama`, adminToken);
    const beforeRows = before.body as unknown as { id: number; chars: number }[];
    const expectedChars = beforeRows.reduce((n, r) => n + r.chars, 0);
    const r = await post(`/v1/ks/${ALPHA}/prune`, { sourceName: "notes-ollama" }, adminToken);
    expect(r.status).toBe(200);
    expect(r.body.chunks).toBe(beforeRows.length);
    expect(r.body.chars).toBe(expectedChars);
    const after = await get(`/v1/ks/${ALPHA}/entries?source=notes-ollama`, adminToken);
    expect((after.body as unknown as Json[]).length).toBe(0);
    // pruning an absent source is a no-op answer, not an error
    const again = await post(`/v1/ks/${ALPHA}/prune`, { sourceName: "notes-ollama" }, adminToken);
    expect(again.status).toBe(200);
    expect(again.body.chunks).toBe(0);
  });

  it("prune by ids reports notFound for missing ids", async () => {
    if (!dbUp || !ollamaUp) return;
    const entries = await get(`/v1/ks/${ALPHA}/entries?limit=1&source=notes-fastify`, adminToken);
    const id = (entries.body as unknown as { id: number }[])[0]!.id;
    const r = await post(`/v1/ks/${ALPHA}/prune`, { ids: [id, 99999999] }, adminToken);
    expect(r.status).toBe(200);
    expect(r.body.chunks).toBe(1);
    expect(r.body.notFound).toBe(1);
  });

  it("prune is Editor+ per the §6 matrix", async () => {
    if (!dbUp || !ollamaUp) return;
    const denied = await post(`/v1/ks/${ALPHA}/prune`, { ids: [1] }, readerToken);
    expect(denied.status).toBe(403);
    const deniedMcp = await post(`/v1/ks/${ALPHA}/prune`, { ids: [1] }, mcpAllToken);
    expect(deniedMcp.status).toBe(403);
    // editor (NULL-scoped Editor row) may prune — unknown ids answer notFound: 1
    const ok = await post(`/v1/ks/${ALPHA}/prune`, { ids: [424242] }, editorToken);
    expect(ok.status).toBe(200);
    expect(ok.body.notFound).toBe(1);
  });

  // ---- MCP endpoint -------------------------------------------------------------

  it("MCP: initialize handshake + tools/list (six read-only tools)", async () => {
    if (!dbUp) return;
    const init = await mcp(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "vitest", version: "0.0.0" } },
      },
      adminToken,
    );
    expect(init.status).toBe(200);
    const result = init.body.result as Json;
    expect((result.serverInfo as Json).name).toBe("gresy");
    expect(String(result.instructions)).toContain("Available knowledge sources:");
    expect(typeof result.protocolVersion).toBe("string");

    const notif = await mcp({ jsonrpc: "2.0", method: "notifications/initialized" }, adminToken);
    expect(notif.status).toBe(202);

    const list = await mcp({ jsonrpc: "2.0", id: 2, method: "tools/list" }, adminToken);
    expect(list.status).toBe(200);
    const tools = ((list.body.result as Json).tools as { name: string }[]).map((t) => t.name).sort();
    expect(tools).toEqual(["get_entry", "list_entries", "list_ks", "list_sources", "list_tags", "search"]);
  });

  it("MCP: search/list_ks/get_entry/list_entries/list_sources/list_tags behave", async () => {
    if (!dbUp || !ollamaUp) return;
    const ksList = JSON.parse(toolText(await callTool("list_ks", {}, adminToken))) as Json[];
    const alpha = ksList.find((k) => k.alias === ALPHA) as Json;
    expect(alpha).toBeDefined();
    expect(alpha.search_mode).toBe("auto");
    expect(alpha.entries as number).toBeGreaterThan(0);

    const tool = await callTool("search", { query: QUERY, ks: [ALPHA], mode: "hybrid", limit: 3 }, adminToken);
    const results = (tool.structuredContent as Json).results as Json[];
    expect(results.length).toBeGreaterThan(0);
    expect(results[0]!.source).toBe("notes-pgvector");

    const detail = JSON.parse(toolText(await callTool("get_entry", { ks: ALPHA, id: results[0]!.id }, adminToken))) as Json;
    expect(typeof detail.content).toBe("string");
    expect((detail.content as string).length).toBeGreaterThan(0);

    const entries = JSON.parse(toolText(await callTool("list_entries", { ks: ALPHA, limit: 5 }, adminToken))) as Json[];
    expect(entries.length).toBeGreaterThan(0);

    const sources = JSON.parse(toolText(await callTool("list_sources", { ks: ALPHA }, adminToken))) as Json[];
    expect(sources.length).toBeGreaterThan(0);

    const tags = JSON.parse(toolText(await callTool("list_tags", { ks: ALPHA }, adminToken))) as Json[];
    expect(tags.length).toBeGreaterThan(0);
  });

  it("MCP: tool errors surface as isError results (unknown ks, unknown entry, invalid args)", async () => {
    if (!dbUp) return;
    const badKs = await callTool("search", { query: QUERY, ks: ["missing-ks"] }, adminToken);
    expect(badKs.isError).toBe(true);
    expect(toolText(badKs)).toContain("not configured on this server");

    const badEntry = await callTool("get_entry", { ks: ALPHA, id: 99999999 }, adminToken);
    expect(badEntry.isError).toBe(true);
    expect(toolText(badEntry)).toContain("not found");

    const noArgs = await callTool("search", {}, adminToken);
    expect(noArgs.isError).toBe(true); // SDK input validation -> tool error result

    const unknown = await callTool("nope", {}, adminToken);
    expect(unknown.isError).toBe(true);
    expect(toolText(unknown)).toContain("not found");
  });

  it("MCP: user scoping — Mcp-only user sees only permitted ks (REST is 403 for them)", async () => {
    if (!dbUp || !ollamaUp) return;
    // mcpall (Mcp, every ks): sees alpha + dead ks
    const all = JSON.parse(toolText(await callTool("list_ks", {}, mcpAllToken))) as { alias: string }[];
    expect(all.map((k) => k.alias)).toEqual(expect.arrayContaining([ALPHA, DEAD]));

    // mcpscope (Mcp scoped to alpha): sees ONLY alpha
    const scoped = JSON.parse(toolText(await callTool("list_ks", {}, mcpScopedToken))) as { alias: string }[];
    expect(scoped.map((k) => k.alias)).toEqual([ALPHA]);
    const denied = await callTool("search", { query: QUERY, ks: [DEAD] }, mcpScopedToken);
    expect(denied.isError).toBe(true);
    expect(toolText(denied)).toContain(`'${DEAD}' is not configured on this server`);

    // reader reaches /mcp too (§6 matrix: every role)
    const readerList = await mcp({ jsonrpc: "2.0", id: 7, method: "tools/list" }, readerToken);
    expect(readerList.status).toBe(200);

    // ...while Mcp-only users are refused on REST ks endpoints
    const restKs = await get("/v1/ks", mcpAllToken);
    expect(restKs.status).toBe(403);
  });

  it("MCP: search reports the auto fallback in structuredContent + text notice", async () => {
    if (!dbUp) return;
    const tool = await callTool("search", { query: "llamas OR alpacas", ks: [DEAD], mode: "auto" }, adminToken);
    const structured = tool.structuredContent as Json;
    expect(structured.fallback).toBeDefined();
    expect((structured.fallback as Json).ks as string[]).toEqual([DEAD]);
    expect(toolText(tool).startsWith("[auto] embedding provider unreachable for ks 'dead'")).toBe(true);
    // and the keyword results are there
    expect(((structured.results as Json[]).length)).toBe(2);
  });

  it("MCP: 401 without credentials; GET/DELETE are 405", async () => {
    if (!dbUp) return;
    const anon = await mcp({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    expect(anon.status).toBe(401);

    const gel = await app!.inject({ method: "GET", url: "/mcp", headers: { accept: "text/event-stream" } });
    expect(gel.statusCode).toBe(405);
    const del = await app!.inject({ method: "DELETE", url: "/mcp" });
    expect(del.statusCode).toBe(405);
  });

  it("docs-json reflects the live search/reading/mcp surface", async () => {
    if (!dbUp) return;
    const r = await get("/docs-json", adminToken);
    expect(r.status).toBe(200);
    const paths = Object.keys(r.body.paths as Json);
    expect(paths).toEqual(
      expect.arrayContaining([
        "/v1/search",
        "/v1/ks/{alias}/entries",
        "/v1/ks/{alias}/entries/{id}",
        "/v1/ks/{alias}/sources",
        "/v1/ks/{alias}/tags",
        "/v1/ks/{alias}/prune",
        "/mcp",
      ]),
    );
    const searchPost = ((r.body.paths as Json)["/v1/search"] as Json).post as Json;
    expect(searchPost).toBeDefined();
  });
});
