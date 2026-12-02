import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { setConfig, validate } from "../src/config.js";
import type { FastifyInstance } from "fastify";
import type { InjectPayload } from "light-my-request";
import type pinoType from "pino";

// KS management e2e over Fastify inject() (PLAN.md §13, §14 step 3): create
// (probe against the REAL local Ollama — nomic-embed-text is 768-dim),
// dim-skip create, duplicate/bad alias, per-ks RBAC (update by editor /
// reader 403), immutable provider/model/dim, atomic rename (row + table),
// delete (table + row gone, scoped permission row cascaded), stats after
// manual entry-table inserts. Own table prefix so the live `gres` schema the
// server runs on stays untouched; skips gracefully without Postgres or
// Ollama (PLAN.md §13).
//
// NOTE (same as test/db.test.ts): pg and everything importing it (src/db.js,
// src/app.js -> routes) is imported lazily INSIDE beforeAll — a socket opened
// during module collection hangs forever on this host.

const DB_URL = process.env.GRESY_DATABASE_URL ?? "postgresql://gresy:gresy@localhost/gresy";
// Own prefix (gresyk — NOT the auth suite's gresyt): vitest runs test files in
// parallel, and both suites wipe their prefix in beforeAll, so sharing one
// prefix would let each run clobber the other mid-flight.
const TEST_PREFIX = process.env.GRESY_TEST_KS_TABLE_PREFIX ?? "gresyk";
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
    `SELECT 1 FROM pg_tables WHERE schemaname = 'public' AND tablename = $1`,
    [`${TEST_PREFIX}_ks_${alias}`],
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
const MCP_PW = "Ks-Mcp-Passw0rd";
let scopedToken = "";
const SCOPED_PW = "Ks-Scoped-Passw0rd";

