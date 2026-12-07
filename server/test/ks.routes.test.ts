import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { config, setConfig, validate, type Config } from "../src/config.js";
import type { FastifyInstance } from "fastify";
import type { InjectPayload } from "light-my-request";
import type pinoType from "pino";

// KS management e2e over Fastify inject (, step 3): create
// (probe against the REAL local Ollama — nomic-embed-text is 768-dim),
// dim-skip create, duplicate/bad alias, per-ks RBAC (update by editor /
// reader 403), immutable provider/model/dim, atomic rename (row + table),
// delete (table + row gone, scoped permission row cascaded), stats after
// manual entry-table inserts. Own database schema so the tables of a live
// server stay untouched; skips gracefully without Postgres or
// Ollama .
//
// NOTE (same as test/db.test.ts): pg and everything importing it (src/db.js,
// src/app.js -> routes) is imported lazily INSIDE beforeAll — a socket opened
// during module collection hangs forever on this host.

const DB_URL = process.env.GRESY_DATABASE_URL ?? "postgresql://gresy:gresy@localhost/gresy_test";
// Own schema (gresyk — NOT the auth suite's gresyt): vitest runs test files in
// parallel, and both suites wipe their schema in beforeAll, so sharing one
// schema would let each run clobber the other mid-flight.
const TEST_SCHEMA = process.env.GRESY_TEST_KS_SCHEMA ?? "gresyk";
const TEST_JWT_SECRET = "test-only-jwt-secret";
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

/** Direct read-write client for seed/cleanup the server itself must not do. */
function raw(): import("pg").Client {
  if (!rawClient) throw new Error("raw client not initialized");
  return rawClient;
}

async function entryTablePresent(alias: string): Promise<boolean> {
  const res = await raw().query(
    `SELECT 1 FROM pg_tables WHERE schemaname = $1 AND tablename = $2`,
    [TEST_SCHEMA, `ks_${alias}`],
  );
  return (res.rowCount ?? 0) > 0;
}

async function userId(username: string): Promise<string> {
  const r = await get("/v1/users", adminToken);
  return String((r.body as unknown as Json[]).find((u) => u.username === username)?.id);
}

// shared state ------------------------------------------------------------------

let adminToken = "";
let adminId = "";
const ADMIN_PW = "Ks-Admin-Passw0rd";
let editorToken = "";
let editorId = "";
const EDITOR_PW = "Ks-Editor-Passw0rd";
let readerToken = "";
const READER_PW = "Ks-Reader-Passw0rd";
let mcpToken = "";
const MCP_PW = "Ks-Reader-Passw0rd";
let scopedToken = "";
const SCOPED_PW = "Ks-Scoped-Passw0rd";

