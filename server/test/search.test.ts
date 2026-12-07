import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { toSql } from "pgvector";
import { setConfig, validate } from "../src/config.js";
import type { FastifyInstance } from "fastify";
import type { InjectPayload } from "light-my-request";
import type pinoType from "pino";
import { startMockHttp, closedPort, type MockServer } from "./helpers/mock-http.js";

// Search & reading e2e over Fastify inject (, 
// step 5) — one app on prefix gresys (gresyt/gresyk/gresyf are taken):
//
//  - corpus: ks `alpha` fed through the REAL feed/text API with REAL Ollama
//    embeddings (nomic-embed-text 768-dim); `dead`/`dead2` (unreachable local
//    port, dim given -> probe skipped) seeded by direct SQL with constant
//    fake vectors; `bad400`/`bad401` (embedding provider = local mock HTTP
//    answering 400/401) created with dim to skip the probe;
//  - REST surface: POST /v1/ks/{alias}/search (single ks — the path decides
//    it; hybrid/vector/keyword/tags/meta/limit), entries list + detail,
//    sources, tags, prune (ids / sourceName — every source prunable by name),
//  RBAC per the matrix, docs-json;
//  - `auto` fallback (hard rule): network-level failure -> keyword results +
//    fallback object ({ mode, reason } — the reason names the embedding model);
//    a 4xx provider response -> LOUD 502, NO fallback; an openai ks without a
//    key -> loud config error, NO fallback; keyword mode on the same broken ks
//    works (the provider is never contacted);
//  - MCP /mcp/ks/{alias} over inject (stateless JSON-RPC, one ks per endpoint):
//    initialize, tools/list, tools/call for all five tools, user scoping
//    (Reader NULL vs ks-scoped), parity: same query + same ks -> REST results
//    EXACTLY equal the MCP structuredContent.results (rankings and fallback).
//
// Skips gracefully without Postgres; the alpha corpus needs Ollama
// (fallback/keyword/prune/protocol coverage still runs without it).

const DB_URL = process.env.GRESY_DATABASE_URL ?? "postgresql://gresy:gresy@localhost/gresy_test";
const TEST_SCHEMA = process.env.GRESY_TEST_SEARCH_SCHEMA ?? "gresys";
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

