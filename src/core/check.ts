import { config, normalizeUrl } from "../config.js";
import { entryTableName, ksTableName } from "../db.js";
import { embed, listModels, modelMatches, PROBE_INPUT, DEFAULT_EMBED_TIMEOUT_MS, type EmbedderConfig } from "./embedding.js";
import { compareVersions, MIN_NODE_MAJOR, MIN_PGVECTOR_VERSION, PROVIDER_TIMEOUT_MS } from "../startup.js";

// re-exported for direct consumers (route docs, tests)
export { compareVersions, modelMatches };
import type { Queryable } from "../auth/store.js";

// The gresmcp check suite over HTTP (PLAN.md §4.1, §7, §10): src/check.ts
// copied and adapted ONLY at the port seams —
//  - every DB statement runs on the CALLER-OWNED Queryable (the server pool,
//    whose sessions are read-only by default, §5): each check is an
//    independent single-statement read, so no transaction is held across the
//    provider fetches; a dead Postgres surfaces as a failed "postgres" check
//    plus skipped "pgvector"/"schema" checks (gresmcp's connect-timeout
//    branch), because a live pool connection is exactly "reachable";
//  - table names go through the {PREFIX} helpers (ksTableName /
//    entryTableName) and presence is probed via pg_tables exact match
//    (to_regclass would misparse hyphenated aliases — same pattern as
//    src/core/ks-store.ts);
//  - per-ks provider checks go through the embedding interface
//    (src/core/embedding.ts listModels/embed) with the ksEmbedder key rule
//    from src/core/ingest.ts (NULL stored key = use the configured key);
//  - CLI/report bits dropped: the "run: gresmcp init" hints name the API
//    equivalent POST /v1/system/init, and details never contain the database
//    URL (it can carry credentials — gresy startup checks already omit it);
//  - provider/model names are gresy's ("provider"/"model" instead of
//    gresmcp's Ollama-specific "ollama"), and for OPENAI-COMPATIBLE
//    providers the /models list is advisory (see probeProvider in
//    src/core/embedding.ts: nano-gpt lists embedding models at
//    /embedding-models, not /models) — a missing list entry is a warning and
//    the embed probe (probe=1) is the authoritative check. Ollama keeps
//    gresmcp's verbatim fail behavior (/api/tags IS the registry).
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
  embedding_provider: string;
  embedding_model: string;
  embedding_dim: number;
  embedding_url: string;
  embedding_api_key: string | null;
}

export interface CheckOptions {
  /** Override for the DEFAULT model checked (gresmcp check --model); per-ks models are always the stored ones. */
  model?: string;
  /** Override for the DEFAULT provider base URL checked (gresmcp check --url). */
  url?: string;
  /** Embed a test string per model to verify dimensions (gresmcp check --probe). */
  probe?: boolean;
}

function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** from gresmcp check.ts — kept verbatim for re-diffability */
function shortVersion(v: string): string {
  return v.split(/\s+/).slice(0, 2).join(" ") || v;
}

/** The ksEmbedder key rule (src/core/ingest.ts): a NULL stored key means "use the configured key". */
function embedderConfig(provider: string, url: string, apiKey: string | null): EmbedderConfig {
  return {
    provider: provider === "openai" ? "openai" : "ollama",
    url,
    apiKey: apiKey ?? (config().embeddingApiKey || null),
  };
}

type TagResult = { names: string[] } | { error: string };

/** listModels wrapped into gresmcp's {names} | {error} tag result (10 s timeout, gresmcp parity). */
async function fetchTags(cfg: EmbedderConfig): Promise<TagResult> {
  try {
    const names = await listModels(cfg, DEFAULT_EMBED_TIMEOUT_MS);
    return { names };
  } catch (err) {
    return { error: errMsg(err) };
  }
}

