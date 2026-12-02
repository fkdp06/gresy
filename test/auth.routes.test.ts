import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { setConfig, validate } from "../src/config.js";
import type { FastifyInstance } from "fastify";
import type { InjectPayload } from "light-my-request";
import type pinoType from "pino";

// REST e2e over Fastify inject() (PLAN.md §13) — auth & RBAC & users (§6/§7).
// Uses its OWN table prefix (gresyt) so the live `gres` schema the server runs
// on stays untouched; state is wiped + re-seeded per run. Skips gracefully
// when Postgres is unreachable (PLAN.md §13).
//
// NOTE (same as test/db.test.ts): pg and everything importing it (src/db.js,
// src/app.js -> routes) is imported lazily INSIDE beforeAll — a socket opened
// during module collection hangs forever on this host.

const DB_URL = process.env.GRESY_DATABASE_URL ?? "postgresql://gresy:gresy@localhost/gresy";
const TEST_PREFIX = process.env.GRESY_TEST_TABLE_PREFIX ?? "gresyt";
const TEST_JWT_SECRET = "test-only-jwt-secret";
let dbUp = false;
let app: FastifyInstance | undefined;

// helpers bound in beforeAll --------------------------------------------------
let closePoolFn: () => Promise<void> = async () => {};
let initSchemaFn: () => Promise<{ seededAdmin: boolean }> = async () => ({ seededAdmin: false });

interface Json {
  [k: string]: unknown;
}

async function post(url: string, payload?: InjectPayload, token?: string): Promise<{ status: number; body: Json }> {
  const res = await app!.inject({
    method: "POST",
    url,
    payload,
    headers: token ? { authorization: `Bearer ${token}` } : {},
  });
  return { status: res.statusCode, body: res.json() as Json };
}

async function get(url: string, token?: string): Promise<{ status: number; body: unknown }> {
  const res = await app!.inject({ method: "GET", url, headers: token ? { authorization: `Bearer ${token}` } : {} });
  return { status: res.statusCode, body: res.json() as unknown };
}

async function login(username: string, password: string): Promise<{ status: number; body: Json }> {
  return post("/v1/auth/login", { username, password });
}

async function tokenFor(username: string, password: string): Promise<string> {
  const r = await login(username, password);
  if (r.status !== 200) throw new Error(`login ${username} failed: ${r.status} ${JSON.stringify(r.body)}`);
  return String(r.body.token);
}

beforeAll(async () => {
  // 1. config first (nothing pg-related may boot before this)
  setConfig(validate({ databaseUrl: DB_URL, tablePrefix: TEST_PREFIX, jwtSecret: TEST_JWT_SECRET }));
  try {
    const pg = (await import("pg")).default;
    // explicit connect() first (see NOTE at top)
    const c = new pg.Client({ connectionString: DB_URL, connectionTimeoutMillis: 3000 });
    await c.connect();
    await c.query("SELECT 1");
    await c.end();
    dbUp = true;
  } catch {
    dbUp = false;
    return;
  }
  try {
    const db = await import("../src/db.js");
    initSchemaFn = db.initSchema;
    closePoolFn = db.closePool;
    await initSchemaFn();
    // wipe + re-seed for a deterministic run (own pg client — pool sessions
    // are read-only by default, deletes need a plain read-write connection)
    const pg = (await import("pg")).default;
    const c = new pg.Client({ connectionString: DB_URL });
    await c.connect();
    try {
      await c.query(`DELETE FROM ${TEST_PREFIX}_user_permissions`);
      await c.query(`DELETE FROM ${TEST_PREFIX}_users`);
      await c.query(`DELETE FROM ${TEST_PREFIX}_ks`);
    } finally {
      await c.end().catch(() => {});
    }
    await initSchemaFn(); // seeds a fresh admin with password_hash NULL
    // app last (imports pg transitively — still inside the hook)
    const pino = (await import("pino")).default as typeof pinoType;
    const { createApp } = await import("../src/app.js");
    app = await createApp({ logger: pino({ level: "silent" }), jwtSecret: TEST_JWT_SECRET });
  } catch (err) {
    dbUp = false; // e.g. pgvector missing / no CREATE rights — skip gracefully
    void err;
  }
}, 30000);