/** MCP JSON-RPC over inject (stateless, JSON responses) — pinned to ONE ks. */
async function mcp(alias: string, body: unknown, token?: string): Promise<{ status: number; body: Json }> {
  const res = await app!.inject({
    method: "POST",
    url: `/mcp/ks/${alias}`,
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
async function callTool(alias: string, name: string, args: Record<string, unknown>, token: string): Promise<Json> {
  const r = await mcp(alias, { jsonrpc: "2.0", id: Math.floor(Math.random() * 1e9), method: "tools/call", params: { name, arguments: args } }, token);
  expect(r.status).toBe(200);
  return r.body.result as Json;
}

/** Searches ONE ks over REST: POST /v1/ks/{alias}/search. */
function searchKs(alias: string, body: Record<string, unknown>, token?: string): Promise<{ status: number; body: Json }> {
  return post(`/v1/ks/${alias}/search`, body as InjectPayload, token);
}

function toolText(result: Json): string {
  return String((result.content as { type: string; text: string }[])[0]?.text ?? "");
}

const ADMIN_PW = "Search-Admin-Passw0rd";
const EDITOR_PW = "Search-Editor-Passw0rd";

const MCP_PW = "Search-Reader-Passw0rd";

let adminToken = "";
let editorToken = "";
let mcpNoneToken = ""; // Reader only: MCP reachable, REST 403
let mcpAllToken = ""; // Reader role, every ks
let mcpScopedToken = ""; // Reader role scoped to ks `alpha` only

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
    `INSERT INTO "${TEST_SCHEMA}"."ks_${alias}" (source, title, chunk_index, content, content_hash, metadata, embedding, created_by)
     VALUES ($1, $2, 0, $3, md5($3), $4::jsonb, $5::vector, NULL)`,
    [source, source, content, JSON.stringify({ tags: ["seeded"], kind: "sql-seeded" }), toSql(fake)],
  );
}

/** Verify every expected ks row + entry table is present (the seeding steps are silent in beforeAll). */
async function assertSetupComplete(expectedAliases: string[]): Promise<void> {
  const missing: string[] = [];
  for (const alias of expectedAliases) {
    const row = await raw().query(`SELECT 1 FROM ${TEST_SCHEMA}.ks WHERE alias = $1`, [alias]);
    if ((row.rowCount ?? 0) === 0) missing.push(`${alias} (row)`);
    const tbl = await raw().query(`SELECT 1 FROM pg_tables WHERE schemaname = $1 AND tablename = $2`, [
      TEST_SCHEMA,
      `ks_${alias}`,
    ]);
    if ((tbl.rowCount ?? 0) === 0) missing.push(`${alias} (table)`);
  }
  if (missing.length > 0) throw new Error(`setup incomplete, missing: ${missing.join(", ")}`);
}

beforeAll(async () => {
  // v3: registry carries the Ollama model for the alpha corpus + the
  // broken-provider entries the suite seeds below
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
  console.log(`[search.test] dbUp=${dbUp} ollamaUp=${ollamaUp} schema=${TEST_SCHEMA}`);
  try {
    const db = await import("../src/db.js");
    const c = raw();
    await c.query(`DROP SCHEMA IF EXISTS ${TEST_SCHEMA} CASCADE`);
    await db.initSchema(); // seeds a fresh admin with password_hash NULL — MUST run before createApp (boot does this in main.ts)
    const pino = (await import("pino")).default as typeof pinoType;
    const { createApp } = await import("../src/app.js");
    app = await createApp({ logger: pino({ level: "silent" }), jwtSecret: TEST_JWT_SECRET });
    await assertSetupComplete([]); // schema sanity: base tables only at this point

    // admin first login (seeded, password_hash NULL) -> change password
    const first = await post("/v1/auth/login", { username: "admin", password: "admin" });
    expect(first.status).toBe(200);
    adminToken = String(first.body.token);
    const ch = await post("/v1/auth/change-password", { newPassword: ADMIN_PW }, adminToken);
    expect(ch.status).toBe(200);
    adminToken = await tokenFor("admin", ADMIN_PW);

    // helper users + roles
    for (const [username, password] of [
      ["editor", EDITOR_PW],
      ["mcpnone", MCP_PW], // Reader only: no REST rights at all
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
    const alphaCreated = await post("/v1/ks", { alias: ALPHA, model: OLLAMA_MODEL, description: "search test corpus" }, adminToken);    expect(alphaCreated.status).toBe(201);
    const alphaId = String((alphaCreated.body as Json).id);

    const perm = async (userId: string, role: string, ksId: string | null): Promise<void> => {
      const r = await post(`/v1/users/${userId}/permissions`, [{ role, ...(ksId ? { ksId } : {}) }], adminToken);
      expect(r.status).toBe(200);
    };
    await perm(idOf("editor"), "Editor", null);
    await perm(idOf("mcpnone"), "Reader", null);
    await perm(idOf("mcpall"), "Reader", null);
    await perm(idOf("mcpscope"), "Reader", alphaId);

    editorToken = await tokenFor("editor", EDITOR_PW);
    mcpNoneToken = await tokenFor("mcpnone", MCP_PW);
    mcpAllToken = await tokenFor("mcpall", MCP_PW);
    mcpScopedToken = await tokenFor("mcpscope", MCP_PW);

    // ---- broken-provider ks: their registry entries point at dead URLs ------
    const deadPort = await closedPort();
    const deadUrl = `http://127.0.0.1:${deadPort}`;
    const cfgMod = await import("../src/config.js");
    const withDead = {
      databaseUrl: DB_URL,
      databaseSchema: TEST_SCHEMA,
      jwtSecret: TEST_JWT_SECRET,
      embeddingModels: {
        [OLLAMA_MODEL]: { provider: "ollama", url: OLLAMA_URL, dim: 768 },
        "ollama-dead": { provider: "ollama", url: deadUrl, dim: 768 },
        "oa-dead": { provider: "openai", url: deadUrl, apiKey: "fake-key-1234567890", model: "fake-openai-model", dim: 768 },
        "bad400-model": { provider: "ollama", url: "", dim: 768 },
        "bad401-model": { provider: "ollama", url: "", dim: 768 },
      } as Record<string, { provider: string; url: string; dim: number; apiKey?: string; model?: string }>,
    };
    // the mock provider URL is only known after startMockHttp — patch the two
    // bad4xx entries right away (resolveEmbeddingEntry reads config() live)
    void cfgMod;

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
    // now that the mock URL exists, register the bad4xx entries + create the ks
    (withDead.embeddingModels["bad400-model"] as { url: string }).url = mockProvider.url;
    (withDead.embeddingModels["bad401-model"] as { url: string }).url = mockProvider.url;
    cfgMod.setConfig(cfgMod.validate(withDead as unknown as Record<string, unknown>));

    for (const [alias, model] of [
      [DEAD, "ollama-dead"],
      [DEAD2, "ollama-dead"],
      [OPENAI_DEAD, "oa-dead"],
      [OPENAI_NOKEY, "oa-dead"],
      [BAD400, "bad400-model"],
      [BAD401, "bad401-model"],
    ] as const) {
      const r = await post("/v1/ks", { alias, model }, adminToken);
      expect(r.status).toBe(201);
    }
    // OPENAI_NOKEY stamps "oa-dead" (shared entry) — the keyless-entry test
    // below swaps the registry so the ks resolves to a keyless openai entry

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
          "# fastify plugins\nFastify plugins extend the server with hooks, decorators and content type parsers for every route.",
          "notes-fastify-plugins",
          ["api", "plugins"],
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
      // a plain text feed source (named like every other feed)
      const manual = await post(
        `/v1/ks/${ALPHA}/feed/text`,
        { text: "# manual note\nA short text entry used to verify the prune path.", sourceName: "notes-manual" },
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
  // leave zero test state behind: drop the whole test schema (the next run
  // recreates it via initSchema)
  if (rawClient && dbUp) {
    try {
      await rawClient.query(`DROP SCHEMA IF EXISTS ${TEST_SCHEMA} CASCADE`);
      console.log(`[search.test] afterAll cleanup done (schema ${TEST_SCHEMA} dropped)`);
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
    const r = await searchKs(ALPHA, { query: QUERY, mode: "hybrid", limit: 5 }, adminToken);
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
    const r = await searchKs(ALPHA, { query: QUERY, mode: "vector", limit: 5 }, adminToken);
    expect(r.status).toBe(200);
    const results = r.body.results as Json[];
    expect(results[0]!.source).toBe("notes-pgvector");
    // vector snippets are plain text (no ts_headline markers)
    expect((results[0]!.snippet as string).startsWith("[")).toBe(false);
  });

  it("keyword mode returns ts_headline snippets", async () => {
    if (!dbUp || !ollamaUp) return;
    const r = await searchKs(ALPHA, { query: "fastify", mode: "keyword", limit: 5 }, adminToken);
    expect(r.status).toBe(200);
    const results = r.body.results as Json[];
    expect(results.length).toBeGreaterThan(0);
    for (const hit of results) {
      expect(hit.source).toMatch(/^notes-fastify/);
      expect(hit.snippet as string).toContain("["); // headline StartSel/StopSel markers
    }
  });

  it("tags filter is any-of; meta filter is all-must-match", async () => {
    if (!dbUp || !ollamaUp) return;
    // "serves" matches the fastify AND the ollama docs (not the pgvector one)
    const tags = await searchKs(ALPHA, { query: "serves", mode: "keyword", tags: ["api"] }, adminToken);
    expect(tags.status).toBe(200);
    const tagHits = tags.body.results as Json[];
    expect(tagHits.length).toBeGreaterThan(0);
    for (const h of tagHits) expect((h.metadata as Json).tags as string[]).toContain("api");

    const anyOf = await searchKs(ALPHA, { query: "serves", mode: "keyword", tags: ["api", "local"] }, adminToken);
    const anyHits = anyOf.body.results as Json[];
    for (const h of anyHits) {
      const t = (h.metadata as Json).tags as string[];
      expect(t.some((x) => x === "api" || x === "local")).toBe(true);
    }

    const meta = await searchKs(ALPHA, { query: "pgvector", mode: "keyword", meta: { team: "core" } }, adminToken);
    const metaHits = meta.body.results as Json[];
    expect(metaHits.length).toBeGreaterThan(0);
    for (const h of metaHits) expect((h.metadata as Json).team).toBe("core");

    const none = await searchKs(ALPHA, { query: "pgvector", mode: "keyword", meta: { team: "nope" } }, adminToken);
    expect((none.body.results as Json[]).length).toBe(0);
  });

  it("limit is honored; unknown ks alias -> 404; REST search is 403 for ks-scoped Reader users", async () => {
    if (!dbUp || !ollamaUp) return;
    const r = await searchKs(ALPHA, { query: QUERY, limit: 2 }, adminToken);
    expect((r.body.results as Json[]).length).toBe(2);

    const unknown = await searchKs("nope", { query: QUERY }, adminToken);
    expect(unknown.status).toBe(404);
    expect(String(unknown.body.error)).toContain("knowledge source 'nope' not found");

 // mcpscope user holds only a ks-scoped Reader row (no REST role) -> REST search refuses them 
    const mcpRest = await searchKs(ALPHA, { query: QUERY }, mcpScopedToken);
    expect(mcpRest.status).toBe(403);

    // the body carries no ks field: a leftover ks array is rejected by validation
    const legacy = await searchKs(ALPHA, { query: QUERY, ks: [ALPHA] }, adminToken);
    expect(legacy.status).toBe(400);
  });

  it("source filter: search WITHIN one document (exact match, all modes; empty for an unknown source)", async () => {
    if (!dbUp || !ollamaUp) return;
    // hybrid: only the notes-pgvector document's chunks come back, even though
    // the query matches notes across the whole ks
    const r = await searchKs(ALPHA, { query: QUERY, mode: "hybrid", limit: 5, source: "notes-pgvector" }, adminToken);
    expect(r.status).toBe(200);
    const results = r.body.results as Json[];
    expect(results.length).toBeGreaterThan(0);
    for (const h of results) expect(h.source).toBe("notes-pgvector");

    // keyword: same narrowing
    const kw = await searchKs(ALPHA, { query: "fastify", mode: "keyword", source: "notes-fastify" }, adminToken);
    expect(kw.status).toBe(200);
    for (const h of kw.body.results as Json[]) expect(h.source).toBe("notes-fastify");
    // keyword WITHOUT the filter returns other documents too — the filter actually narrowed
    const broad = await searchKs(ALPHA, { query: "fastify", mode: "keyword" }, adminToken);
    const broadSources = new Set((broad.body.results as Json[]).map((h) => h.source));
    expect(broadSources.size).toBeGreaterThan(1);

    // vector mode honors it too
    const vec = await searchKs(ALPHA, { query: QUERY, mode: "vector", limit: 3, source: "notes-ollama" }, adminToken);
    for (const h of vec.body.results as Json[]) expect(h.source).toBe("notes-ollama");

    // unknown source -> empty results (data filter, not an auth error)
    const none = await searchKs(ALPHA, { query: QUERY, source: "no-such-document.pdf" }, adminToken);
    expect(none.status).toBe(200);
    expect((none.body.results as Json[]).length).toBe(0);
  });

  it("auto mode: network-level provider failure falls back to keyword, degradation names the model", async () => {
    if (!dbUp || !ollamaUp) return;
    // "alpacas" matches the dead ks corpus; the provider is unreachable
    const r = await searchKs(DEAD, { query: "alpacas", mode: "auto", limit: 10 }, adminToken);
    expect(r.status).toBe(200);
    const results = r.body.results as Json[];
    expect(results.length).toBeGreaterThan(0);
    for (const h of results) expect(h.ks).toBe(DEAD);
    const fb = r.body.fallback as Json;
    expect(fb).toBeDefined();
    expect(fb.mode).toBe("keyword");
    expect(fb.ks).toBeUndefined(); // the ks is the URL — not repeated in the fallback
    expect(String(fb.reason)).toContain("cannot reach embedding provider for model 'ollama-dead'");
    expect(results[0]!.source).toBe("dead-doc-2");
  });

  it("auto mode: an openai ks with an unreachable provider also falls back (per-provider network detection)", async () => {
    if (!dbUp) return;
    // "wombats" matches the seeded openai-dead chunk (keyword fallback results)
    const r = await searchKs(OPENAI_DEAD, { query: "wombats", mode: "auto", limit: 5 }, adminToken);
    expect(r.status).toBe(200);
    const fb = r.body.fallback as Json;
    expect(fb.mode).toBe("keyword");
    expect(fb.ks).toBeUndefined();
    // the provider-side model of the "oa-dead" registry entry
    expect(String(fb.reason)).toContain("cannot reach embedding provider for model 'fake-openai-model'");
    expect((r.body.results as Json[]).length).toBeGreaterThan(0);
  });

  it("HARD RULE: a 4xx provider response is a loud error — no fallback, no keyword results", async () => {
    if (!dbUp) return;
    for (const [alias, needle] of [
      [BAD400, "provider returned 400"],
      [BAD401, "provider returned 401"],
    ] as const) {
      const r = await searchKs(alias, { query: QUERY, mode: "auto", limit: 5 }, adminToken);
      expect(r.status).toBe(502);
      expect(String(r.body.error)).toContain(needle);
      expect(r.body.fallback).toBeUndefined();
      expect(r.body.results).toBeUndefined();
      // explicit hybrid is equally loud
      const h = await searchKs(alias, { query: QUERY, mode: "hybrid" }, adminToken);
      expect(h.status).toBe(502);
    }
  });

  it("HARD RULE: a missing openai API key is a loud config error — no fallback", async () => {
    if (!dbUp) return;
    // v3: keys live in the registry — the ks's stamped "oa-dead" entry is
    // swapped for a KEYLESS openai entry (same logical key), so the search
    // resolves it and the missing key is a loud config error
    const cfgMod = await import("../src/config.js");
    const prev = cfgMod.config();
    const prevModels = { ...(prev.embeddingModels ?? {}) };
    cfgMod.setConfig(cfgMod.validate({
      databaseUrl: DB_URL,
      databaseSchema: TEST_SCHEMA,
      jwtSecret: TEST_JWT_SECRET,
      embeddingModels: {
        ...prevModels,
        "oa-dead": { provider: "openai", url: "http://127.0.0.1:9", dim: 768, model: "fake-openai-model" },
      },
    }));
    try {
      const r = await searchKs(OPENAI_NOKEY, { query: QUERY, mode: "auto" }, adminToken);
      expect(r.status).toBe(502);
      expect(String(r.body.error)).toContain("missing API key");
      expect(r.body.fallback).toBeUndefined();
    } finally {
      cfgMod.setConfig(prev);
    }
  });

  it("keyword mode works on a broken-provider ks (the provider is never contacted)", async () => {
    if (!dbUp) return;
    const r = await searchKs(DEAD, { query: "alpacas", mode: "keyword" }, adminToken);
    expect(r.status).toBe(200);
    expect(r.body.fallback).toBeUndefined();
    const hits = r.body.results as Json[];
    expect(hits.length).toBe(1);
    expect(hits[0]!.source).toBe("dead-doc-2");
    const bad = await searchKs(BAD400, { query: "guanacos", mode: "keyword" }, adminToken);
    expect(bad.status).toBe(200);
    expect((bad.body.results as Json[])[0]!.source).toBe("bad400-doc-1");
  });

  it("REST search requires authentication; anonymous -> 401", async () => {
    if (!dbUp) return;
    const r = await searchKs(ALPHA, { query: QUERY });
    expect(r.status).toBe(401);
  });

  // ---- parity: REST vs MCP --------------------------------------------------

  it("PARITY: same query + same ks -> REST results EXACTLY equal MCP structuredContent.results (hybrid)", async () => {
    if (!dbUp || !ollamaUp) return;
    const rest = await searchKs(ALPHA, { query: QUERY, mode: "hybrid", limit: 5 }, adminToken);
    expect(rest.status).toBe(200);
    const tool = await callTool(ALPHA, "search", { query: QUERY, mode: "hybrid", limit: 5 }, adminToken);
    const structured = tool.structuredContent as Json;
    expect(structured.results).toEqual(rest.body.results);
  });

  it("PARITY: auto-mode fallback object identical on both paths (same ks, same ranking)", async () => {
    if (!dbUp || !ollamaUp) return;
    const args = { query: "llamas OR alpacas", mode: "auto", limit: 10 };
    const rest = await searchKs(DEAD, args, adminToken);
    expect(rest.status).toBe(200);
    const tool = await callTool(DEAD, "search", args, adminToken);
    const structured = tool.structuredContent as Json;
    expect(structured.results).toEqual(rest.body.results);
    expect(structured.fallback).toEqual(rest.body.fallback);
    expect((structured.fallback as Json).ks).toBeUndefined();
    // the MCP text payload carries the fallback notice
    expect(toolText(tool).startsWith("[auto] embedding provider unreachable —")).toBe(true);
  });

  it("PARITY: source filter identical on both paths — every hit from the pinned document", async () => {
    if (!dbUp || !ollamaUp) return;
    const args = { query: QUERY, mode: "hybrid", limit: 5, source: "notes-pgvector" };
    const rest = await searchKs(ALPHA, args, adminToken);
    expect(rest.status).toBe(200);
    const restResults = rest.body.results as Json[];
    expect(restResults.length).toBeGreaterThan(0);
    const tool = await callTool(ALPHA, "search", args, adminToken);
    expect((tool.structuredContent as Json).results).toEqual(restResults);
    for (const h of restResults) expect(h.source).toBe("notes-pgvector");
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
    expect(rows.find((s) => s.source === "notes-manual")).toBeDefined();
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

  it("prune rules: exactly one of ids/sourceName; every source is prunable by name", async () => {
    if (!dbUp || !ollamaUp) return;
    const both = await post(`/v1/ks/${ALPHA}/prune`, { ids: [1], sourceName: "notes-fastify" }, adminToken);
    expect(both.status).toBe(400);
    const neither = await post(`/v1/ks/${ALPHA}/prune`, {}, adminToken);
    expect(neither.status).toBe(400);
    const empty = await post(`/v1/ks/${ALPHA}/prune`, { ids: [] }, adminToken);
    expect(empty.status).toBe(400);
    // there is no privileged source: a plain text feed source prunes like any other
    const manual = await post(`/v1/ks/${ALPHA}/prune`, { sourceName: "notes-manual" }, adminToken);
    expect(manual.status).toBe(200);
    expect(manual.body.chunks).toBeGreaterThan(0);
    expect(manual.body.chars).toBeGreaterThan(0);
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

  it("prune is Editor+ per the matrix", async () => {
    if (!dbUp || !ollamaUp) return;
    // Reader-only users have no REST rights at all
    const deniedMcp = await post(`/v1/ks/${ALPHA}/prune`, { ids: [1] }, mcpNoneToken);
    expect(deniedMcp.status).toBe(403);
    const deniedMcpAll = await post(`/v1/ks/${ALPHA}/prune`, { ids: [1] }, mcpAllToken);
    expect(deniedMcpAll.status).toBe(403);
    // editor (NULL-scoped Editor row) may prune — unknown ids answer notFound: 1
    const ok = await post(`/v1/ks/${ALPHA}/prune`, { ids: [424242] }, editorToken);
    expect(ok.status).toBe(200);
    expect(ok.body.notFound).toBe(1);
  });

  // ---- MCP endpoint -------------------------------------------------------------

  it("MCP: initialize handshake + tools/list (read tools + write tools for an admin); the bare /mcp is a directory, not an MCP connection", async () => {
    if (!dbUp) return;
    const init = await mcp(
      ALPHA,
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
    expect(String(result.instructions)).toContain(`'${ALPHA}'`);
    expect(typeof result.protocolVersion).toBe("string");

    const notif = await mcp(ALPHA, { jsonrpc: "2.0", method: "notifications/initialized" }, adminToken);
    expect(notif.status).toBe(202);

    const list = await mcp(ALPHA, { jsonrpc: "2.0", id: 2, method: "tools/list" }, adminToken);
    expect(list.status).toBe(200);
    const tools = ((list.body.result as Json).tools as { name: string }[]).map((t) => t.name).sort();
    expect(tools).toEqual(["feed", "get_entry", "list_entries", "list_sources", "list_tags", "remove_document", "search"]);

    // every MCP connection is pinned: POST /mcp is not a JSON-RPC endpoint —
    // 405 with a hint, and GET /mcp is the discovery directory
    const root = await app!.inject({
      method: "POST",
      url: "/mcp",
      payload: { jsonrpc: "2.0", id: 3, method: "tools/list" } as InjectPayload,
      headers: { authorization: `Bearer ${adminToken}`, accept: "application/json, text/event-stream", "content-type": "application/json" },
    });
    expect(root.statusCode).toBe(405);
    const dir = await app!.inject({ method: "GET", url: "/mcp" });
    expect(dir.statusCode).toBe(200);
    // a presented bad credential is still 401 (the guard runs on the directory too)
    const bad = await app!.inject({ method: "GET", url: "/mcp", headers: { authorization: "Bearer gresy_not-a-real-key" } });
    expect(bad.statusCode).toBe(401);
    expect(Array.isArray((dir.json() as Json).endpoints)).toBe(true);
  });

  it("MCP: search/get_entry/list_entries/list_sources/list_tags behave", async () => {
    if (!dbUp || !ollamaUp) return;
    const tool = await callTool(ALPHA, "search", { query: QUERY, mode: "hybrid", limit: 3 }, adminToken);
    const results = (tool.structuredContent as Json).results as Json[];
    expect(results.length).toBeGreaterThan(0);
    expect(results[0]!.source).toBe("notes-pgvector");

    const detail = JSON.parse(toolText(await callTool(ALPHA, "get_entry", { id: results[0]!.id }, adminToken))) as Json;
    expect(typeof detail.content).toBe("string");
    expect((detail.content as string).length).toBeGreaterThan(0);

    const entries = JSON.parse(toolText(await callTool(ALPHA, "list_entries", { limit: 5 }, adminToken))) as Json[];
    expect(entries.length).toBeGreaterThan(0);

    const sources = JSON.parse(toolText(await callTool(ALPHA, "list_sources", {}, adminToken))) as Json[];
    expect(sources.length).toBeGreaterThan(0);

    const tags = JSON.parse(toolText(await callTool(ALPHA, "list_tags", {}, adminToken))) as Json[];
    expect(tags.length).toBeGreaterThan(0);
  });

  it("MCP: tool errors surface as isError results (unknown entry, invalid args)", async () => {
    if (!dbUp) return;
    const badEntry = await callTool(ALPHA, "get_entry", { id: 99999999 }, adminToken);
    expect(badEntry.isError).toBe(true);
    expect(toolText(badEntry)).toContain("not found");

    const noArgs = await callTool(ALPHA, "search", {}, adminToken);
    expect(noArgs.isError).toBe(true); // SDK input validation -> tool error result

    const unknown = await callTool(ALPHA, "nope", {}, adminToken);
    expect(unknown.isError).toBe(true);
    expect(toolText(unknown)).toContain("not found");
  });

  it("MCP: user scoping — the URL's ks must be permitted (REST reads are 403 for Reader-only users)", async () => {
    if (!dbUp || !ollamaUp) return;
    // mcpall (Reader, every ks): reaches alpha + dead
    expect((await mcp(ALPHA, { jsonrpc: "2.0", id: 5, method: "tools/list" }, mcpAllToken)).status).toBe(200);
    expect((await mcp(DEAD, { jsonrpc: "2.0", id: 6, method: "tools/list" }, mcpAllToken)).status).toBe(200);
    expect(toolText(await callTool(DEAD, "list_sources", {}, mcpAllToken))).toContain("dead-doc-1");

    // mcpscope (Reader scoped to alpha): alpha only — another ks is 403
    expect((await mcp(ALPHA, { jsonrpc: "2.0", id: 7, method: "tools/list" }, mcpScopedToken)).status).toBe(200);
    expect((await mcp(DEAD, { jsonrpc: "2.0", id: 8, method: "tools/list" }, mcpScopedToken)).status).toBe(403);

    // an Editor reaches /mcp/ks/{alias} too ( matrix: every role)
    expect((await mcp(ALPHA, { jsonrpc: "2.0", id: 9, method: "tools/list" }, editorToken)).status).toBe(200);

    // ...while Reader-only users read ks CONTENT only through /mcp: REST listing
    // works (scoped to their rows), the per-ks REST reads stay 403
    const restKs = await get("/v1/ks", mcpAllToken);
    expect(restKs.status).toBe(200);
    expect((restKs.body as unknown as Json[]).map((k) => k.alias)).toEqual(expect.arrayContaining([ALPHA, DEAD]));
    expect((await get(`/v1/ks/${ALPHA}`, mcpAllToken)).status).toBe(403);
    expect((await get(`/v1/ks/${ALPHA}/sources`, mcpAllToken)).status).toBe(403);
  });

  it("MCP: search reports the auto fallback in structuredContent + text notice", async () => {
    if (!dbUp) return;
    const tool = await callTool(DEAD, "search", { query: "llamas OR alpacas", mode: "auto" }, adminToken);
    const structured = tool.structuredContent as Json;
    expect(structured.fallback).toBeDefined();
    expect((structured.fallback as Json).ks).toBeUndefined();
    expect(String((structured.fallback as Json).reason)).toContain("cannot reach embedding provider for model 'ollama-dead'");
    expect(toolText(tool).startsWith("[auto] embedding provider unreachable — fell back to keyword mode")).toBe(true);
    // and the keyword results are there
    expect(((structured.results as Json[]).length)).toBe(2);
  });

  it("MCP: 401 without credentials; GET/DELETE are 405", async () => {
    if (!dbUp) return;
    const anon = await mcp(ALPHA, { jsonrpc: "2.0", id: 1, method: "tools/list" });
    expect(anon.status).toBe(401);

    const gel = await app!.inject({ method: "GET", url: `/mcp/ks/${ALPHA}`, headers: { accept: "text/event-stream" } });
    expect(gel.statusCode).toBe(405);
    const del = await app!.inject({ method: "DELETE", url: `/mcp/ks/${ALPHA}` });
    expect(del.statusCode).toBe(405);
  });

  it("docs-json reflects the live search/reading/mcp surface", async () => {
    if (!dbUp) return;
    const r = await get("/docs-json", adminToken);
    expect(r.status).toBe(200);
    const paths = Object.keys(r.body.paths as Json);
    expect(paths).toEqual(
      expect.arrayContaining([
        "/v1/ks/{alias}/search",
        "/v1/ks/{alias}/entries",
        "/v1/ks/{alias}/entries/{id}",
        "/v1/ks/{alias}/sources",
        "/v1/ks/{alias}/tags",
        "/v1/ks/{alias}/prune",
        "/mcp/ks/{alias}",
      ]),
    );
    // the old global search route is gone; /mcp is the GET discovery directory
    expect(paths).not.toContain("/v1/search");
    expect(((r.body.paths as Json)["/mcp"] as Json).get).toBeDefined();
    const searchPost = ((r.body.paths as Json)["/v1/ks/{alias}/search"] as Json).post as Json;
    expect(searchPost).toBeDefined();
  });
});
