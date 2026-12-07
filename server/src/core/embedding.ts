import { normalizeUrl } from "../config.js";

// Embedding providers :
// src/ollama.ts generalized behind one interface — two
// implementations (ollama, openai-compatible), chosen per ks. Adapted from
// C:/Code//src/ollama.ts (embed/embedBatch/probe shapes kept
// recognizable); provider dispatch, the openai client and loud dimension
// enforcement are added.
//
// Failure taxonomy : NETWORK-LEVEL failures (cannot connect, DNS,
// timeout) are eligible for the `auto` search mode's keyword fallback
// (step 5); everything else fails LOUDLY — HTTP error status, missing or
// invalid API key, missing model, malformed response, dimension mismatch.
// Nothing here ever degrades silently.
//
// This module stays pg-free (imports only pure config helpers) so provider
// unit tests can import it without opening sockets (see the NOTE in
// test/db.test.ts).

export type EmbeddingProvider = "ollama" | "openai";

/** Why a provider call failed — only "network" is auto-fallback-eligible . */
export type EmbeddingFailureKind = "network" | "http" | "config" | "model" | "dim" | "response";

export class EmbeddingError extends Error {
  public readonly kind: EmbeddingFailureKind;
  public readonly status?: number;
  /** True only for network-level failures (connection refused, DNS, timeout). */
  public readonly unreachable: boolean;

  constructor(message: string, kind: EmbeddingFailureKind = "http", status?: number) {
    super(message);
    this.name = "EmbeddingError";
    this.kind = kind;
    this.status = status;
    this.unreachable = kind === "network";
  }
}

export function isEmbeddingError(err: unknown): err is EmbeddingError {
  return err instanceof EmbeddingError;
}

/**
 * Network-level failure only — the `auto` search mode may fall back to
 * keyword for these . HTTP error statuses, missing/invalid keys, missing
 * models and dimension mismatches are loud failures, never fallback-eligible.
 */
export function isNetworkLevelFailure(err: unknown): boolean {
  return isEmbeddingError(err) && err.kind === "network";
}

/**
 * Provider model-tag match (moved here from startup.ts so probe and boot
 * check share one implementation; startup.ts re-exports it).
 */
export function modelMatches(tag: string, wanted: string): boolean {
  if (tag === wanted) return true;
  if (wanted.includes(":")) return false;
  return tag === `${wanted}:latest`;
}

// ---- provider config --------------------------------------------------------

export interface EmbedderConfig {
  provider: EmbeddingProvider;
  /** Provider base URL — trailing slashes are normalized away. */
  url: string;
  /** OpenAI-compatible providers only; a missing key is a loud config failure. */
  apiKey?: string | null;
}

/** Default per-request timeout (task contract: 10 s; callers may raise it). */
export const DEFAULT_EMBED_TIMEOUT_MS = 10_000;
/** Default batch size (: embeddings are batched with batchSize default 32). */
export const DEFAULT_BATCH_SIZE = 32;

/** The text embedded by every dimension probe (ks create, /v1/system/check probe=1). */
export const PROBE_INPUT = "gresy dimension probe";
const MAX_ERROR_BODY = 300;

function baseUrl(cfg: EmbedderConfig): string {
  return normalizeUrl(cfg.url);
}

function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Remove any known secret from provider error text before it can reach a message/log . */
function scrub(text: string, secrets: (string | undefined)[]): string {
  let out = text;
  for (const s of secrets) {
    if (s && s.length >= 8) out = out.split(s).join("[redacted]");
  }
  return out;
}

function requireApiKey(cfg: EmbedderConfig): string {
  const key = (cfg.apiKey ?? "").trim();
  if (!key) {
    throw new EmbeddingError(
      `missing API key for the openai-compatible embedding provider at ${baseUrl(cfg)} — set apiKey on the knowledge source or embeddingApiKey in config`,
      "config",
    );
  }
  return key;
}

// ---- HTTP plumbing ----------------------------------------------------------

/**
 * POST JSON. Any fetch rejection (DNS, connection refused/TLS, abort/timeout)
 * is exactly the network-level class : HTTP error responses arrive as a
 * normal Response instead and are handled below as loud non-network errors.
 */
