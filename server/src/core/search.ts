import { toSql } from "pgvector";
import { resolveEmbeddingEntry, providerModelName } from "../config.js";
import { entryTable, type EntryRow, type KnowledgeSource } from "../db.js";
import { embed, isNetworkLevelFailure } from "./embedding.js";
import type { Queryable } from "../auth/store.js";

// Search + reading core ported from the original search.ts (Search
// internals — copied unchanged") and adapted ONLY at the layer seams:
//  - every function takes the db handle (Queryable) as its first argument —
// the caller owns the transaction (of src/core/ks-store.ts);
//    REST /v1/ks/{alias}/search wraps the whole call in one READ ONLY
//    transaction, MCP tools pass the pool (whose sessions are read-only by
//    default);
//  - search() searches exactly ONE knowledge source (the endpoint's ks): no
//    multi-ks merge, no per-call provider bookkeeping — one query embedding,
//    at most one provider hit;
//  - entry tables are {SCHEMA}.ks_{alias} through entryTable (schema-
//    qualified, quoted — aliases may contain '-', so every generated name
//    is quoted);
//  - query embeddings resolve through the v3 config registry: the ks's
//    stamped logical model names an embeddingModels entry (resolveEmbeddingEntry)
//    and the per-ks expected dim is enforced loudly (src/core/embedding.ts
//    assertDimensions); a missing registry entry is a loud config error;
//  - the `auto` keyword-fallback condition is isNetworkLevelFailure(err) and
//    NOTHING else: HTTP errors, missing keys, missing models, dimension
//  mismatches and malformed responses fail loudly (hard rule);
//  - search() returns { hits, fallback } instead of taking an onFallback
//    callback — both callers (REST route, MCP tool) need the FallbackInfo;
//  - `ks.name` is `ks.alias` here (gresy aliases free-text name to
//  the slug alias everywhere) and the fallback notice says "embedding
//    provider" instead of "Ollama" (both providers can fall back).
//
// The SQL (hybrid RRF, vector, keyword) is byte-identical to s
// buildSearchSql so future bugfixes can be re-diffed against the upstream
// source.

export type SearchMode = "hybrid" | "vector" | "keyword";
/** Client-facing modes: `auto` runs hybrid and degrades to keyword when the embedding provider is unreachable (network-level only). */
export type SearchModeArg = SearchMode | "auto";

export const SEARCH_MODES: readonly SearchModeArg[] = ["auto", "hybrid", "vector", "keyword"];

/** Validates a user-supplied mode string; returns undefined for undefined input. */
export function parseSearchMode(value: string | undefined): SearchModeArg | undefined {
  if (value === undefined) return undefined;
  if ((SEARCH_MODES as readonly string[]).includes(value)) return value as SearchModeArg;
  return undefined;
}

export interface SearchHit {
  ks: string;
  id: number;
  source: string;
  title: string;
  chunk_index: number;
  score: number;
  snippet: string;
  metadata: Record<string, unknown>;
  created_at: Date;
}

export interface SearchHitJson {
  ks: string;
  id: number;
  source: string;
  title: string;
  chunk_index: number;
  score: number;
  snippet: string;
  metadata: Record<string, unknown>;
  created_at: string;
}

export function hitToJson(hit: SearchHit): SearchHitJson {
  return {
    ks: hit.ks,
    id: hit.id,
    source: hit.source,
    title: hit.title,
    chunk_index: hit.chunk_index,
    score: hit.score,
    snippet: hit.snippet,
    metadata: hit.metadata,
    created_at: hit.created_at.toISOString(),
  };
}

export function renderHitsText(hits: SearchHit[]): string {
  if (hits.length === 0) return "No results found.";
  return hits
    .map(
      (h, i) =>
        `${i + 1}. [${h.ks}] id=${h.id} score=${h.score.toFixed(4)} fed=${h.created_at.toISOString()} (${h.source}#chunk${h.chunk_index})\n   title: ${h.title}\n   ${h.snippet.replace(/\s+/g, " ").trim()}`,
    )
    .join("\n\n");
}

const RRF_K = 60;
const HEADLINE_OPTS = "MaxWords=35, MinWords=15, ShortWord=0, MaxFragments=1, StartSel=[, StopSel=]";

export interface FallbackInfo {
  /** Mode the knowledge source was degraded to (always "keyword"). */
  mode: "keyword";
  /** Human-readable reason (the underlying provider error message, naming the embedding model). */
  reason: string;
}

/**
 * Renders the user-facing notice for an `auto`-mode keyword fallback.
 * Shared by the MCP text payload and the REST fallback object. The ks is not
 * named: every request searches exactly one ks (the endpoint's alias).
 */
