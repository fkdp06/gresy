import { normalizeUrl, embeddingRegistry, resolveEmbeddingEntry, providerModelName, type EmbeddingModelEntry } from "../config.js";
import { entryTableName, ksTable, schemaName } from "../db.js";
import { embed, listModels, modelMatches, PROBE_INPUT, DEFAULT_EMBED_TIMEOUT_MS, type EmbedderConfig } from "./embedding.js";
import { compareVersions, MIN_NODE_MAJOR, MIN_PGVECTOR_VERSION, PROVIDER_TIMEOUT_MS } from "../startup.js";

// re-exported for direct consumers (route docs, tests)
export { compareVersions, modelMatches };
import type { Queryable } from "../auth/store.js";

// The check suite over HTTP (, ): src/check.ts
// copied and adapted ONLY at the port seams —
//  - every DB statement runs on the CALLER-OWNED Queryable (the server pool,
//  whose sessions are read-only by default): each check is an
//    independent single-statement read, so no transaction is held across the
//    provider fetches; a dead Postgres surfaces as a failed "postgres" check
//  plus skipped "pgvector"/"schema" checks (connect-timeout
//    branch), because a live pool connection is exactly "reachable";
//  - table names go through the schema-qualified helpers (ksTable /
//    entryTableName) and presence is probed via pg_tables exact match in the
//    configured schema (to_regclass would misparse hyphenated aliases — same
//    pattern as src/core/ks-store.ts);
//  - v3: the config embeddingModels registry replaces the default provider —
//    every registry entry gets a model:<key> check (provider reachable,
//    model listed / probed, dim verified under probe=1), and every ks gets a
//    model:<alias> check (its stamped model resolves in the registry and its
//    stored dim matches the served one);
//  - CLI/report bits dropped: the "run: init" hints name the API
//    equivalent POST /v1/system/init, and details never contain the database
//    URL (it can carry credentials — gresy startup checks already omit it);
//  - for OPENAI-COMPATIBLE providers the /models list is advisory (see
//    probeProvider in src/core/embedding.ts: nano-gpt lists embedding models
//    at /embedding-models, not /models) — a missing list entry is a warning
//    and the embed probe (probe=1) is the authoritative check. Ollama keeps
//  verbatim fail behavior (api/tags IS the registry).
//
// No secrets in output: provider API keys are used for the /models fetch
// only and never appear in any detail string (embedding.ts scrubs them from
// provider error messages as well).

export type CheckStatus = "ok" | "warn" | "fail" | "skip";

export interface CheckResult {
  id: string;
  status: CheckStatus;
  detail: string;
}

export interface KsInfo {
  id: string;
  alias: string;
  embedding_model: string;
  embedding_dim: number;
}

export interface CheckOptions {
  /** Embed a test string per model to verify dimensions (a boolean probe). */
  probe?: boolean;
}

function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** from check.ts — kept verbatim for re-diffability */
function shortVersion(v: string): string {
  return v.split(/\s+/).slice(0, 2).join(" ") || v;
}

type TagResult = { names: string[] } | { error: string };

/** listModels wrapped into {names} | {error} tag result (10 s timeout, parity). */
async function fetchTags(cfg: EmbedderConfig): Promise<TagResult> {
  try {
    const names = await listModels(cfg, DEFAULT_EMBED_TIMEOUT_MS);
    return { names };
  } catch (err) {
    return { error: errMsg(err) };
  }
}

