import { Pool, type PoolClient } from "pg";
import { createHash } from "node:crypto";
import { uuidv7 } from "./util/uuid7.js";
import { config } from "./config.js";

// Pool + {PREFIX}-aware table helpers + schema init, adapted from gresmcp's
// db.ts (pool/assertTableName/entry DDL kept recognizable, PLAN.md §10):
// table names gained the {PREFIX}_ prefix, entry tables are alias-based
// ({PREFIX}_ks_{alias}), users/permissions tables added, ids are UUIDv7
// generated here and passed explicitly (never DB-side defaults).

let pool: Pool | undefined;

export function getPool(): Pool {
  if (!pool) {
    pool = new Pool({
      connectionString: config().databaseUrl,
      max: 5,
      // Read-only BY DEFAULT (PLAN.md §5): a bug on a read path can never
      // write. Writes go through withTransaction() only, which opens its
      // transaction as READ WRITE explicitly.
      options: "-c default_transaction_read_only=on",
    });
  }
  return pool;
}

export async function closePool(): Promise<void> {
  if (pool) {
    await pool.end();
    pool = undefined;
  }
}

export function contentHash(content: string): string {
  return createHash("sha256").update(content).digest("hex");
}

// ---- table name helpers (every generated name re-validated before use) ----

const TABLE_NAME_RE = /^[a-z][a-z0-9_]{0,5}_[a-z][a-z0-9_]*$/;
const ENTRY_TABLE_RE = /^(?<prefix>[a-z][a-z0-9_]{0,5})_ks_(?<alias>[a-z0-9]+(?:-[a-z0-9]+)*)$/;
const ROLE_VALUES = ["Admin", "Editor", "Reader", "Mcp"] as const;
export type Role = (typeof ROLE_VALUES)[number];

export function isValidPrefix(prefix: string): boolean {
  return /^[a-z][a-z0-9_]{0,5}$/.test(prefix);
}

export function ksTableName(prefix: string): string {
  const name = `${prefix}_ks`;
  assertTableName(name);
  return name;
}

export function usersTableName(prefix: string): string {
  const name = `${prefix}_users`;
  assertTableName(name);
  return name;
}

export function permissionsTableName(prefix: string): string {
  const name = `${prefix}_user_permissions`;
  assertTableName(name);
  return name;
}

export function entryTableName(prefix: string, alias: string): string {
  const name = `${prefix}_ks_${alias}`;
  assertEntryTableName(name);
  return name;
}

export function assertTableName(name: string): void {
  if (!TABLE_NAME_RE.test(name)) {
    throw new Error(`Refusing to use unsafe table name: ${name}`);
  }
  const prefix = name.split("_", 1)[0] ?? "";
  if (!isValidPrefix(prefix)) {
    throw new Error(`Refusing to use unsafe table name: ${name}`);
  }
}

/** gresmcp's assertTableName shape becomes ^{PREFIX}_ks_<valid-alias>$ (PLAN.md §5). */
export function assertEntryTableName(name: string): void {
  const m = ENTRY_TABLE_RE.exec(name);
  const alias = m?.groups?.["alias"];
  const prefix = m?.groups?.["prefix"];
  if (!m?.groups || !prefix || !alias || !isValidPrefix(prefix) || !isValidAlias(alias)) {
    throw new Error(`Refusing to use unsafe entry table name: ${name}`);
  }
}

export function isValidAlias(alias: string): boolean {
  return /^[a-z0-9]+(-[a-z0-9]+)*$/.test(alias) && alias.length >= 1 && alias.length <= 20;
}

/**
 * Quote an identifier for literal interpolation into SQL. Entry tables may
 * contain '-' (alias slug, §5), which is only legal inside double quotes —
 * every entry-table DDL/DML goes through this. Names come from
 * entryTableName() (strictly validated), quotes are escaped anyway.
 */
export function quoteIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