export function renderFallbackNotice(fb: FallbackInfo): string {
  return `[auto] embedding provider unreachable — fell back to keyword mode (${fb.reason})`;
}

interface SqlParts {
  sql: string;
  params: unknown[];
}

/** Max length for the per-document `source` filter (mirrors list_entries' cap). */
const MAX_SOURCE_FILTER = 300;

function tagClause(params: unknown[], tags?: string[]): string {
  if (!tags || tags.length === 0) return "";
  params.push(tags);
  return ` AND metadata->'tags' ?| $${params.length}::text[]`;
}

function metaClause(params: unknown[], meta?: Record<string, string>): string {
  if (!meta) return "";
  const entries = Object.entries(meta);
  if (entries.length === 0) return "";
  let clause = "";
  for (const [key, value] of entries) {
    params.push(key, value);
    clause += ` AND metadata->>$${params.length - 1} = $${params.length}`;
  }
  return clause;
}

/** Exact-equality source filter ("search scoped to one source"): one ingested document only. Bind param — no LIKE, no folding. */
function sourceClause(params: unknown[], source?: string): string {
  if (!source) return "";
  params.push(source.slice(0, MAX_SOURCE_FILTER));
  return ` AND source = $${params.length}`;
}

function buildSearchSql(
  tbl: string,
  mode: SearchMode,
  limit: number,
  tags?: string[],
  meta?: Record<string, string>,
  source?: string,
): SqlParts {
  const params: unknown[] = [];
  if (mode === "vector") params.push("__VECTOR__");
  else if (mode === "keyword") params.push("__QUERY__");
  else params.push("__VECTOR__", "__QUERY__");
  const tag = tagClause(params, tags);
  const filter = `${tag}${metaClause(params, meta)}${sourceClause(params, source)}`;

  if (mode === "vector") {
    const sql = `
      SELECT id, source, title, chunk_index, metadata, created_at,
             1 - (embedding <=> $1::vector) AS score,
             left(regexp_replace(content, '\\s+', ' ', 'g'), 320) AS snippet
      FROM ${tbl}
      WHERE true${filter}
      ORDER BY embedding <=> $1::vector
      LIMIT ${limit}`;
    return { sql, params };
  }

  if (mode === "keyword") {
    const sql = `
      WITH q AS (SELECT websearch_to_tsquery('english', $1) AS query)
      SELECT e.id, e.source, e.title, e.chunk_index, e.metadata, e.created_at,
             ts_rank_cd(e.tsv, q.query) AS score,
             ts_headline('english', e.content, q.query, '${HEADLINE_OPTS}') AS snippet
      FROM ${tbl} e CROSS JOIN q
      WHERE e.tsv @@ q.query${filter}
      ORDER BY score DESC, e.id
      LIMIT ${limit}`;
    return { sql, params };
  }

  const inner = Math.min(Math.max(limit * 4, 20), 100);
  const sql = `
    WITH v AS (
      SELECT id, ROW_NUMBER() OVER (ORDER BY embedding <=> $1::vector) AS r
      FROM ${tbl}
      WHERE true${filter}
      ORDER BY embedding <=> $1::vector
      LIMIT ${inner}
    ),
    k AS (
      SELECT id, ROW_NUMBER() OVER (ORDER BY ts_rank_cd(tsv, q.query) DESC) AS r
      FROM ${tbl} CROSS JOIN (SELECT websearch_to_tsquery('english', $2) AS query) q
      WHERE tsv @@ q.query${filter}
      ORDER BY ts_rank_cd(tsv, q.query) DESC
      LIMIT ${inner}
    ),
    s AS (
      SELECT COALESCE(v.id, k.id) AS id,
             COALESCE(1.0 / (${RRF_K} + v.r), 0) + COALESCE(1.0 / (${RRF_K} + k.r), 0) AS score,
             (v.r IS NOT NULL) AS vhit,
             (k.r IS NOT NULL) AS khit
      FROM v FULL JOIN k ON k.id = v.id
    )
    SELECT e.id, e.source, e.title, e.chunk_index, e.metadata, e.created_at, s.score,
      CASE WHEN s.khit
        THEN ts_headline('english', e.content, websearch_to_tsquery('english', $2), '${HEADLINE_OPTS}')
        ELSE left(regexp_replace(e.content, '\\s+', ' ', 'g'), 320)
      END AS snippet
    FROM s
    JOIN ${tbl} e ON e.id = s.id
    ORDER BY s.score DESC, e.id
    LIMIT ${limit}`;
  return { sql, params };
}