async function postJson(
  url: string,
  payload: unknown,
  headers: Record<string, string>,
  timeoutMs: number,
  model: string,
): Promise<Response> {
  let res: Response;
  try {
    res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    // The model is part of the message: a network-level reason reaches the
    // caller verbatim (search `auto` fallback, feed job errors, probe results),
    // and "which embedding model failed" must never need guessing.
    throw new EmbeddingError(`cannot reach embedding provider for model '${model}' at ${url} (${errMsg(err)})`, "network");
  }
  return res;
}

async function errorFromResponse(
  res: Response,
  url: string,
  secrets: (string | undefined)[] = [],
  hint?: string,
): Promise<EmbeddingError> {
  const raw = await res.text().catch(() => "");
  const body = scrub(raw.replace(/\s+/g, " ").trim(), secrets).slice(0, MAX_ERROR_BODY);
  return new EmbeddingError(
    `provider returned ${res.status} for ${url}${body ? `: ${body}` : ""}${hint ? ` (${hint})` : ""}`,
    "http",
    res.status,
  );
}

async function readJsonObject(res: Response, url: string): Promise<Record<string, unknown>> {
  let parsed: unknown;
  try {
    parsed = await res.json();
  } catch (err) {
    throw new EmbeddingError(`invalid JSON from ${url} (${errMsg(err)})`, "response", res.status);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new EmbeddingError(`unexpected response shape from ${url} — expected a JSON object`, "response", res.status);
  }
  return parsed as Record<string, unknown>;
}

/** Response-shape validation: exactly expectedCount rows of finite numbers. */
function validateVectors(raw: unknown, url: string, expectedCount: number): number[][] {
  if (!Array.isArray(raw) || raw.length !== expectedCount) {
    throw new EmbeddingError(
      `unexpected response shape from ${url} — got ${Array.isArray(raw) ? raw.length : "no"} embeddings for ${expectedCount} input(s)`,
      "response",
    );
  }
  const out: number[][] = [];
  for (const row of raw) {
    if (!Array.isArray(row) || row.length === 0 || !row.every((n) => typeof n === "number" && Number.isFinite(n))) {
      throw new EmbeddingError(
        `unexpected response shape from ${url} — embeddings must be non-empty arrays of finite numbers`,
        "response",
      );
    }
    out.push(row as number[]);
  }
  return out;
}

/**
 * Loud dimension enforcement : all vectors in one response share a
 * length, and a per-ks expected dim is never silently violated.
 */
export function assertDimensions(
  vectors: number[][],
  expectedDim: number | undefined,
  ctx: { provider: string; model: string },
): void {
  if (vectors.length === 0) return;
  const got = vectors[0]!.length;
  for (const v of vectors) {
    if (v.length !== got) {
      throw new EmbeddingError(
        `provider returned inconsistent embedding dimensions (${got} vs ${v.length}) for ${ctx.provider} model '${ctx.model}'`,
        "response",
      );
    }
  }
  if (expectedDim !== undefined && got !== expectedDim) {
    throw new EmbeddingError(
      `embedding dimension mismatch: ${ctx.provider} model '${ctx.model}' returned ${got}-dim vectors but this knowledge source expects ${expectedDim} — ` +
        "provider/model/dim are immutable per ks, refusing to store (delete and recreate the ks to change the model)",
      "dim",
    );
  }
}

// ---- ollama (ollama.ts, kept recognizable) ---------------------------

async function embedOllama(cfg: EmbedderConfig, model: string, inputs: string[], timeoutMs: number): Promise<number[][]> {
  const url = `${baseUrl(cfg)}/api/embed`;
  const res = await postJson(url, { model, input: inputs }, {}, timeoutMs, model);
  if (res.status === 404) {
    // older Ollama servers only know the legacy single-prompt endpoint
    return embedOllamaLegacy(cfg, model, inputs, timeoutMs);
  }
  if (!res.ok) throw await errorFromResponse(res, url);
  const data = await readJsonObject(res, url);
  if (typeof data.error === "string" && data.error) {
    throw new EmbeddingError(`Ollama error: ${data.error}`, "response", res.status);
  }
  return validateVectors(data.embeddings, url, inputs.length);
}

