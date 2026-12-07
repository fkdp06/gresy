import { toSql } from "pgvector";
import { contentHash, entryTable, entryTableName, quoteIdent, withReadonly, withTransaction, type KnowledgeSource } from "../db.js";
import { touchKsOnFeed } from "./ks-store.js";
import { sourceOwnershipError, type ChunkInsert, type IngestChunkStore } from "./ingest.js";
import type { PoolClient } from "pg";

// Entry-table writes for the ingestion pipeline (, 
// src/db.ts insertChunks/deleteBySource/sourceChunkHashes adapted): every
// operation here opens its OWN short transaction — writes never span a
// crawl or an embedding call), table names go through entryTable (schema-
// qualified, quoted — aliases contain '-'), ids are DB bigserial, per-chunk
// created_at uses the DB default now(), and created_by records the feeding
// user . Rows are write-once (replace = DELETE + INSERT): there are no
// updated_* entry columns — a write that actually changes rows instead bumps
// the ks row's updated_by/updated_at (touchKsOnFeed) in the SAME transaction.
//
// Idempotency : there is NO unique constraint — insertNew re-checks
// (source, chunk_index, content_hash) inside the write transaction (the
// app-side existence check) and inserts only survivors.

function entryTableFor(ks: KnowledgeSource): string {
  return entryTable(ks.alias);
}

function hashesInTx(client: PoolClient, ks: KnowledgeSource, source: string): Promise<Map<number, string>> {
  return (async () => {
    const res = await client.query(
      `SELECT chunk_index, content_hash FROM ${entryTableFor(ks)} WHERE source = $1`,
      [source],
    );
    const map = new Map<number, string>();
    for (const row of res.rows) {
      map.set(Number(row.chunk_index), String(row.content_hash));
    }
    return map;
  })();
}

/**
 * The (source) btree index is created with the entry table (ks_{alias}_source_idx,
 * src/db.ts createEntryTable) — re-assert it here so feeds stay fast even on
 * a table whose index was dropped manually (cheap no-op when present).
 */
async function ensureSourceIndex(client: PoolClient, ks: KnowledgeSource): Promise<void> {
  const bare = entryTableName(ks.alias);
  await client.query(
    `CREATE INDEX IF NOT EXISTS ${quoteIdent(`${bare}_source_idx`)} ON ${entryTableFor(ks)} (source)`,
  );
}

async function insertRows(client: PoolClient, ks: KnowledgeSource, rows: ChunkInsert[], actorId: string): Promise<number> {
  if (rows.length === 0) return 0;
  await ensureSourceIndex(client, ks);
  const BATCH = 25; // parity
  let inserted = 0;
  for (let i = 0; i < rows.length; i += BATCH) {
    const batch = rows.slice(i, i + BATCH);
    const values: string[] = [];
    const params: unknown[] = [];
    batch.forEach((r, j) => {
      const b = j * 8;
      values.push(`($${b + 1}, $${b + 2}, $${b + 3}, $${b + 4}, $${b + 5}, $${b + 6}::jsonb, $${b + 7}::vector, $${b + 8})`);
      params.push(r.source, r.title, r.chunk_index, r.content, contentHash(r.content), JSON.stringify(r.metadata), toSql(r.embedding), actorId);
    });
    const res = await client.query(
      `INSERT INTO ${entryTableFor(ks)} (source, title, chunk_index, content, content_hash, metadata, embedding, created_by)
       VALUES ${values.join(", ")}`,
      params,
    );
    inserted += res.rowCount ?? 0;
  }
  return inserted;
}

/**
 * Owner sets per source inside the caller's transaction: source -> distinct
 * created_by values (missing source = no rows). Any value other than exactly
 * one matching actorId marks the source as foreign for that author.
 */
async function ownersInTx(client: PoolClient, ks: KnowledgeSource, sources: string[]): Promise<Map<string, Set<string | null>>> {
  const out = new Map<string, Set<string | null>>();
  if (sources.length === 0) return out;
  const res = await client.query(
    `SELECT source, created_by FROM ${entryTableFor(ks)} WHERE source = ANY($1::text[]) GROUP BY source, created_by`,
    [sources],
  );
  for (const row of res.rows) {
    const source = String(row.source);
    const owners = out.get(source) ?? new Set<string | null>();
    owners.add(row.created_by === null || row.created_by === undefined ? null : String(row.created_by));
    out.set(source, owners);
  }
  return out;
}

/** Author ownership gate : any row of the source not created by actorId → 403 (inside the txn). */
async function assertOwnedInTx(client: PoolClient, ks: KnowledgeSource, source: string, actorId: string): Promise<void> {
  const owners = (await ownersInTx(client, ks, [source])).get(source) ?? new Set<string | null>();
  if (owners.size === 0) return;
  const mine = owners.size === 1 && owners.has(actorId);
  if (!mine) throw sourceOwnershipError(source);
}

/**
 * The pg IngestChunkStore used by every feed. chunkHashes is a single-statement
 * read (the pool session is read-only by default); insertNew/replaceSource
 * each wrap their check + delete + insert in one withTransaction so a failed
 * feed leaves no partial writes.
 */
