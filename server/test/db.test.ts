import { describe, it, expect, beforeAll } from "vitest";
import { setConfig, validate } from "../src/config.js";
// NOTE: pg, src/db.js and src/util/uuid7.js are imported lazily inside the
// hooks/tests below. Importing pg statically (directly or via a module that
// imports it) opens a socket during module collection, and a socket opened
// before vitest's environment setup hangs forever on this host — clients
// opened inside tests/hooks work fine.

// DB integration test — skips gracefully when Postgres/pgvector is unreachable
// . Uses the test database URL (gresy_test — tests never touch
// the live database) or GRESY_DATABASE_URL; tables live in the configured
// database schema (v2: — the default schema exercises the
// documented default).
const DB_URL = process.env.GRESY_DATABASE_URL ?? "postgresql://gresy:gresy@localhost/gresy_test";
const HOST = process.env.GRESY_TEST_HOST ?? "127.0.0.1";
const PORT = Number(process.env.GRESY_TEST_PORT ?? 5432);
const USER = process.env.GRESY_TEST_USER ?? "gresy";
const PASSWORD = process.env.GRESY_TEST_PASSWORD ?? "gresy";
const DATABASE = process.env.GRESY_TEST_DATABASE ?? "gresy_test";
// Tests own a throwaway schema INSIDE the test database (never "public":
// db.test runs DDL like DROP SCHEMA — that must not reach any shared schema).
const SCHEMA = process.env.GRESY_TEST_SCHEMA ?? "gresytdb";
let dbUp = false;