beforeAll(async () => {
  // 1. config first (nothing pg-related may boot before this)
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
  // Ollama reachable? (the live-probe tests skip gracefully otherwise)
  try {
    const res = await fetch(`${OLLAMA_URL}/api/tags`, { signal: AbortSignal.timeout(2000) });
    ollamaUp = res.ok;
  } catch {
    ollamaUp = false;
  }
  console.log(`[ks.routes.test] dbUp=${dbUp} ollamaUp=${ollamaUp} prefix=${TEST_PREFIX}`);
  try {
    const db = await import("../src/db.js");
    await db.initSchema();
    // wipe + re-seed for a deterministic run (raw client — pool sessions are read-only)
    const c = raw();
    await c.query(`DROP TABLE IF EXISTS ${TEST_PREFIX}_user_permissions CASCADE`);
    await c.query(`DROP TABLE IF EXISTS ${TEST_PREFIX}_ks CASCADE`);
    await c.query(`DROP TABLE IF EXISTS ${TEST_PREFIX}_users CASCADE`);
    const tables = await c.query(
      `SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename LIKE '${TEST_PREFIX}\\_ks\\_%'`,
    );
    for (const t of tables.rows as { tablename: string }[]) {
      await c.query(`DROP TABLE IF EXISTS "${t.tablename}" CASCADE`); // quoted: aliases may contain '-'
    }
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
  // leave zero test ks rows/tables behind (deterministic for the next run)
  if (rawClient && dbUp) {
    try {
      const tables = await rawClient.query(
        `SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename LIKE '${TEST_PREFIX}\\_ks\\_%'`,
      );
      for (const t of tables.rows as { tablename: string }[]) {
        await rawClient.query(`DROP TABLE IF EXISTS "${t.tablename}" CASCADE`); // quoted: aliases may contain '-'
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
  // login the seeded admin (password_hash NULL -> default password works)
  const r = await post("/v1/auth/login", { username: "admin", password: "Qwerty12345" });
  expect(r.status).toBe(200);
  adminToken = String(r.body.token);
  adminId = String((r.body.user as Json).id);
  await post("/v1/auth/change-password", { newPassword: ADMIN_PW }, adminToken);
  adminToken = await tokenFor("admin", ADMIN_PW);

  // a global Editor, a global Reader, an Mcp-only user (§6 matrix)
  const mk = async (username: string, password: string, role: string): Promise<void> => {
    const created = await post("/v1/users", { username, password, fullName: username }, adminToken);
    expect(created.status).toBe(201);
    const id = String((created.body as Json).id);
    const perms = await post(`/v1/users/${id}/permissions`, [{ role }], adminToken);
    expect(perms.status).toBe(200);
  };
  await mk("e2e-ks-editor", EDITOR_PW, "Editor");
  await mk("e2e-ks-reader", READER_PW, "Reader");
  await mk("e2e-ks-mcp", MCP_PW, "Mcp");
  editorToken = await tokenFor("e2e-ks-editor", EDITOR_PW);
  editorId = await userId("e2e-ks-editor");
  readerToken = await tokenFor("e2e-ks-reader", READER_PW);
  mcpToken = await tokenFor("e2e-ks-mcp", MCP_PW);
});

describe("ks create (§7: probe, dim skip, validation)", () => {
  it("creates via live Ollama probe (dim 768), row + entry table with the three indexes", async () => {
    if (!dbUp || !ollamaUp) return;
    const r = await post("/v1/ks", { alias: "docs", model: OLLAMA_MODEL, description: "probe-created" }, adminToken);
    expect(r.status).toBe(201);
    expect(r.body.alias).toBe("docs");
    expect(r.body.provider).toBe("ollama");
    expect(r.body.model).toBe(OLLAMA_MODEL);
    expect(r.body.dim).toBe(768); // nomic-embed-text
    expect(r.body.url).toBe(OLLAMA_URL); // default embeddingUrl from config
    expect(r.body.createdBy).toBe(adminId);
    expect(r.body.updatedBy).toBe(adminId);
    expect(r.body.apiKeyMasked).toBeNull();
    expect(r.body).not.toHaveProperty("apiKey");
    expect(await entryTablePresent("docs")).toBe(true);
    const idx = await raw().query(
      `SELECT indexname FROM pg_indexes WHERE tablename = '${TEST_PREFIX}_ks_docs' ORDER BY indexname`,
    );
    const names = (idx.rows as { indexname: string }[]).map((i) => i.indexname);
    expect(names.some((n) => n.endsWith("_tsv_idx"))).toBe(true); // GIN
    expect(names.some((n) => n.endsWith("_emb_idx"))).toBe(true); // HNSW
    expect(names.some((n) => n.endsWith("_source_idx"))).toBe(true);
  });

  it("dim skips the probe (no provider needed) and is stored as-is", async () => {
    if (!dbUp) return;
    const r = await post("/v1/ks", { alias: "skip-probe", model: OLLAMA_MODEL, dim: 1536 }, adminToken);
    expect(r.status).toBe(201);
    expect(r.body.dim).toBe(1536);
    expect(await entryTablePresent("skip-probe")).toBe(true);
  });

  it("duplicate alias is rejected (400 pre-checked, 409 on a race)", async () => {
    if (!dbUp) return;
    const alias = ollamaUp ? "docs" : "skip-probe";
    const r = await post("/v1/ks", { alias, model: OLLAMA_MODEL, dim: 4 }, adminToken);
    expect([400, 409]).toContain(r.status);
    expect(String(r.body.error)).toContain("already exists");
  });

  it("bad aliases are rejected by the slug schema", async () => {
    if (!dbUp) return;
    for (const bad of ["Bad", "has_underscore", "-lead", "trail-", "a".repeat(21), ""]) {
      const r = await post("/v1/ks", { alias: bad, model: OLLAMA_MODEL, dim: 4 }, adminToken);
      expect(r.status, `alias '${bad}'`).toBe(400);
    }
  });

  it("probe failure is a 400 with the provider's message (unknown model)", async () => {
    if (!dbUp || !ollamaUp) return;
    const r = await post("/v1/ks", { alias: "no-model", model: "definitely-not-pulled-model" }, adminToken);
    expect(r.status).toBe(400);
    expect(String(r.body.error)).toContain("provider probe failed");
  });

  it("create is Admin-only (§6 matrix)", async () => {
    if (!dbUp) return;
    for (const token of [editorToken, readerToken, mcpToken]) {
      const r = await post("/v1/ks", { alias: "x1", model: OLLAMA_MODEL, dim: 4 }, token);
      expect(r.status).toBe(403);
    }
    expect((await post("/v1/ks", { alias: "x1", model: OLLAMA_MODEL, dim: 4 })).status).toBe(401);
  });

  it("openai create stores the per-ks key override (masked in responses, never plaintext)", async () => {
    if (!dbUp) return;
    const r = await post("/v1/ks", { alias: "oa", provider: "openai", url: "http://127.0.0.1:9", model: "m", dim: 3, apiKey: "sk-live-9999" }, adminToken);
    expect(r.status).toBe(201);
    expect(r.body.apiKeyMasked).toBe("••••9999");
    const stored = await raw().query(`SELECT embedding_api_key FROM ${TEST_PREFIX}_ks WHERE alias = 'oa'`);
    expect(stored.rows[0]?.embedding_api_key).toBe("sk-live-9999"); // stored in DB...
    const got = await get("/v1/ks/oa", adminToken);
    expect(JSON.stringify(got.body)).not.toContain("sk-live-9999"); // ...never returned
    expect(got.body.apiKeyMasked).toBe("••••9999");
  });
});

describe("ks read (§6: reader+; per-ks scoping for get/stats)", () => {
  it("list includes entry counts, audit columns and the masked key", async () => {
    if (!dbUp) return;
    const r = await get("/v1/ks", adminToken);
    expect(r.status).toBe(200);
    const list = r.body as unknown as Json[];
    const probed = list.find((k) => k.alias === (ollamaUp ? "docs" : "skip-probe"));
    expect(probed).toBeTruthy();
    expect(probed?.entryCount).toBe(0);
    expect(typeof probed?.createdAt).toBe("string");
    expect(probed?.createdBy).toBe(adminId);
    const oa = list.find((k) => k.alias === "oa");
    expect(oa?.apiKeyMasked).toBe("••••9999");
    expect(JSON.stringify(list)).not.toContain("sk-live-9999");
  });

  it("get by alias works for reader+ and 404s unknown aliases", async () => {
    if (!dbUp) return;
    if (ollamaUp) expect((await get("/v1/ks/docs", readerToken)).status).toBe(200);
    expect((await get("/v1/ks/oa", readerToken)).status).toBe(200);
    expect((await get("/v1/ks/does-not-exist", adminToken)).status).toBe(404);
    expect((await get("/v1/ks/oa", mcpToken)).status).toBe(403); // Mcp: /mcp only
    expect((await get("/v1/ks/oa")).status).toBe(401);
  });

  it("a ks-scoped Reader row grants only that ks (requireKsCapability wiring)", async () => {
    if (!dbUp) return;
    const oaId = String(((await get("/v1/ks/oa", adminToken)).body as Json).id);
    const created = await post("/v1/users", { username: "e2e-ks-scoped", password: SCOPED_PW }, adminToken);
    expect(created.status).toBe(201);
    const scopedId = String((created.body as Json).id);
    await post(`/v1/users/${scopedId}/permissions`, [{ role: "Reader", ksId: oaId }], adminToken);
    scopedToken = await tokenFor("e2e-ks-scoped", SCOPED_PW);
    expect((await get("/v1/ks/oa", scopedToken)).status).toBe(200); // scoped row matches
    if (ollamaUp) expect((await get("/v1/ks/docs", scopedToken)).status).toBe(403); // other ks: no row
    expect((await get("/v1/ks", scopedToken)).status).toBe(403); // the list needs a GLOBAL row
  });
});

describe("ks update (Editor+ on THAT ks; immutables rejected)", () => {
  it("a global editor updates description/url/apiKey on the ks; audit updated_by set", async () => {
    if (!dbUp) return;
    const r = await post("/v1/ks/oa/update", { description: "edited by editor", url: "https://api.nano-gpt.com/api/v1", apiKey: "sk-new-7777" }, editorToken);
    expect(r.status).toBe(200);
    expect(r.body.description).toBe("edited by editor");
    expect(r.body.url).toBe("https://api.nano-gpt.com/api/v1");
    expect(r.body.apiKeyMasked).toBe("••••7777");
    expect(r.body.updatedBy).toBe(editorId);
    const stored = await raw().query(`SELECT embedding_api_key FROM ${TEST_PREFIX}_ks WHERE alias = 'oa'`);
    expect(stored.rows[0]?.embedding_api_key).toBe("sk-new-7777");
  });

  it("apiKey null clears the override (NULL = use config key, §5)", async () => {
    if (!dbUp) return;
    const r = await post("/v1/ks/oa/update", { apiKey: null }, editorToken);
    expect(r.status).toBe(200);
    expect(r.body.apiKeyMasked).toBeNull();
    const stored = await raw().query(`SELECT embedding_api_key FROM ${TEST_PREFIX}_ks WHERE alias = 'oa'`);
    expect(stored.rows[0]?.embedding_api_key).toBeNull();
  });

  it("provider/model/dim attempts are rejected with an explicit 400 (§5)", async () => {
    if (!dbUp) return;
    for (const attempt of [{ provider: "openai" }, { model: "other-model" }, { dim: 999 }]) {
      const r = await post("/v1/ks/skip-probe/update", attempt, adminToken);
      expect(r.status).toBe(400);
      expect(String(r.body.error)).toContain("immutable");
    }
    // and nothing actually changed
    const got = await get("/v1/ks/skip-probe", adminToken);
    expect(got.body.provider).toBe("ollama");
    expect(got.body.model).toBe(OLLAMA_MODEL);
    expect(got.body.dim).toBe(1536);
  });

  it("403 without an Editor row on the ks; 401 anonymous; 404 unknown", async () => {
    if (!dbUp) return;
    expect((await post("/v1/ks/skip-probe/update", { description: "nope" }, readerToken)).status).toBe(403);
    expect((await post("/v1/ks/skip-probe/update", { description: "nope" }, scopedToken)).status).toBe(403); // scoped Reader
    expect((await post("/v1/ks/skip-probe/update", { description: "nope" }, mcpToken)).status).toBe(403);
    expect((await post("/v1/ks/skip-probe/update", { description: "nope" })).status).toBe(401);
    expect((await post("/v1/ks/does-not-exist/update", { description: "x" }, adminToken)).status).toBe(404);
  });
});

describe("ks rename (atomic row + table, admin)", () => {
  it("renames row and entry table together; the old table is gone", async () => {
    if (!dbUp) return;
    const r = await post("/v1/ks/skip-probe/rename", { newAlias: "renamed" }, adminToken);
    expect(r.status).toBe(200);
    expect(r.body.alias).toBe("renamed");
    expect(await entryTablePresent("renamed")).toBe(true);
    expect(await entryTablePresent("skip-probe")).toBe(false);
    expect((await get("/v1/ks/skip-probe", adminToken)).status).toBe(404);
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

describe("ks stats (§7) — after manual inserts into the entry table", () => {
  it("reports chunk/source/char aggregates and first/last fed", async () => {
    if (!dbUp) return;
    // dedicated small-dim ks so manual vectors stay tiny
    const created = await post("/v1/ks", { alias: "stats-ks", model: OLLAMA_MODEL, dim: 4 }, adminToken);
    expect(created.status).toBe(201);
    const tbl = `${TEST_PREFIX}_ks_stats-ks`;
    const c = raw();
    const contents = [
      "first chunk of doc one with some length",
      "second chunk with a much longer content body than the first",
      "third",
    ];
    await c.query(
      `INSERT INTO "${tbl}" (source, title, chunk_index, content, content_hash, embedding, created_at) VALUES
        ('doc-one', 'Doc One', 0, $1, 'h1', '[1,2,3,4]'::vector, now() - interval '3 hours'),
        ('doc-one', 'Doc One', 1, $2, 'h2', '[2,3,4,5]'::vector, now() - interval '2 hours'),
        ('doc-two', 'Doc Two', 0, $3, 'h3', '[3,4,5,6]'::vector, now() - interval '1 hour')`,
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
    expect((r.body.ks as Json).dim).toBe(4);
    // reader may read stats; scoped reader of another ks and mcp may not; unknown 404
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

describe("ks delete (§7) — table + row gone, scoped permission row cascaded", () => {
  it("deletes atomically and cascades scoped permissions; global rows survive", async () => {
    if (!dbUp) return;
    // scope an Editor row to 'oa' so we can watch it cascade
    const oaId = String(((await get("/v1/ks/oa", adminToken)).body as Json).id);
    const scopedPerms = await post(`/v1/users/${editorId}/permissions`, [{ role: "Editor", ksId: null }, { role: "Editor", ksId: oaId }], adminToken);
    expect(scopedPerms.status).toBe(200);
    const countScoped = async (): Promise<number> =>
      Number((await raw().query(`SELECT count(*)::int AS n FROM ${TEST_PREFIX}_user_permissions WHERE ks_id = $1`, [oaId])).rows[0]?.n);
    // e2e-ks-scoped holds a Reader row on oa (read describe) + editor's new scoped row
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
  it("lists all new paths with bearerAuth", async () => {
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
      expect(op.security).toEqual([{ bearerAuth: [] }]);
    }
  });
});