async function embedOllamaLegacy(
  cfg: EmbedderConfig,
  model: string,
  inputs: string[],
  timeoutMs: number,
): Promise<number[][]> {
  const url = `${baseUrl(cfg)}/api/embeddings`;
  const out: number[][] = [];
  for (const prompt of inputs) {
    const res = await postJson(url, { model, prompt }, {}, timeoutMs, model);
    if (!res.ok) throw await errorFromResponse(res, url);
    const data = await readJsonObject(res, url);
    if (typeof data.error === "string" && data.error) {
      throw new EmbeddingError(`Ollama error: ${data.error}`, "response", res.status);
    }
    // legacy shape: { embedding: number[] } — one vector per call
    if (Array.isArray(data.embedding)) {
      out.push(...validateVectors([data.embedding], url, 1));
    } else if (Array.isArray(data.embeddings)) {
      out.push(...validateVectors(data.embeddings, url, 1));
    } else {
      throw new EmbeddingError(`unexpected response shape from ${url} — expected { embedding: number[] }`, "response", res.status);
    }
  }
  return out;
}

// ---- openai-compatible (nano-gpt.com is the reference target) ----------------

async function embedOpenai(cfg: EmbedderConfig, model: string, inputs: string[], timeoutMs: number): Promise<number[][]> {
  const key = requireApiKey(cfg);
  const url = `${baseUrl(cfg)}/embeddings`;
  const res = await postJson(url, { model, input: inputs }, { authorization: `Bearer ${key}` }, timeoutMs, model);
  if (!res.ok) {
    throw await errorFromResponse(
      res,
      url,
      [key],
      res.status === 401 || res.status === 403 ? "check the API key (embeddingApiKey in config or apiKey on the ks)" : undefined,
    );
  }
  const data = await readJsonObject(res, url);
  if (data.error !== undefined) {
    // some OpenAI-compatible servers report errors with a 200 status
    const errObj = data.error as { message?: unknown } | null;
    const message = typeof errObj?.message === "string" ? errObj.message : JSON.stringify(data.error);
    throw new EmbeddingError(
      `embedding provider error at ${url}: ${scrub(message, [key]).slice(0, MAX_ERROR_BODY)}`,
      "response",
      res.status,
    );
  }
  const rows = data.data;
  if (!Array.isArray(rows)) {
    throw new EmbeddingError(`unexpected response shape from ${url} — expected { data: [{ index, embedding }] }`, "response", res.status);
  }
  // one row per input, ordered by `index` when the server sends it; rows
  // without an index keep their arrival order (stable)
  const ordered = rows
    .map((row, arrival) => {
      const index = typeof (row as { index?: unknown } | null)?.index === "number" ? (row as { index: number }).index : arrival;
      return { index, arrival, embedding: (row as { embedding?: unknown } | null)?.embedding };
    })
    .sort((a, b) => a.index - b.index || a.arrival - b.arrival)
    .map((e) => e.embedding);
  return validateVectors(ordered, url, inputs.length);
}

// ---- public surface ----------------------------------------------------------

export interface EmbedOpts {
  /** Per-request timeout; default DEFAULT_EMBED_TIMEOUT_MS (10 s). */
  timeoutMs?: number;
  /** Per-ks immutable dim — a mismatch fails LOUDLY, never silently . */
  expectedDim?: number;
}

/** Embed inputs with one provider call (`embed` shape). */
export async function embed(cfg: EmbedderConfig, model: string, inputs: string[], opts: EmbedOpts = {}): Promise<number[][]> {
  if (inputs.length === 0) return [];
  if (!model) throw new EmbeddingError("embedding model is required", "config");
  const timeoutMs = opts.timeoutMs ?? DEFAULT_EMBED_TIMEOUT_MS;
  const vectors = cfg.provider === "ollama"
    ? await embedOllama(cfg, model, inputs, timeoutMs)
    : await embedOpenai(cfg, model, inputs, timeoutMs);
  assertDimensions(vectors, opts.expectedDim, { provider: cfg.provider, model });
  return vectors;
}

export interface EmbedBatchOpts extends EmbedOpts {
  /** Inputs per provider call (default 32). */
  batchSize?: number;
  /** Cumulative progress callback (parity) for feed jobs (step 4). */
  onProgress?: (done: number, total: number) => void;
}

/** Embed inputs in batches (`embedBatch` shape); batches run sequentially. */
export async function embedBatch(
  cfg: EmbedderConfig,
  model: string,
  inputs: string[],
  opts: EmbedBatchOpts = {},
): Promise<number[][]> {
  const batchSize = Math.max(1, opts.batchSize ?? DEFAULT_BATCH_SIZE);
  const out: number[][] = [];
  let done = 0;
  // expectedDim pins every batch; without one the first batch sets the
  // reference so later batches cannot silently drift to another dimension
  let referenceDim = opts.expectedDim;
  for (let i = 0; i < inputs.length; i += batchSize) {
    const batch = inputs.slice(i, i + batchSize);
    const vectors = await embed(cfg, model, batch, { timeoutMs: opts.timeoutMs, expectedDim: referenceDim });
    if (referenceDim === undefined && vectors.length > 0) referenceDim = vectors[0]!.length;
    out.push(...vectors);
    done += batch.length;
    opts.onProgress?.(done, inputs.length);
  }
  return out;
}