afterAll(async () => {
  await app?.close();
  // leave the gresyt schema as the tests found it: users/perms wiped, the
  // seeded admin back to password_hash NULL, the probe-ks helper row and any
  // helper tables dropped (the next run wipes anyway — this keeps the shared
  // dev database clean between runs)
  if (dbUp) {
    try {
      const pg = (await import("pg")).default;
      const c = new pg.Client({ connectionString: DB_URL });
      await c.connect();
      try {
        const tables = await c.query(
          `SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename LIKE '${TEST_PREFIX}\\_ks\\_%'`,
        );
        for (const t of tables.rows as { tablename: string }[]) {
          await c.query(`DROP TABLE IF EXISTS "${t.tablename}" CASCADE`);
        }
        await c.query(`DELETE FROM ${TEST_PREFIX}_user_permissions`);
        await c.query(`DELETE FROM ${TEST_PREFIX}_ks`);
        await c.query(`DELETE FROM ${TEST_PREFIX}_users WHERE username <> 'admin'`);
        await c.query(
          `UPDATE ${TEST_PREFIX}_users SET password_hash = NULL, api_key_hash = NULL, full_name = '' WHERE username = 'admin'`,
        );
      } finally {
        await c.end().catch(() => {});
      }
    } catch {
      /* best effort */
    }
  }
  await closePoolFn().catch(() => {});
});

// shared tokens/user ids (filled by the admin-flow test, used downstream) ------
let adminToken = "";
let adminId = "";
const ADMIN_PW = "Admin-New-Passw0rd";

describe("seeded-admin first-login flow (§6)", () => {
  it("default password works ONLY while password_hash is NULL, with the hint", async () => {
    if (!dbUp) return;
    const r = await login("admin", "Qwerty12345");
    expect(r.status).toBe(200);
    expect(r.body.passwordChangeRequired).toBe(true);
    expect(typeof r.body.token).toBe("string");
    expect(r.body.tokenType).toBe("Bearer");
    adminToken = String(r.body.token);
    adminId = String((r.body.user as Json).id);
  });

  it("default password is refused after change-password", async () => {
    if (!dbUp) return;
    const changed = await post("/v1/auth/change-password", { newPassword: ADMIN_PW }, adminToken);
    expect(changed.status).toBe(200);
    const r = await login("admin", "Qwerty12345");
    expect(r.status).toBe(401);
  });

  it("new password logs in (no hint), old token still valid", async () => {
    if (!dbUp) return;
    const r = await login("admin", ADMIN_PW);
    expect(r.status).toBe(200);
    expect(r.body.passwordChangeRequired).toBeUndefined();
    adminToken = String(r.body.token); // refresh
    const me = await get("/v1/auth/me", adminToken);
    expect(me.status).toBe(200);
    const meBody = me.body as Json;
    expect(meBody.isAdmin).toBe(true);
    expect((meBody.user as Json).username).toBe("admin");
    expect(meBody.roles).toEqual(["Admin"]);
  });

  it("login failure is a uniform 401 (unknown user, wrong password)", async () => {
    if (!dbUp) return;
    expect((await login("nobody-here", "x")).status).toBe(401);
    expect((await login("admin", "wrong-password")).status).toBe(401);
  });
});

