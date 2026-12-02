import { toSql } from "pgvector";
import { config, normalizeUrl } from "../config.js";
import { entryTableName, quoteIdent, type EntryRow, type KnowledgeSource } from "../db.js";
import { embed, isNetworkLevelFailure } from "./embedding.js";
import type { Queryable } from "../auth/store.js";

// Search + reading core copied from gresmcp src/search.ts (PLAN.md §8 "Search
// internals — copied unchanged", §10) and adapted ONLY at the layer seams:
//  - every function takes the db handle (Queryable) as its first argument —
//    the caller owns the transaction (§5 pattern of src/core/ks-store.ts);
//    REST /v1/search wraps the whole call in one READ ONLY transaction, MCP
//    tools pass the pool (whose sessions are read-only by default);
//  - entry tables are {PREFIX}_ks_{alias} through entryTableName + quoteIdent
//    (aliases may contain '-', so every generated name is quoted);
//  - query embeddings go through the ksEmbedder configuration shape from
//    src/core/ingest.ts ({provider, url, apiKey: ks.embedding_api_key ??
//    config().embeddingApiKey}) with the per-ks expected dim enforced loudly
//    (src/core/embedding.ts assertDimensions);
//  - the `auto` keyword-fallback condition is isNetworkLevelFailure(err) and
//    NOTHING else: HTTP errors, missing keys, missing models, dimension
//    mismatches and malformed responses fail loudly (hard rule, §8);
//  - search() returns { hits, fallback } instead of taking an onFallback
//    callback — both callers (REST route, MCP tool) need the FallbackInfo;
//  - dead provider URLs are remembered per call keyed by provider + URL (two
//    providers can share one URL; a dead Ollama must not degrade an OpenAI
//    ks on the same host);
//  - `ks.name` is `ks.alias` here (gresy aliases gresmcp's free-text name to
//    the slug alias everywhere, §2) and the fallback notice says "embedding
//    provider" instead of "Ollama" (both providers can fall back).
//
// The SQL (hybrid RRF, vector, keyword) is byte-identical to gresmcp's
// buildSearchSql so future bugfixes can be re-diffed against the upstream
// source.

export type SearchMode = "hybrid" | "vector" | "keyword";
/** Client-facing modes: `auto` runs hybrid and degrades to keyword per ks when the embedding provider is unreachable (network-level only). */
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
  /** Mode the affected ks(s) were degraded to (always "keyword"). */
  mode: "keyword";
  /** Knowledge sources that fell back. */
  ks: string[];
  /** Human-readable reason (the underlying provider error message). */
  reason: string;
}

/**
 * Renders the user-facing notice for an `auto`-mode keyword fallback.
 * Shared by the MCP text payload and (indirectly) the REST fallback object.
 */
export function renderFallbackNotice(fb: FallbackInfo): string {
  const ks = fb.ks.length === 1 ? `ks '${fb.ks[0]}'` : `ks ${fb.ks.map((k) => `'${k}'`).join(", ")}`;
  return `[auto] embedding provider unreachable for ${ks} — fell back to keyword mode (${fb.reason})`;
}

interface SqlParts {
  sql: string;
  params: unknown[];
}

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