/** Per-ks embedder configuration (v3): resolved from the config embeddingModels registry by the ks's stamped logical model name. */
function ksEmbedderConfig(ks: KnowledgeSource): { provider: "ollama" | "openai"; url: string; apiKey: string | null; providerModel: string } {
  const entry = resolveEmbeddingEntry(ks.embedding_model);
  return {
    provider: entry.provider,
    url: entry.url,
    apiKey: entry.apiKey || null,
    providerModel: providerModelName(entry),
  };
}

async function queryEmbedding(ks: KnowledgeSource, query: string): Promise<number[]> {
  const cfg = ksEmbedderConfig(ks);
  // 30 s per-call timeout, parity (queries are single inputs; feeds
  // use the 10 s default via embedBatch). Dimension mismatch fails loudly
  // (expectedDim -> EmbeddingError kind "dim", never a silent anything).
  const embs = await embed({ provider: cfg.provider, url: cfg.url, apiKey: cfg.apiKey }, cfg.providerModel, [query], { timeoutMs: 30_000, expectedDim: ks.embedding_dim });
  const emb = embs[0];
  if (!emb) {
    throw new Error(`embedding provider returned an empty embedding for query on ks '${ks.alias}'`);
  }
  return emb;
}

export interface SearchArgs {
  query: string;
  mode?: SearchModeArg;
  limit?: number;
  tags?: string[];
  meta?: Record<string, string>;
 /** Exact-match filter to a single ingested document ("search scoped to one source"); empty/undefined = all sources. */
  source?: string;
}

async function runKsSearch(
  db: Queryable,
  ks: KnowledgeSource,
  mode: SearchMode,
  args: SearchArgs,
  limit: number,
): Promise<SearchHit[]> {
  const tbl = entryTable(ks.alias);
  const { sql, params } = buildSearchSql(tbl, mode, limit, args.tags, args.meta, args.source);
  const resolved: unknown[] = [];
  for (const p of params) {
    if (p === "__VECTOR__") {
      const emb = await queryEmbedding(ks, args.query);
      if (emb.length !== ks.embedding_dim) {
        throw new Error(
          `Embedding dimension mismatch for ks '${ks.alias}': expected ${ks.embedding_dim}, got ${emb.length}`,
        );
      }
      resolved.push(toSql(emb));
    } else if (p === "__QUERY__") {
      resolved.push(args.query);
    } else {
      resolved.push(p);
    }
  }
  const res = await db.query(sql, resolved);
  return res.rows.map((row) => ({
    ks: ks.alias,
    id: Number(row.id),
    source: String(row.source),
    title: String(row.title ?? ""),
    chunk_index: Number(row.chunk_index ?? 0),
    score: Number(row.score ?? 0),
    snippet: String(row.snippet ?? ""),
    metadata: (row.metadata ?? {}) as Record<string, unknown>,
    created_at: row.created_at as Date,
  }));
}

export interface SearchResult {
  hits: SearchHit[];
  /** Present only in `auto` mode when the ks degraded to keyword (network-level provider failure). */
  fallback?: FallbackInfo;
}

/**
 * Hybrid search of ONE knowledge source (search — copied, with the
 * hard fallback rule): `auto` starts in hybrid mode and degrades to keyword
 * ONLY on a network-level embedding-provider failure (isNetworkLevelFailure).
 * Any 4xx/HTTP/config/model/dim/response error is a loud failure surfaced to
 * the caller — never a silent degradation, never a retry into fallback.
 */
export async function search(db: Queryable, ks: KnowledgeSource, args: SearchArgs): Promise<SearchResult> {
  const requested = args.mode ?? "auto";
  const limit = Math.min(Math.max(args.limit ?? 8, 1), 50);
  let mode: SearchMode = requested === "auto" ? "hybrid" : requested;
  let hits: SearchHit[];
  let fallback: FallbackInfo | undefined;
  try {
    hits = await runKsSearch(db, ks, mode, args, limit);
  } catch (err) {
    // Hard rule : ONLY a network-level failure is fallback-eligible.
    // HTTP errors, missing/invalid keys, missing models, dimension
    // mismatches and malformed responses propagate as loud errors.
    if (requested !== "auto" || !isNetworkLevelFailure(err)) throw err;
    fallback = { mode: "keyword", reason: err instanceof Error ? err.message : String(err) };
    hits = await runKsSearch(db, ks, "keyword", args, limit);
  }
  hits.sort((a, b) => b.score - a.score || a.ks.localeCompare(b.ks));
  return { hits: hits.slice(0, limit), ...(fallback ? { fallback } : {}) };
}