beforeAll(async () => {
  try {
    setConfig(validate({
      databaseUrl: DB_URL,
      databaseSchema: SCHEMA,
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
  it("returns schema-qualified, quoted table references", async () => {
    const { ksTable, usersTable, permissionsTable, entryTable, entryTableName } = await import("../src/db.js");
    const q = (name: string): string => `"${SCHEMA}"."${name}"`;
    expect(ksTable()).toBe(q("ks"));
    expect(usersTable()).toBe(q("users"));
    expect(permissionsTable()).toBe(q("user_permissions"));
    expect(entryTable("my-ks")).toBe(q("ks_my-ks"));
    // the bare entry name (no schema, no quotes) for catalog lookups/index names
    expect(entryTableName("my-ks")).toBe("ks_my-ks");
  });

  it("re-validates every generated name before use", async () => {
    const { entryTable } = await import("../src/db.js");
    expect(() => entryTable("Evil; DROP TABLE users")).toThrow(/unsafe entry table name/);
    expect(() => entryTable("has_underscore")).toThrow(/unsafe entry table name/);
    expect(() => entryTable("a".repeat(21))).toThrow(/unsafe entry table name/); // alias > 20 chars
    expect(() => entryTable("my-ks")).not.toThrow();
  });

  it("assertEntryTableName / isValidSchemaName / isValidAlias helpers", async () => {
    const { assertEntryTableName, isValidSchemaName, isValidAlias } = await import("../src/db.js");
    expect(() => assertEntryTableName("ks_docs")).not.toThrow();
    expect(() => assertEntryTableName("ks_UPPER")).toThrow();
    expect(() => assertEntryTableName("gresy_ks_docs")).toThrow(); // no longer prefix-shaped (v2: bare ks_<alias>)
    expect(isValidSchemaName("public")).toBe(true);
    expect(isValidSchemaName("gresydb")).toBe(true);
    expect(isValidSchemaName("gresy1")).toBe(true);
    expect(isValidSchemaName("")).toBe(false);
    expect(isValidSchemaName("Gres")).toBe(false);
    expect(isValidSchemaName("9bad")).toBe(false);
    expect(isValidSchemaName("a".repeat(63))).toBe(true);
    expect(isValidSchemaName("a".repeat(64))).toBe(false);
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
  it("creates the three {SCHEMA} tables and seeds admin", async () => {
    if (!dbUp) return; // graceful skip per 
    const { initSchema, getPool } = await import("../src/db.js");
    // initSchema now also re-asserts every entry table's indexes on an
    // existing database (a one-off HNSW rebuild on large ks): give it room
    const r = await initSchema();
    expect(r.schema).toBe(SCHEMA);
    const p = getPool();
    for (const tbl of [`"${SCHEMA}"."ks"`, `"${SCHEMA}"."users"`, `"${SCHEMA}"."user_permissions"`]) {
      const res = await p.query("SELECT to_regclass($1) IS NOT NULL AS present", [tbl]);
      expect(res.rows[0]?.present).toBe(true);
    }
    const admin = await p.query(`SELECT id, username, password_hash, is_active, full_name FROM ${SCHEMA}.users WHERE username = 'admin'`);
    expect(admin.rows).toHaveLength(1);
    expect(admin.rows[0]?.password_hash).toBeNull();
    expect(admin.rows[0]?.is_active).toBe(true);
    // admin id is a valid uuidv7 (version nibble 7)
    expect(String(admin.rows[0]?.id)).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    //  column exists with the private default on existing databases too
    const ksCols = await p.query(
      `SELECT column_default, is_nullable FROM information_schema.columns
       WHERE table_schema = $1 AND table_name = 'ks' AND column_name = 'is_public'`,
      [SCHEMA],
    );
    expect(ksCols.rows).toHaveLength(1);
    expect(ksCols.rows[0]?.is_nullable).toBe("NO");
    expect(String(ksCols.rows[0]?.column_default)).toContain("false");
    const perm = await p.query(
      `SELECT role, ks_id FROM ${SCHEMA}.user_permissions WHERE user_id = $1 AND role = 'Admin'`,
      [admin.rows[0]?.id],
    );
    expect(perm.rows).toHaveLength(1);
    expect(perm.rows[0]?.ks_id).toBeNull();
  }, 300000);

  it("is idempotent — second run repairs nothing and does not duplicate admin", async () => {
    if (!dbUp) return;
    const { initSchema, getPool } = await import("../src/db.js");
    await initSchema();
    const r2 = await initSchema();
    expect(r2.repaired).toEqual([]);
    const p = getPool();
    const admins = await p.query(`SELECT count(*)::int AS n FROM ${SCHEMA}.users WHERE username = 'admin'`);
    expect(admins.rows[0]?.n).toBe(1);
    const adminRows = await p.query(`SELECT id FROM ${SCHEMA}.users WHERE username = 'admin' LIMIT 1`);
    const perms = await p.query(
      `SELECT count(*)::int AS n FROM ${SCHEMA}.user_permissions WHERE user_id = $1 AND role = 'Admin' AND ks_id IS NULL`,
      [adminRows.rows[0]?.id],
    );
    expect(perms.rows[0]?.n).toBe(1);
  }, 300000);

  // regression (v0.2.1 field outage): a pre-created EMPTY schema — schema
  // exists, no tables — must boot like any fresh database. v0.2.1 gated the
  // created_by audit pass on schema existence, so its first statement
  // (`SELECT alias FROM {SCHEMA}.ks`) threw 42P01 before the table-creating
  // transaction ran; the boot failed and every systemd restart hit the same
  // crash (92 in a row in the field).
  it("completes on a pre-created empty schema (fresh-database shape)", async () => {
    if (!dbUp) return;
    const { initSchema, getPool, closePool, withTransaction } = await import("../src/db.js");
    const { uuidv7 } = await import("../src/util/uuid7.js");
    const empty = "gresytdb_empty_" + uuidv7().slice(0, 8); // throwaway, like SCHEMA never "public"
    const prev = process.env.GRESY_DATABASE_SCHEMA;
    try {
      await withTransaction(async (client) => {
        await client.query(`CREATE SCHEMA ${empty}`);
      });
      setConfig(validate({ databaseUrl: DB_URL, databaseSchema: empty }));
      const r = await initSchema();
      expect(r.schema).toBe(empty);
      expect(r.seededAdmin).toBe(true);
      const p = getPool();
      for (const tbl of ["ks", "users", "user_permissions", "user_api_keys", "user_api_key_permissions"]) {
        const res = await p.query("SELECT to_regclass($1) IS NOT NULL AS present", [`"${empty}"."${tbl}"`]);
        expect(res.rows[0]?.present).toBe(true);
      }
      // idempotent on the now-filled schema too (audit pass runs there)
      const r2 = await initSchema();
      expect(r2.seededAdmin).toBe(false);
    } finally {
      try {
        await withTransaction(async (client) => {
          await client.query(`DROP SCHEMA IF EXISTS ${empty} CASCADE`);
        });
      } finally {
        if (prev === undefined) delete process.env.GRESY_DATABASE_SCHEMA;
        else process.env.GRESY_DATABASE_SCHEMA = prev;
        setConfig(validate({ databaseUrl: DB_URL, databaseSchema: SCHEMA }));
        await closePool().catch(() => {});
      }
    }
  }, 300000);

  it("uuidv7 ids can be inserted into users (app-generated, no DB default)", async () => {
    if (!dbUp) return;
    const { withTransaction, closePool } = await import("../src/db.js");
    const { uuidv7 } = await import("../src/util/uuid7.js");
    // pool sessions are read-only by default (step 2) — writes go
    // through withTransaction() (BEGIN READ WRITE), like every POST route
    await withTransaction(async (client) => {
      const id = uuidv7();
      await client.query(`INSERT INTO ${SCHEMA}.users (id, username, full_name) VALUES ($1, $2, '')`, [id, "test-user-" + id.slice(0, 8)]);
      const row = await client.query(`SELECT id FROM ${SCHEMA}.users WHERE id = $1`, [id]);
      expect(row.rows).toHaveLength(1);
      await client.query(`DELETE FROM ${SCHEMA}.users WHERE id = $1`, [id]);
    });
    // pool drained at the very end of the suite (see NOTE at top)
    await closePool().catch(() => {});
  });

  it("entry tables are write-once: no updated_* columns, and init heals old ones", async () => {
    if (!dbUp) return;
    const { initSchema, createEntryTable } = await import("../src/db.js");
    const { getPool } = await import("../src/db.js");
    const p = getPool();
    const alias = "heal-test";
    const tbl = `${SCHEMA}."ks_${alias}"`;
    // simulate an existing database whose entry table was created with the
    // early audit columns (pool sessions are read-only — DDL via withTransaction)
    const { withTransaction } = await import("../src/db.js");
    await withTransaction(async (client) => {
      await client.query(
        `INSERT INTO ${SCHEMA}.ks (id, alias, description, embedding_model, embedding_dim)
         VALUES ($1, $2, '', 'test-model', 2) ON CONFLICT (alias) DO NOTHING`,
        [(await import("../src/util/uuid7.js")).uuidv7(), alias],
      );
      await createEntryTable(client, { embedding_dim: 2 }, alias);
      await client.query(`ALTER TABLE ${tbl} ADD COLUMN IF NOT EXISTS updated_by uuid`);
      await client.query(`ALTER TABLE ${tbl} ADD COLUMN IF NOT EXISTS updated_at timestamptz NOT NULL DEFAULT now()`);
    });
    const before = await p.query(
      `SELECT count(*)::int AS n FROM information_schema.columns
       WHERE table_schema = $1 AND table_name = $2 AND column_name IN ('updated_by', 'updated_at')`,
      [SCHEMA, `ks_${alias}`],
    );
    expect(before.rows[0]?.n).toBe(2);
    await initSchema();
    const after = await p.query(
      `SELECT count(*)::int AS n FROM information_schema.columns
       WHERE table_schema = $1 AND table_name = $2 AND column_name IN ('updated_by', 'updated_at')`,
      [SCHEMA, `ks_${alias}`],
    );
    expect(after.rows[0]?.n).toBe(0);
    // the indexes the drop took along were recreated by the same init
    const idx = await p.query(
      `SELECT count(*)::int AS n FROM pg_indexes WHERE schemaname = $1 AND tablename = $2`,
      [SCHEMA, `ks_${alias}`],
    );
    expect(idx.rows[0]?.n).toBe(4); // pkey + tsv + embedding + source
    await withTransaction(async (client) => {
      await client.query(`DROP TABLE ${tbl}`);
      await client.query(`DELETE FROM ${SCHEMA}.ks WHERE alias = $1`, [alias]);
    });
  }, 300000);

  it("init re-aligns role CHECK constraints on databases created before the Author role", async () => {
    if (!dbUp) return;
    const { initSchema, getPool, withTransaction } = await import("../src/db.js");
    const p = getPool();
    const roleCheck = async (table: string): Promise<string> =>
      String(
        (
          await p.query(
            `SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conrelid = $1::regclass AND conname = 'gresy_role_check'`,
            [`${SCHEMA}.${table}`],
          )
        ).rows[0]?.def ?? "",
      );
    // simulate the pre-Author schema: an inline <table>_role_check from CREATE
    // TABLE (as Postgres names it, with the older role list) and no owned CHECK
    await withTransaction(async (client) => {
      for (const table of ["user_permissions", "user_api_key_permissions"]) {
        await client.query(`ALTER TABLE ${SCHEMA}.${table} DROP CONSTRAINT IF EXISTS gresy_role_check`);
        await client.query(`ALTER TABLE ${SCHEMA}.${table} DROP CONSTRAINT IF EXISTS ${table}_role_check`);
        await client.query(
          `ALTER TABLE ${SCHEMA}.${table} ADD CONSTRAINT ${table}_role_check CHECK (role IN ('Admin', 'Editor', 'Reader'))`,
        );
      }
    });
    expect(await roleCheck("user_permissions")).not.toContain("Author");
    await initSchema();
    for (const table of ["user_permissions", "user_api_key_permissions"]) {
      const def = await roleCheck(table);
      expect(def).toContain("Author");
      expect(def).toContain("Reader");
    }
    // an Author assignment now inserts cleanly
    const { uuidv7 } = await import("../src/util/uuid7.js");
    await withTransaction(async (client) => {
      const id = uuidv7();
      await client.query(`INSERT INTO ${SCHEMA}.users (id, username, full_name) VALUES ($1, $2, '')`, [id, "author-check-" + id.slice(0, 8)]);
      await client.query(`INSERT INTO ${SCHEMA}.user_permissions (user_id, role, ks_id) VALUES ($1, 'Author', NULL)`, [id]);
      await client.query(`DELETE FROM ${SCHEMA}.users WHERE id = $1`, [id]);
    });
  }, 300000);
});