function buildSearchSql(
  tbl: string,
  mode: SearchMode,
  limit: number,
  tags?: string[],
  meta?: Record<string, string>,
): SqlParts {
  const params: unknown[] = [];
  if (mode === "vector") params.push("__VECTOR__");
  else if (mode === "keyword") params.push("__QUERY__");
  else params.push("__VECTOR__", "__QUERY__");
  const tag = tagClause(params, tags);
  const filter = `${tag}${metaClause(params, meta)}`;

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

/** Per-ks embedder configuration (the ksEmbedder rule from src/core/ingest.ts): a NULL stored key means "use the config key". */
function ksEmbedderConfig(ks: KnowledgeSource): { provider: "ollama" | "openai"; url: string; apiKey: string | null } {
  return {
    provider: ks.embedding_provider === "openai" ? "openai" : "ollama",
    url: ks.embedding_url,
    apiKey: ks.embedding_api_key ?? (config().embeddingApiKey || null),
  };
}

async function queryEmbedding(db: Queryable, ks: KnowledgeSource, query: string, cache: Map<string, number[]>): Promise<number[]> {
  const key = `${ksEmbedderConfig(ks).provider}::${normalizeUrl(ks.embedding_url)}::${ks.embedding_model}::${query}`;
  const cached = cache.get(key);
  if (cached) return cached;
  // 30 s per-call timeout, gresmcp parity (queries are single inputs; feeds
  // use the 10 s default via embedBatch). Dimension mismatch fails loudly
  // (expectedDim -> EmbeddingError kind "dim", never a silent anything).
  const embs = await embed(ksEmbedderConfig(ks), ks.embedding_model, [query], { timeoutMs: 30_000, expectedDim: ks.embedding_dim });
  const emb = embs[0];
  if (!emb) {
    throw new Error(`embedding provider returned an empty embedding for query on ks '${ks.alias}'`);
  }
  cache.set(key, emb);
  return emb;
}

export interface SearchArgs {
  query: string;
  mode?: SearchModeArg;
  limit?: number;
  tags?: string[];
  meta?: Record<string, string>;
  ksFilter?: string[];
}

async function runKsSearch(
  db: Queryable,
  ks: KnowledgeSource,
  mode: SearchMode,
  args: SearchArgs,
  limit: number,
  cache: Map<string, number[]>,
): Promise<SearchHit[]> {
  const tbl = quoteIdent(entryTableName(config().tablePrefix, ks.alias));
  const { sql, params } = buildSearchSql(tbl, mode, limit, args.tags, args.meta);
  const resolved: unknown[] = [];
  for (const p of params) {
    if (p === "__VECTOR__") {
      const emb = await queryEmbedding(db, ks, args.query, cache);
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
  /** Present only in `auto` mode when at least one ks degraded to keyword (network-level provider failure, §8). */
  fallback?: FallbackInfo;
}

/**
 * Hybrid search across knowledge sources (gresmcp search() — copied, with the
 * hard fallback rule): `auto` starts each ks in hybrid mode and degrades a ks
 * to keyword ONLY on a network-level embedding-provider failure
 * (isNetworkLevelFailure). Any 4xx/HTTP/config/model/dim/response error is a
 * loud failure surfaced to the caller — never a silent degradation, never a
 * retry into fallback. Query embeddings are cached per call; provider URLs
 * that already failed at the network level are remembered per call so later
 * ks don't re-pay the timeout.
 */
export async function search(db: Queryable, ksList: KnowledgeSource[], args: SearchArgs): Promise<SearchResult> {
  const requested = args.mode ?? "auto";
  const limit = Math.min(Math.max(args.limit ?? 8, 1), 50);
  let targets = ksList;
  if (args.ksFilter && args.ksFilter.length > 0) {
    const wanted = new Set(args.ksFilter);
    targets = ksList.filter((k) => wanted.has(k.alias));
  }
  if (targets.length === 0) return { hits: [] };

  const cache = new Map<string, number[]>();
  const all: SearchHit[] = [];
  // `auto` only: provider (url+kind) combos that already proved unreachable in this call — don't re-pay the timeout.
  const deadUrls = new Set<string>();
  const fellBack: string[] = [];
  let fallbackReason: string | undefined;
  for (const ks of targets) {
    let mode: SearchMode = requested === "auto" ? "hybrid" : requested;
    const deadKey = `${ksEmbedderConfig(ks).provider}::${normalizeUrl(ks.embedding_url)}`;
    // A provider that already failed at the network level in this call: skip
    // straight to keyword — the ks IS degraded, report it in `fallback`.
    const viaDeadProvider = requested === "auto" && deadUrls.has(deadKey);
    if (viaDeadProvider) mode = "keyword";
    let hits: SearchHit[];
    let degraded = viaDeadProvider;
    try {
      hits = await runKsSearch(db, ks, mode, args, limit, cache);
    } catch (err) {
      // Hard rule (§8): ONLY a network-level failure is fallback-eligible.
      // HTTP errors, missing/invalid keys, missing models, dimension
      // mismatches and malformed responses propagate as loud errors.
      if (requested !== "auto" || !isNetworkLevelFailure(err)) throw err;
      degraded = true;
      fallbackReason ??= err instanceof Error ? err.message : String(err);
      // `auto` degrades this ks to keyword; remember the dead provider for the remaining ks.
      deadUrls.add(deadKey);
      hits = await runKsSearch(db, ks, "keyword", args, limit, cache);
    }
    if (degraded && !fellBack.includes(ks.alias)) fellBack.push(ks.alias);
    all.push(...hits);
  }
  const fallback: FallbackInfo | undefined = fellBack.length > 0 ? { mode: "keyword", ks: fellBack, reason: fallbackReason! } : undefined;
  all.sort((a, b) => b.score - a.score || a.ks.localeCompare(b.ks));
  return { hits: all.slice(0, limit), fallback };
}

export async function getEntry(db: Queryable, ks: KnowledgeSource, id: number): Promise<EntryRow | undefined> {
  const tbl = quoteIdent(entryTableName(config().tablePrefix, ks.alias));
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
  const tbl = quoteIdent(entryTableName(config().tablePrefix, ks.alias));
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
    const tbl = quoteIdent(entryTableName(config().tablePrefix, ks.alias));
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
  const tbl = quoteIdent(entryTableName(config().tablePrefix, ks.alias));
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
