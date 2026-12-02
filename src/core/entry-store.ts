import { toSql } from "pgvector";
import { config } from "../config.js";
import { contentHash, entryTableName, quoteIdent, withReadonly, withTransaction, type KnowledgeSource } from "../db.js";
import type { ChunkInsert, IngestChunkStore } from "./ingest.js";
import type { PoolClient } from "pg";

// Entry-table writes for the ingestion pipeline (PLAN.md §5/§9, gresmcp
// src/db.ts insertChunks/deleteBySource/sourceChunkHashes adapted): every
// operation here opens its OWN short transaction (§5 — writes never span a
// crawl or an embedding call), table names go through entryTableName +
// quoteIdent (aliases contain '-'), ids are DB bigserial, per-chunk
// created_at/updated_at use the DB default now(), and audit columns
// created_by/updated_by record the feeding user (§5).
//
// Idempotency (§7): there is NO unique constraint — insertNew re-checks
// (source, chunk_index, content_hash) inside the write transaction (the
// app-side existence check) and inserts only survivors.

function entryTableFor(ks: KnowledgeSource): string {
  return quoteIdent(entryTableName(config().tablePrefix, ks.alias));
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
 * The (source) btree index is created with the entry table ({PREFIX}_ks_{alias}_source_idx,
 * src/db.ts createEntryTable) — re-assert it here so feeds stay fast even on
 * a table whose index was dropped manually (cheap no-op when present).
 */
async function ensureSourceIndex(client: PoolClient, ks: KnowledgeSource): Promise<void> {
  const tbl = entryTableName(config().tablePrefix, ks.alias);
  await client.query(
    `CREATE INDEX IF NOT EXISTS ${quoteIdent(`${tbl}_source_idx`)} ON ${entryTableFor(ks)} (source)`,
  );
}

async function insertRows(client: PoolClient, ks: KnowledgeSource, rows: ChunkInsert[], actorId: string): Promise<number> {
  if (rows.length === 0) return 0;
  await ensureSourceIndex(client, ks);
  const BATCH = 25; // gresmcp parity
  let inserted = 0;
  for (let i = 0; i < rows.length; i += BATCH) {
    const batch = rows.slice(i, i + BATCH);
    const values: string[] = [];
    const params: unknown[] = [];
    batch.forEach((r, j) => {
      const b = j * 8;
      values.push(`($${b + 1}, $${b + 2}, $${b + 3}, $${b + 4}, $${b + 5}, $${b + 6}::jsonb, $${b + 7}::vector, $${b + 8}, $${b + 8})`);
      params.push(r.source, r.title, r.chunk_index, r.content, contentHash(r.content), JSON.stringify(r.metadata), toSql(r.embedding), actorId);
    });
    const res = await client.query(
      `INSERT INTO ${entryTableFor(ks)} (source, title, chunk_index, content, content_hash, metadata, embedding, created_by, updated_by)
       VALUES ${values.join(", ")}`,
      params,
    );
    inserted += res.rowCount ?? 0;
  }
  return inserted;
}

/**
 * The pg IngestChunkStore used by every feed. chunkHashes is a single-statement
 * read (the pool session is read-only by default, §5); insertNew/replaceSource
 * each wrap their check + delete + insert in one withTransaction so a failed
 * feed leaves no partial writes.
 */
export const dbChunkStore: IngestChunkStore = {
  async chunkHashes(ks, source) {
    return withReadonly((client) => hashesInTx(client, ks, source));
  },

  async insertNew(ks, rows, actorId) {
    if (rows.length === 0) return { inserted: 0, unchanged: 0 };
    const source = rows[0]!.source;
    return withTransaction(async (client) => {
      const existing = await hashesInTx(client, ks, source);
      const survivors = rows.filter((r) => existing.get(r.chunk_index) !== contentHash(r.content));
      const unchanged = rows.length - survivors.length;
      const inserted = await insertRows(client, ks, survivors, actorId);
      return { inserted, unchanged };
    });
  },

  async replaceSource(ks, source, rows, actorId) {
    return withTransaction(async (client) => {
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

// ---- prune (PLAN.md §7 POST /v1/ks/{alias}/prune; gresmcp db.ts
// deleteBySource/deleteByIds/entryVolume adapted to client-parameter style so
// the route can run volume + deletes inside ONE withTransaction — a failed
// prune leaves no partial deletes, §5). Table names go through the same
// entryTableName + quoteIdent validation as every other entry-table write.

/** Remove every chunk of one source inside the caller's transaction. */
export async function pruneDeleteBySource(client: PoolClient, ks: KnowledgeSource, source: string): Promise<number> {
  const res = await client.query(`DELETE FROM ${entryTableFor(ks)} WHERE source = $1`, [source]);
  return res.rowCount ?? 0;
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