async function checkOneEntry(
  id: string,
  entry: EmbeddingModelEntry & { key: string },
  names: string[],
  ks: KsInfo | undefined,
  probe: boolean,
): Promise<CheckResult> {
  const scope = ks ? ` (ks '${ks.alias}')` : "";
  const cfg: EmbedderConfig = { provider: entry.provider, url: entry.url, apiKey: entry.apiKey || null };
  const model = providerModelName(entry);
  const listed = names.some((n) => modelMatches(n, model));
  if (!listed) {
    if (entry.provider === "openai") {
      // the /models list is advisory for openai-compatible providers — the
      // embed probe is the authoritative validation (probeProvider parity)
      if (!probe) {
        return {
          id,
          status: "warn",
          detail: `model '${model}' not listed at ${entry.url}${scope} — the model list is advisory for openai-compatible providers; use probe=1 to verify by embedding`,
        };
      }
    } else {
      return {
        id,
        status: "fail",
        detail: `model '${model}' not found at ${entry.url}${scope} — run: ollama pull ${model}`,
      };
    }
  }
  if (probe) {
    try {
      // parity: probe WITHOUT expectedDim and compare manually, so
      // the actual served dimension is reported
      const vectors = await embed(cfg, model, [PROBE_INPUT], { timeoutMs: PROVIDER_TIMEOUT_MS });
      const dim = vectors[0]?.length ?? 0;
      const expected = ks ? ks.embedding_dim : entry.dim;
      const what = ks ? `ks '${ks.alias}' expects dim=${ks.embedding_dim}` : `the registry declares dim=${entry.dim}`;
      if (expected && dim !== expected) {
        return {
          id,
          status: "fail",
          detail: `model '${model}' serves dim=${dim} but ${what}${scope}`,
        };
      }
      return { id, status: "ok", detail: `model '${model}' available at ${entry.url}${scope} (dim=${dim})` };
    } catch (err) {
      // loud: the provider's own (secret-scrubbed) message, never swallowed
      return { id, status: "fail", detail: `probe of model '${model}' failed — ${errMsg(err)}${scope}` };
    }
  }
  return { id, status: "ok", detail: `model '${model}' available at ${entry.url}${scope}` };
}

/**
 * The full check suite (runChecks — copied, adapted to the caller's
 * Queryable). Answers per-check results even when checks fail; provider
 * errors are failed checks carrying the provider's own message.
 */
