import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { setConfig, validate } from "../src/config.js";
import type { FastifyInstance } from "fastify";
import type { InjectPayload } from "light-my-request";
import type pinoType from "pino";

// GET /v1/models e2e over Fastify inject() (Manage Sources stage 1): 401
// anonymous, 403 for a Reader-only user (: "system.check" is admin|editor),
// 200 for admin with the seeded registry's models present, each entry exactly
// { name, provider, dim } — no url/apiKey/model fields, the openai registry
// key and provider URL never appear in the payload. The route itself is a
// pure config read (no DB, no provider I/O) but the auth fixtures (login,
// users) need Postgres, so the suite skips gracefully without one; Ollama is
// probed for parity with the other suites and never contacted.
//
// NOTE (same as test/ks.routes.test.ts): pg and everything importing it
// (src/db.js, src/app.js -> routes) is imported lazily INSIDE beforeAll — a
// socket opened during module collection hangs forever on this host.

const DB_URL = process.env.GRESY_DATABASE_URL ?? "postgresql://gresy:gresy@localhost/gresy_test";
// Own schema (gresyo — NOT gresyk/gresyt/gresyc/gresyf/gresym/gresys/gresyz):
// vitest runs test files in parallel, and each suite wipes its schema in
// beforeAll, so sharing one schema would let runs clobber each other
// mid-flight.
const TEST_SCHEMA = process.env.GRESY_TEST_MODELS_SCHEMA ?? "gresyo";
const TEST_JWT_SECRET = "test-only-jwt-secret";
const OLLAMA_URL = process.env.GRESY_TEST_OLLAMA_URL ?? "http://localhost:11434";
const OLLAMA_MODEL = process.env.GRESY_TEST_OLLAMA_MODEL ?? "nomic-embed-text";
const OPENAI_KEY = "registry-key-1234567890";
const OPENAI_URL = "http://127.0.0.1:9";

let dbUp = false;
let ollamaUp = false;
let app: FastifyInstance | undefined;
let rawClient: import("pg").Client | undefined;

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

async function tokenFor(username: string, password: string): Promise<string> {
  const r = await app!.inject({ method: "POST", url: "/v1/auth/login", payload: { username, password } });
  if (r.statusCode !== 200) throw new Error(`login ${username} failed: ${r.statusCode}`);
  return String((r.json() as Json).token);
}

/** Direct read-write client for seed/cleanup the server itself must not do. */
function raw(): import("pg").Client {
  if (!rawClient) throw new Error("raw client not initialized");
  return rawClient;
}

// shared state ------------------------------------------------------------------

let adminToken = "";
let readerToken = "";
const ADMIN_PW = "Models-Admin-Passw0rd";
const READER_PW = "Models-Reader-Passw0rd";