/** Escape a config string for interpolation into SQL as a literal. */
function sqlQuote(s: string): string {
  return "'" + s.replace(/'/g, "''") + "'";
}

// ---- rows ----------------------------------------------------------------

export interface KnowledgeSource {
  id: string;
  alias: string;
  description: string;
  embedding_provider: string;
  embedding_model: string;
  embedding_dim: number;
  embedding_url: string;
  embedding_api_key: string | null;
  created_by: string | null;
  updated_by: string | null;
  created_at: Date;
  updated_at: Date;
}

export interface UserRow {
  id: string;
  username: string;
  password_hash: string | null;
  full_name: string;
  is_active: boolean;
  api_key_hash: string | null;
  created_by: string | null;
  updated_by: string | null;
  created_at: Date;
  updated_at: Date;
}

export interface PermissionRow {
  id: number;
  user_id: string;
  role: Role;
  ks_id: string | null;
}

export interface EntryRow {
  id: string | number;
  source: string;
  title: string;
  chunk_index: number;
  content: string;
  content_hash: string;
  metadata: Record<string, unknown>;
  created_by: string | null;
  updated_by: string | null;
  created_at: Date;
  updated_at: Date;
}

// ---- schema init (§4.1 step 6 / §5) ---------------------------------------

/**
 * Shared transaction pattern (PLAN.md §5): every mutating request wraps its
 * statements in one BEGIN/COMMIT/ROLLBACK — an error rolls back, so a failed
 * request never leaves partial writes. READ WRITE overrides the pool session
 * default (default_transaction_read_only=on, see getPool).
 */
export async function withTransaction<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await getPool().connect();
  try {
    await client.query("BEGIN READ WRITE");
    const out = await fn(client);
    await client.query("COMMIT");
    return out;
  } catch (err) {
    try {
      await client.query("ROLLBACK");
    } catch {
      /* connection already broken — nothing to roll back */
    }
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Read-only counterpart for GET handlers (PLAN.md §5): anything multi-statement
 * runs under BEGIN READ ONLY — Postgres itself rejects writes, so a bug on a
 * read path can never mutate data. Single-statement GETs may also use the pool
 * directly (the session default is read-only).
 */
export async function withReadonly<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await getPool().connect();
  try {
    await client.query("BEGIN READ ONLY");
    const out = await fn(client);
    await client.query("COMMIT");
    return out;
  } catch (err) {
    try {
      await client.query("ROLLBACK");
    } catch {
      /* connection already broken — nothing to roll back */
    }
    throw err;
  } finally {
    client.release();
  }
}

export async function createEntryTable(client: PoolClient, ks: Pick<KnowledgeSource, "embedding_dim">, prefix: string, alias: string): Promise<void> {
  const tbl = entryTableName(prefix, alias);
  const q = quoteIdent(tbl);
  await client.query(`
    CREATE TABLE IF NOT EXISTS ${q} (
      id bigserial PRIMARY KEY,
      source text NOT NULL,
      title text NOT NULL DEFAULT '',
      chunk_index integer NOT NULL DEFAULT 0,
      content text NOT NULL,
      content_hash text NOT NULL,
      metadata jsonb NOT NULL DEFAULT '{}',
      tsv tsvector GENERATED ALWAYS AS (to_tsvector('english', content)) STORED,
      embedding vector(${ks.embedding_dim}) NOT NULL,
      created_by uuid REFERENCES ${usersTableName(prefix)}(id),
      updated_by uuid REFERENCES ${usersTableName(prefix)}(id),
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now()
    )
  `);
  // index names carry the table name (hyphen-safe: quoted identifiers)
  await client.query(`CREATE INDEX IF NOT EXISTS ${quoteIdent(`${tbl}_tsv_idx`)} ON ${q} USING gin (tsv)`);
  await client.query(`CREATE INDEX IF NOT EXISTS ${quoteIdent(`${tbl}_emb_idx`)} ON ${q} USING hnsw (embedding vector_cosine_ops)`);
  await client.query(`CREATE INDEX IF NOT EXISTS ${quoteIdent(`${tbl}_source_idx`)} ON ${q} (source)`);
}

/**
 * Zero-config schema init (PLAN.md §5 + §4.1 step 6):
 * CREATE EXTENSION vector, {PREFIX}_ks / {PREFIX}_users / {PREFIX}_user_permissions,
 * seed the admin user + Admin permission row, repair missing entry tables.
 * Idempotent — safe to run at every boot and from POST /v1/system/init.
 * Runs in one transaction (DDL included — Postgres rolls it all back on error).
 */
export async function initSchema(): Promise<{ prefix: string; seededAdmin: boolean; repaired: string[] }> {
  const prefix = config().tablePrefix;
  if (!isValidPrefix(prefix)) {
    throw new Error(`Refusing to init schema with invalid table prefix: ${prefix}`);
  }
  const ksTbl = ksTableName(prefix);
  const usersTbl = usersTableName(prefix);
  const permsTbl = permissionsTableName(prefix);

  return withTransaction(async (client) => {
    await client.query(`CREATE EXTENSION IF NOT EXISTS vector`);

    // users first: ks.created_by/updated_by reference it
    await client.query(`
      CREATE TABLE IF NOT EXISTS ${usersTbl} (
        id uuid PRIMARY KEY,
        username text NOT NULL UNIQUE,
        password_hash text,
        full_name text NOT NULL DEFAULT '',
        is_active boolean NOT NULL DEFAULT true,
        api_key_hash text,
        created_by uuid REFERENCES ${usersTbl}(id),
        updated_by uuid REFERENCES ${usersTbl}(id),
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now()
      )
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS ${ksTbl} (
        id uuid PRIMARY KEY,
        alias text NOT NULL UNIQUE,
        description text NOT NULL DEFAULT '',
        embedding_provider text NOT NULL DEFAULT 'ollama',
        embedding_model text NOT NULL,
        embedding_dim integer NOT NULL,
        embedding_url text NOT NULL DEFAULT ${sqlQuote(config().embeddingUrl)},
        embedding_api_key text,
        created_by uuid REFERENCES ${usersTbl}(id),
        updated_by uuid REFERENCES ${usersTbl}(id),
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now()
      )
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS ${permsTbl} (
        id bigserial PRIMARY KEY,
        user_id uuid NOT NULL REFERENCES ${usersTbl}(id) ON DELETE CASCADE,
        role text NOT NULL CHECK (role IN ('Admin', 'Editor', 'Reader', 'Mcp')),
        ks_id uuid REFERENCES ${ksTbl}(id) ON DELETE CASCADE,
        UNIQUE (user_id, role, ks_id)
      )
    `);

    // seed admin (uuidv7 generated here, password_hash NULL until first change).
    // Audit columns stay NULL here by design: the seeded row cannot reference
    // itself before it exists — this is the documented bootstrap exception;
    // every HTTP write sets created_by/updated_by from req.user.id (§5).
    let seededAdmin = false;
    const adminId = uuidv7();
    const seed = await client.query(
      `INSERT INTO ${usersTbl} (id, username, full_name, is_active)
       SELECT $1, 'admin', '', true
       WHERE NOT EXISTS (SELECT 1 FROM ${usersTbl} WHERE username = 'admin')
       RETURNING id`,
      [adminId],
    );
    if ((seed.rowCount ?? 0) > 0) seededAdmin = true;

    // Admin permission row with ks_id NULL. NOT EXISTS (not ON CONFLICT):
    // Postgres treats NULLs as distinct, so the UNIQUE constraint alone would
    // seed a duplicate on every boot (PLAN.md §5).
    await client.query(
      `INSERT INTO ${permsTbl} (user_id, role, ks_id)
       SELECT u.id, 'Admin', NULL FROM ${usersTbl} u
       WHERE u.username = 'admin'
         AND NOT EXISTS (
           SELECT 1 FROM ${permsTbl} p
           WHERE p.user_id = u.id AND p.role = 'Admin' AND p.ks_id IS NULL
         )`,
    );

    // repair: create any entry tables missing for existing ks rows
    const kss = await client.query(
      `SELECT alias, embedding_dim FROM ${ksTbl} ORDER BY alias`,
    );
    const repaired: string[] = [];
    for (const row of kss.rows as { alias: string; embedding_dim: number }[]) {
      const tbl = entryTableName(prefix, row.alias);
      // pg_tables lookup (exact name match) — to_regclass would misparse
      // hyphenated aliases (a '-' is illegal in an unquoted identifier)
      const present = await client.query(
        `SELECT 1 FROM pg_tables WHERE schemaname = current_schema() AND tablename = $1`,
        [tbl],
      );
      if ((present.rowCount ?? 0) === 0) {
        await createEntryTable(client, { embedding_dim: row.embedding_dim }, prefix, row.alias);
        repaired.push(row.alias);
      }
    }

    return { prefix, seededAdmin, repaired };
  });
}

export async function ensureEntryTable(client: PoolClient, ks: KnowledgeSource): Promise<void> {
  const prefix = config().tablePrefix;
  await createEntryTable(client, ks, prefix, ks.alias);
}

// ---- permissions helpers (used by step 2; kept here for the FK shape) -----

export function isRole(v: string): v is Role {
  return (ROLE_VALUES as readonly string[]).includes(v);
}

export { ROLE_VALUES };