export const dbChunkStore: IngestChunkStore = {
  async chunkHashes(ks, source) {
    return withReadonly((client) => hashesInTx(client, ks, source));
  },

  /**
   * Write-once guard : which of the given source names already have rows
   * in the ks. One DISTINCT query over the (source) btree, read-only session
   * like every GET-path read. feedDocs' pre-flight calls it once per batch
   * feed (zip/crawl); the feed routes call it directly for the in-request 400
   * on single-document feeds (feed/text, single-file upload).
   */
  async sourcesExist(ks, sources) {
    if (sources.length === 0) return new Set<string>();
    return withReadonly(async (client) => {
      const res = await client.query(
        `SELECT DISTINCT source FROM ${entryTableFor(ks)} WHERE source = ANY($1::text[])`,
        [sources],
      );
      return new Set(res.rows.map((r) => String(r.source)));
    });
  },

  /**
   * Ownership pre-flight for the Author role : the created_by owner sets
   * of the requested sources, one grouped read over the (source) btree.
   */
  async sourceOwners(ks, sources) {
    return withReadonly((client) => ownersInTx(client, ks, sources));
  },

  async insertNew(ks, rows, actorId) {
    if (rows.length === 0) return { inserted: 0, unchanged: 0 };
    const source = rows[0]!.source;
    return withTransaction(async (client) => {
      const existing = await hashesInTx(client, ks, source);
      const survivors = rows.filter((r) => existing.get(r.chunk_index) !== contentHash(r.content));
      const unchanged = rows.length - survivors.length;
      // idempotent re-feed (inserted 0) changes nothing — no ks bump either.
      // touch comes BEFORE the entry writes: every writer takes the ks row
      // lock first, the same order renameKs/updateKsSettings take it.
      if (survivors.length > 0) await touchKsOnFeed(client, ks.id, actorId);
      const inserted = await insertRows(client, ks, survivors, actorId);
      return { inserted, unchanged };
    });
  },

  async replaceSource(ks, source, rows, actorId, opts) {
    return withTransaction(async (client) => {
      // Author ownership : checked INSIDE the write txn, so a feed that
      // passed the pre-flight before another user claimed the source cannot
      // clobber it — the delete + insert roll back together.
      if (opts?.requireOwnedBy !== undefined) await assertOwnedInTx(client, ks, source, opts.requireOwnedBy);
      await touchKsOnFeed(client, ks.id, actorId);
      const deleted = await (async () => {
        const res = await client.query(`DELETE FROM ${entryTableFor(ks)} WHERE source = $1`, [source]);
        return res.rowCount ?? 0;
      })();
      const inserted = await insertRows(client, ks, rows, actorId);
      return { inserted, deleted };
    });
  },
};

/** Read-only chunk hashes for one source via the caller's client (steps 5+ reuse this). */
export async function sourceChunkHashesWith(client: PoolClient, ks: KnowledgeSource, source: string): Promise<Map<number, string>> {
  return hashesInTx(client, ks, source);
}

// ---- prune (POST /v1/ks/{alias}/prune; db.ts
// deleteBySource/deleteByIds/entryVolume adapted to client-parameter style so
// the route can run volume + deletes inside ONE withTransaction — a failed
// prune leaves no partial deletes). Table names go through the same
// entryTable (schema-qualified + validated) helpers as every other
// entry-table write.

/** Remove every chunk of one source inside the caller's transaction. */
export async function pruneDeleteBySource(client: PoolClient, ks: KnowledgeSource, source: string): Promise<number> {
  const res = await client.query(`DELETE FROM ${entryTableFor(ks)} WHERE source = $1`, [source]);
  return res.rowCount ?? 0;
}

/**
 * Author ownership check for a prune-by-source (, MCP remove_document and
 * REST prune): the caller's transaction is rolled back by the route when the
 * source is missing (404) or carries rows created by someone else (403) — no
 * partial deletes either way.
 */
export async function assertSourceOwned(
  client: PoolClient,
  ks: KnowledgeSource,
  source: string,
  actorId: string,
): Promise<void> {
  await assertOwnedInTx(client, ks, source, actorId);
}

/** Remove specific chunks by id inside the caller's transaction. */
export async function pruneDeleteByIds(client: PoolClient, ks: KnowledgeSource, ids: number[]): Promise<number> {
  if (ids.length === 0) return 0;
  const res = await client.query(`DELETE FROM ${entryTableFor(ks)} WHERE id = ANY($1::bigint[])`, [ids]);
  return res.rowCount ?? 0;
}

export interface PruneVolume {
  chunks: number;
  chars: number;
}

/** Chunk count + content chars of what WOULD be removed (ids XOR source), inside the caller's transaction. */
export async function pruneEntryVolume(
  client: PoolClient,
  ks: KnowledgeSource,
  filter: { ids?: number[]; source?: string },
): Promise<PruneVolume> {
  const params: unknown[] = [];
  let where = "";
  if (filter.ids) {
    if (filter.ids.length === 0) return { chunks: 0, chars: 0 };
    params.push(filter.ids);
    where = `WHERE id = ANY($1::bigint[])`;
  } else if (filter.source !== undefined) {
    params.push(filter.source);
    where = `WHERE source = $1`;
  } else {
    return { chunks: 0, chars: 0 };
  }
  const res = await client.query(
    `SELECT count(*)::int AS chunks, COALESCE(sum(length(content)), 0)::bigint AS chars FROM ${entryTableFor(ks)} ${where}`,
    params,
  );
  return {
    chunks: Number(res.rows[0]?.chunks ?? 0),
    chars: Number(res.rows[0]?.chars ?? 0),
  };
}
