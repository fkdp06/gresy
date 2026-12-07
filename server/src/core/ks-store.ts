import { entryTable, entryTableName, ksTable, quoteIdent, schemaName, usersTable, type KnowledgeSource } from "../db.js";
import type { ActorName } from "./ks-serialize.js";
import { uuidv7 } from "../util/uuid7.js";
import type { Queryable } from "../auth/store.js";

// Knowledge source queries ("Knowledge sources", step 3).
// Same client-passing pattern as src/auth/store.ts: POST routes call these
// inside withTransaction(), GET routes inside withReadonly(); callers own the
// transaction, nothing here commits.
//
// Audit columns : every write sets created_by/updated_by from the acting
// user. v3: provider/url/apiKey moved into the config embeddingModels
// registry; the ks row stamps the logical model + dim at create and they are
// immutable after — enforced by shape (the update helper cannot express
// them).

/** Row -> KnowledgeSource mapping (pg returns dates as Date, numbers as number). */
function rowToKs(r: Record<string, unknown>): KnowledgeSource {
  return {
    id: String(r.id),
    alias: String(r.alias),
    description: String(r.description ?? ""),
    instructions: String(r.instructions ?? ""),
    is_public: r.is_public === true,
    embedding_model: String(r.embedding_model),
    embedding_dim: Number(r.embedding_dim),
    created_by: r.created_by === null || r.created_by === undefined ? null : String(r.created_by),
    updated_by: r.updated_by === null || r.updated_by === undefined ? null : String(r.updated_by),
    created_at: r.created_at instanceof Date ? r.created_at : new Date(String(r.created_at)),
    updated_at: r.updated_at instanceof Date ? r.updated_at : new Date(String(r.updated_at)),
  };
}

const KS_COLS = `id, alias, description, instructions, is_public, embedding_model, embedding_dim,
  created_by, updated_by, created_at, updated_at`;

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
 * Bump the ks row's audit columns from the acting user — called INSIDE the
 * feed's write transaction (entry-store insertNew/replaceSource) so a
 * rolled-back feed leaves the ks row untouched too. updated_at therefore means
 * "last settings/rename OR content change"; lastFedAt in stats stays the
 * per-chunk fed time.
 */
export async function touchKsOnFeed(client: Queryable, ksId: string, actorId: string): Promise<void> {
  await client.query(`UPDATE ${ksTable()} SET updated_by = $2, updated_at = now() WHERE id = $1`, [ksId, actorId]);
}

/**
 * Entry-table presence via pg_tables (exact name match — to_regclass would
 * misparse hyphenated aliases, '-' is illegal in an unquoted identifier).
 */
async function entryTableExists(client: Queryable, alias: string): Promise<boolean> {
  const res = await client.query(
    `SELECT 1 FROM pg_tables WHERE schemaname = $1 AND tablename = $2`,
    [schemaName(), entryTableName(alias)],
  );
  return (res.rowCount ?? 0) > 0;
}

/**
 * Entry count for one ks — count(*) on its entry table. A missing table
 * (repairable by POST /v1/system/init) counts as 0 instead of failing reads.
 */
export async function countEntries(client: Queryable, alias: string): Promise<number> {
  if (!(await entryTableExists(client, alias))) return 0;
  const res = await client.query(`SELECT count(*)::int AS n FROM ${entryTable(alias)}`);
  return Number(res.rows[0]?.n ?? 0);
}

export interface KsWithCount {
  row: KnowledgeSource;
  entryCount: number;
}

/** All ks rows with their entry counts ("entry counts" via count(*)). */
export async function listKsWithEntryCounts(client: Queryable): Promise<KsWithCount[]> {
  const rows = await listKsRows(client);
  const out: KsWithCount[] = [];
  for (const row of rows) {
    out.push({ row, entryCount: await countEntries(client, row.alias) });
  }
  return out;
}

/**
 * Batch-resolve actor ids (ks created_by/updated_by) to display names in ONE
 * query — the GET list/get/stats handlers pass the map into serializeKs.
 * No is_active filter: a soft-deleted user's historical actor name still
 * resolves; a gone row (or a NULL id) is simply absent from the map.
 */