async function checkOneModel(
  id: string,
  provider: string,
  model: string,
  baseUrl: string,
  names: string[],
  ks: KsInfo | undefined,
  probe: boolean,
): Promise<CheckResult> {
  const scope = ks ? ` (ks '${ks.alias}')` : "";
  const cfg = ks
    ? embedderConfig(ks.embedding_provider, ks.embedding_url, ks.embedding_api_key)
    : embedderConfig(provider, baseUrl, config().embeddingApiKey || null);
  const listed = names.some((n) => modelMatches(n, model));
  if (!listed) {
    if (provider === "openai") {
      // the /models list is advisory for openai-compatible providers — the
      // embed probe is the authoritative validation (probeProvider parity)
      if (!probe) {
        return {
          id,
          status: "warn",
          detail: `model '${model}' not listed at ${baseUrl}${scope} — the model list is advisory for openai-compatible providers; use probe=1 to verify by embedding`,
        };
      }
    } else {
      return {
        id,
        status: "fail",
        detail: `model '${model}' not found at ${baseUrl}${scope} — run: ollama pull ${model}`,
      };
    }
  }
  if (probe) {
    try {
      // gresmcp parity: probe WITHOUT expectedDim and compare manually, so
      // the actual served dimension is reported
      const vectors = await embed(cfg, model, [PROBE_INPUT], { timeoutMs: PROVIDER_TIMEOUT_MS });
      const dim = vectors[0]?.length ?? 0;
      if (ks && dim !== ks.embedding_dim) {
        return {
          id,
          status: "fail",
          detail: `model '${model}' serves dim=${dim} but ks '${ks.alias}' expects dim=${ks.embedding_dim}`,
        };
      }
      return { id, status: "ok", detail: `model '${model}' available at ${baseUrl}${scope} (dim=${dim})` };
    } catch (err) {
      // loud: the provider's own (secret-scrubbed) message, never swallowed
      return { id, status: "fail", detail: `probe of model '${model}' failed — ${errMsg(err)}${scope}` };
    }
  }
  return { id, status: "ok", detail: `model '${model}' available at ${baseUrl}${scope}` };
}

/**
 * The full check suite (gresmcp runChecks — copied, adapted to the caller's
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
    // gresmcp probed a fresh connection + version(); the caller-owned pool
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
      const prefix = config().tablePrefix;
      const hasKs = await db.query(
        `SELECT 1 FROM pg_tables WHERE schemaname = current_schema() AND tablename = $1`,
        [ksTableName(prefix)],
      );
      if ((hasKs.rowCount ?? 0) === 0) {
        results.push({ id: "schema", status: "fail", detail: "schema missing — repair with POST /v1/system/init" });
      } else {
        const ksRes = await db.query(
          `SELECT id, alias, embedding_provider, embedding_model, embedding_dim, embedding_url, embedding_api_key
           FROM ${ksTableName(prefix)} ORDER BY alias`,
        );
        kss = ksRes.rows.map((r) => ({
          id: String(r.id),
          alias: String(r.alias),
          embedding_provider: String(r.embedding_provider),
          embedding_model: String(r.embedding_model),
          embedding_dim: Number(r.embedding_dim),
          embedding_url: String(r.embedding_url),
          embedding_api_key: r.embedding_api_key === null || r.embedding_api_key === undefined ? null : String(r.embedding_api_key),
        }));
        const missing: string[] = [];
        for (const ks of kss) {
          // pg_tables exact match (to_regclass would misparse hyphenated aliases)
          const r = await db.query(
            `SELECT 1 FROM pg_tables WHERE schemaname = current_schema() AND tablename = $1`,
            [entryTableName(prefix, ks.alias)],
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

  const defaultCfg: EmbedderConfig = {
    provider: config().embeddingProvider === "openai" ? "openai" : "ollama",
    url: normalizeUrl(opts.url ?? config().embeddingUrl),
    apiKey: config().embeddingApiKey || null,
  };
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

  const defaultTags = await getTags(defaultCfg);
  results.push(
    "error" in defaultTags
      ? { id: "provider", status: "fail", detail: `${defaultCfg.provider} provider not reachable at ${defaultCfg.url} — ${defaultTags.error}` }
      : { id: "provider", status: "ok", detail: `${defaultCfg.provider} reachable at ${defaultCfg.url} (${defaultTags.names.length} model(s))` },
  );

  const model = opts.model ?? config().embeddingModel;
  if ("error" in defaultTags) {
    results.push({
      id: "model",
      status: "skip",
      detail: `${defaultCfg.provider} unreachable at ${defaultCfg.url} — cannot verify model '${model}'`,
    });
  } else {
    results.push(await checkOneModel("model", defaultCfg.provider, model, defaultCfg.url, defaultTags.names, undefined, opts.probe ?? false));
  }

  for (const ks of kss) {
    const cfg = embedderConfig(ks.embedding_provider, ks.embedding_url, ks.embedding_api_key);
    const tags = await getTags(cfg);
    if ("error" in tags) {
      results.push({
        id: `model:${ks.alias}`,
        status: "fail",
        detail: `${cfg.provider} provider not reachable at ${normalizeUrl(ks.embedding_url)} (required by ks '${ks.alias}') — ${tags.error}`,
      });
      continue;
    }
    results.push(
      await checkOneModel(`model:${ks.alias}`, cfg.provider, ks.embedding_model, normalizeUrl(ks.embedding_url), tags.names, ks, opts.probe ?? false),
    );
  }

  return results;
}
