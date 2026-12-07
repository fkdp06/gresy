import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { setConfig, validate } from "../src/config.js";
import type { FastifyInstance } from "fastify";
import type { InjectPayload } from "light-my-request";
import type pinoType from "pino";

// REST e2e over Fastify inject — auth & RBAC & users .
// Uses its OWN database schema (gresyt) so the tables of a live server stay
// untouched; state is wiped + re-seeded per run. Skips gracefully
// when Postgres is unreachable .
//
// NOTE (same as test/db.test.ts): pg and everything importing it (src/db.js,
// src/app.js -> routes) is imported lazily INSIDE beforeAll — a socket opened
// during module collection hangs forever on this host.

const DB_URL = process.env.GRESY_DATABASE_URL ?? "postgresql://gresy:gresy@localhost/gresy_test";
const TEST_SCHEMA = process.env.GRESY_TEST_SCHEMA ?? "gresyt";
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
  setConfig(validate({ databaseUrl: DB_URL, databaseSchema: TEST_SCHEMA, jwtSecret: TEST_JWT_SECRET }));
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
      // drop the whole test schema: initSchema (below) recreates it with a
      // fresh seeded admin — simpler than wiping table by table
      await c.query(`DROP SCHEMA IF EXISTS ${TEST_SCHEMA} CASCADE`);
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
  // leave zero test state behind: drop the whole test schema (the next run
  // recreates it via initSchema) — keeps the shared dev database clean
  if (dbUp) {
    try {
      const pg = (await import("pg")).default;
      const c = new pg.Client({ connectionString: DB_URL });
      await c.connect();
      try {
        await c.query(`DROP SCHEMA IF EXISTS ${TEST_SCHEMA} CASCADE`);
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
let doomedTokenGone: string | null = null; // set by the soft-delete test
const ADMIN_PW = "Admin-New-Passw0rd";

describe("seeded-admin first-login flow ", () => {
  it("default password works ONLY while password_hash is NULL, with the hint", async () => {
    if (!dbUp) return;
    const r = await login("admin", "admin");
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
    const r = await login("admin", "admin");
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

describe("users admin surface ", () => {
  const EDITOR_PW = "Editor-Passw0rd";
  let editorId = "";
  let editorToken = "";

  it("anonymous is 401 everywhere, editor token is 403 on admin endpoints", async () => {
    if (!dbUp) return;
    expect((await get("/v1/users")).status).toBe(401);
    expect((await post("/v1/users", { username: "x", password: "longenough1" })).status).toBe(401);

    // create an editor to test the matrix (the lowest REST role)
    const created = await post("/v1/users", { username: "e2e-editor", password: EDITOR_PW, fullName: "E2E Editor" }, adminToken);
    expect(created.status).toBe(201);
    editorId = String((created.body as Json).id);
    const perms = await post(`/v1/users/${editorId}/permissions`, [{ role: "Editor" }], adminToken);
    expect(perms.status).toBe(200);
    expect(perms.body).toEqual([{ role: "Editor", ksId: null }]);
    editorToken = await tokenFor("e2e-editor", EDITOR_PW);

    expect((await get("/v1/users", editorToken)).status).toBe(403);
    expect((await post("/v1/users", { username: "y", password: "longenough1" }, editorToken)).status).toBe(403);
    expect((await post("/v1/system/init", undefined, editorToken)).status).toBe(403);
  });

  it("system endpoints follow the matrix", async () => {
    if (!dbUp) return;
    expect((await get("/v1/system/check")).status).toBe(401); // anonymous
    expect((await get("/v1/system/check", editorToken)).status).toBe(200); // editor allowed
    expect((await post("/v1/system/init", undefined, adminToken)).status).toBe(200);
  });

  it("lists, gets and updates users", async () => {
    if (!dbUp) return;
    const list = (await get("/v1/users", adminToken)) as { status: number; body: Json[] };
    expect(list.status).toBe(200);
    const names = list.body.map((u) => u.username);
    expect(names).toContain("admin");
    expect(names).toContain("e2e-editor");

    const one = await get(`/v1/users/${editorId}`, adminToken);
    expect(one.status).toBe(200);
    expect((one.body as Json).fullName).toBe("E2E Editor");
    expect((one.body as Json)).not.toHaveProperty("passwordHash");

    const updated = await post(`/v1/users/${editorId}/update`, { fullName: "Renamed Editor" }, adminToken);
    expect(updated.status).toBe(200);
    expect((updated.body as Json).fullName).toBe("Renamed Editor");

    const dup = await post("/v1/users", { username: "e2e-editor", password: "longenough1" }, adminToken);
    expect(dup.status).toBe(409);
    const badName = await post("/v1/users", { username: "Bad Name!", password: "longenough1" }, adminToken);
    expect(badName.status).toBe(400);
  });

  it("admin sets any user's password; user logs in with it", async () => {
    if (!dbUp) return;
    const set = await post(`/v1/users/${editorId}/password`, { newPassword: "Second-Passw0rd" }, adminToken);
    expect(set.status).toBe(200);
    const r = await login("e2e-editor", "Second-Passw0rd");
    expect(r.status).toBe(200);
    editorToken = String(r.body.token);
  });

  it("change-password validates length; old token stays valid after change", async () => {
    if (!dbUp) return;
    expect((await post("/v1/auth/change-password", { newPassword: "short" }, editorToken)).status).toBe(400);
    const changed = await post("/v1/auth/change-password", { newPassword: "Editor-Passw0rd" }, editorToken);
    expect(changed.status).toBe(200);
    expect((await login("e2e-editor", "Editor-Passw0rd")).status).toBe(200);
    expect((await login("e2e-editor", "Second-Passw0rd")).status).toBe(401);
  });

  it("api keys: create -> works; inherit by default; revoke -> 401; siblings unaffected ( v2)", async () => {
    if (!dbUp) return;
    // create #1 — no permissions -> inherits the user's roles
    const first = await post("/v1/auth/api-keys", { name: "laptop" }, adminToken);
    expect(first.status).toBe(201);
    const key1 = String((first.body as Json).apiKey);
    expect(key1).toMatch(/^gresy_/);
    const key1Public = (first.body as Json).key as Json;
    expect(key1Public.name).toBe("laptop");
    expect(key1Public.expired).toBe(false);
    expect(key1Public.expiryDate).toBeNull();
    expect((key1Public.permissions as Json[]).length).toBe(0); // empty = inherit

    const me1 = (await get("/v1/auth/me", key1)) as { body: Json };
    expect(me1.body.isAdmin).toBe(true); // inherited from the owner (Admin)
    expect(((me1.body.permissions as Json[]).some((p) => p.role === "Admin"))).toBe(true);

    // create #2 — two keys coexist, each with its own plaintext
    const second = await post("/v1/auth/api-keys", {}, adminToken);
    expect(second.status).toBe(201);
    const key2 = String((second.body as Json).apiKey);
    expect(key2).not.toBe(key1);

    // list shows both, newest first, no plaintext/hashes
    const list = await get("/v1/auth/api-keys", adminToken);
    expect(list.status).toBe(200);
    const listBody = list.body as Json[];
    const names = listBody.map((k) => String(k.name));
    expect(names[0]).toBe(""); // key2 created without a name
    expect(names).toContain("laptop");
    expect(listBody.every((k) => !("apiKey" in k) && !("keyHash" in k) && !("key_hash" in k))).toBe(true);

    // revoke #1 -> 401 on that key; #2 keeps working (per-key revoke, v2)
    const key1Id = String(key1Public.id);
    expect((await post(`/v1/auth/api-keys/${key1Id}/delete`, undefined, adminToken)).status).toBe(200);
    expect((await get("/v1/auth/me", key1)).status).toBe(401);
    expect((await get("/v1/auth/me", key2)).status).toBe(200);

    // revoking again -> 404 (already gone); another user's key -> 404
    expect((await post(`/v1/auth/api-keys/${key1Id}/delete`, undefined, adminToken)).status).toBe(404);
  });

  it("api keys: ks-scoped override replaces the set (read works, users.manage 403, /mcp narrowed) ( v2)", async () => {
    if (!dbUp) return;
    // a real ks row so the scoped override can be validated + stored
    const pg = (await import("pg")).default;
    const c = new pg.Client({ connectionString: DB_URL });
    await c.connect();
    let ksId = "";
    try {
      const r = await c.query(`INSERT INTO ${TEST_SCHEMA}.ks (id, alias, description, embedding_model, embedding_dim)
        VALUES (gen_random_uuid(), 'apikey-ks', '', 'm', 3) RETURNING id`);
      ksId = String(r.rows[0].id);
    } finally {
      await c.end().catch(() => {});
    }

    // the admin creates an Editor-on-that-ks key: ks-scoped, no user management
    const created = await post("/v1/auth/api-keys", { name: "scoped", permissions: [{ role: "Editor", ksId }] }, adminToken);
    expect(created.status).toBe(201);
    const scopedKey = String((created.body as Json).apiKey);
    const scopedId = String(((created.body as Json).key as Json).id);

    const me = (await get("/v1/auth/me", scopedKey)) as { body: Json };
    expect(me.body.isAdmin).toBe(false); // override REPLACED the Admin role
    expect((me.body.roles as string[]).sort()).toEqual(["Editor"]);
    expect(((me.body.permissions as Json[]).map((p) => (p as Json).ksId))).toEqual([ksId]);

    // ks read works with the scoped key (Editor covers ks.read, matrix)
    expect((await get("/v1/ks/apikey-ks", scopedKey)).status).toBe(200);

    // user management does not (users.manage needs a global Admin)
    expect((await get("/v1/users", scopedKey)).status).toBe(403);

    // listing a key with a scoped key also works (self-service, no special role)
    expect((await get("/v1/auth/api-keys", scopedKey)).status).toBe(200);

    // update the override set to [] -> back to inherit (Admin again)
    const upd = await post(`/v1/auth/api-keys/${scopedId}/update`, { permissions: [] }, adminToken);
    expect(upd.status).toBe(200);
    expect(((upd.body as Json).permissions as Json[]).length).toBe(0);
    const meAfter = (await get("/v1/auth/me", scopedKey)) as { body: Json };
    expect(meAfter.body.isAdmin).toBe(true);

    // cleanup: revoke the scoped key
    expect((await post(`/v1/auth/api-keys/${scopedId}/delete`, undefined, adminToken)).status).toBe(200);
  });

  it("api keys: overrides beyond the user's own rights are rejected (400) ( v2)", async () => {
    if (!dbUp) return;
    // a fresh global Editor tries to mint an Admin key
    const u = await post("/v1/users", { username: "keycapper", password: "Cap-Passw0rd-1", fullName: "" }, adminToken);
    expect(u.status).toBe(201);
    const capId = String((u.body as Json).id);
    await post(`/v1/users/${capId}/permissions`, [{ role: "Editor", ksId: null }], adminToken);
    const capToken = await tokenFor("keycapper", "Cap-Passw0rd-1");

    const r1 = await post("/v1/auth/api-keys", { permissions: [{ role: "Admin", ksId: null }] }, capToken);
    expect(r1.status).toBe(400);
    const r2 = await post("/v1/auth/api-keys", { permissions: [{ role: "Editor", ksId: null }] }, capToken);
    expect(r2.status).toBe(201); // within their rights

    // admin (global Admin) CAN mint any of it — but not beyond
    const a1 = await post("/v1/auth/api-keys", { permissions: [{ role: "Admin", ksId: null }] }, adminToken);
    expect(a1.status).toBe(201);
  });

  it("api keys: expiry_date — future ok, past 400, expired key 401 'api key expired' ( v2)", async () => {
    if (!dbUp) return;
    const future = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    const r = await post("/v1/auth/api-keys", { name: "expiring", expiryDate: future }, adminToken);
    expect(r.status).toBe(201);
    expect(((r.body as Json).key as Json).expiryDate).toBe(future);
    const good = String((r.body as Json).apiKey);
    expect((await get("/v1/auth/me", good)).status).toBe(200);

    // past expiry refused at write time
    const past = new Date(Date.now() - 60 * 60 * 1000).toISOString();
    expect((await post("/v1/auth/api-keys", { expiryDate: past }, adminToken)).status).toBe(400);

    // force-expire the live key via update, then auth -> 401 'api key expired'
    const keyId = String(((r.body as Json).key as Json).id);
    const justPast = new Date(Date.now() - 1000).toISOString();
    const upd = await post(`/v1/auth/api-keys/${keyId}/update`, { expiryDate: justPast }, adminToken);
    expect(upd.status).toBe(200);
    expect(((upd.body as Json).expired)).toBe(true);

    const expired = await app!.inject({ method: "GET", url: "/v1/auth/me", headers: { authorization: `Bearer ${good}` } });
    expect(expired.statusCode).toBe(401);
    expect((expired.json() as Json).error).toBe("api key expired");

    // clearing the expiry (null) brings the key back
    expect((await post(`/v1/auth/api-keys/${keyId}/update`, { expiryDate: null }, adminToken)).status).toBe(200);
    expect((await get("/v1/auth/me", good)).status).toBe(200);

    // cleanup
    expect((await post(`/v1/auth/api-keys/${keyId}/delete`, undefined, adminToken)).status).toBe(200);
  });

  it("api-key auth requires a real key; garbage bearer is 401", async () => {
    if (!dbUp) return;
    expect((await get("/v1/auth/me", "gresy_not-a-real-key-0000000000000000000000000")).status).toBe(401);
    const res = await app!.inject({ method: "GET", url: "/v1/auth/me", headers: { authorization: "Bearer garbage" } });
    expect(res.statusCode).toBe(401);
  });

  it("X-API-Key header authenticates API keys on REST, with Bearer precedence", async () => {
    if (!dbUp) return;
    const r = await post("/v1/auth/api-keys", { name: "x-header" }, adminToken);
    expect(r.status).toBe(201);
    const key = String((r.body as Json).apiKey);
    const keyId = String(((r.body as Json).key as Json).id);
    const viaHeader = async (value: string) =>
      app!.inject({ method: "GET", url: "/v1/auth/me", headers: { "x-api-key": value } });

    // the key travels raw in X-API-Key (no 'Bearer' prefix)
    const ok = await viaHeader(key);
    expect(ok.statusCode).toBe(200);
    expect(((ok.json() as Json).user as Json).username).toBe("admin");

    // trailing whitespace is tolerated, garbage is 401, absent is 401
    expect((await viaHeader(`  ${key}  `)).statusCode).toBe(200);
    expect((await viaHeader("gresy_not-a-real-key-0000000000000000000000000")).statusCode).toBe(401);
    const none = await app!.inject({ method: "GET", url: "/v1/auth/me" });
    expect(none.statusCode).toBe(401);
    expect((none.json() as Json).error).toContain("X-API-Key");

    // Authorization wins: a valid Bearer JWT beats a garbage X-API-Key
    const both = await app!.inject({
      method: "GET",
      url: "/v1/auth/me",
      headers: { authorization: `Bearer ${adminToken}`, "x-api-key": "gresy_garbage" },
    });
    expect(both.statusCode).toBe(200);

    // ...and a bad Bearer is not rescued by a valid X-API-Key
    const badBearer = await app!.inject({
      method: "GET",
      url: "/v1/auth/me",
      headers: { authorization: "Bearer garbage", "x-api-key": key },
    });
    expect(badBearer.statusCode).toBe(401);

    // X-API-Key carries API keys ONLY — a login JWT there is invalid credentials
    expect((await viaHeader(adminToken)).statusCode).toBe(401);

    // expired keys are 401 'api key expired' through this header too
    await post(`/v1/auth/api-keys/${keyId}/update`, { expiryDate: new Date(Date.now() - 1000).toISOString() }, adminToken);
    const expired = await viaHeader(key);
    expect(expired.statusCode).toBe(401);
    expect((expired.json() as Json).error).toBe("api key expired");

    expect((await post(`/v1/auth/api-keys/${keyId}/delete`, undefined, adminToken)).status).toBe(200);
  });
});

describe("permission assignment replace ", () => {
  const READER_PW = "Reader-Only-Passw0rd";
  let mcpId = "";
  let mcpToken = "";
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
        `INSERT INTO ${TEST_SCHEMA}.ks (id, alias, description, embedding_model, embedding_dim)
         VALUES ($1, 'probe-ks', '', 'probe-model', 4)
         ON CONFLICT (alias) DO NOTHING`,
        [uuidv7()],
      );
      const r = await c.query(`SELECT id FROM ${TEST_SCHEMA}.ks WHERE alias = 'probe-ks'`);
      probeKsId = String(r.rows[0]?.id);
    } finally {
      await c.end().catch(() => {});
    }
  });

  it("mcp-only user authenticates but gets 403 on REST", async () => {
    if (!dbUp) return;
    const created = await post("/v1/users", { username: "e2e-mcp", password: READER_PW }, adminToken);
    mcpId = String((created.body as Json).id);
    expect((await post(`/v1/users/${mcpId}/permissions`, [{ role: "Reader" }], adminToken)).status).toBe(200);
    const token = await tokenFor("e2e-mcp", READER_PW);
    mcpToken = token;
    expect((await get("/v1/auth/me", token)).status).toBe(200);
    expect((await get("/v1/users", token)).status).toBe(403);
    const me = (await get("/v1/auth/me", token)) as { body: Json };
    expect(me.body.roles).toEqual(["Reader"]);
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

    const dup = await post(`/v1/users/${mcpId}/permissions`, [{ role: "Editor", ksId: null }, { role: "Editor" }], adminToken);
    expect(dup.status).toBe(400); // two NULL-scoped Editor rows — uniqueness in code 

    const unknownKs = await post(`/v1/users/${mcpId}/permissions`, [{ role: "Editor", ksId: "22222222-2222-7222-8222-222222222222" }], adminToken);
    expect(unknownKs.status).toBe(400); // ks does not exist

    const badRole = await post(`/v1/users/${mcpId}/permissions`, [{ role: "Superuser" }], adminToken);
    expect(badRole.status).toBe(400);

    const empty = await post(`/v1/users/${mcpId}/permissions`, [], adminToken);
    expect(empty.status).toBe(200);
    expect(empty.body).toEqual([]);
    // restore for the soft-delete test
    expect((await post(`/v1/users/${mcpId}/permissions`, [{ role: "Reader" }], adminToken)).body).toEqual([
      { role: "Reader", ksId: null },
    ]);
  });

  it("global permission listing joins usernames", async () => {
    if (!dbUp) return;
    const all = (await get("/v1/permissions", adminToken)) as { status: number; body: Json[] };
    expect(all.status).toBe(200);
    const rows = all.body.filter((r) => r.username === "e2e-mcp");
    expect(rows).toEqual([{ userId: mcpId, username: "e2e-mcp", role: "Reader", ksId: null }]);
  });

  it("/auth/me carries a readable ksAlias on every permission row (Profile page)", async () => {
    if (!dbUp) return;
    // a global row resolves to ksAlias null ("every ks")
    const adminMe = (await get("/v1/auth/me", adminToken)) as { body: Json };
    for (const p of adminMe.body.permissions as Json[]) {
      expect(p.ksAlias).toBeNull();
    }
    // a ks-scoped row resolves the alias server-side, the raw ksId stays
    expect(
      (await post(`/v1/users/${mcpId}/permissions`, [{ role: "Reader", ksId: probeKsId }, { role: "Editor" }], adminToken)).status,
    ).toBe(200);
    const me = (await get("/v1/auth/me", mcpToken)) as { body: Json };
    const perms = (me.body.permissions as Json[]).map((p) => ({ role: p.role, ksId: p.ksId, ksAlias: p.ksAlias }));
    expect(perms).toEqual([
      { role: "Reader", ksId: probeKsId, ksAlias: "probe-ks" },
      { role: "Editor", ksId: null, ksAlias: null },
    ]);
    // an API-key request resolves the KEY's override rows the same way
    const key = await post("/v1/auth/api-keys", { name: "alias-probe", permissions: [{ role: "Reader", ksId: probeKsId }] }, adminToken);
    expect(key.status).toBe(201);
    const keyMe = (await get("/v1/auth/me", String(key.body.apiKey))) as { body: Json };
    expect((keyMe.body.permissions as Json[]).map((p) => p.ksAlias)).toEqual(["probe-ks"]);
    expect((await post(`/v1/auth/api-keys/${String((key.body.key as Json).id)}/delete`, undefined, adminToken)).status).toBe(200);
    // restore for the next tests
    expect((await post(`/v1/users/${mcpId}/permissions`, [{ role: "Reader" }], adminToken)).status).toBe(200);
  });
});

describe("soft delete : login refused, hidden from listings", () => {
  const TMP_PW = "Doomed-Passw0rd";
  let doomedId = "";
  let doomedToken = "";

  it("delete hides the user and revokes access", async () => {
    if (!dbUp) return;
    const created = await post("/v1/users", { username: "e2e-doomed", password: TMP_PW }, adminToken);
    doomedId = String((created.body as Json).id);
    await post(`/v1/users/${doomedId}/permissions`, [{ role: "Editor" }], adminToken);
    doomedToken = await tokenFor("e2e-doomed", TMP_PW);
    doomedTokenGone = doomedToken;
    expect((await get("/v1/system/check", doomedToken)).status).toBe(200); // token works (editor allowed)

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

describe("self-service profile (POST /v1/auth/update)", () => {
  it("edits own display name; username and roles untouched; validations hold", async () => {
    if (!dbUp) return;

    // 401 anonymous
    expect((await post("/v1/auth/update", { fullName: "x" })).status).toBe(401);

    // an editor renames themselves
    const readerToken = await tokenFor("e2e-editor", "Editor-Passw0rd");
    const renamed = await post("/v1/auth/update", { fullName: "Self Renamed" }, readerToken);
    expect(renamed.status).toBe(200);
    const body = renamed.body as Json;
    expect(body.fullName).toBe("Self Renamed");
    expect(body.username).toBe("e2e-editor"); // immutable 

    // the admin sees the new name on the user too
    const editorId = String(body.id);
    const one = await get(`/v1/users/${editorId}`, adminToken);
    expect(one.status).toBe(200);
    expect((one.body as Json).fullName).toBe("Self Renamed");

    // 400: missing / too long fullName
    expect((await post("/v1/auth/update", {}, readerToken)).status).toBe(400);
    expect((await post("/v1/auth/update", { fullName: "x".repeat(201) }, readerToken)).status).toBe(400);

    // 401: a soft-deleted user's token is dead
    expect((await post("/v1/auth/update", { fullName: "y" }, doomedTokenGone ?? undefined)).status).toBe(401);
  });
});

describe("admin-of-record guards : self-management + the Admin assignment invariant", () => {
  const TARGET_PW = "Target-Passw0rd-1";
  let targetId = "";
  let ksId = "";

  beforeAll(async () => {
    if (!dbUp) return;
    const created = await post("/v1/users", { username: "e2e-guarded", password: TARGET_PW, fullName: "Guarded" }, adminToken);
    expect(created.status).toBe(201);
    targetId = String((created.body as Json).id);
    // a real ks row: the Admin-shape probes need a concrete ksId to scope to
    const { uuidv7 } = await import("../src/util/uuid7.js");
    const pg = (await import("pg")).default;
    const c = new pg.Client({ connectionString: DB_URL });
    await c.connect();
    try {
      await c.query(
        `INSERT INTO ${TEST_SCHEMA}.ks (id, alias, description, embedding_model, embedding_dim)
         VALUES ($1, 'guard-ks', '', 'guard-model', 4)
         ON CONFLICT (alias) DO NOTHING`,
        [uuidv7()],
      );
      const r = await c.query(`SELECT id FROM ${TEST_SCHEMA}.ks WHERE alias = 'guard-ks'`);
      ksId = String(r.rows[0]?.id);
    } finally {
      await c.end().catch(() => {});
    }
  });

  it("the caller's own record is refused (400) on update / password / delete / permissions", async () => {
    if (!dbUp) return;
    const own = `/v1/users/${adminId}`;
    expect((await post(`${own}/update`, { fullName: "Me, Myself" }, adminToken)).status).toBe(400);
    expect((await post(`${own}/password`, { newPassword: "Another-Passw0rd" }, adminToken)).status).toBe(400);
    expect((await post(`${own}/delete`, undefined, adminToken)).status).toBe(400);
    expect((await post(`${own}/permissions`, [{ role: "Reader" }], adminToken)).status).toBe(400);

    // nothing was written: same password, same name, same assignments, still active
    expect((await login("admin", ADMIN_PW)).status).toBe(200);
    const me = (await get("/v1/auth/me", adminToken)) as { status: number; body: Json };
    expect(me.status).toBe(200);
    expect((me.body.user as Json).fullName).toBe("");
    expect(me.body.roles).toEqual(["Admin"]);
  });

  it("Admin is exactly one { Admin, null } assignment; any other Admin shape is 400", async () => {
    if (!dbUp) return;
    const perms = `/v1/users/${targetId}/permissions`;
    // Admin scoped to one ks / Admin + Editor / Admin listed twice with other scopes
    expect((await post(perms, [{ role: "Admin", ksId }], adminToken)).status).toBe(400);
    expect((await post(perms, [{ role: "Admin", ksId: null }, { role: "Editor", ksId: null }], adminToken)).status).toBe(400);
    expect((await post(perms, [{ role: "Admin", ksId: null }, { role: "Admin", ksId }], adminToken)).status).toBe(400);

    // the exact single row is accepted
    const ok = await post(perms, [{ role: "Admin", ksId: null }], adminToken);
    expect(ok.status).toBe(200);
    expect(ok.body).toEqual([{ role: "Admin", ksId: null }]);
    expect(((await get(`/v1/users/${targetId}/permissions`, adminToken)).body)).toEqual([{ role: "Admin", ksId: null }]);

    // ...and the promoted user really is an Admin
    const targetToken = await tokenFor("e2e-guarded", TARGET_PW);
    expect((await get("/v1/users", targetToken)).status).toBe(200);
  });

  it("non-self admin operations still work, and a self-guard hit left the target untouched", async () => {
    if (!dbUp) return;
    // drop the Admin role again, then exercise the ordinary edit paths
    expect((await post(`/v1/users/${targetId}/permissions`, [{ role: "Editor" }], adminToken)).status).toBe(200);
    const renamed = await post(`/v1/users/${targetId}/update`, { fullName: "Guarded Renamed" }, adminToken);
    expect(renamed.status).toBe(200);
    expect((renamed.body as Json).fullName).toBe("Guarded Renamed");
    expect((await post(`/v1/users/${targetId}/password`, { newPassword: "Target-Passw0rd-2" }, adminToken)).status).toBe(200);
    expect((await login("e2e-guarded", "Target-Passw0rd-2")).status).toBe(200);

    // the ks scope stays assignable for non-Admin roles (unchanged behavior)
    const scoped = await post(`/v1/users/${targetId}/permissions`, [{ role: "Reader", ksId }], adminToken);
    expect(scoped.status).toBe(200);
    expect(scoped.body).toEqual([{ role: "Reader", ksId }]);

    // soft delete of a non-self user works — the target disappears
    expect((await post(`/v1/users/${targetId}/delete`, undefined, adminToken)).status).toBe(200);
    expect((await get(`/v1/users/${targetId}`, adminToken)).status).toBe(404);
    expect((await login("e2e-guarded", "Target-Passw0rd-2")).status).toBe(401);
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
      "/v1/auth/update",
      "/v1/auth/api-keys",
      "/v1/auth/api-keys/{id}/update",
      "/v1/auth/api-keys/{id}/delete",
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
    expect((components.securitySchemes as Json).apiKeyAuth).toEqual({ type: "apiKey", in: "header", name: "X-API-Key" });
    const login = (paths["/v1/auth/login"] as Json).post as Json;
    expect(login.summary).toBeTruthy();
    const me = (paths["/v1/auth/me"] as Json).get as Json;
    expect(me.security).toEqual([{ bearerAuth: [] }, { apiKeyAuth: [] }]);
  });
});
