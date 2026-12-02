import { describe, it, expect, beforeAll } from "vitest";
import { setConfig, validate } from "../src/config.js";
// NOTE: pg, src/db.js and src/util/uuid7.js are imported lazily inside the
// hooks/tests below. Importing pg statically (directly or via a module that
// imports it) opens a socket during module collection, and a socket opened
// before vitest's environment setup hangs forever on this host — clients
// opened inside tests/hooks work fine.

// DB integration test — skips gracefully when Postgres/pgvector is unreachable
// (PLAN.md §13). Uses the live database URL from GRESY_DATABASE_URL or the
// documented default; tables carry the configured prefix.
const DB_URL = process.env.GRESY_DATABASE_URL ?? "postgresql://gresy:gresy@localhost/gresy";
const HOST = process.env.GRESY_TEST_HOST ?? "127.0.0.1";
const PORT = Number(process.env.GRESY_TEST_PORT ?? 5432);
const USER = process.env.GRESY_TEST_USER ?? "gresy";
const PASSWORD = process.env.GRESY_TEST_PASSWORD ?? "gresy";
const DATABASE = process.env.GRESY_TEST_DATABASE ?? "gresy";
let dbUp = false;

beforeAll(async () => {
  try {
    setConfig(validate({
      databaseUrl: DB_URL,
      tablePrefix: process.env.GRESY_TEST_TABLE_PREFIX ?? "gres",
    }));
    const pg = (await import("pg")).default;
    // explicit connect() first: a query on an unconnected client leaves the
    // socket in a half-open state on this host (vitest worker context)
    const c = new pg.Client({ host: HOST, port: PORT, user: USER, password: PASSWORD, database: DATABASE, connectionTimeoutMillis: 3000 });
    await c.connect();
    await c.query("SELECT 1");
    await c.end();
    dbUp = true;
  } catch {
    dbUp = false; // skip gracefully (covers config errors too)
  }
}, 15000);

describe("table name validation (pure, no DB)", () => {
  // src/db.js loaded lazily so its module-level import of pg does not open a
  // socket during collection (see NOTE above)
  it("accepts valid prefixed names", async () => {
    const { ksTableName, usersTableName, permissionsTableName, entryTableName } = await import("../src/db.js");
    expect(ksTableName("gres")).toBe("gres_ks");
    expect(usersTableName("gres")).toBe("gres_users");
    expect(permissionsTableName("gres")).toBe("gres_user_permissions");
    expect(entryTableName("gres", "my-ks")).toBe("gres_ks_my-ks");
  });

  it("re-validates every generated name before use", async () => {
    const { ksTableName, entryTableName } = await import("../src/db.js");
    expect(() => ksTableName("Bad")).toThrow(/unsafe table name/);
    expect(() => ksTableName("9bad")).toThrow(/unsafe table name/);
    expect(() => entryTableName("gres", "Evil; DROP TABLE users")).toThrow(/unsafe entry table name/);
    expect(() => entryTableName("gres", "has_underscore")).toThrow(/unsafe entry table name/);
    expect(() => entryTableName("gres", "a".repeat(21))).toThrow(/unsafe entry table name/); // alias > 20 chars
    expect(() => entryTableName("gres", "my-ks")).not.toThrow();
  });

  it("assertTableName / assertEntryTableName / alias helpers", async () => {
    const { assertTableName, assertEntryTableName, isValidPrefix, isValidAlias } = await import("../src/db.js");
    expect(() => assertTableName("gres_ks")).not.toThrow();
    expect(() => assertTableName("Entry_x")).toThrow(/unsafe table name/); // uppercase prefix rejected
    expect(() => assertTableName("9bad_ks")).toThrow(/unsafe table name/);
    expect(() => assertEntryTableName("gres_ks_docs")).not.toThrow();
    expect(() => assertEntryTableName("gres_ks_UPPER")).toThrow();
    expect(isValidPrefix("gres")).toBe(true);
    expect(isValidPrefix("gresy1")).toBe(true);
    expect(isValidPrefix("")).toBe(false);
    expect(isValidPrefix("Gres")).toBe(false);
    expect(isValidAlias("docs-2024")).toBe(true);
    expect(isValidAlias("Docs")).toBe(false);
    expect(isValidAlias("a".repeat(21))).toBe(false);
    expect(isValidAlias("-lead")).toBe(false);
  });

  it("contentHash is sha256", async () => {
    const { contentHash } = await import("../src/db.js");
    expect(contentHash("abc")).toHaveLength(64);
  });
});