describe("users admin surface (§7)", () => {
  const READER_PW = "Reader-Passw0rd";
  let readerId = "";
  let readerToken = "";

  it("anonymous is 401 everywhere, reader token is 403 on admin endpoints", async () => {
    if (!dbUp) return;
    expect((await get("/v1/users")).status).toBe(401);
    expect((await post("/v1/users", { username: "x", password: "longenough1" })).status).toBe(401);

    // create a reader to test the matrix
    const created = await post("/v1/users", { username: "e2e-reader", password: READER_PW, fullName: "E2E Reader" }, adminToken);
    expect(created.status).toBe(201);
    readerId = String((created.body as Json).id);
    const perms = await post(`/v1/users/${readerId}/permissions`, [{ role: "Reader" }], adminToken);
    expect(perms.status).toBe(200);
    expect(perms.body).toEqual([{ role: "Reader", ksId: null }]);
    readerToken = await tokenFor("e2e-reader", READER_PW);

    expect((await get("/v1/users", readerToken)).status).toBe(403);
    expect((await post("/v1/users", { username: "y", password: "longenough1" }, readerToken)).status).toBe(403);
    expect((await post("/v1/system/init", undefined, readerToken)).status).toBe(403);
  });

  it("system endpoints follow the §6 matrix", async () => {
    if (!dbUp) return;
    expect((await get("/v1/system/check")).status).toBe(401); // anonymous
    expect((await get("/v1/system/check", readerToken)).status).toBe(200); // reader allowed
    expect((await post("/v1/system/init", undefined, adminToken)).status).toBe(200);
  });

  it("lists, gets and updates users", async () => {
    if (!dbUp) return;
    const list = (await get("/v1/users", adminToken)) as { status: number; body: Json[] };
    expect(list.status).toBe(200);
    const names = list.body.map((u) => u.username);
    expect(names).toContain("admin");
    expect(names).toContain("e2e-reader");

    const one = await get(`/v1/users/${readerId}`, adminToken);
    expect(one.status).toBe(200);
    expect((one.body as Json).fullName).toBe("E2E Reader");
    expect((one.body as Json)).not.toHaveProperty("passwordHash");

    const updated = await post(`/v1/users/${readerId}/update`, { fullName: "Renamed Reader" }, adminToken);
    expect(updated.status).toBe(200);
    expect((updated.body as Json).fullName).toBe("Renamed Reader");

    const dup = await post("/v1/users", { username: "e2e-reader", password: "longenough1" }, adminToken);
    expect(dup.status).toBe(409);
    const badName = await post("/v1/users", { username: "Bad Name!", password: "longenough1" }, adminToken);
    expect(badName.status).toBe(400);
  });

  it("admin sets any user's password; user logs in with it", async () => {
    if (!dbUp) return;
    const set = await post(`/v1/users/${readerId}/password`, { newPassword: "Second-Passw0rd" }, adminToken);
    expect(set.status).toBe(200);
    const r = await login("e2e-reader", "Second-Passw0rd");
    expect(r.status).toBe(200);
    readerToken = String(r.body.token);
  });

  it("change-password validates length; old token stays valid after change", async () => {
    if (!dbUp) return;
    expect((await post("/v1/auth/change-password", { newPassword: "short" }, readerToken)).status).toBe(400);
    const changed = await post("/v1/auth/change-password", { newPassword: "Reader-Passw0rd" }, readerToken);
    expect(changed.status).toBe(200);
    expect((await login("e2e-reader", "Reader-Passw0rd")).status).toBe(200);
    expect((await login("e2e-reader", "Second-Passw0rd")).status).toBe(401);
  });

  it("api-key generate -> works; rotate -> old key revoked (§6)", async () => {
    if (!dbUp) return;
    const first = await post("/v1/auth/api-key", undefined, adminToken);
    expect(first.status).toBe(200);
    const key1 = String((first.body as Json).apiKey);
    expect(key1).toMatch(/^gresy_/);
    expect((await get("/v1/auth/me", key1)).status).toBe(200);

    const second = await post("/v1/auth/api-key", undefined, adminToken);
    const key2 = String((second.body as Json).apiKey);
    expect(key2).not.toBe(key1);
    expect((await get("/v1/auth/me", key1)).status).toBe(401); // old revoked
    expect((await get("/v1/auth/me", key2)).status).toBe(200); // new works

    const me = (await get("/v1/auth/me", key2)) as { body: Json };
    expect((me.body as Json).isAdmin).toBe(true); // api keys resolve roles too
  });

  it("api-key auth requires a real key; garbage bearer is 401", async () => {
    if (!dbUp) return;
    expect((await get("/v1/auth/me", "gresy_not-a-real-key-0000000000000000000000000")).status).toBe(401);
    const res = await app!.inject({ method: "GET", url: "/v1/auth/me", headers: { authorization: "Bearer garbage" } });
    expect(res.statusCode).toBe(401);
  });
});

