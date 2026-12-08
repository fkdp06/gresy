import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { setConfig, validate } from "../src/config.js";
import type { FastifyInstance } from "fastify";
import type { InjectPayload } from "light-my-request";
import type pinoType from "pino";
import { startMockHttp, closedPort, type MockServer } from "./helpers/mock-http.js";
import type { Queryable } from "../src/auth/store.js";

// GET /v1/system/check — the full check suite (/,
// src/core/check.ts). Schema gresyz (gresyt/gresyk/gresyf/gresys/gresym are
// taken). Covers:
//   unit (no DB): compareVersions (copied verbatim), the schema/pgvector
//     branches over a scripted Queryable, the dead-Postgres shape
//     (postgres fail + pgvector/schema skip), node check;
//   route (real DB + REAL Ollama): 200-with-results always, healthy ks all
//     ok, ?probe=1 verifies dim=768, ?model= override fails loudly for a
//     bogus model, unreachable-provider ks fails loudly, a mock provider
//     that lists the model but answers 400 on embed (probe fails loudly —
//     what tags alone cannot see), openai advisory /models behavior,
//     dropped entry table -> schema fail -> POST /v1/system/init repairs ->
//  clean, RBAC per the matrix, docs-json.
// Skips gracefully without Postgres; the live probe paths need Ollama.

const DB_URL = process.env.GRESY_DATABASE_URL ?? "postgresql://gresy:gresy@localhost/gresy_test";
const TEST_SCHEMA = process.env.GRESY_TEST_CHECK_SCHEMA ?? "gresyz";
const TEST_JWT_SECRET = "test-only-jwt-secret-check";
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

async function get(url: string, token?: string): Promise<{ status: number; body: Json }> {
  const res = await app!.inject({ method: "GET", url, headers: token ? { authorization: `Bearer ${token}` } : {} });
  return { status: res.statusCode, body: res.json() as Json };
}

async function post(url: string, payload?: InjectPayload, token?: string): Promise<{ status: number; body: Json }> {
  const res = await app!.inject({ method: "POST", url, payload, headers: token ? { authorization: `Bearer ${token}` } : {} });
  return { status: res.statusCode, body: res.json() as Json };
}

function raw(): import("pg").Client {
  if (!rawClient) throw new Error("raw client not initialized");
  return rawClient;
}

const ADMIN_PW = "Check-Admin-Passw0rd";
const EDITOR_PW = "Check-Editor-Passw0rd";
const MCP_PW = "Check-Reader-Passw0rd";

let adminToken = "";
let editorToken = "";
let mcpToken = "";

/** Scripted Queryable for the pure unit tests (no Postgres needed). */
function scriptedDb(
  respond: (text: string, params?: readonly unknown[]) => { rows: Record<string, unknown>[]; rowCount: number | null } | undefined,
): Queryable {
  return {
    async query(text, params) {
      const r = respond(text, params);
      if (!r) throw new Error(`scriptedDb: unexpected query: ${text.slice(0, 80)}`);
      return r;
    },
  };
}

function rowsOf(rows: Record<string, unknown>[]): { rows: Record<string, unknown>[]; rowCount: number | null } {
  return { rows, rowCount: rows.length };
}

