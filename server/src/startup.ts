import pg from "pg";
import type { AppLogger } from "./logger.js";
import { normalizeUrl, type EmbeddingModelEntry } from "./config.js";
import { initSchema } from "./db.js";
import { modelMatches } from "./core/embedding.js";

// ENV checks per (order 2-6), fail-fast, each step logged ✔/✘.
// Probe shapes copied from check.ts (version compare, provider tag
// fetch) re-diffable; CLI/report specifics stripped — this runs at boot.
// v3: step 5 checks every config embeddingModels registry entry (the registry
// replaces the single default provider/model).

export const MIN_NODE_MAJOR = 20;
export const MIN_PGVECTOR_VERSION = "0.5.0";
export const DB_CONNECT_TIMEOUT_MS = 5_000;
export const PROVIDER_TIMEOUT_MS = 10_000;

export type CheckStatus = "ok" | "warn" | "fail" | "skip";
export interface StepResult {
  id: string;
  status: CheckStatus;
  detail: string;
}

function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

// from check.ts — version compare kept verbatim
export function compareVersions(a: string, b: string): number {
  const pa = a.split(/[.-]/).map((s) => parseInt(s, 10) || 0);
  const pb = b.split(/[.-]/).map((s) => parseInt(s, 10) || 0);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d < 0 ? -1 : 1;
  }
  return 0;
}

// modelMatches moved to src/core/embedding.ts (shared with the provider
// probe) — re-exported here so the boot-check API is unchanged.
export { modelMatches };

function shortVersion(v: string): string {
  return v.split(/\s+/).slice(0, 2).join(" ") || v;
}

// ---- step 2: Node ---------------------------------------------------------

export function checkNode(): StepResult {
  const major = Number(process.versions.node.split(".")[0]);
  return {
    id: "node",
    status: Number.isFinite(major) && major >= MIN_NODE_MAJOR ? "ok" : "fail",
    detail: `Node ${process.versions.node} (>= ${MIN_NODE_MAJOR} required)`,
  };
}

// ---- step 3: Postgres ------------------------------------------------------

export async function checkPostgres(
  databaseUrl: string,
  opts: { readOnly?: boolean } = {},
): Promise<{ result: StepResult; client?: pg.Client }> {
  let client: pg.Client | undefined;
  try {
    // readOnly: GET paths must never write — the server rejects
    // writes from a read-only session, so a bug cannot mutate data here.
    client = new pg.Client({
      connectionString: databaseUrl,
      connectionTimeoutMillis: DB_CONNECT_TIMEOUT_MS,
      ...(opts.readOnly ? { options: "-c default_transaction_read_only=on" } : {}),
    });
    client.on("error", () => {});
    await client.connect();
    const v = await client.query("SELECT version() AS v");
    return {
      result: {
        id: "postgres",
        status: "ok",
        detail: `PostgreSQL reachable (${shortVersion(String(v.rows[0]?.v ?? ""))})`,
      },
      client,
    };
  } catch (err) {
    if (client) void client.end().catch(() => {});
    return { result: { id: "postgres", status: "fail", detail: `PostgreSQL not reachable — ${errMsg(err)}` } };
  }
}

// ---- step 4: pgvector ------------------------------------------------------

export async function checkPgvector(client: pg.Client, opts: { installIfMissing?: boolean } = {}): Promise<StepResult> {
  try {
    // check.ts parity: attempt to install a missing (trusted)
    // extension before reporting it absent. Skipped on read-only connections
    // (GET /v1/system/check) — there the admin uses POST /v1/system/init.
    if (opts.installIfMissing) {
      try {
        await client.query(`CREATE EXTENSION IF NOT EXISTS vector`);
      } catch {
        /* reported below from the actual extension state */
      }
    }
    const res = await client.query("SELECT extversion AS v FROM pg_extension WHERE extname = 'vector'");
    const ver = res.rows[0]?.v as string | undefined;
    if (!ver) {
      return { id: "pgvector", status: "fail", detail: "pgvector extension not installed — install it on the PostgreSQL server (https://github.com/pgvector/pgvector)" };
    }
    if (compareVersions(ver, MIN_PGVECTOR_VERSION) < 0) {
      return { id: "pgvector", status: "warn", detail: `pgvector ${ver} installed (>= ${MIN_PGVECTOR_VERSION} required for HNSW indexes; older versions fall back to sequential scans)` };
    }
    return { id: "pgvector", status: "ok", detail: `pgvector ${ver} installed` };
  } catch (err) {
    return { id: "pgvector", status: "fail", detail: `pgvector unavailable — ${errMsg(err)}` };
  }
}

// ---- step 5: embedding registry (non-fatal unless strictStartup) -----------

type TagResult = { names: string[] } | { error: string };

async function fetchOllamaTags(baseUrl: string): Promise<TagResult> {
  try {
    const res = await fetch(`${normalizeUrl(baseUrl)}/api/tags`, {
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(PROVIDER_TIMEOUT_MS),
    });
    if (!res.ok) return { error: `HTTP ${res.status}` };
    const data = (await res.json()) as { models?: { name?: string; model?: string }[] };
    const names = (data.models ?? []).map((m) => m.name ?? m.model ?? "").filter(Boolean);
    return { names };
  } catch (err) {
    return { error: errMsg(err) };
  }
}

async function fetchOpenaiModels(baseUrl: string, apiKey: string): Promise<TagResult> {
  try {
    const res = await fetch(`${normalizeUrl(baseUrl)}/models`, {
      headers: {
        accept: "application/json",
        ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
      },
      signal: AbortSignal.timeout(PROVIDER_TIMEOUT_MS),
    });
    if (!res.ok) return { error: `HTTP ${res.status}` };
    const data = (await res.json()) as { data?: { id?: string }[] };
    const names = (data.data ?? []).map((m) => m.id ?? "").filter(Boolean);
    return { names };
  } catch (err) {
    return { error: errMsg(err) };
  }
}