beforeAll(async () => {
  // 1. config first (nothing pg-related may boot before this). The seeded
  //    registry mirrors the ks suite: the default Ollama model + an openai
  //    entry whose apiKey must never leak through /v1/models.
  setConfig(validate({
    databaseUrl: DB_URL,
    databaseSchema: TEST_SCHEMA,
    jwtSecret: TEST_JWT_SECRET,
    embeddingModels: {
      [OLLAMA_MODEL]: { provider: "ollama", url: OLLAMA_URL, dim: 768 },
      "openai-test": { provider: "openai", url: OPENAI_URL, apiKey: OPENAI_KEY, model: "registry-openai-model", dim: 3 },
    },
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
  // Ollama reachable? (probed for parity only — this route never embeds)
  try {
    const res = await fetch(`${OLLAMA_URL}/api/tags`, { signal: AbortSignal.timeout(2000) });
    ollamaUp = res.ok;
  } catch {
    ollamaUp = false;
  }
  console.log(`[models.routes.test] dbUp=${dbUp} ollamaUp=${ollamaUp} schema=${TEST_SCHEMA}`);
  try {
    const db = await import("../src/db.js");
    await db.initSchema();
    // wipe + re-seed for a deterministic run (raw client — pool sessions are read-only)
    const c = raw();
    await c.query(`DROP SCHEMA IF EXISTS ${TEST_SCHEMA} CASCADE`);
    await db.initSchema(); // seeds a fresh admin with password_hash NULL
    const pino = (await import("pino")).default as typeof pinoType;
    const { createApp } = await import("../src/app.js");
    app = await createApp({ logger: pino({ level: "silent" }), jwtSecret: TEST_JWT_SECRET });
  } catch (err) {
    console.error("[models.routes.test] beforeAll setup failed:", err instanceof Error ? (err.stack ?? err.message) : err);
    dbUp = false; // e.g. pgvector missing / no CREATE rights — skip gracefully
    void err;
  }
}, 30000);

afterAll(async () => {
  await app?.close();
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
  // login the seeded admin (password_hash NULL -> default password works)
  const r = await post("/v1/auth/login", { username: "admin", password: "admin" });
  expect(r.status).toBe(200);
  adminToken = String(r.body.token);
  await post("/v1/auth/change-password", { newPassword: ADMIN_PW }, adminToken);
  adminToken = await tokenFor("admin", ADMIN_PW);

  // one Reader-only user ( matrix: no "system.check")
  const created = await post("/v1/users", { username: "e2e-models-reader", password: READER_PW, fullName: "reader" }, adminToken);
  expect(created.status).toBe(201);
  const id = String((created.body as Json).id);
  const perms = await post(`/v1/users/${id}/permissions`, [{ role: "Reader" }], adminToken);
  expect(perms.status).toBe(200);
  readerToken = await tokenFor("e2e-models-reader", READER_PW);
});

describe("GET /v1/models (Manage Sources stage 1)", () => {
  it("401 anonymous", async () => {
    if (!dbUp) return;
    const r = await get("/v1/models");
    expect(r.status).toBe(401);
  });

  it("403 for a Reader-only user (: system.check is admin|editor)", async () => {
    if (!dbUp) return;
    const r = await get("/v1/models", readerToken);
    expect(r.status).toBe(403);
    expect(String(r.body.error)).toContain("system.check");
  });

  it("200 admin: the seeded registry's models, exactly { name, provider, dim } — no url/apiKey leak", async () => {
    if (!dbUp) return;
    const r = await get("/v1/models", adminToken);
    expect(r.status).toBe(200);
    const list = r.body as unknown as Json[];
    expect(Array.isArray(list)).toBe(true);
    expect(list.map((m) => m.name).sort()).toEqual([OLLAMA_MODEL, "openai-test"].sort());

    const ollama = list.find((m) => m.name === OLLAMA_MODEL)!;
    expect(ollama.provider).toBe("ollama");
    expect(ollama.dim).toBe(768);
    const openai = list.find((m) => m.name === "openai-test")!;
    expect(openai.provider).toBe("openai");
    expect(openai.dim).toBe(3);

    // secrets never leave config: only the three public fields per entry
    for (const m of list) {
      expect(Object.keys(m).sort()).toEqual(["dim", "name", "provider"]);
      expect(m).not.toHaveProperty("url");
      expect(m).not.toHaveProperty("apiKey");
      expect(m).not.toHaveProperty("model"); // provider-side name stays in config too
    }
    const flat = JSON.stringify(r.body);
    expect(flat).not.toContain(OPENAI_KEY);
    expect(flat).not.toContain("127.0.0.1");
  });
});

describe("docs-json documents the models surface", () => {
  it("lists GET /v1/models with bearerAuth + apiKeyAuth and the system tag", async () => {
    if (!dbUp) return;
    const res = await app!.inject({ method: "GET", url: "/docs-json" });
    expect(res.statusCode).toBe(200);
    const doc = res.json() as Json;
    const paths = doc.paths as Json;
    expect(paths, "missing /v1/models").toHaveProperty("/v1/models");
    const op = (paths["/v1/models"] as Json).get as Json;
    expect(op.security).toEqual([{ bearerAuth: [] }, { apiKeyAuth: [] }]);
    expect(op.tags).toEqual(["system"]);
  });
});