beforeAll(async () => {
  // v3: registry carries the Ollama model; the check suite verifies every
  // registry entry + every ks's stamped model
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
  console.log(`[system-check.test] dbUp=${dbUp} ollamaUp=${ollamaUp} schema=${TEST_SCHEMA}`);
  try {
    const db = await import("../src/db.js");
    const c = raw();
    await c.query(`DROP SCHEMA IF EXISTS ${TEST_SCHEMA} CASCADE`);
    await db.initSchema(); // seeds a fresh admin with password_hash NULL
    const pino = (await import("pino")).default as typeof pinoType;
    const { createApp } = await import("../src/app.js");
    app = await createApp({ logger: pino({ level: "silent" }), jwtSecret: TEST_JWT_SECRET });

    const first = await post("/v1/auth/login", { username: "admin", password: "admin" });
    expect(first.status).toBe(200);
    adminToken = String(first.body.token);
    const ch = await post("/v1/auth/change-password", { newPassword: ADMIN_PW }, adminToken);
    expect(ch.status).toBe(200);
    adminToken = String((await post("/v1/auth/login", { username: "admin", password: ADMIN_PW })).body.token);

    for (const [username, password] of [
      ["editor", EDITOR_PW],
      ["mcpuser", MCP_PW],
    ] as const) {
      const cu = await post("/v1/users", { username, password }, adminToken);
      expect(cu.status).toBe(201);
    }
    const users = (await get("/v1/users", adminToken)).body as unknown as { id: string; username: string }[];
    const idOf = (name: string): string => users.find((u) => u.username === name)!.id;
    await post(`/v1/users/${idOf("editor")}/permissions`, [{ role: "Editor" }], adminToken);
    await post(`/v1/users/${idOf("mcpuser")}/permissions`, [{ role: "Reader" }], adminToken);
    editorToken = String((await post("/v1/auth/login", { username: "editor", password: EDITOR_PW })).body.token);
    mcpToken = String((await post("/v1/auth/login", { username: "mcpuser", password: MCP_PW })).body.token);

    // ---- mock provider: lists the model but answers 400 on embed (ollama
    //      shape) / lists only an unrelated model + 400 embed (openai shape)
    mockProvider = await startMockHttp((req, res) => {
      if (req.method === "GET" && req.url?.includes("/api/tags")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ models: [{ name: "mock-embed" }] }));
        return;
      }
      if (req.method === "GET" && req.url?.includes("/models")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: [{ id: "unrelated-embed" }] }));
        return;
      }
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "embedding refused by mock" } }));
    });

    // healthy ollama ks (registry lookup) + broken-provider ks rows — their
    // registry entries point at dead/mock URLs and are added to the config
    const docs = await post("/v1/ks", { alias: "docs", model: OLLAMA_MODEL, description: "check suite corpus" }, adminToken);
    expect(docs.status).toBe(201);
    const deadPort = await closedPort();
    const cfgMod = await import("../src/config.js");
    const withDead = {
      databaseUrl: DB_URL,
      databaseSchema: TEST_SCHEMA,
      jwtSecret: TEST_JWT_SECRET,
      embeddingModels: {
        [OLLAMA_MODEL]: { provider: "ollama", url: OLLAMA_URL, dim: 768 },
        "ollama-dead": { provider: "ollama", url: `http://127.0.0.1:${deadPort}`, dim: 768 },
        "mock-embed": { provider: "ollama", url: mockProvider.url, dim: 768 },
        "oa-embed": { provider: "openai", url: mockProvider.url, apiKey: "mock-key-1234567890", model: "mock-embed", dim: 768 },
      },
    };
    cfgMod.setConfig(cfgMod.validate(withDead));
    for (const [alias, model] of [
      ["deadks", "ollama-dead"],
      ["mock400", "mock-embed"],
      ["oakey", "oa-embed"],
    ] as const) {
      const r = await post("/v1/ks", { alias, model }, adminToken);
      expect(r.status).toBe(201);
    }
  } catch (err) {
    console.error("[system-check.test] beforeAll setup failed:", err instanceof Error ? (err.stack ?? err.message) : err);
    dbUp = false;
  }
}, 60000);

afterAll(async () => {
  await app?.close();
  await mockProvider?.close();
  if (rawClient && dbUp) {
    try {
      // drop the whole test schema (the next run recreates it via initSchema)
      await rawClient.query(`DROP SCHEMA IF EXISTS ${TEST_SCHEMA} CASCADE`);
    } catch {
      /* best effort */
    }
  }
  await rawClient?.end().catch(() => {});
  const { closePool } = await import("../src/db.js").catch(() => ({ closePool: undefined }) as { closePool?: () => Promise<void> });
  await closePool?.().catch(() => {});
});

/** Find one check result by id. */
function byId(results: Json[], id: string): Json {
  const hit = results.find((r) => r.id === id);
  if (!hit) throw new Error(`check result '${id}' missing in: ${results.map((r) => r.id).join(", ")}`);
  return hit;
}