export async function resolveActors(
  client: Queryable,
  ids: Iterable<string | null | undefined>,
): Promise<Map<string, ActorName>> {
  const wanted = [...new Set(ids)].filter((id): id is string => !!id);
  if (wanted.length === 0) return new Map();
  const res = await client.query(`SELECT id, username, full_name FROM ${usersTable()} WHERE id = ANY($1::uuid[])`, [wanted]);
  return new Map(
    res.rows.map((r) => [String(r.id), { username: String(r.username), fullName: String(r.full_name ?? "") }]),
  );
}

export async function createKs(
  client: Queryable,
  opts: {
    alias: string;
    description: string;
    /** AI guidance appended after the computed default in the MCP initialize instructions — "" = default only. */
    instructions: string;
    /** LOGICAL model name — a key of the config embeddingModels registry. */
    model: string;
    dim: number;
    actorId: string;
  },
): Promise<KnowledgeSource> {
  // uuidv7 generated here (host, not DB — ); both audit columns = actor
  const res = await client.query(
    `INSERT INTO ${ksTable()}
       (id, alias, description, instructions, is_public, embedding_model, embedding_dim,
        created_by, updated_by, created_at, updated_at)
     VALUES ($1, $2, $3, $4, false, $5, $6, $7, $7, now(), now())
     RETURNING ${KS_COLS}`,
    [uuidv7(), opts.alias, opts.description, opts.instructions, opts.model, opts.dim, opts.actorId],
  );
  return rowToKs(res.rows[0]!);
}

export interface KsSettingsPatch {
  /** undefined = leave unchanged. */
  description?: string;
  /** undefined = leave unchanged; "" = back to the default instructions only. */
  instructions?: string;
  /** undefined = leave unchanged (: flips anonymous /mcp access for this ks). */
  isPublic?: boolean;
}

/**
 * Edit the mutable settings (: description, instructions, isPublic). v3:
 * url/apiKey moved into the config embeddingModels registry; the embedding
 * model/dim are stamped at create and immutable after (this patch shape
 * cannot express them — store-level enforcement).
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
  if (patch.instructions !== undefined) {
    vals.push(patch.instructions);
    sets.push(`instructions = $${vals.length}`);
  }
  if (patch.isPublic !== undefined) {
    vals.push(patch.isPublic);
    sets.push(`is_public = $${vals.length}`);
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
 * Rename atomically inside the caller's transaction : the row's alias
 * and the entry table move together — any failure rolls BOTH back. The entry
 * table name is re-validated for the new alias before use.
 */
export async function renameKs(
  client: Queryable,
  oldAlias: string,
  newAlias: string,
  actorId: string,
): Promise<KnowledgeSource | null> {
  const oldEntry = entryTable(oldAlias);
  const newEntry = quoteIdent(entryTableName(newAlias)); // re-validates the alias shape (assertEntryTableName)
  const res = await client.query(
    `UPDATE ${ksTable()} SET alias = $2, updated_by = $3, updated_at = now() WHERE alias = $1 RETURNING ${KS_COLS}`,
    [oldAlias, newAlias, actorId],
  );
  const row = res.rows[0];
  if (!row) return null;
  // IF EXISTS: a ks whose entry table is missing (boot-repairable) can still
  // be renamed — the row update above stays part of the same transaction.
  // Quoted identifiers: aliases may contain '-' . RENAME TO takes the
  // bare new name — the table stays in its schema.
  await client.query(`ALTER TABLE IF EXISTS ${oldEntry} RENAME TO ${newEntry}`);
  return { ...rowToKs(row), alias: newAlias };
}

/**
 * Delete atomically inside the caller's transaction : drop the entry
 * table, then the row — user_permissions.ks_id rows cascade away
 * with it (FK ON DELETE CASCADE).
 */
export async function deleteKs(client: Queryable, alias: string): Promise<boolean> {
  const entry = entryTable(alias);
  await client.query(`DROP TABLE IF EXISTS ${entry}`);
  const res = await client.query(`DELETE FROM ${ksTable()} WHERE alias = $1`, [alias]);
  return (res.rowCount ?? 0) > 0;
}

// ---- stats (: GET /v1/ks/{alias}/stats) -------------------------------------

export interface KsStats {
  chunks: number;
  sources: number;
  totalChars: number;
  avgChars: number | null;
  minChars: number | null;
  maxChars: number | null;
  /** first/last fed = min/max chunk created_at (per-chunk fed timestamps). */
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
    FROM ${entryTable(alias)}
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
