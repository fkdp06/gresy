import { config } from "../config.js";
import { entryTableName, ksTableName, quoteIdent, type KnowledgeSource } from "../db.js";
import { uuidv7 } from "../util/uuid7.js";
import type { Queryable } from "../auth/store.js";

// Knowledge source queries (PLAN.md §5/§7 "Knowledge sources", §14 step 3).
// Same client-passing pattern as src/auth/store.ts: POST routes call these
// inside withTransaction(), GET routes inside withReadonly(); callers own the
// transaction, nothing here commits.
//
// Audit columns (§5): every write sets created_by/updated_by from the acting
// user. Provider/model/dim immutability (§5) is enforced by shape: the update
// helper below cannot express those fields at all, and the update route
// rejects them explicitly before reaching it.

/** Row -> KnowledgeSource mapping (pg returns dates as Date, numbers as number). */
function rowToKs(r: Record<string, unknown>): KnowledgeSource {
  return {
    id: String(r.id),
    alias: String(r.alias),
    description: String(r.description ?? ""),
    embedding_provider: String(r.embedding_provider),
    embedding_model: String(r.embedding_model),
    embedding_dim: Number(r.embedding_dim),
    embedding_url: String(r.embedding_url),
    embedding_api_key: r.embedding_api_key === null || r.embedding_api_key === undefined ? null : String(r.embedding_api_key),
    created_by: r.created_by === null || r.created_by === undefined ? null : String(r.created_by),
    updated_by: r.updated_by === null || r.updated_by === undefined ? null : String(r.updated_by),
    created_at: new Date(String(r.created_at)),
    updated_at: new Date(String(r.updated_at)),
  };
}

const KS_COLS = `id, alias, description, embedding_provider, embedding_model, embedding_dim,
  embedding_url, embedding_api_key, created_by, updated_by, created_at, updated_at`;

function ksTable(): string {
  return ksTableName(config().tablePrefix);
}

export async function findKsByAlias(client: Queryable, alias: string): Promise<KnowledgeSource | null> {
  const res = await client.query(`SELECT ${KS_COLS} FROM ${ksTable()} WHERE alias = $1`, [alias]);
  const first = res.rows[0];
  return first ? rowToKs(first) : null;
}

export async function listKsRows(client: Queryable): Promise<KnowledgeSource[]> {
  const res = await client.query(`SELECT ${KS_COLS} FROM ${ksTable()} ORDER BY alias`);
  return res.rows.map(rowToKs);
}

/**
 * Entry-table presence via pg_tables (exact name match — to_regclass would
 * misparse hyphenated aliases, '-' is illegal in an unquoted identifier).
 */
async function entryTableExists(client: Queryable, alias: string): Promise<boolean> {
  const res = await client.query(
    `SELECT 1 FROM pg_tables WHERE schemaname = current_schema() AND tablename = $1`,
    [entryTableName(config().tablePrefix, alias)],
  );
  return (res.rowCount ?? 0) > 0;
}

/**
 * Entry count for one ks — count(*) on its entry table. A missing table
 * (repairable by POST /v1/system/init) counts as 0 instead of failing reads.
 */
export async function countEntries(client: Queryable, alias: string): Promise<number> {
  if (!(await entryTableExists(client, alias))) return 0;
  const res = await client.query(`SELECT count(*)::int AS n FROM ${quoteIdent(entryTableName(config().tablePrefix, alias))}`);
  return Number(res.rows[0]?.n ?? 0);
}

export interface KsWithCount {
  row: KnowledgeSource;
  entryCount: number;
}

/** All ks rows with their entry counts (§7 list: "entry counts" via count(*)). */
export async function listKsWithEntryCounts(client: Queryable): Promise<KsWithCount[]> {
  const rows = await listKsRows(client);
  const out: KsWithCount[] = [];
  for (const row of rows) {
    out.push({ row, entryCount: await countEntries(client, row.alias) });
  }
  return out;
}

export async function createKs(
  client: Queryable,
  opts: {
    alias: string;
    description: string;
    provider: string;
    model: string;
    dim: number;
    url: string;
    apiKey: string | null;
    actorId: string;
  },
): Promise<KnowledgeSource> {
  // uuidv7 generated here (host, not DB — §5); both audit columns = actor
  const res = await client.query(
    `INSERT INTO ${ksTable()}
       (id, alias, description, embedding_provider, embedding_model, embedding_dim,
        embedding_url, embedding_api_key, created_by, updated_by, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $9, now(), now())
     RETURNING ${KS_COLS}`,
    [uuidv7(), opts.alias, opts.description, opts.provider, opts.model, opts.dim, opts.url, opts.apiKey, opts.actorId],
  );
  return rowToKs(res.rows[0]!);
}

export interface KsSettingsPatch {
  /** undefined = leave unchanged. */
  description?: string;
  /** undefined = leave unchanged. */
  url?: string;
  /** undefined = leave unchanged; null = clear the override (NULL = use config key, §5). */
  apiKey?: string | null;
}

/**
 * Edit the mutable embedding settings (§5/§7: description, url, apiKey).
 * Provider/model/dim are immutable after create — this patch shape cannot
 * express them, which is the store-level enforcement; the route additionally
 * rejects them with an explicit message.
 */