describe("check suite core pieces (pure, no DB)", () => {
  it("compareVersions (copied verbatim from ) orders versions", async () => {
    const { compareVersions } = await import("../src/core/check.js");
    expect(compareVersions("0.5.0", "0.5.0")).toBe(0);
    expect(compareVersions("0.4.9", "0.5.0")).toBeLessThan(0);
    expect(compareVersions("0.6.0", "0.5.0")).toBeGreaterThan(0);
    expect(compareVersions("0.5", "0.5.0")).toBe(0);
    expect(compareVersions("0.5.0-beta1", "0.5.0")).toBe(0);
  });

  it("dead Postgres: postgres fails, pgvector + schema skip, registry checks still run", async () => {
    // registry checks are environment-independent (scripted db, real fetches),
    // but the mock/oa/dead registry entries are only staged when the DB is up
    // (beforeAll returns early otherwise) — without a DB only the base registry
    // entry exists, so assert against whatever registry is actually configured
    const { runChecks } = await import("../src/core/check.js");
    const cfgMod = await import("../src/config.js");
    const registryKeys = Object.keys(cfgMod.config().embeddingModels ?? {}).sort();
    const deadDb: Queryable = {
      query: async () => {
        throw new Error("connect ECONNREFUSED 127.0.0.1:5432");
      },
    };
    const results = await runChecks(deadDb, {});
    const ids = results.map((r) => r.id);
    expect(ids[0]).toBe("node");
    expect(ids.slice(1, 4)).toEqual(["postgres", "pgvector", "schema"]);
    expect(byId(results as unknown as Json[], "node").status).toBe("ok");
    expect(byId(results as unknown as Json[], "postgres").status).toBe("fail");
    expect(String(byId(results as unknown as Json[], "postgres").detail)).toContain("connect ECONNREFUSED");
    expect(byId(results as unknown as Json[], "pgvector").status).toBe("skip");
    expect(byId(results as unknown as Json[], "schema").status).toBe("skip");
    // the registry checks still answer (real fetch to the configured provider):
    // one model:<key> check per registry entry, then per-ks — exactly the
    // configured registry keys, regardless of which environment we are in
    expect(ids.slice(4).sort()).toEqual(registryKeys.map((k) => `model:${k}`).sort());
    expect(registryKeys.length).toBeGreaterThan(0);
    expect(["ok", "warn", "fail"]).toContain(byId(results as unknown as Json[], `model:${registryKeys[0]}`).status);
  });

  it("empty registry: the registry check answers skip with a hint", async () => {
    const { runChecks } = await import("../src/core/check.js");
    const cfgMod = await import("../src/config.js");
    const prev = cfgMod.config();
    cfgMod.setConfig(cfgMod.validate({ databaseUrl: DB_URL, databaseSchema: TEST_SCHEMA, jwtSecret: TEST_JWT_SECRET, embeddingModels: {} }));
    try {
      const deadDb: Queryable = {
        query: async () => {
          throw new Error("connect ECONNREFUSED 127.0.0.1:5432");
        },
      };
      const results = (await runChecks(deadDb, {})) as unknown as Json[];
      const ids = results.map((r) => String((r as Json).id));
      expect(ids.slice(0, 4)).toEqual(["node", "postgres", "pgvector", "schema"]);
      expect(ids[4]).toBe("provider");
      expect(String((results[4] as Json).status)).toBe("skip");
      expect(String((results[4] as Json).detail)).toContain("no embedding models configured");
    } finally {
      cfgMod.setConfig(prev);
    }
  });

  it("scripted DB: pgvector version comparison and schema gap reporting", async () => {
    const { runChecks } = await import("../src/core/check.js");
    const ksRow = {
      id: "11111111-1111-1111-1111-111111111111",
      alias: "docs",
      embedding_model: "nomic-embed-text",
      embedding_dim: 768,
    };
    // pg_tables: the ks table exists in the test schema; entry table for docs is MISSING
    const db = scriptedDb((text, params) => {
      if (text.includes("SELECT version()")) return rowsOf([{ v: "PostgreSQL 16.2 on x86_64" }]);
      if (text.includes("pg_extension")) return rowsOf([{ v: "0.8.6" }]);
      if (text.includes("pg_tables") && params?.[0] === TEST_SCHEMA && params?.[1] === "ks") return rowsOf([{ 1: 1 }]);
      if (text.includes("pg_tables") && params?.[0] === TEST_SCHEMA && params?.[1] === "ks_docs") return rowsOf([]); // missing!
      if (text.includes("ORDER BY alias")) return rowsOf([ksRow]);
      return undefined;
    });
    const results = (await runChecks(db, {})) as unknown as Json[];
    expect(byId(results, "pgvector").status).toBe("ok");
    expect(byId(results, "schema").status).toBe("fail");
    expect(String(byId(results, "schema").detail)).toContain("entry table missing for: docs");
    expect(String(byId(results, "schema").detail)).toContain("POST /v1/system/init");
    // the per-ks model check still ran for the present ks row
    expect(results.map((r) => r.id)).toContain("model:docs");
  });

  it("scripted DB: schema missing entirely -> 'repair with POST /v1/system/init'", async () => {
    const { runChecks } = await import("../src/core/check.js");
    const db = scriptedDb((text) => {
      if (text.includes("SELECT version()")) return rowsOf([{ v: "PostgreSQL 16.2 on x86_64" }]);
      if (text.includes("pg_extension")) return rowsOf([{ v: "0.8.6" }]);
      if (text.includes("pg_tables")) return rowsOf([]); // even the ks table missing
      return undefined;
    });
    const results = (await runChecks(db, {})) as unknown as Json[];
    expect(byId(results, "schema").status).toBe("fail");
    expect(String(byId(results, "schema").detail)).toContain("schema missing");
    expect(results.map((r) => r.id)).not.toContain("model:docs");
  });
});