export async function getEntry(db: Queryable, ks: KnowledgeSource, id: number): Promise<EntryRow | undefined> {
  const tbl = entryTable(ks.alias);
  const res = await db.query(
    `SELECT id, source, title, chunk_index, content, content_hash, metadata, created_at
     FROM ${tbl} WHERE id = $1`,
    [id],
  );
  return res.rows[0] as EntryRow | undefined;
}

export interface EntryListItem {
  id: number;
  source: string;
  title: string;
  chunk_index: number;
  chars: number;
  created_at: Date;
}

export interface EntryListItemJson {
  id: number;
  source: string;
  title: string;
  chunk_index: number;
  chars: number;
  created_at: string;
}

export function entryToJson(entry: EntryListItem): EntryListItemJson {
  return {
    id: entry.id,
    source: entry.source,
    title: entry.title,
    chunk_index: entry.chunk_index,
    chars: entry.chars,
    created_at: entry.created_at.toISOString(),
  };
}

export async function listEntries(
  db: Queryable,
  ks: KnowledgeSource,
  opts: { source?: string; limit?: number; offset?: number } = {},
): Promise<EntryListItem[]> {
  const tbl = entryTable(ks.alias);
  const limit = Math.min(Math.max(opts.limit ?? 20, 1), 200);
  const offset = Math.max(opts.offset ?? 0, 0);
  const params: unknown[] = [];
  let where = "";
  if (opts.source) {
    params.push(opts.source);
    where = `WHERE source = $${params.length}`;
  }
  params.push(limit, offset);
  const res = await db.query(
    `SELECT id, source, title, chunk_index, length(content) AS chars, created_at
     FROM ${tbl} ${where}
     ORDER BY source, chunk_index, id
     LIMIT $${params.length - 1} OFFSET $${params.length}`,
    params,
  );
  return res.rows.map((r) => ({
    id: Number(r.id),
    source: String(r.source),
    title: String(r.title ?? ""),
    chunk_index: Number(r.chunk_index),
    chars: Number(r.chars),
    created_at: r.created_at as Date,
  }));
}

export interface SourceInfo {
  ks: string;
  source: string;
  title: string;
  chunks: number;
  chars: number;
  tags: string[];
  first_fed_at: Date;
  last_fed_at: Date;
}

export async function listSources(db: Queryable, ksList: KnowledgeSource[]): Promise<SourceInfo[]> {
  const out: SourceInfo[] = [];
  for (const ks of ksList) {
    const tbl = entryTable(ks.alias);
    const res = await db.query(
      `WITH agg AS (
         SELECT source, max(title) AS title, count(*)::int AS chunks, sum(length(content))::bigint AS chars,
                min(created_at) AS first_fed_at, max(created_at) AS last_fed_at
         FROM ${tbl}
         GROUP BY source
       ),
       tg AS (
         SELECT source, jsonb_agg(DISTINCT t.tag ORDER BY t.tag) AS tags
         FROM ${tbl}, jsonb_array_elements_text(metadata->'tags') AS t(tag)
         GROUP BY source
       )
       SELECT a.source, a.title, a.chunks, a.chars, a.first_fed_at, a.last_fed_at,
              COALESCE(tg.tags, '[]'::jsonb) AS tags
       FROM agg a
       LEFT JOIN tg ON tg.source = a.source
       ORDER BY a.source`,
    );
    for (const r of res.rows) {
      out.push({
        ks: ks.alias,
        source: String(r.source),
        title: String(r.title ?? ""),
        chunks: Number(r.chunks),
        chars: Number(r.chars),
        tags: Array.isArray(r.tags) ? r.tags.map(String) : [],
        first_fed_at: r.first_fed_at as Date,
        last_fed_at: r.last_fed_at as Date,
      });
    }
  }
  return out;
}

export interface TagCount {
  tag: string;
  entries_count: number;
}

export async function listTags(
  db: Queryable,
  ks: KnowledgeSource,
  opts: { limit?: number } = {},
): Promise<TagCount[]> {
  const tbl = entryTable(ks.alias);
  const limit = Math.min(Math.max(opts.limit ?? 50, 1), 200);
  const res = await db.query(
    `SELECT t.tag, count(*)::int AS entries_count
     FROM ${tbl}, jsonb_array_elements_text(metadata->'tags') AS t(tag)
     GROUP BY t.tag
     ORDER BY entries_count DESC, t.tag
     LIMIT ${limit}`,
  );
  return res.rows.map((r) => ({
    tag: String(r.tag),
    entries_count: Number(r.entries_count),
  }));
}