export async function updateKsSettings(
  client: Queryable,
  alias: string,
  patch: KsSettingsPatch,
  actorId: string,
): Promise<KnowledgeSource | null> {
  const sets: string[] = [];
  const vals: unknown[] = [];
  if (patch.description !== undefined) {
    vals.push(patch.description);
    sets.push(`description = $${vals.length}`);
  }
  if (patch.url !== undefined) {
    vals.push(patch.url);
    sets.push(`embedding_url = $${vals.length}`);
  }
  if (patch.apiKey !== undefined) {
    vals.push(patch.apiKey);
    sets.push(`embedding_api_key = $${vals.length}`);
  }
  vals.push(actorId);
  sets.push(`updated_by = $${vals.length}`, `updated_at = now()`);
  const res = await client.query(
    `UPDATE ${ksTable()} SET ${sets.join(", ")} WHERE alias = $${vals.length + 1} RETURNING ${KS_COLS}`,
    [...vals, alias],
  );
  const row = res.rows[0];
  return row ? rowToKs(row) : null;
}

/**
 * Rename atomically inside the caller's transaction (§5/§7): the row's alias
 * and the entry table move together — any failure rolls BOTH back. The entry
 * table name is re-validated for the new alias before use.
 */
export async function renameKs(
  client: Queryable,
  oldAlias: string,
  newAlias: string,
  actorId: string,
): Promise<KnowledgeSource | null> {
  const prefix = config().tablePrefix;
  const oldEntry = entryTableName(prefix, oldAlias);
  const newEntry = entryTableName(prefix, newAlias); // re-validates the alias shape (assertEntryTableName)
  const res = await client.query(
    `UPDATE ${ksTable()} SET alias = $2, updated_by = $3, updated_at = now() WHERE alias = $1 RETURNING ${KS_COLS}`,
    [oldAlias, newAlias, actorId],
  );
  const row = res.rows[0];
  if (!row) return null;
  // IF EXISTS: a ks whose entry table is missing (boot-repairable) can still
  // be renamed — the row update above stays part of the same transaction.
  // Quoted identifiers: aliases may contain '-' (§5).
  await client.query(`ALTER TABLE IF EXISTS ${quoteIdent(oldEntry)} RENAME TO ${quoteIdent(newEntry)}`);
  return { ...rowToKs(row), alias: newAlias };
}

/**
 * Delete atomically inside the caller's transaction (§7): drop the entry
 * table, then the row — {PREFIX}_user_permissions.ks_id rows cascade away
 * with it (FK ON DELETE CASCADE, §5).
 */
export async function deleteKs(client: Queryable, alias: string): Promise<boolean> {
  const entry = entryTableName(config().tablePrefix, alias);
  await client.query(`DROP TABLE IF EXISTS ${quoteIdent(entry)}`);
  const res = await client.query(`DELETE FROM ${ksTable()} WHERE alias = $1`, [alias]);
  return (res.rowCount ?? 0) > 0;
}

// ---- stats (§7: GET /v1/ks/{alias}/stats) -------------------------------------

export interface KsStats {
  chunks: number;
  sources: number;
  totalChars: number;
  avgChars: number | null;
  minChars: number | null;
  maxChars: number | null;
  /** first/last fed = min/max chunk created_at (per-chunk fed timestamps, §9). */
  firstFedAt: string | null;
  lastFedAt: string | null;
}

const EMPTY_STATS: KsStats = {
  chunks: 0,
  sources: 0,
  totalChars: 0,
  avgChars: null,
  minChars: null,
  maxChars: null,
  firstFedAt: null,
  lastFedAt: null,
};

/** Aggregate one entry table; a missing table (repairable) reports zeros. */
export async function getKsStats(client: Queryable, alias: string): Promise<KsStats> {
  if (!(await entryTableExists(client, alias))) return { ...EMPTY_STATS };
  const res = await client.query(`
    SELECT count(*)::int AS chunks,
           count(DISTINCT source)::int AS sources,
           COALESCE(sum(length(content)), 0)::bigint AS total_chars,
           avg(length(content))::float8 AS avg_chars,
           min(length(content))::int AS min_chars,
           max(length(content))::int AS max_chars,
           min(created_at) AS first_fed_at,
           max(created_at) AS last_fed_at
    FROM ${quoteIdent(entryTableName(config().tablePrefix, alias))}
  `);
  const r = res.rows[0] ?? {};
  const fed = (v: unknown): string | null => (v === null || v === undefined ? null : new Date(String(v)).toISOString());
  return {
    chunks: Number(r.chunks ?? 0),
    sources: Number(r.sources ?? 0),
    totalChars: Number(r.total_chars ?? 0),
    avgChars: r.avg_chars === null || r.avg_chars === undefined ? null : Number(r.avg_chars),
    minChars: r.min_chars === null || r.min_chars === undefined ? null : Number(r.min_chars),
    maxChars: r.max_chars === null || r.max_chars === undefined ? null : Number(r.max_chars),
    firstFedAt: fed(r.first_fed_at),
    lastFedAt: fed(r.last_fed_at),
  };
}