export async function runChecks(db: Queryable, opts: CheckOptions = {}): Promise<CheckResult[]> {
  const results: CheckResult[] = [];

  const major = Number(process.versions.node.split(".")[0]);
  results.push({
    id: "node",
    status: Number.isFinite(major) && major >= MIN_NODE_MAJOR ? "ok" : "fail",
    detail: `Node ${process.versions.node} (>= ${MIN_NODE_MAJOR} required)`,
  });

  let dbUp = false;
  let kss: KsInfo[] = [];
  try {
    // probed a fresh connection + version; the caller-owned pool
    // probes reachability with the same query — a live connection IS
    // reachable, a dead one rejects here (fail + skips below).
    const v = await db.query("SELECT version() AS v");
    dbUp = true;
    results.push({
      id: "postgres",
      status: "ok",
      detail: `PostgreSQL reachable (${shortVersion(String(v.rows[0]?.v ?? ""))})`,
    });
  } catch (err) {
    results.push({
      id: "postgres",
      status: "fail",
      detail: `PostgreSQL not reachable — ${errMsg(err)}`,
    });
  }

  if (dbUp) {
    try {
      // read-only session: never install the extension from a GET —
      // repairing belongs to POST /v1/system/init
      const res = await db.query("SELECT extversion AS v FROM pg_extension WHERE extname = 'vector'");
      const ver = res.rows[0]?.v as string | undefined;
      if (!ver) {
        results.push({
          id: "pgvector",
          status: "fail",
          detail: "pgvector extension not installed — install it on the PostgreSQL server (https://github.com/pgvector/pgvector)",
        });
      } else if (compareVersions(ver, MIN_PGVECTOR_VERSION) < 0) {
        results.push({
          id: "pgvector",
          status: "warn",
          detail: `pgvector ${ver} installed (>= ${MIN_PGVECTOR_VERSION} required for HNSW indexes; older versions fall back to sequential scans)`,
        });
      } else {
        results.push({ id: "pgvector", status: "ok", detail: `pgvector ${ver} installed` });
      }
    } catch (err) {
      results.push({
        id: "pgvector",
        status: "fail",
        detail: `pgvector unavailable — ${errMsg(err)}`,
      });
    }
  } else {
    results.push({ id: "pgvector", status: "skip", detail: "pgvector check skipped — PostgreSQL unreachable" });
  }

  if (dbUp) {
    try {
      const schema = schemaName();
      const hasKs = await db.query(
        `SELECT 1 FROM pg_tables WHERE schemaname = $1 AND tablename = $2`,
        [schema, "ks"],
      );
      if ((hasKs.rowCount ?? 0) === 0) {
        results.push({ id: "schema", status: "fail", detail: "schema missing — repair with POST /v1/system/init" });
      } else {
        const ksRes = await db.query(
          `SELECT id, alias, embedding_model, embedding_dim
           FROM ${ksTable()} ORDER BY alias`,
        );
        kss = ksRes.rows.map((r) => ({
          id: String(r.id),
          alias: String(r.alias),
          embedding_model: String(r.embedding_model),
          embedding_dim: Number(r.embedding_dim),
        }));
        const missing: string[] = [];
        for (const ks of kss) {
          // pg_tables exact match in the configured schema (to_regclass would
          // misparse hyphenated aliases)
          const r = await db.query(
            `SELECT 1 FROM pg_tables WHERE schemaname = $1 AND tablename = $2`,
            [schema, entryTableName(ks.alias)],
          );
          if ((r.rowCount ?? 0) === 0) missing.push(ks.alias);
        }
        if (missing.length > 0) {
          results.push({
            id: "schema",
            status: "fail",
            detail: `entry table missing for: ${missing.join(", ")} — repair with POST /v1/system/init`,
          });
        } else {
          results.push({
            id: "schema",
            status: "ok",
            detail: `schema ready (${kss.length} knowledge source(s))`,
          });
        }
      }
    } catch (err) {
      results.push({ id: "schema", status: "fail", detail: `schema check failed — ${errMsg(err)}` });
    }
  } else {
    results.push({ id: "schema", status: "skip", detail: "schema check skipped — PostgreSQL unreachable" });
  }

  // v3: the registry is the single embedding configuration — every entry is
  // checked (provider reachable, model listed/probed, dim verified); then
  // per-ks checks verify each ks's stamped model resolves and its dim matches.
  const tagCache = new Map<string, Promise<TagResult>>();
  const getTags = (cfg: EmbedderConfig): Promise<TagResult> => {
    const key = `${cfg.provider}::${normalizeUrl(cfg.url)}::${cfg.apiKey ?? ""}`;
    let entry = tagCache.get(key);
    if (!entry) {
      entry = fetchTags(cfg);
      tagCache.set(key, entry);
    }
    return entry;
  };

  const registry = embeddingRegistry();
  const keys = Object.keys(registry).sort();
  if (keys.length === 0) {
    results.push({
      id: "provider",
      status: "skip",
      detail: "no embedding models configured (embeddingModels is empty) — ks create/search will answer 400 until one is added",
    });
  } else {
    for (const key of keys) {
      let resolved: EmbeddingModelEntry & { key: string };
      try {
        resolved = { ...registry[key]!, key };
      } catch {
        continue; // unreachable — registry entries are schema-validated at boot
      }
      const tags = await getTags({ provider: resolved.provider, url: resolved.url, apiKey: resolved.apiKey || null });
      if ("error" in tags) {
        results.push({
          id: `model:${key}`,
          status: "fail",
          detail: `${resolved.provider} provider not reachable at ${normalizeUrl(resolved.url)} (embedding model '${key}') — ${tags.error}`,
        });
        continue;
      }
      results.push(await checkOneEntry(`model:${key}`, resolved, tags.names, undefined, opts.probe ?? false));
    }
  }

  // Per-ks checks: the stamped model must exist in the registry (fail + hint
  // otherwise) and share the entry's provider target; probe additionally
  // verifies the ks's stored dim against the served dim.
  for (const ks of kss) {
    let resolved: (EmbeddingModelEntry & { key: string }) | undefined;
    try {
      resolved = resolveEmbeddingEntry(ks.embedding_model);
    } catch (err) {
      results.push({
        id: `model:${ks.alias}`,
        status: "fail",
        detail: `ks '${ks.alias}' requires model '${ks.embedding_model}' — ${errMsg(err)}`,
      });
      continue;
    }
    const tags = await getTags({ provider: resolved.provider, url: resolved.url, apiKey: resolved.apiKey || null });
    if ("error" in tags) {
      results.push({
        id: `model:${ks.alias}`,
        status: "fail",
        detail: `${resolved.provider} provider not reachable at ${normalizeUrl(resolved.url)} (required by ks '${ks.alias}') — ${tags.error}`,
      });
      continue;
    }
    results.push(await checkOneEntry(`model:${ks.alias}`, resolved, tags.names, ks, opts.probe ?? false));
  }

  return results;
}