describe("schema init (real DB, skips without Postgres)", () => {
  it("creates the three {PREFIX} tables and seeds admin", async () => {
    if (!dbUp) return; // graceful skip per PLAN.md §13
    const { initSchema, getPool, ksTableName, usersTableName, permissionsTableName } = await import("../src/db.js");
    const r = await initSchema();
    expect(r.prefix).toBe("gres");
    const p = getPool();
    for (const tbl of [ksTableName("gres"), usersTableName("gres"), permissionsTableName("gres")]) {
      const res = await p.query("SELECT to_regclass($1) IS NOT NULL AS present", [tbl]);
      expect(res.rows[0]?.present).toBe(true);
    }
    const admin = await p.query("SELECT id, username, password_hash, is_active, full_name FROM gres_users WHERE username = 'admin'");
    expect(admin.rows).toHaveLength(1);
    expect(admin.rows[0]?.password_hash).toBeNull();
    expect(admin.rows[0]?.is_active).toBe(true);
    // admin id is a valid uuidv7 (version nibble 7)
    expect(String(admin.rows[0]?.id)).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    const perm = await p.query(
      "SELECT role, ks_id FROM gres_user_permissions WHERE user_id = $1 AND role = 'Admin'",
      [admin.rows[0]?.id],
    );
    expect(perm.rows).toHaveLength(1);
    expect(perm.rows[0]?.ks_id).toBeNull();
  });

  it("is idempotent — second run repairs nothing and does not duplicate admin", async () => {
    if (!dbUp) return;
    const { initSchema, getPool } = await import("../src/db.js");
    await initSchema();
    const r2 = await initSchema();
    expect(r2.repaired).toEqual([]);
    const p = getPool();
    const admins = await p.query("SELECT count(*)::int AS n FROM gres_users WHERE username = 'admin'");
    expect(admins.rows[0]?.n).toBe(1);
    const adminRows = await p.query("SELECT id FROM gres_users WHERE username = 'admin' LIMIT 1");
    const perms = await p.query(
      "SELECT count(*)::int AS n FROM gres_user_permissions WHERE user_id = $1 AND role = 'Admin' AND ks_id IS NULL",
      [adminRows.rows[0]?.id],
    );
    expect(perms.rows[0]?.n).toBe(1);
  });

  it("uuidv7 ids can be inserted into users (app-generated, no DB default)", async () => {
    if (!dbUp) return;
    const { withTransaction, closePool } = await import("../src/db.js");
    const { uuidv7 } = await import("../src/util/uuid7.js");
    // pool sessions are read-only by default (step 2, PLAN.md §5) — writes go
    // through withTransaction() (BEGIN READ WRITE), like every POST route
    await withTransaction(async (client) => {
      const id = uuidv7();
      await client.query("INSERT INTO gres_users (id, username, full_name) VALUES ($1, $2, '')", [id, "test-user-" + id.slice(0, 8)]);
      const row = await client.query("SELECT id FROM gres_users WHERE id = $1", [id]);
      expect(row.rows).toHaveLength(1);
      await client.query("DELETE FROM gres_users WHERE id = $1", [id]);
    });
    // pool drained at the very end of the suite (see NOTE at top)
    await closePool().catch(() => {});
  });
});