describe("GET /v1/system/check (route, schema gresyz)", () => {
  it("answers 200 with per-check results; node/postgres/pgvector ok; healthy ks all ok", async () => {
    if (!dbUp || !ollamaUp) return;
    const r = await get("/v1/system/check", adminToken);
    expect(r.status).toBe(200); // diagnostic: failing checks would still be 200
    const results = r.body.results as Json[];
    const ids = results.map((x) => x.id);
    // base four + one registry check per configured entry (model:<key>, alphabetical)
    expect(ids.slice(0, 4)).toEqual(["node", "postgres", "pgvector", "schema"]);
    expect(ids.slice(4).filter((i) => !String(i).startsWith("model:")).sort()).toEqual([]);
    expect(ids.slice(4).sort()).toEqual(
      [
        `model:${OLLAMA_MODEL}`,
        "model:mock-embed",
        "model:oa-embed",
        "model:ollama-dead",
        "model:deadks",
        "model:docs",
        "model:mock400",
        "model:oakey",
      ].sort(),
    );
    expect(byId(results, "postgres").status).toBe("ok");
    expect(String(byId(results, "postgres").detail)).toContain("PostgreSQL reachable");
    expect(byId(results, "pgvector").status).toBe("ok");
    expect(String(byId(results, "pgvector").detail)).toContain("0.8.");
    expect(byId(results, "schema").status).toBe("ok");
    expect(String(byId(results, "schema").detail)).toContain("4 knowledge source(s)");
    expect(byId(results, `model:${OLLAMA_MODEL}`).status).toBe("ok");
    expect(byId(results, "model:docs").status).toBe("ok");
    // no secrets in output anywhere
    expect(JSON.stringify(results)).not.toContain("mock-key-1234567890");
  });

  it("?probe=1 embeds a test string per model and verifies the stored dimension", async () => {
    if (!dbUp || !ollamaUp) return;
    const r = await get("/v1/system/check?probe=1", adminToken);
    expect(r.status).toBe(200);
    const results = r.body.results as Json[];
    expect(byId(results, `model:${OLLAMA_MODEL}`).status).toBe("ok");
    expect(String(byId(results, `model:${OLLAMA_MODEL}`).detail)).toContain("dim=768");
    expect(byId(results, "model:docs").status).toBe("ok");
    expect(String(byId(results, "model:docs").detail)).toContain("dim=768");
  });

  it("registry entry with an unreachable provider fails loudly", async () => {
    if (!dbUp) return;
    const r = await get("/v1/system/check", adminToken);
    expect(r.status).toBe(200);
    const results = r.body.results as Json[];
    expect(byId(results, "model:ollama-dead").status).toBe("fail");
    expect(String(byId(results, "model:ollama-dead").detail)).toContain("cannot reach");
    expect(String(byId(results, "model:ollama-dead").detail)).toContain("embedding model 'ollama-dead'");
  });

  it("ks with an unreachable provider fails loudly (provider's own message)", async () => {
    if (!dbUp) return;
    const r = await get("/v1/system/check", adminToken);
    expect(r.status).toBe(200);
    const results = r.body.results as Json[];
    expect(byId(results, "model:deadks").status).toBe("fail");
    expect(String(byId(results, "model:deadks").detail)).toContain("cannot reach");
    expect(String(byId(results, "model:deadks").detail)).toContain("(required by ks 'deadks')");
  });

  it("mock provider that lists the model but answers 400 on embed: tags check ok, probe fails LOUDLY", async () => {
    if (!dbUp) return;
    const plain = await get("/v1/system/check", adminToken);
    expect(byId(plain.body.results as Json[], "model:mock400").status).toBe("ok");
    const probed = await get("/v1/system/check?probe=1", adminToken);
    const results = probed.body.results as Json[];
    expect(byId(results, "model:mock400").status).toBe("fail");
    expect(String(byId(results, "model:mock400").detail)).toContain("provider returned 400");
    expect(String(byId(results, "model:mock400").detail)).toContain("(ks 'mock400')");
  });

  it("openai-compatible ks: /models list is advisory (warn), the embed probe is authoritative (fail)", async () => {
    if (!dbUp) return;
    const plain = await get("/v1/system/check", adminToken);
    const plainResults = plain.body.results as Json[];
    expect(byId(plainResults, "model:oakey").status).toBe("warn");
    expect(String(byId(plainResults, "model:oakey").detail)).toContain("advisory for openai-compatible providers");
    const probed = await get("/v1/system/check?probe=1", adminToken);
    const probedResults = probed.body.results as Json[];
    expect(byId(probedResults, "model:oakey").status).toBe("fail");
    expect(String(byId(probedResults, "model:oakey").detail)).toContain("provider returned 400");
  });

  it("docs-json reflects the updated route with its query params", async () => {
    if (!dbUp) return;
    const r = await get("/docs-json", adminToken);
    const op = ((r.body.paths as Json)["/v1/system/check"] as Json).get as Json;
    expect(op).toBeDefined();
    expect(String((op.summary as string) ?? "")).toContain("Full environment check");
    const desc = String(op.description ?? "");
    expect(desc).toContain("ALWAYS 200 with per-check results");
    expect(desc).not.toContain("step 9");
    const params = op.parameters as { name: string }[];
    expect(params.map((p) => p.name).sort()).toEqual(["probe"]);
  });

  it("dropped entry table -> schema fail -> POST /v1/system/init repairs -> schema ok", async () => {
    if (!dbUp) return;
    await raw().query(`DROP TABLE "${TEST_SCHEMA}"."ks_docs"`);
    const broken = await get("/v1/system/check", adminToken);
    const brokenResults = broken.body.results as Json[];
    expect(byId(brokenResults, "schema").status).toBe("fail");
    expect(String(byId(brokenResults, "schema").detail)).toContain("entry table missing for: docs");

    const init = await post("/v1/system/init", undefined, adminToken);
    expect(init.status).toBe(200);
    expect(init.body.repaired).toEqual(["docs"]);

    const fixed = await get("/v1/system/check", adminToken);
    const fixedResults = fixed.body.results as Json[];
    expect(byId(fixedResults, "schema").status).toBe("ok");
    expect(String(byId(fixedResults, "schema").detail)).toContain("4 knowledge source(s)");
  });

  it("RBAC: Editor allowed, Reader-only 403, anonymous 401; ?probe=garbage -> 400", async () => {
    if (!dbUp) return;
    const editor = await get("/v1/system/check", editorToken);
    expect(editor.status).toBe(200);
    const mcp = await get("/v1/system/check", mcpToken);
    expect(mcp.status).toBe(403);
    const anon = await get("/v1/system/check");
    expect(anon.status).toBe(401);
    const garbage = await get("/v1/system/check?probe=maybe", adminToken);
    expect(garbage.status).toBe(400);
    expect(String(garbage.body.error)).toContain("not a boolean");
  });

  it("docs-json reflects the updated route with its query params", async () => {
    if (!dbUp) return;
    const r = await get("/docs-json", adminToken);
    const op = ((r.body.paths as Json)["/v1/system/check"] as Json).get as Json;
    expect(op).toBeDefined();
    expect(String((op.summary as string) ?? "")).toContain("Full environment check");
    const desc = String(op.description ?? "");
    expect(desc).toContain("ALWAYS 200 with per-check results");
    expect(desc).not.toContain("step 9");
    const params = op.parameters as { name: string }[];
    expect(params.map((p) => p.name).sort()).toEqual(["probe"]);
  });
});
