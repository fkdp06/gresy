import { Pool, type PoolClient } from "pg";
import { createHash } from "node:crypto";
import { uuidv7 } from "./util/uuid7.js";
import { config } from "./config.js";

// Pool + schema-qualified table helpers + schema init, adapted from s
// db.ts (pool/table-name helpers/entry DDL kept recognizable):
// every table lives in the configured Postgres schema (config databaseSchema,
// v2 — , replaces the old {PREFIX} prefix), entry tables are
// alias-based ({SCHEMA}.ks_{alias}), users/permissions tables added, ids are
// UUIDv7 generated here and passed explicitly (never DB-side defaults).

let pool: Pool | undefined;

export function getPool(): Pool {
  if (!pool) {
    pool = new Pool({
      connectionString: config().databaseUrl,
      max: 5,
      // Read-only BY DEFAULT : a bug on a read path can never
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

const SCHEMA_NAME_RE = /^[a-z][a-z0-9_]{0,62}$/;
// plain table names in the schema (entry tables additionally go through
// assertEntryTableName — the bare ks_<alias> name may contain '-')
const TABLE_NAME_RE = /^[a-z][a-z0-9_]*$/;
const ENTRY_TABLE_RE = /^ks_(?<alias>[a-z0-9]+(?:-[a-z0-9]+)*)$/;
const ROLE_VALUES = ["Admin", "Editor", "Author", "Reader"] as const;
export type Role = (typeof ROLE_VALUES)[number];

export function isValidSchemaName(schema: string): boolean {
  return SCHEMA_NAME_RE.test(schema);
}

export function assertSchemaName(schema: string): void {
  if (!isValidSchemaName(schema)) {
    throw new Error(`Refusing to use unsafe schema name: ${schema}`);
  }
}

/** The configured database schema, re-validated on every use. */
export function schemaName(): string {
  const schema = config().databaseSchema;
  assertSchemaName(schema);
  return schema;
}

/**
 * Quote an identifier for literal interpolation into SQL. Entry tables may
 * contain '-' (alias slug), which is only legal inside double quotes —
 * every entry-table DDL/DML goes through this. Names come from
 * entryTableName() (strictly validated), quotes are escaped anyway.
 */
export function quoteIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

/**
 * Schema-qualified, quoted table reference: "schema"."name" — both parts
 * validated (schema from config, name a plain lowercase identifier). The
 * returned fragment is ready for SQL interpolation.
 */
export function qualified(name: string, re: RegExp = TABLE_NAME_RE): string {
  const schema = schemaName();
  if (!re.test(name)) {
    throw new Error(`Refusing to use unsafe table name: ${name}`);
  }
  return `${quoteIdent(schema)}.${quoteIdent(name)}`;
}

export function ksTable(): string {
  return qualified("ks");
}

export function usersTable(): string {
  return qualified("users");
}

export function permissionsTable(): string {
  return qualified("user_permissions");
}

export function apiKeysTable(): string {
  return qualified("user_api_keys");
}

export function apiKeyPermissionsTable(): string {
  return qualified("user_api_key_permissions");
}

/** Bare entry table name ks_<alias> — for pg_tables lookups, index names and RENAME TO targets. */
export function entryTableName(alias: string): string {
  const name = `ks_${alias}`;
  assertEntryTableName(name);
  return name;
}

/** Schema-qualified, quoted entry table reference ({SCHEMA}."ks_<alias>"). */
export function entryTable(alias: string): string {
  return qualified(entryTableName(alias), ENTRY_TABLE_RE);
}

/** assertTableName shape becomes {SCHEMA}.ks_<valid-alias> : the bare
 *  entry table name is ks_<alias>, with the alias slug validated here. */
export function assertEntryTableName(name: string): void {
  const m = ENTRY_TABLE_RE.exec(name);
  const alias = m?.groups?.["alias"];
  if (!m?.groups || !alias || !isValidAlias(alias)) {
    throw new Error(`Refusing to use unsafe entry table name: ${name}`);
  }
}

export function isValidAlias(alias: string): boolean {
  return /^[a-z0-9]+(-[a-z0-9]+)*$/.test(alias) && alias.length >= 1 && alias.length <= 20;
}

// ---- rows ----------------------------------------------------------------

export interface KnowledgeSource {
  id: string;
  alias: string;
  description: string;
  /**
   * Optional AI guidance appended after the computed default in the MCP
   * initialize `instructions` when non-empty ("" = the default template only).
   * Capped at 4000 chars at the API layer — it costs context on every
   * connection.
   */
  instructions: string;
  /** : true = the ks is exposed on /mcp and /mcp/ks/{alias} WITHOUT authentication. */
  is_public: boolean;
  // v3: the embedding model registry lives in config (embeddingModels map,
  // keyed by logical model name); ks rows stamp WHICH model + dimension they
  // were created with and the entry table is physically vector(dim) — every
  // provider/url/key detail resolves through resolveEmbeddingEntry() at use.
  embedding_model: string;
  embedding_dim: number;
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
  created_by: string | null;
  updated_by: string | null;
  created_at: Date;
  updated_at: Date;
}

/** One row of {SCHEMA}.user_api_keys (multiple keys per user). */
export interface ApiKeyRow {
  id: string;
  user_id: string;
  name: string;
  key_hash: string;
  expiry_date: Date | null;
  last_used_at: Date | null;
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

// Entries are write-once: a "changed" chunk is a DELETE + INSERT (replace /
// prune), never an in-place UPDATE — so there are no updated_* columns. The
// feeding user goes to created_by/created_at, and every write also bumps the
// ks row's updated_by/updated_at (ks-store touchKsOnFeed).
export interface EntryRow {
  id: string | number;
  source: string;
  title: string;
  chunk_index: number;
  content: string;
  content_hash: string;
  metadata: Record<string, unknown>;
  created_by: string | null;
  created_at: Date;
}

// ---- schema init ---------------------------------------

/**
 * Shared transaction pattern : every mutating request wraps its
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
 * Read-only counterpart for GET handlers : anything multi-statement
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

export interface CreateEntryTableOptions {
  /** false = skip the 3 indexes (bulk loads build them on the filled table). */
  indexes?: boolean;
}

export async function createEntryTable(
  client: PoolClient,
  ks: Pick<KnowledgeSource, "embedding_dim">,
  alias: string,
  opts: CreateEntryTableOptions = {},
): Promise<void> {
  const q = entryTable(alias);
  // Write-once rows (replace/prune DELETE + INSERT; nothing ever UPDATEs a
  // chunk): created_by/created_at record the feeding user and time, feeding
  // also bumps the ks row (ks-store touchKsOnFeed) — no updated_* columns.
  // source/title are bounded to match the app-side caps (ingest.ts
  // MAX_SOURCE_LEN / MAX_TITLE_LEN): varchar(1024) keeps the (source) btree
  // well inside its tuple limit; pre-existing tables stay `text` (updated
  // manually per the ops note) and are compatible — the caps are enforced
  // before insert either way.
  await client.query(`
    CREATE TABLE IF NOT EXISTS ${q} (
      id bigserial PRIMARY KEY,
      source varchar(1024) NOT NULL,
      title varchar(255) NOT NULL DEFAULT '',
      chunk_index integer NOT NULL DEFAULT 0,
      content text NOT NULL,
      content_hash text NOT NULL,
      metadata jsonb NOT NULL DEFAULT '{}',
      tsv tsvector GENERATED ALWAYS AS (to_tsvector('english', content)) STORED,
      embedding vector(${ks.embedding_dim}) NOT NULL,
      created_by uuid REFERENCES ${usersTable()}(id),
      created_at timestamptz NOT NULL DEFAULT now()
    )
  `);
  // created_by was added to the entry table after the first databases existed
  // (no migrations): add it to pre-existing tables before the indexes and
  // before any INSERT names it. NULL for every pre-existing chunk.
  if (!(await columnExists(client, alias, "created_by"))) {
    await client.query(`ALTER TABLE ${q} ADD COLUMN created_by uuid REFERENCES ${usersTable()}(id)`);
  }
  if (opts.indexes !== false) {
    await createEntryTableIndexes(client, alias, { indexes: opts.indexes });
  }
}

async function columnExists(client: PoolClient, alias: string, column: string): Promise<boolean> {
  const res = await client.query(
    `SELECT 1 FROM information_schema.columns WHERE table_schema = $1 AND table_name = $2 AND column_name = $3`,
    [schemaName(), entryTableName(alias), column],
  );
  return (res.rowCount ?? 0) > 0;
}

/**
 * The 3 entry-table indexes (GIN tsv, HNSW embedding, btree source), split out
 * of createEntryTable, bulk-load the copied chunks first and build the indexes afterwards.
 * Index names carry the bare table name; unqualified index identifiers are
 * created in the table's own schema (hyphen-safe: quoted identifiers).
 *
 * Self-healing shape: an index is (re)built only when it is missing or when its
 * definition differs from its plan. An index that already matches is left
 * alone, so steady-state boots rebuild nothing; a one-off rebuild is costly on
 * a large ks, which is why initSchema retries with no statement timeout.
 */
export async function createEntryTableIndexes(client: PoolClient, alias: string, opts: { indexes?: boolean } = {}): Promise<void> {
  const bare = entryTableName(alias);
  const q = entryTable(alias);
  await ensureIndex(client, q, `${bare}_tsv_idx`, "CREATE INDEX {name} ON {table} USING gin (tsv)");
  // bulk loads: tsv only, the caller builds the rest on the filled table
  if (opts.indexes === false) return;
  // both are queried over the whole table (ANN search, source listing) and are
  // kept global: a partial hnsw index would make every search that reaches a
  // pre-column chunk a sequential scan
  await ensureIndex(client, q, `${bare}_emb_idx`, "CREATE INDEX {name} ON {table} USING hnsw (embedding vector_cosine_ops)");
  await ensureIndex(client, q, `${bare}_source_idx`, "CREATE INDEX {name} ON {table} USING btree (source)");
}

/**
 * Create the index unless its existing definition matches the current one; any other
 * definition is dropped first. The plans name the access method explicitly
 * (`USING btree …`) because PG does not print the default one, and PG
 * parenthesizes predicates — both sides are normalized to bare tokens.
 */
async function ensureIndex(client: PoolClient, table: string, name: string, plan: string): Promise<void> {
  const existing = await client.query(
    `SELECT pg_get_indexdef(to_regclass(format('%I.%I', $1::text, $2::text))) AS def`,
    [schemaName(), name],
  );
  const norm = (s: string): string =>
    s
      .replace(/^.*?\bUSING\b/i, "USING") // drop "CREATE INDEX name ON schema.rel"
      .replace(/['"()]/g, "")
      .replace(/\s+/g, " ")
      .trim();
  if (existing.rows[0]?.def) {
    const current = norm(String(existing.rows[0].def));
    const comparable = norm(plan.replace("{name}", "x").replace("{table}", "y"));
    if (current === comparable) return;
    await client.query(`DROP INDEX IF EXISTS ${qualifiedIndex(name)}`);
  }
  await client.query(plan.replace("{name}", quoteIdent(name)).replace("{table}", table));
}

function qualifiedIndex(indexName: string): string {
  return `${quoteIdent(schemaName())}.${quoteIdent(indexName)}`;
}

/**
 * The extension-step failure to rewrite: SQLSTATE 42501 from CREATE EXTENSION
 * itself (a missing extension under a role without the privilege). Anything
 * else — name conflicts, unavailable extension, cascading errors — is surfaced
 * untouched.
 */
function isExtensionPermissionError(err: unknown): boolean {
  const code = (err as { code?: string } | null)?.code;
  if (code !== "42501") return false;
  const msg = err instanceof Error ? err.message : String(err);
  return /extension/i.test(msg);
}

/** The database name out of the connection URL, for error messages (no credentials). */
function schemaDbName(): string {
  try {
    return new URL(config().databaseUrl).pathname.replace(/^\//, "") || "unknown";
  } catch {
    return "unknown";
  }
}

/**
 * Zero-config schema init:
 * CREATE SCHEMA IF NOT EXISTS, CREATE EXTENSION vector,
 * {SCHEMA}.ks / {SCHEMA}.users / {SCHEMA}.user_permissions,
 * seed the admin user + Admin permission row, repair missing entry tables.
 * Idempotent — safe to run at every boot and from POST /v1/system/init.
 * Runs in one transaction (DDL included — Postgres rolls it all back on error).
 */
export async function initSchema(): Promise<{ schema: string; seededAdmin: boolean; repaired: string[] }> {
  const schema = schemaName();
  const ksTbl = ksTable();
  const usersTbl = usersTable();
  const permsTbl = permissionsTable();
  const apiKeysTbl = apiKeysTable();
  const apiKeyPermsTbl = apiKeyPermissionsTable();

  // Pre-existing core tables (every boot after the first): add the created_by
  // column to entry tables that predate it, OUTSIDE the main transaction —
  // ADD COLUMN never rewrites a table, so it is cheap and need not be part of
  // a retried block. The gate is the CORE TABLE, not the schema: every
  // database ships a `public` schema and any pre-created empty schema looks
  // identical, so a schema-existence check ran this pass on fresh-schema
  // boots and its very first statement (`SELECT alias FROM {SCHEMA}.ks`)
  // crashed the boot with 42P01 before the table-creating transaction below
  // ever ran (v0.2.1: 92 failed boots in the field). A missing ks table means
  // fresh or repairable — the init tx creates it, and its repair loop heals
  // the rest.
  const ksTableExists = await withReadonly((client) =>
    client
      .query(`SELECT to_regclass($1) IS NOT NULL AS present`, [qualified("ks")])
      .then((r) => r.rows[0]?.present === true),
  );

  // the schema + extension first (a fresh database: the audit pass above was
  // skipped, and the init below creates every table from scratch)
  await withTransaction(async (client) => {
    await client.query(`CREATE SCHEMA IF NOT EXISTS ${quoteIdent(schema)}`);
    try {
      await client.query(`CREATE EXTENSION IF NOT EXISTS vector`);
    } catch (err) {
      // pgvector ships untrusted: only a superuser can create it. A
      // least-privilege role on a fresh database lands here — turn the raw
      // 42501 into the exact superuser command that fixes it. If the
      // extension is already installed, IF NOT EXISTS is a no-op and no
      // privilege is checked, so re-creating never bites provisioned setups.
      if (isExtensionPermissionError(err)) {
        throw new Error(
          `pgvector is not installed on this database and the server role may not create extensions (pgvector is untrusted — superuser required).\n` +
            `  Fix: connect as a superuser and run:  CREATE EXTENSION IF NOT EXISTS vector;\n` +
            `  (in database "${schemaDbName()}", or pre-install pgvector for the whole cluster)`,
          { cause: err },
        );
      }
      throw err;
    }
  });

  if (ksTableExists) await withTransaction((client) => ensureEntryAuditColumns(client, schema, usersTbl));

  try {
    return await withTransaction((client) => initSchemaInTx(client, { schema, ksTbl, usersTbl, permsTbl, apiKeysTbl, apiKeyPermsTbl }));
  } catch (err) {
    // the HNSW index build on a large entry table can exceed a configured
    // statement_timeout (or be cancelled by a shutdown) — a timeout aborts the
    // whole init transaction. Retry ONCE without the statement timeout: every
    // statement is idempotent, so the retry only redoes what rolled back.
    const code = (err as { code?: string } | null)?.code;
    if (code !== "57014") throw err;
    return withTransaction((client) =>
      initSchemaInTx(client, { schema, ksTbl, usersTbl, permsTbl, apiKeysTbl, apiKeyPermsTbl }, { noStatementTimeout: true }),
    );
  }
}

/**
 * Entry-table evolution for pre-existing databases (no migrations): add the
 * created_by column where the table predates it (NULL for every pre-existing
 * chunk). Column work only: the reindex and the updated_* drop happen inside
 * the main init transaction (initEntriesTx), where a long index build can be
 * retried with no statement timeout. Iterates the ks rows only (matching the
 * repair loop): an orphan ks_* table left behind by a dropped test schema is
 * ignored. Runs outside the main transaction against existing core tables
 * (the caller checks that the ks table exists first).
 */
async function ensureEntryAuditColumns(client: PoolClient, schema: string, usersTbl: string): Promise<void> {
  const kss = await client.query(`SELECT alias FROM ${ksTable()} ORDER BY alias`);
  for (const { alias } of kss.rows as { alias: string }[]) {
    const bare = entryTableName(alias);
    const present = await client.query(
      `SELECT 1 FROM pg_tables WHERE schemaname = $1 AND tablename = $2`,
      [schema, bare],
    );
    if ((present.rowCount ?? 0) === 0) continue; // the repair loop recreates it
    const hasCol = await client.query(
      `SELECT 1 FROM information_schema.columns WHERE table_schema = $1 AND table_name = $2 AND column_name = 'created_by'`,
      [schema, bare],
    );
    if ((hasCol.rowCount ?? 0) === 0) {
      await client.query(`ALTER TABLE ${quoteIdent(schema)}.${quoteIdent(bare)} ADD COLUMN created_by uuid REFERENCES ${usersTbl}(id)`);
    }
  }
}

interface InitTables {
  schema: string;
  ksTbl: string;
  usersTbl: string;
  permsTbl: string;
  apiKeysTbl: string;
  apiKeyPermsTbl: string;
}

async function initSchemaInTx(
  client: PoolClient,
  t: InitTables,
  opts: { noStatementTimeout?: boolean } = {},
): Promise<{ schema: string; seededAdmin: boolean; repaired: string[] }> {
  const { schema, ksTbl, usersTbl, permsTbl, apiKeysTbl, apiKeyPermsTbl } = t;
  // inside the transaction only: SET LOCAL reverts with the commit/rollback
  if (opts.noStatementTimeout) await client.query(`SET LOCAL statement_timeout = 0`);

  // for a fresh database (phase 1 was skipped): no ks row exists yet, so the
  // entry-table evolution below is a no-op and the repair creates the tables
  return initEntriesTx(client, t);
}

async function initEntriesTx(client: PoolClient, t: InitTables): Promise<{ schema: string; seededAdmin: boolean; repaired: string[] }> {
  const { schema, ksTbl, usersTbl, permsTbl, apiKeysTbl, apiKeyPermsTbl } = t;
  // users first: ks.created_by/updated_by reference it
  await client.query(`
    CREATE TABLE IF NOT EXISTS ${usersTbl} (
      id uuid PRIMARY KEY,
      username text NOT NULL UNIQUE,
      password_hash text,
      full_name text NOT NULL DEFAULT '',
      is_active boolean NOT NULL DEFAULT true,
      created_by uuid REFERENCES ${usersTbl}(id),
      updated_by uuid REFERENCES ${usersTbl}(id),
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now()
    )
  `);

  // v2 "Multiple API keys + permissions": keys moved out of users into
  // their own table (no migrations required — no production yet; the DROP
  // COLUMN keeps an existing dev database working without a wipe).
  await client.query(`ALTER TABLE ${usersTbl} DROP COLUMN IF EXISTS api_key_hash`);

  await client.query(`
    CREATE TABLE IF NOT EXISTS ${apiKeysTbl} (
      id uuid PRIMARY KEY,
      user_id uuid NOT NULL REFERENCES ${usersTbl}(id) ON DELETE CASCADE,
      name text NOT NULL DEFAULT '',
      key_hash text NOT NULL UNIQUE,     -- sha-256 of the gresy_... plaintext; never the plaintext itself
      expiry_date timestamptz,           -- NULL = never expires
      last_used_at timestamptz,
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
      -- AI guidance for the MCP initialize 'instructions' field: when
      -- non-empty it REPLACES the computed default template. '' = default.
      instructions text NOT NULL DEFAULT '',
      -- : public ks are served on /mcp + /mcp/ks/{alias} anonymously
      -- (always false at create — flipped via POST /v1/ks/{alias}/update)
      is_public boolean NOT NULL DEFAULT false,
      -- v3: the embedding model registry lives in config (embeddingModels,
      -- keyed by logical model name); rows stamp which model + dimension
      -- they were created with (the entry table is physically vector(dim)).
      embedding_model text NOT NULL,
      embedding_dim integer NOT NULL,
      created_by uuid REFERENCES ${usersTbl}(id),
      updated_by uuid REFERENCES ${usersTbl}(id),
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now()
    )
  `);

  // v3 embedding registry: per-ks provider/url/api_key columns moved into
  // the config embeddingModels map — drop them from existing databases
  // (re-runnable, same pattern as the v2 api_key_hash drop above; no
  // migration scripts — databases are updated manually per the ops note).
  await client.query(`ALTER TABLE ${ksTbl} DROP COLUMN IF EXISTS embedding_provider`);
  await client.query(`ALTER TABLE ${ksTbl} DROP COLUMN IF EXISTS embedding_url`);
  await client.query(`ALTER TABLE ${ksTbl} DROP COLUMN IF EXISTS embedding_api_key`);

  // ks.instructions was added after the first databases existed (no
  // migrations): add it to pre-existing rows before anything names it in an
  // INSERT. Existing ks keep the computed default ('' = no custom text).
  await client.query(`ALTER TABLE ${ksTbl} ADD COLUMN IF NOT EXISTS instructions text NOT NULL DEFAULT ''`);

  // apiKey_permissions AFTER ks: the ks_id FK targets {SCHEMA}.ks inline, and
  // Postgres resolves FK targets at CREATE TABLE time (not at COMMIT) — a
  // CREATE TABLE with a FK to a not-yet-created table FAILS, even inside the
  // same transaction, so the DDL order must match the FK dependencies.
  await client.query(`
    CREATE TABLE IF NOT EXISTS ${apiKeyPermsTbl} (
      id bigserial PRIMARY KEY,
      key_id uuid NOT NULL REFERENCES ${apiKeysTbl}(id) ON DELETE CASCADE,
      role text NOT NULL CHECK (role IN ('Admin', 'Editor', 'Author', 'Reader')),
      ks_id uuid REFERENCES ${ksTbl}(id) ON DELETE CASCADE,
      UNIQUE (key_id, role, ks_id)
    )
  `);

  await client.query(`
    CREATE TABLE IF NOT EXISTS ${permsTbl} (
      id bigserial PRIMARY KEY,
      user_id uuid NOT NULL REFERENCES ${usersTbl}(id) ON DELETE CASCADE,
      role text NOT NULL CHECK (role IN ('Admin', 'Editor', 'Author', 'Reader')),
      ks_id uuid REFERENCES ${ksTbl}(id) ON DELETE CASCADE,
      UNIQUE (user_id, role, ks_id)
    )
  `);

  // role-list repair (no migrations): tables created before the Author role
  // still carry a CHECK naming only the older roles, and ADD COLUMN checks
  // like instructions above may be absent as well. Re-align each role CHECK
  // when its definition does not name every ROLE_VALUES entry — idempotent,
  // a no-op on fresh and already-repaired schemas.
  for (const tbl of [permsTbl, apiKeyPermsTbl]) {
    await alignRoleCheck(client, tbl);
  }

  // seed admin (uuidv7 generated here, password_hash NULL until first change).
  // Audit columns stay NULL here by design: the seeded row cannot reference
  // itself before it exists — this is the documented bootstrap exception;
  // every HTTP write sets created_by/updated_by from req.user.id .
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
  // seed a duplicate on every boot .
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
    const bare = entryTableName(row.alias);
    // pg_tables lookup in the configured schema (exact name match) —
    // to_regclass would misparse hyphenated aliases (a '-' is illegal in
    // an unquoted identifier)
    const present = await client.query(
      `SELECT 1 FROM pg_tables WHERE schemaname = $1 AND tablename = $2`,
      [schema, bare],
    );
    if ((present.rowCount ?? 0) === 0) {
      // a new table gets its 3 indexes from createEntryTable itself
      await createEntryTable(client, { embedding_dim: row.embedding_dim }, row.alias);
      repaired.push(row.alias);
      continue;
    }
    // keeping the ks row: entries are never updated in place, so the early
    // updated_* audit columns are dead — self-healing drop (no migrations).
    // Dropping an index's column also drops a partial index that names it;
    // ensureIndex (compare definitions) recreates it before the commit.
    await client.query(
      `ALTER TABLE ${entryTable(row.alias)} DROP COLUMN IF EXISTS updated_by, DROP COLUMN IF EXISTS updated_at`,
    );
    await createEntryTableIndexes(client, row.alias);
  }

  return { schema, seededAdmin, repaired };
}

export async function ensureEntryTable(client: PoolClient, ks: KnowledgeSource): Promise<void> {
  await createEntryTable(client, ks, ks.alias);
}

// ---- permissions helpers (used by step 2; kept here for the FK shape) -----

/**
 * Role CHECK raised by alignRoleCheck — owned by the repair and kept aligned
 * with ROLE_VALUES on every boot. Fresh tables also carry Postgres's inline
 * `<table>_role_check` from CREATE TABLE (same list); it is harmless and left
 * alone, so the repair only ever touches its own constraint (idempotent).
 */
const ROLE_CHECK_NAME = "gresy_role_check";

/**
 * Re-align the `role` CHECK constraint of one permissions table with
 * ROLE_VALUES (the DB-side counterpart of the app's Role type). Runs inside
 * the schema-init transaction: the schema never commits with the owned CHECK
 * missing a role. Every other role CHECK lacking a role (the inline
 * `<table>_role_check` of a database created before the role existed) is
 * dropped too — otherwise it would keep refusing the new role. Databases
 * created before a role was added are covered — no migration scripts.
 */
async function alignRoleCheck(client: PoolClient, table: string): Promise<void> {
  const list = ROLE_VALUES.map((r) => `'${r}'`).join(", ");
  const defs = await client.query(
    `SELECT conname, pg_get_constraintdef(oid) AS def
     FROM pg_constraint
     WHERE conrelid = $1::regclass AND contype = 'c' AND pg_get_constraintdef(oid) LIKE '%role%'`,
    [table],
  );
  const hasAllRoles = (def: string): boolean => ROLE_VALUES.every((role) => def.includes(`'${role}'`));
  const owned = defs.rows.find((r) => r.conname === ROLE_CHECK_NAME);
  const stale = defs.rows.filter((r) => !hasAllRoles(String(r.def)));
  if (owned && hasAllRoles(String(owned.def)) && stale.length === 0) return;
  for (const row of stale) {
    await client.query(`ALTER TABLE ${table} DROP CONSTRAINT ${quoteIdent(String(row.conname))}`);
  }
  await client.query(`ALTER TABLE ${table} DROP CONSTRAINT IF EXISTS ${quoteIdent(ROLE_CHECK_NAME)}`);
  await client.query(`ALTER TABLE ${table} ADD CONSTRAINT ${ROLE_CHECK_NAME} CHECK (role IN (${list}))`);
}

export function isRole(v: string): v is Role {
  return (ROLE_VALUES as readonly string[]).includes(v);
}

export { ROLE_VALUES };