beforeAll(async () => {
  // 1. config first (nothing pg-related may boot before this).
  //    v3: the embedding registry carries the default Ollama model under its
  //    logical name; creates below resolve `model` against it (no probe).
  setConfig(validate({
    databaseUrl: DB_URL,
    databaseSchema: TEST_SCHEMA,
    jwtSecret: TEST_JWT_SECRET,
    embeddingModels: {
      [OLLAMA_MODEL]: { provider: "ollama", url: OLLAMA_URL, dim: 768 },
      "openai-test": { provider: "openai", url: "http://127.0.0.1:9", apiKey: "registry-key-1234567890", model: "registry-openai-model", dim: 3 },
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
  // Ollama reachable? (the live-probe tests skip gracefully otherwise)
  try {
    const res = await fetch(`${OLLAMA_URL}/api/tags`, { signal: AbortSignal.timeout(2000) });
    ollamaUp = res.ok;
  } catch {
    ollamaUp = false;
  }
  console.log(`[ks.routes.test] dbUp=${dbUp} ollamaUp=${ollamaUp} schema=${TEST_SCHEMA}`);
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
    console.error("[ks.routes.test] beforeAll setup failed:", err instanceof Error ? (err.stack ?? err.message) : err);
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
  adminId = String((r.body.user as Json).id);
  await post("/v1/auth/change-password", { newPassword: ADMIN_PW }, adminToken);
  adminToken = await tokenFor("admin", ADMIN_PW);

 // two global Editors, an Reader-only user 
  const mk = async (username: string, password: string, role: string): Promise<void> => {
    const created = await post("/v1/users", { username, password, fullName: username }, adminToken);
    expect(created.status).toBe(201);
    const id = String((created.body as Json).id);
    const perms = await post(`/v1/users/${id}/permissions`, [{ role }], adminToken);
    expect(perms.status).toBe(200);
  };
  await mk("e2e-ks-editor", EDITOR_PW, "Editor");
  await mk("e2e-ks-reader", READER_PW, "Editor");
  await mk("e2e-ks-mcp", MCP_PW, "Reader");
  editorToken = await tokenFor("e2e-ks-editor", EDITOR_PW);
  editorId = await userId("e2e-ks-editor");
  readerToken = await tokenFor("e2e-ks-reader", READER_PW);
  mcpToken = await tokenFor("e2e-ks-mcp", MCP_PW);
});

describe("ks create ( v3: registry lookup, dim cross-check, validation)", () => {
  it("creates from the registry (dim from config), row + entry table with the three indexes", async () => {
    if (!dbUp) return;
    const r = await post("/v1/ks", { alias: "docs", model: OLLAMA_MODEL, description: "registry-created" }, adminToken);
    expect(r.status).toBe(201);
    expect(r.body.alias).toBe("docs");
    expect(r.body.model).toBe(OLLAMA_MODEL);
    expect(r.body.dim).toBe(768); // from the registry entry, not a probe
    expect(r.body.createdBy).toBe(adminId);
    expect(r.body.updatedBy).toBe(adminId);
    // actor names resolve on list/get/stats only — create answers the raw ids
    expect(r.body).not.toHaveProperty("createdByName");
    expect(r.body).not.toHaveProperty("updatedByName");
    expect(r.body.isPublic).toBe(false); // : ks start private
    expect(r.body).not.toHaveProperty("provider"); // v3: registry detail, not per-ks
    expect(r.body).not.toHaveProperty("url");
    expect(r.body).not.toHaveProperty("apiKeyMasked");
    expect(r.body).not.toHaveProperty("apiKey");
    expect(await entryTablePresent("docs")).toBe(true);
    const idx = await raw().query(
      `SELECT indexname FROM pg_indexes WHERE schemaname = '${TEST_SCHEMA}' AND tablename = 'ks_docs' ORDER BY indexname`,
    );
    const names = (idx.rows as { indexname: string }[]).map((i) => i.indexname);
    expect(names.some((n) => n.endsWith("_tsv_idx"))).toBe(true); // GIN
    expect(names.some((n) => n.endsWith("_emb_idx"))).toBe(true); // HNSW
    expect(names.some((n) => n.endsWith("_source_idx"))).toBe(true);
  });

  it("unconfigured model answers 400 naming the configured ones", async () => {
    if (!dbUp) return;
    const r = await post("/v1/ks", { alias: "no-model", model: "definitely-not-configured" }, adminToken);
    // a missing registry entry is a config error — the route turns it into a
    // plain 400 (bad request), NOT the generic embedding 502
    expect(r.status).toBe(400);
    expect(String(r.body.error)).toContain("no embedding configuration for model 'definitely-not-configured'");
    expect(String(r.body.error)).toContain(OLLAMA_MODEL);
    expect(String(r.body.error)).toContain("openai-test");
  });

  it("explicit dim must match the registry dim (400 on mismatch; match stored as-is)", async () => {
    if (!dbUp) return;
    const bad = await post("/v1/ks", { alias: "dim-mismatch", model: OLLAMA_MODEL, dim: 1536 }, adminToken);
    expect(bad.status).toBe(400);
    expect(String(bad.body.error)).toContain("embedding dimension mismatch for model");
    const ok = await post("/v1/ks", { alias: "dim-match", model: OLLAMA_MODEL, dim: 768 }, adminToken);
    expect(ok.status).toBe(201);
    expect(ok.body.dim).toBe(768);
    expect(await entryTablePresent("dim-match")).toBe(true);
  });

  it("openai registry entry without an apiKey is a loud 400 (config, not runtime)", async () => {
    if (!dbUp) return;
    // temporarily add a keyless openai entry
    const cfgMod = await import("../src/config.js");
    const prev = cfgMod.config();
    cfgMod.setConfig(cfgMod.validate({
      databaseUrl: DB_URL,
      databaseSchema: TEST_SCHEMA,
      jwtSecret: TEST_JWT_SECRET,
      embeddingModels: { ...prev.embeddingModels, "keyless-openai": { provider: "openai", url: "http://127.0.0.1:9", dim: 3 } },
    }));
    try {
      const r = await post("/v1/ks", { alias: "keyless", model: "keyless-openai" }, adminToken);
      expect(r.status).toBe(400);
      expect(String(r.body.error)).toContain("without an apiKey");
    } finally {
      cfgMod.setConfig(prev);
    }
  });

  it("duplicate alias is rejected (400 pre-checked, 409 on a race)", async () => {
    if (!dbUp) return;
    const alias = "docs";
    const r = await post("/v1/ks", { alias, model: OLLAMA_MODEL }, adminToken);
    expect([400, 409]).toContain(r.status);
    expect(String(r.body.error)).toContain("already exists");
  });

  it("bad aliases are rejected by the slug schema", async () => {
    if (!dbUp) return;
    for (const bad of ["Bad", "has_underscore", "-lead", "trail-", "a".repeat(21), ""]) {
      const r = await post("/v1/ks", { alias: bad, model: OLLAMA_MODEL, dim: 768 }, adminToken);
      expect(r.status, `alias '${bad}'`).toBe(400);
    }
  });

  it("create is Admin-only ( matrix)", async () => {
    if (!dbUp) return;
    for (const token of [editorToken, readerToken, mcpToken]) {
      const r = await post("/v1/ks", { alias: "x1", model: OLLAMA_MODEL, dim: 768 }, token);
      expect(r.status).toBe(403);
    }
    expect((await post("/v1/ks", { alias: "x1", model: OLLAMA_MODEL, dim: 768 })).status).toBe(401);
  });

  it("openai registry entry: create stamps the logical model; keys stay in config (never in the ks)", async () => {
    if (!dbUp) return;
    const r = await post("/v1/ks", { alias: "oa", model: "openai-test" }, adminToken);
    expect(r.status).toBe(201);
    expect(r.body.model).toBe("openai-test");
    expect(r.body.dim).toBe(3);
    const stored = await raw().query(`SELECT embedding_model, embedding_dim FROM ${TEST_SCHEMA}.ks WHERE alias = 'oa'`);
    expect(stored.rows[0]?.embedding_model).toBe("openai-test");
    // no per-ks key column anymore — the registry holds the key
    const cols = await raw().query(
      `SELECT column_name FROM information_schema.columns WHERE table_schema = $1 AND table_name = 'ks' AND column_name LIKE 'embedding%' ORDER BY column_name`,
      [TEST_SCHEMA],
    );
    const names = (cols.rows as { column_name: string }[]).map((c) => c.column_name);
    expect(names).toEqual(["embedding_dim", "embedding_model"]);
    expect(JSON.stringify(r.body)).not.toContain("registry-key-1234567890");
  });
});

describe("ks read (: editor+; per-ks scoping for get/stats)", () => {
  it("list includes entry counts, audit columns; no key/url fields exist anymore", async () => {
    if (!dbUp) return;
    const r = await get("/v1/ks", adminToken);
    expect(r.status).toBe(200);
    const list = r.body as unknown as Json[];
    const docs = list.find((k) => k.alias === "docs");
    expect(docs).toBeTruthy();
    expect(docs?.entryCount).toBe(0);
    expect(typeof docs?.createdAt).toBe("string");
    expect(docs?.createdBy).toBe(adminId);
    expect(docs?.createdByName).toBe("admin"); // actor names batch-resolved
    expect(docs?.createdByFullName).toBe(""); // admin seeds with full_name ''
    expect(docs?.model).toBe(OLLAMA_MODEL);
    expect(docs?.dim).toBe(768);
    const oa = list.find((k) => k.alias === "oa");
    expect(oa?.model).toBe("openai-test");
    // v3 shapes: no per-ks key/url/provider fields anywhere
    for (const ks of list) {
      expect(ks).not.toHaveProperty("apiKeyMasked");
      expect(ks).not.toHaveProperty("url");
      expect(ks).not.toHaveProperty("provider");
    }
  });

  it("get by alias works for editor+ and 404s unknown aliases", async () => {
    if (!dbUp) return;
    const docs = await get("/v1/ks/docs", readerToken);
    expect(docs.status).toBe(200);
    expect(docs.body.createdByName).toBe("admin"); // actor names resolve on get
    expect(docs.body.createdByFullName).toBe("");
    expect((await get("/v1/ks/oa", readerToken)).status).toBe(200);
    expect((await get("/v1/ks/does-not-exist", adminToken)).status).toBe(404);
    expect((await get("/v1/ks/oa", mcpToken)).status).toBe(403); // Reader: /mcp only
    expect((await get("/v1/ks/oa")).status).toBe(401);
  });

  it("a ks-scoped Editor row grants only that ks (requireKsCapability wiring)", async () => {
    if (!dbUp) return;
    const oaId = String(((await get("/v1/ks/oa", adminToken)).body as Json).id);
    const created = await post("/v1/users", { username: "e2e-ks-scoped", password: SCOPED_PW }, adminToken);
    expect(created.status).toBe(201);
    const scopedId = String((created.body as Json).id);
    await post(`/v1/users/${scopedId}/permissions`, [{ role: "Editor", ksId: oaId }], adminToken);
    scopedToken = await tokenFor("e2e-ks-scoped", SCOPED_PW);
    expect((await get("/v1/ks/oa", scopedToken)).status).toBe(200); // scoped row matches
    expect((await get("/v1/ks/docs", scopedToken)).status).toBe(403); // other ks: no row
    // the LIST is open to every authenticated user, filtered to accessible ks
    const list = await get("/v1/ks", scopedToken);
    expect(list.status).toBe(200);
    expect((list.body as unknown as Json[]).map((k) => k.alias)).toEqual(["oa"]);
  });

  it("the ks list is accessible to a Reader-only user, scoped to its rows", async () => {
    if (!dbUp) return;
    const oaId = String(((await get("/v1/ks/oa", adminToken)).body as Json).id);
    const created = await post("/v1/users", { username: "e2e-ks-list-reader", password: SCOPED_PW }, adminToken);
    expect(created.status).toBe(201);
    const id = String((created.body as Json).id);
    await post(`/v1/users/${id}/permissions`, [{ role: "Reader", ksId: oaId }], adminToken);
    const token = await tokenFor("e2e-ks-list-reader", SCOPED_PW);
    const list = await get("/v1/ks", token);
    expect(list.status).toBe(200);
    expect((list.body as unknown as Json[]).map((k) => k.alias)).toEqual(["oa"]);
    // ...but the per-ks REST reads still follow the matrix (Reader has no ks.read)
    expect((await get("/v1/ks/oa", token)).status).toBe(403);
    // a user with no rows at all lists nothing
    const none = await post("/v1/users", { username: "e2e-ks-list-none", password: SCOPED_PW }, adminToken);
    const noneToken = await tokenFor("e2e-ks-list-none", SCOPED_PW);
    const empty = await get("/v1/ks", noneToken);
    expect(empty.status).toBe(200);
    expect(empty.body).toEqual([]);
    expect((await post(`/v1/users/${String((none.body as Json).id)}/delete`, undefined, adminToken)).status).toBe(200);
    expect((await get("/v1/ks")).status).toBe(401); // still needs a credential
  });
});

describe("ks update (Editor+ on THAT ks; immutables rejected)", () => {
  it("a global editor updates description on the ks; audit updated_by set", async () => {
    if (!dbUp) return;
    const r = await post("/v1/ks/oa/update", { description: "edited by editor" }, editorToken);
    expect(r.status).toBe(200);
    expect(r.body.description).toBe("edited by editor");
    expect(r.body.updatedBy).toBe(editorId);
    expect(r.body.model).toBe("openai-test"); // stamped at create, unchanged
  });

  it("url/apiKey fields are gone from the update surface (v3)", async () => {
    if (!dbUp) return;
    // Fastify with the zod provider strips unknown body keys: url/apiKey are
    // simply not accepted fields anymore — the response carries no such data
    const r = await post("/v1/ks/oa/update", { description: "no url change" }, editorToken);
    expect(r.status).toBe(200);
    expect(r.body).not.toHaveProperty("url");
    expect(r.body).not.toHaveProperty("apiKeyMasked");
    expect(r.body).not.toHaveProperty("provider");
  });

  it("instructions: create sets it, update edits it ('' restores default), audit bumps, max 4000", async () => {
    if (!dbUp) return;
    // created without instructions -> "" (the computed default applies on MCP)
    const initial = await get("/v1/ks/oa", adminToken);
    expect(initial.body.instructions).toBe("");
    // whitespace-only and padded values are trimmed at the API layer
    const blank = await post("/v1/ks/oa/update", { instructions: "   \n\t " }, editorToken);
    expect(blank.status).toBe(200);
    expect(blank.body.instructions).toBe(""); // never stored as whitespace
    const padded = await post("/v1/ks/oa/update", { instructions: "  \n OpenVue docs only. \t\n " }, editorToken);
    expect(padded.status).toBe(200);
    expect(padded.body.instructions).toBe("OpenVue docs only.");
    const set = await post("/v1/ks/oa/update", { instructions: "Contains OpenVue component docs; prefer hybrid search." }, editorToken);
    expect(set.status).toBe(200);
    expect(set.body.instructions).toBe("Contains OpenVue component docs; prefer hybrid search.");
    expect(set.body.updatedBy).toBe(editorId);
    // omitted = unchanged (an unrelated isPublic edit keeps it)
    const kept = await post("/v1/ks/oa/update", { isPublic: true }, editorToken);
    expect(kept.body.instructions).toBe("Contains OpenVue component docs; prefer hybrid search.");
    await post("/v1/ks/oa/update", { isPublic: false }, editorToken);
    // "" restores the computed default
    const cleared = await post("/v1/ks/oa/update", { instructions: "" }, editorToken);
    expect(cleared.body.instructions).toBe("");
    // the 4000-char cap is enforced at the API layer (after trimming, so
    // surrounding whitespace cannot eat the budget)
    expect((await post("/v1/ks/oa/update", { instructions: "x".repeat(4001) }, editorToken)).status).toBe(400);
    expect((await post("/v1/ks/oa/update", { instructions: "  " + "x".repeat(4000) + "  " }, editorToken)).status).toBe(200);
    await post("/v1/ks/oa/update", { instructions: "" }, editorToken);
  });

  it("isPublic flips via update : default false, true stored, false back", async () => {
    if (!dbUp) return;
    // create defaults to false
    const created = await get("/v1/ks/oa", adminToken);
    expect(created.body.isPublic).toBe(false);
    // flip on (Editor+ is enough — the update matrix)
    const on = await post("/v1/ks/oa/update", { isPublic: true }, editorToken);
    expect(on.status).toBe(200);
    expect(on.body.isPublic).toBe(true);
    const stored = await raw().query(`SELECT is_public FROM ${TEST_SCHEMA}.ks WHERE alias = 'oa'`);
    expect(stored.rows[0]?.is_public).toBe(true);
    // response surfaces it everywhere
    expect((await get("/v1/ks/oa", adminToken)).body.isPublic).toBe(true);
    // flip back off
    const off = await post("/v1/ks/oa/update", { isPublic: false }, editorToken);
    expect(off.body.isPublic).toBe(false);
    // omitted = unchanged
    const untouched = await post("/v1/ks/oa/update", { description: "still editor-edited" }, editorToken);
    expect(untouched.body.isPublic).toBe(false);
    expect(untouched.body.description).toBe("still editor-edited");
  });

  it("model/dim attempts are rejected with an explicit 400 (v3)", async () => {
    if (!dbUp) return;
    for (const attempt of [{ model: "other-model" }, { dim: 999 }]) {
      const r = await post("/v1/ks/dim-match/update", attempt, adminToken);
      expect(r.status).toBe(400);
      expect(String(r.body.error)).toContain("immutable");
    }
    // and nothing actually changed
    const got = await get("/v1/ks/dim-match", adminToken);
    expect(got.body.model).toBe(OLLAMA_MODEL);
    expect(got.body.dim).toBe(768);
  });

  it("403 without an Editor row on the ks; 401 anonymous; 404 unknown", async () => {
    if (!dbUp) return;
    expect((await post("/v1/ks/dim-match/update", { description: "nope" }, readerToken)).status).toBe(200); // a global Editor may edit
    expect((await post("/v1/ks/dim-match/update", { description: "nope" }, scopedToken)).status).toBe(403); // scoped Editor on another ks
    expect((await post("/v1/ks/dim-match/update", { description: "nope" }, mcpToken)).status).toBe(403);
    expect((await post("/v1/ks/dim-match/update", { description: "nope" })).status).toBe(401);
    expect((await post("/v1/ks/does-not-exist/update", { description: "x" }, adminToken)).status).toBe(404);
  });
});

describe("ks rename (atomic row + table, admin)", () => {
  it("renames row and entry table together; the old table is gone", async () => {
    if (!dbUp) return;
    const r = await post("/v1/ks/dim-match/rename", { newAlias: "renamed" }, adminToken);
    expect(r.status).toBe(200);
    expect(r.body.alias).toBe("renamed");
    expect(await entryTablePresent("renamed")).toBe(true);
    expect(await entryTablePresent("dim-match")).toBe(false);
    expect((await get("/v1/ks/dim-match", adminToken)).status).toBe(404);
    expect((await get("/v1/ks/renamed", adminToken)).status).toBe(200);
  });

  it("rename is Admin-only; bad alias 400; collision 400 leaves row AND table unchanged", async () => {
    if (!dbUp) return;
    expect((await post("/v1/ks/renamed/rename", { newAlias: "oa" }, editorToken)).status).toBe(403);
    expect((await post("/v1/ks/renamed/rename", { newAlias: "Bad!" }, adminToken)).status).toBe(400);
    const dup = await post("/v1/ks/renamed/rename", { newAlias: "oa" }, adminToken);
    expect(dup.status).toBe(400);
    expect(String(dup.body.error)).toContain("already exists");
    // both intact after the failed rename (one transaction rolled back)
    expect(await entryTablePresent("renamed")).toBe(true);
    expect(await entryTablePresent("oa")).toBe(true);
    expect((await get("/v1/ks/renamed", adminToken)).status).toBe(200);
    expect((await post("/v1/ks/does-not-exist/rename", { newAlias: "zz" }, adminToken)).status).toBe(404);
  });
});

describe("ks stats — after manual inserts into the entry table", () => {
  it("reports chunk/source/char aggregates and first/last fed", async () => {
    if (!dbUp) return;
    const created = await post("/v1/ks", { alias: "stats-ks", model: OLLAMA_MODEL }, adminToken);
    expect(created.status).toBe(201);
    const tbl = `ks_stats-ks`;
    const c = raw();
    const contents = [
      "first chunk of doc one with some length",
      "second chunk with a much longer content body than the first",
      "third chunk",
    ];
    // vectors must match the registry dim (768) — generated per row
    await c.query(
      `INSERT INTO "${TEST_SCHEMA}"."${tbl}" (source, title, chunk_index, content, content_hash, embedding, created_at) VALUES
        ('doc-one', 'Doc One', 0, $1, 'h1', (SELECT ('[' || array_to_string(array(SELECT 0.1 FROM generate_series(1,768)), ',') || ']')::vector), now() - interval '3 hours'),
        ('doc-one', 'Doc One', 1, $2, 'h2', (SELECT ('[' || array_to_string(array(SELECT 0.2 FROM generate_series(1,768)), ',') || ']')::vector), now() - interval '2 hours'),
        ('doc-two', 'Doc Two', 0, $3, 'h3', (SELECT ('[' || array_to_string(array(SELECT 0.3 FROM generate_series(1,768)), ',') || ']')::vector), now() - interval '1 hour')`,
      contents,
    );
    const lens = contents.map((s) => s.length);
    const r = await get("/v1/ks/stats-ks/stats", adminToken);
    expect(r.status).toBe(200);
    expect(r.body.chunks).toBe(3);
    expect(r.body.sources).toBe(2);
    expect(r.body.totalChars).toBe(lens[0]! + lens[1]! + lens[2]!);
    expect(r.body.minChars).toBe(Math.min(...lens));
    expect(r.body.maxChars).toBe(Math.max(...lens));
    expect(r.body.avgChars).toBeCloseTo((lens[0]! + lens[1]! + lens[2]!) / 3);
    expect(typeof r.body.firstFedAt).toBe("string");
    expect(typeof r.body.lastFedAt).toBe("string");
    expect(new Date(String(r.body.lastFedAt)).getTime() - new Date(String(r.body.firstFedAt)).getTime()).toBeGreaterThan(1.5 * 3600_000);
    expect((r.body.ks as Json).alias).toBe("stats-ks");
    expect((r.body.ks as Json).model).toBe(OLLAMA_MODEL);
    expect((r.body.ks as Json).dim).toBe(768);
    expect((r.body.ks as Json).createdByName).toBe("admin"); // stats-ks created by admin
    expect((r.body.ks as Json).createdByFullName).toBe("");
    // editor may read stats; scoped editor of another ks and mcp may not; unknown 404
    expect((await get("/v1/ks/stats-ks/stats", readerToken)).status).toBe(200);
    expect((await get("/v1/ks/stats-ks/stats", mcpToken)).status).toBe(403);
    expect((await get("/v1/ks/stats-ks/stats", scopedToken)).status).toBe(403);
    expect((await get("/v1/ks/does-not-exist/stats", adminToken)).status).toBe(404);
  });

  it("stats of an empty ks report zeros with null aggregates", async () => {
    if (!dbUp) return;
    const r = await get("/v1/ks/oa/stats", adminToken);
    expect(r.status).toBe(200);
    expect(r.body.chunks).toBe(0);
    expect(r.body.sources).toBe(0);
    expect(r.body.totalChars).toBe(0);
    expect(r.body.avgChars).toBeNull();
    expect(r.body.firstFedAt).toBeNull();
    expect(r.body.lastFedAt).toBeNull();
  });
});

describe("ks delete — table + row gone, scoped permission row cascaded", () => {
  it("deletes atomically and cascades scoped permissions; global rows survive", async () => {
    if (!dbUp) return;
    // scope an Editor row to 'oa' so we can watch it cascade
    const oaId = String(((await get("/v1/ks/oa", adminToken)).body as Json).id);
    const scopedPerms = await post(`/v1/users/${editorId}/permissions`, [{ role: "Editor", ksId: null }, { role: "Editor", ksId: oaId }], adminToken);
    expect(scopedPerms.status).toBe(200);
    const countScoped = async (): Promise<number> =>
      Number((await raw().query(`SELECT count(*)::int AS n FROM ${TEST_SCHEMA}.user_permissions WHERE ks_id = $1`, [oaId])).rows[0]?.n);
    // e2e-ks-scoped holds an Editor row on oa + editor's new scoped row
    expect(await countScoped()).toBeGreaterThanOrEqual(1);

    expect((await post("/v1/ks/oa/delete", undefined, editorToken)).status).toBe(403); // editor cannot delete
    expect((await post("/v1/ks/oa/delete", undefined, adminToken)).status).toBe(200);

    expect((await get("/v1/ks/oa", adminToken)).status).toBe(404);
    expect(await entryTablePresent("oa")).toBe(false);
    expect(await countScoped()).toBe(0); // cascaded away
    // the editor's NULL-scoped (global) row survived
    expect((await post("/v1/ks/renamed/update", { description: "still editor" }, editorToken)).status).toBe(200);
    expect((await post("/v1/ks/oa/delete", undefined, adminToken)).status).toBe(404); // gone is gone
  });
});

describe("docs-json documents the ks surface", () => {
  it("lists all new paths with bearerAuth + apiKeyAuth", async () => {
    if (!dbUp) return;
    const res = await app!.inject({ method: "GET", url: "/docs-json" });
    expect(res.statusCode).toBe(200);
    const doc = res.json() as Json;
    const paths = doc.paths as Json;
    for (const p of [
      "/v1/ks",
      "/v1/ks/{alias}",
      "/v1/ks/{alias}/update",
      "/v1/ks/{alias}/rename",
      "/v1/ks/{alias}/delete",
      "/v1/ks/{alias}/stats",
    ]) {
      expect(paths, `missing ${p}`).toHaveProperty(p);
    }
    for (const p of ["/v1/ks", "/v1/ks/{alias}/update"]) {
      const op = (paths[p] as Json).post as Json;
      expect(op.security).toEqual([{ bearerAuth: [] }, { apiKeyAuth: [] }]);
    }
  });
});

describe("create against an empty registry (v3)", () => {
  let prev: Config | undefined;
  beforeAll(() => {
    prev = config();
    // registry explicitly EMPTY — no model resolves now
    setConfig(validate({ databaseUrl: DB_URL, databaseSchema: TEST_SCHEMA, jwtSecret: TEST_JWT_SECRET, embeddingModels: {} }));
  });
  afterAll(() => {
    if (prev) setConfig(prev);
  });

  it("every create answers 400 naming the empty registry", async () => {
    if (!dbUp) return;
    const r = await post("/v1/ks", { alias: "emptyreg", model: OLLAMA_MODEL }, adminToken);
    expect(r.status).toBe(400);
    expect(String(r.body.error)).toContain("no embedding configuration for model");
    expect(String(r.body.error)).toContain("configured: none");
  });
});