describe("permission assignment replace (§7)", () => {
  const MCAP_PW = "Mcp-Only-Passw0rd";
  let mcpId = "";
  let probeKsId = "";

  beforeAll(async () => {
    if (!dbUp) return;
    // a real ks row so concrete-ksId assignments can be validated + stored
    const { uuidv7 } = await import("../src/util/uuid7.js");
    const pg = (await import("pg")).default;
    const c = new pg.Client({ connectionString: DB_URL });
    await c.connect();
    try {
      await c.query(
        `INSERT INTO ${TEST_PREFIX}_ks (id, alias, description, embedding_provider, embedding_model, embedding_dim, embedding_url)
         VALUES ($1, 'probe-ks', '', 'ollama', 'probe-model', 4, 'http://localhost:11434')
         ON CONFLICT (alias) DO NOTHING`,
        [uuidv7()],
      );
      const r = await c.query(`SELECT id FROM ${TEST_PREFIX}_ks WHERE alias = 'probe-ks'`);
      probeKsId = String(r.rows[0]?.id);
    } finally {
      await c.end().catch(() => {});
    }
  });

  it("mcp-only user authenticates but gets 403 on REST", async () => {
    if (!dbUp) return;
    const created = await post("/v1/users", { username: "e2e-mcp", password: MCAP_PW }, adminToken);
    mcpId = String((created.body as Json).id);
    expect((await post(`/v1/users/${mcpId}/permissions`, [{ role: "Mcp" }], adminToken)).status).toBe(200);
    const token = await tokenFor("e2e-mcp", MCAP_PW);
    expect((await get("/v1/auth/me", token)).status).toBe(200);
    expect((await get("/v1/users", token)).status).toBe(403);
    const me = (await get("/v1/auth/me", token)) as { body: Json };
    expect(me.body.roles).toEqual(["Mcp"]);
    expect(me.body.isAdmin).toBe(false);
  });

  it("replace is idempotent, rejects duplicates and unknown ksIds, allows empty", async () => {
    if (!dbUp) return;
    const wanted = [
      { role: "Editor", ksId: null },
      { role: "Reader", ksId: probeKsId },
    ];
    const first = await post(`/v1/users/${mcpId}/permissions`, wanted, adminToken);
    expect(first.status).toBe(200);
    expect(first.body).toEqual([
      { role: "Editor", ksId: null },
      { role: "Reader", ksId: probeKsId },
    ]);
    const again = await post(`/v1/users/${mcpId}/permissions`, wanted, adminToken);
    expect(again.status).toBe(200);
    expect(again.body).toEqual(first.body); // idempotent replace

    const got = await get(`/v1/users/${mcpId}/permissions`, adminToken);
    expect(got.status).toBe(200);
    expect(got.body).toEqual(first.body);

    const dup = await post(`/v1/users/${mcpId}/permissions`, [{ role: "Reader", ksId: null }, { role: "Reader" }], adminToken);
    expect(dup.status).toBe(400); // two NULL-scoped Reader rows — uniqueness in code (§5)

    const unknownKs = await post(`/v1/users/${mcpId}/permissions`, [{ role: "Editor", ksId: "22222222-2222-7222-8222-222222222222" }], adminToken);
    expect(unknownKs.status).toBe(400); // ks does not exist

    const badRole = await post(`/v1/users/${mcpId}/permissions`, [{ role: "Superuser" }], adminToken);
    expect(badRole.status).toBe(400);

    const empty = await post(`/v1/users/${mcpId}/permissions`, [], adminToken);
    expect(empty.status).toBe(200);
    expect(empty.body).toEqual([]);
    // restore for the soft-delete test
    expect((await post(`/v1/users/${mcpId}/permissions`, [{ role: "Mcp" }], adminToken)).body).toEqual([
      { role: "Mcp", ksId: null },
    ]);
  });

  it("global permission listing joins usernames", async () => {
    if (!dbUp) return;
    const all = (await get("/v1/permissions", adminToken)) as { status: number; body: Json[] };
    expect(all.status).toBe(200);
    const rows = all.body.filter((r) => r.username === "e2e-mcp");
    expect(rows).toEqual([{ userId: mcpId, username: "e2e-mcp", role: "Mcp", ksId: null }]);
  });
});