/**
 * Step 5 (v3): one check per embeddingModels registry entry — provider
 * reachable, provider-side model listed (openai lists are advisory: a miss
 * warns, it does not fail). This verifies the REGISTRY, not every ks: ks
 * stamp checks live in the /v1/system/check suite (src/core/check.ts).
 */
export async function checkEmbeddingRegistry(
  registry: Record<string, EmbeddingModelEntry>,
): Promise<StepResult[]> {
  const keys = Object.keys(registry).sort();
  if (keys.length === 0) {
    return [
      {
        id: "provider",
        status: "skip",
        detail: "no embedding models configured (embeddingModels empty) — ks create/search answer 400 until one is added",
      },
    ];
  }
  const out: StepResult[] = [];
  for (const key of keys) {
    const entry = registry[key]!;
    const url = normalizeUrl(entry.url);
    const model = entry.model ?? key;
    const tags = entry.provider === "ollama" ? await fetchOllamaTags(url) : await fetchOpenaiModels(url, entry.apiKey ?? "");
    if ("error" in tags) {
      out.push({
        id: "provider",
        status: "fail",
        detail: `${entry.provider} provider for model '${key}' not reachable at ${url} — ${tags.error}`,
      });
      continue;
    }
    if (!tags.names.some((n) => modelMatches(n, model))) {
      if (entry.provider === "openai") {
        // advisory list — the model may still serve embeddings (nano-gpt
        // lists embedding models elsewhere); a real failure surfaces loudly
        // at first use / check probe=1
        out.push({
          id: "provider",
          status: "warn",
          detail: `${entry.provider} provider for model '${key}' reachable at ${url} — model '${model}' not in the (advisory) /models list`,
        });
      } else {
        out.push({
          id: "provider",
          status: "fail",
          detail: `model '${model}' (registry key '${key}') not found at ${url} — run: ollama pull ${model}`,
        });
      }
      continue;
    }
    out.push({
      id: "provider",
      status: "ok",
      detail: `${entry.provider} reachable at ${url} (model '${key}' -> '${model}', ${tags.names.length} model(s) listed)`,
    });
  }
  return out;
}

// ---- step 6: schema init ---------------------------------------------------

export async function runSchemaInit(): Promise<StepResult> {
  try {
    const r = await initSchema();
    const bits: string[] = [];
    if (r.seededAdmin) bits.push("admin seeded");
    if (r.repaired.length > 0) bits.push(`entry tables repaired: ${r.repaired.join(", ")}`);
    return {
      id: "schema",
      status: "ok",
      detail: `schema ready (schema '${r.schema}'${bits.length ? ` — ${bits.join(", ")}` : ""})`,
    };
  } catch (err) {
    return { id: "schema", status: "fail", detail: `schema init failed — ${errMsg(err)}` };
  }
}

// ---- boot orchestration ----------------------------------------------------

function mark(status: CheckStatus): string {
  return status === "ok" ? "✔" : status === "warn" ? "⚠" : status === "skip" ? "−" : "✘";
}

export interface BootDeps {
  logger: AppLogger;
  config: {
    databaseUrl: string;
    embeddingModels: Record<string, EmbeddingModelEntry>;
    strictStartup: boolean;
  };
}

export interface BootFailure {
  step: string;
  detail: string;
}

/** Run startup checks 2-6. Returns first fatal failure, or undefined when all passed. */
export async function runStartupChecks(deps: BootDeps): Promise<BootFailure | undefined> {
  const { logger } = deps;
  const log = (r: StepResult) => {
    if (r.status === "fail") logger.error(`${mark(r.status)} ${r.id}: ${r.detail}`);
    else logger.info(`${mark(r.status)} ${r.id}: ${r.detail}`);
  };

  // 2. Node >= 20
  const node = checkNode();
  log(node);
  if (node.status === "fail") return { step: node.id, detail: node.detail };

  // 3. Postgres connect (5 s) — fatal
  const pgCheck = await checkPostgres(deps.config.databaseUrl);
  log(pgCheck.result);
  if (pgCheck.result.status === "fail" || !pgCheck.client) {
    return { step: "postgres", detail: pgCheck.result.detail };
  }
  const client = pgCheck.client;

  try {
    // 4. pgvector — warn below 0.5.0, fail when missing (boot may install the
    //  trusted extension first, as check does)
    const vector = await checkPgvector(client, { installIfMissing: true });
    log(vector);
    if (vector.status === "fail") return { step: "pgvector", detail: vector.detail };

    // 5. embedding registry (v3) — one check per embeddingModels entry;
    //    non-fatal warnings unless strictStartup; skipped when the registry
    //    is empty (ks create/search answer 400 until an entry is added)
    const providerResults = await checkEmbeddingRegistry(deps.config.embeddingModels);
    for (const r of providerResults) {
      log(r);
      if (r.status === "fail") {
        if (deps.config.strictStartup) {
          return { step: "provider", detail: `${r.detail} (strictStartup)` };
        }
        logger.warn(`${mark("warn")} ${r.id}: ${r.detail} — continuing (set strictStartup to make this fatal)`);
      }
    }

    // 6. schema init — fatal
    const schema = await runSchemaInit();
    log(schema);
    if (schema.status === "fail") return { step: "schema", detail: schema.detail };
  } finally {
    try {
      await client.end();
    } catch {
      /* ignore */
    }
  }
  return undefined;
}

// re-export for routes/system.ts (step 9 builds the full suite on these)
export { fetchOllamaTags, fetchOpenaiModels };