/** The provider's model list: Ollama `/api/tags` names or openai `/models` ids. */
export async function listModels(cfg: EmbedderConfig, timeoutMs = DEFAULT_EMBED_TIMEOUT_MS): Promise<string[]> {
  const url = cfg.provider === "ollama" ? `${baseUrl(cfg)}/api/tags` : `${baseUrl(cfg)}/models`;
  const headers: Record<string, string> = { accept: "application/json" };
  if (cfg.provider === "openai") headers.authorization = `Bearer ${requireApiKey(cfg)}`;
  let res: Response;
  try {
    res = await fetch(url, { headers, signal: AbortSignal.timeout(timeoutMs) });
  } catch (err) {
    throw new EmbeddingError(`cannot reach ${cfg.provider} at ${url} (${errMsg(err)})`, "network");
  }
  if (!res.ok) throw await errorFromResponse(res, url, [cfg.apiKey ?? undefined]);
  const data = await readJsonObject(res, url);
  const list = cfg.provider === "ollama" ? (data as { models?: unknown }).models : (data as { data?: unknown }).data;
  if (!Array.isArray(list)) {
    throw new EmbeddingError(`unexpected response shape from ${url} — expected a model list`, "response", res.status);
  }
  return list
    .map((m) => {
      if (typeof m === "string") return m;
      if (m && typeof m === "object") {
        const o = m as Record<string, unknown>;
        const found = [o.name, o.model, o.id].find((v) => typeof v === "string" && v);
        return found as string | undefined;
      }
      return undefined;
    })
    .filter((v): v is string => Boolean(v));
}

// ---- probe (ks create today; /v1/system/check in step 9) ----------------------

export interface ProbeSuccess {
  ok: true;
  /** Detected embedding dimension (one probe embed call). */
  dim: number;
  /** False only when the provider listed models and none matched `model`. */
  modelAvailable: boolean;
  models: string[];
}

export interface ProbeFailure {
  ok: false;
  error: string;
  kind: EmbeddingFailureKind;
  status?: number;
}

export type ProbeResult = ProbeSuccess | ProbeFailure;

/**
 * Validate {provider, url, apiKey?, model}: list the provider's models, then
 * run one embed call to measure the dimension. Fails when the provider is
 * unreachable (network), answers with an HTTP error, the key is missing, or
 * the embed call itself is rejected by the provider.
 *
 * Model-list strictness differs by provider: Ollama's /api/tags IS the model
 * registry, so a missing model fails loudly there. For openai the /models
 * list is advisory only — nano-gpt (the reference target) lists embedding
 * models at /embedding-models, not /models — so the embed call is the
 * authoritative validation and a bogus model surfaces the provider's own
 * "invalid model" error, loudly.
 */
export async function probeProvider(cfg: EmbedderConfig, model: string, opts: EmbedOpts = {}): Promise<ProbeResult> {
  try {
    const models = await listModels(cfg, opts.timeoutMs ?? DEFAULT_EMBED_TIMEOUT_MS);
    const modelAvailable = models.some((tag) => modelMatches(tag, model));
    if (models.length > 0 && !modelAvailable && cfg.provider === "ollama") {
      const shown = models.slice(0, 12).join(", ");
      return {
        ok: false,
        kind: "model",
        error: `model '${model}' is not available on ollama at ${baseUrl(cfg)} (available: ${shown}${models.length > 12 ? ", …" : ""})`,
      };
    }
    const vectors = await embed(cfg, model, [PROBE_INPUT], opts);
    const dim = vectors[0]?.length ?? 0;
    if (dim === 0) {
      return { ok: false, kind: "response", error: `empty embedding returned for model '${model}' at ${baseUrl(cfg)}` };
    }
    return { ok: true, dim, modelAvailable: models.length === 0 ? true : modelAvailable, models };
  } catch (err) {
    if (isEmbeddingError(err)) return { ok: false, error: err.message, kind: err.kind, status: err.status };
    return { ok: false, error: errMsg(err), kind: "response" };
  }
}