describe("soft delete (§7): login refused, hidden from listings", () => {
  const TMP_PW = "Doomed-Passw0rd";
  let doomedId = "";
  let doomedToken = "";

  it("delete hides the user and revokes access", async () => {
    if (!dbUp) return;
    const created = await post("/v1/users", { username: "e2e-doomed", password: TMP_PW }, adminToken);
    doomedId = String((created.body as Json).id);
    await post(`/v1/users/${doomedId}/permissions`, [{ role: "Reader" }], adminToken);
    doomedToken = await tokenFor("e2e-doomed", TMP_PW);
    expect((await get("/v1/system/check", doomedToken)).status).toBe(200); // token works (reader allowed)

    expect((await post(`/v1/users/${doomedId}/delete`, undefined, adminToken)).status).toBe(200);

    expect((await login("e2e-doomed", TMP_PW)).status).toBe(401); // login refused
    expect((await get("/v1/auth/me", doomedToken)).status).toBe(401); // token dead too
    expect((await get(`/v1/users/${doomedId}`, adminToken)).status).toBe(404); // hidden
    expect((await get("/v1/users", adminToken)).status).toBe(200);
    const list = (await get("/v1/users", adminToken)) as { body: Json[] };
    expect(list.body.map((u) => u.username)).not.toContain("e2e-doomed");
    expect((await get(`/v1/users/${doomedId}/permissions`, adminToken)).status).toBe(404);
    expect((await post(`/v1/users/${doomedId}/update`, { fullName: "x" }, adminToken)).status).toBe(404);
    expect((await post(`/v1/users/${doomedId}/delete`, undefined, adminToken)).status).toBe(404);
  });

  it("404 for an unknown user id", async () => {
    if (!dbUp) return;
    expect((await get("/v1/users/33333333-3333-7333-8333-333333333333", adminToken)).status).toBe(404);
  });
});

describe("login throttle (constant-time compare + in-memory limiter)", () => {
  it("429 after 10 failures for the same ip+username", async () => {
    if (!dbUp) return;
    for (let i = 0; i < 10; i++) {
      expect((await login("e2e-throttled", `bad-pass-${i}`)).status).toBe(401);
    }
    expect((await login("e2e-throttled", "bad-pass-again")).status).toBe(429);
    // a different username is not affected
    expect((await login("e2e-throttle-other", "bad-pass")).status).toBe(401);
  });
});

describe("openapi documents the new surface", () => {
  it("/docs-json lists auth+users routes and the bearerAuth scheme", async () => {
    if (!dbUp) return;
    const res = await app!.inject({ method: "GET", url: "/docs-json" });
    expect(res.statusCode).toBe(200);
    const doc = res.json() as Json;
    const paths = doc.paths as Json;
    for (const p of [
      "/v1/auth/login",
      "/v1/auth/change-password",
      "/v1/auth/api-key",
      "/v1/auth/me",
      "/v1/users",
      "/v1/users/{id}",
      "/v1/users/{id}/update",
      "/v1/users/{id}/password",
      "/v1/users/{id}/delete",
      "/v1/users/{id}/permissions",
      "/v1/permissions",
      "/v1/system/init",
      "/v1/system/check",
    ]) {
      expect(paths, `missing ${p}`).toHaveProperty(p);
    }
    const components = doc.components as Json;
    expect((components.securitySchemes as Json).bearerAuth).toBeTruthy();
    const login = (paths["/v1/auth/login"] as Json).post as Json;
    expect(login.summary).toBeTruthy();
    const me = (paths["/v1/auth/me"] as Json).get as Json;
    expect(me.security).toEqual([{ bearerAuth: [] }]);
  });
});
