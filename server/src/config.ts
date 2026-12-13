import { readFile } from "node:fs/promises";
import { homedir, platform } from "node:os";
import { join } from "node:path";
import { parse as parseJsoncText } from "jsonc-parser";
import { z } from "zod";
import { EmbeddingError } from "./core/embedding.js";

// ---- shape (env-first override semantics,
// rewritten for gresy ) --------------------------------------

// Default (no config, no env): the DEV database. Production pins its own
// databaseUrl in the config file; tests point GRESY_DATABASE_URL at gresy_test.
export const DEFAULT_DATABASE_URL = "postgresql://gresy:gresy@localhost/gresy_dev";
export const DEFAULT_EMBEDDING_URL = "http://localhost:11434";

export const DatabaseSchema = z
  .string()
  .regex(
    /^[a-z][a-z0-9_]{0,62}$/,
    "must match ^[a-z][a-z0-9_]{0,62}$ (lowercase letter, then lowercase/digits/underscore; max 63 chars — Postgres identifier limit)",
  );

export const AliasSlug = z
  .string()
  .regex(/^[a-z0-9]+(-[a-z0-9]+)*$/, "must match ^[a-z0-9]+(-[a-z0-9]+)*$")
  .refine((s) => s.length >= 1 && s.length <= 20, "must be 1-20 characters");

export const UrlShape = z
  .string()
  .refine((s) => {
    try {
      const u = new URL(s);
      return u.protocol === "http:" || u.protocol === "https:";
    } catch {
      return false;
    }
  }, "must be an absolute http(s) URL")
  .transform(normalizeUrl);

// ---- embedding model registry (one config, N models) -------------------------

/**
 * One embedding model entry: HOW to reach a provider and WHAT the model
 * serves. The map key is the LOGICAL name — stored in ks.embedding_model,
 * shown to MCP agents — so the same vectors are addressable regardless of
 * which provider serves them (Ollama "bge-m3" vs openai "BAAI/bge-m3" both
 * register under the key "bge-m3").
 */
export const EmbeddingModelEntrySchema = z
  .object({
    provider: z.enum(["ollama", "openai"]),
    url: UrlShape,
    apiKey: z.string().default(""),
    /** Provider-side model name; omitted = the logical key itself (the Ollama case). */
    model: z.string().min(1).max(200).optional(),
    /** Declared embedding dimension (the ks entry tables are vector(dim)). */
    dim: z.number().int().min(1).max(16000),
  })
  .strict();

export type EmbeddingModelEntry = z.infer<typeof EmbeddingModelEntrySchema>;

/** Keys are logical model names: slug-ish, 1-100 chars, unique per map. */
export const EmbeddingModelKey = z.string().min(1).max(100).regex(/^[a-zA-Z0-9][a-zA-Z0-9._:-]*$/, "must be letters/digits/._- starting with a letter or digit");

const EmbeddingModelsMap = z.record(EmbeddingModelKey, EmbeddingModelEntrySchema);

/** env GRESY_EMBEDDING_MODELS (JSON object) overrides the file map wholesale. */
const EmbeddingModelsSchema = z.preprocess(
  (v) => {
    if (typeof v === "string") {
      const text = v.trim();
      if (text === "") return undefined;
      try {
        return JSON.parse(text);
      } catch {
        return new ConfigError("GRESY_EMBEDDING_MODELS", `GRESY_EMBEDDING_MODELS is not valid JSON: ${(v as string).slice(0, 80)}`);
      }
    }
    return v;
  },
  EmbeddingModelsMap.optional(),
);

// ---- chat (home page web chat) ------------------------------------------------

/**
 * The chat LLM: same entry shape as an embeddingModels registry entry but
 * WITHOUT dim, and model is REQUIRED (it is the object's own field, not a
 * registry key). Provider semantics reuse the embedding conventions:
 *   ollama -> {url}/api/chat (no auth header)
 *   openai -> {url}/chat/completions + Authorization: Bearer <apiKey>
 *             (apiKey required for openai, ignored for ollama, never logged)
 */
export const ChatModelSchema = z
  .object({
    provider: z.enum(["ollama", "openai"]),
    url: UrlShape,
    apiKey: z.string().default(""),
    model: z.string().min(1).max(200),
  })
  .strict()
  .refine((m) => m.provider !== "openai" || m.apiKey.trim() !== "", {
    message: "apiKey is required for the openai provider",
    path: ["apiKey"],
  });

export type ChatModel = z.infer<typeof ChatModelSchema>;

/**
 * The `chat` section — every web-chat setting under one roof. Optional: absent
 * (or enabled=false) = the feature is off and the home page renders as today.
 * historyLength counts transcript ENTRIES (messages) sent back to the LLM:
 * default 6 = the last 3 questions + their 3 answers; 0 = every question
 * standalone.
 */
export const ChatSectionSchema = z
  .object({
    enabled: z.boolean().default(false),
    chatModel: ChatModelSchema.optional(),
    anonymousChat: z.boolean().default(false),
    historyLength: z.number().int().min(0).max(100).default(6),
    // Which retrieval strategy every chat request uses: "rag" (default) = one
    // hybrid search per selected ks, context injected into the prompt;
    // "tools" = the five read-only MCP operations as model-callable tools
    // (needs a tool-capable model). Server-side only — the client cannot
    // choose per request (removed the UI toggle: mode is an instance setting).
    mode: z.enum(["rag", "tools"]).default("rag"),
  })
  .strict()
  .refine((c) => !c.enabled || c.chatModel !== undefined, {
    message: "chat.enabled requires chat.chatModel",
    path: ["chatModel"],
  });

export type ChatSection = z.infer<typeof ChatSectionSchema>;

export class ConfigError extends Error {
  /** The offending config field / env var name (e.g. "databaseSchema", "GRESY_CONFIG"). */
  public readonly field: string;
  constructor(
    field: string,
    message: string,
  ) {
    super(message);
    this.name = "ConfigError";
    this.field = field;
  }
}

// ---- the built-in zero-config default registry -------------------------------

export const DEFAULT_EMBEDDING_MODEL = "nomic-embed-text";

/**
 * The registry when config omits embeddingModels AND no GRESY_EMBEDDING_MODELS
 * is set: the zero-config quickstart (Ollama on localhost) keeps working. File
 * or env config REPLACES it wholesale (12-factor, same as every other field).
 */
export const DEFAULT_EMBEDDING_MODELS: Record<string, EmbeddingModelEntry> = {
  [DEFAULT_EMBEDDING_MODEL]: {
    provider: "ollama",
    url: DEFAULT_EMBEDDING_URL,
    apiKey: "",
    dim: 768,
  },
};

export const ConfigSchema = z.object({
  databaseUrl: z.string().min(1).default(DEFAULT_DATABASE_URL),
  // Postgres schema (namespace) holding every table — a separate validated
  // field next to databaseUrl, never encoded into the connection string (v2,
  // : replaces the old tablePrefix).
  databaseSchema: DatabaseSchema.default("public"),
  // The embedding model registry (v3: one config, N models). Keyed by LOGICAL
  // model name (stored in ks.embedding_model); each entry carries provider,
  // base URL, optional API key, optional provider-side model name and the
  // declared dimension. Unset everywhere = the built-in nomic-embed-text
  // (ollama, localhost) default below.
  embeddingModels: EmbeddingModelsSchema.optional(),
  port: z.number().int().min(1).max(65535).default(8080),
  host: z
    .string()
    .min(1)
    .refine((h) => !/[\s/\\]/.test(h), "must be a hostname, IP address or interface (no whitespace or slashes)")
    .default("::"),
  searchMode: z.enum(["auto", "hybrid", "vector", "keyword"]).default("auto"),
  // MCP endpoint discovery (GET /mcp): "off" = no directory (404), "public" =
  // public ks for anonymous callers + every accessible ks for authenticated
  // ones (the default: non-public aliases stay invisible to anonymous
  // callers), "all" = every ks for everyone (perimeter-protected instances).
  mcpDiscovery: z.enum(["off", "public", "all"]).default("public"),
  // Home page web chat. Absent = feature off. env GRESY_CHAT (JSON object)
  // replaces the section wholesale; granular GRESY_CHAT_* vars layer on top.
  chat: ChatSectionSchema.optional(),
  strictStartup: z.boolean().default(false),
  // Directory of the built SPA (ui/dist). Unset = API-only (the server still
  // ships no frontend code; this only points it at a build). Relative paths
  // resolve against the working directory.
  uiDist: z.string().default(""),
  jwtSecret: z.string().min(1).optional(),
  logFile: z.string().default(""),
  logLevel: z.enum(["trace", "debug", "info", "warn", "error", "fatal"]).default("info"),
  logMaxSize: z.number().int().min(1024).default(10485760),
  logMaxFiles: z.number().int().min(1).max(100).default(5),
});

export type Config = z.infer<typeof ConfigSchema>;
export type RawConfig = Partial<Record<keyof Config, unknown>>;

export function normalizeUrl(url: string): string {
  return url.replace(/\/+$/, "");
}

export function parseStrictStartup(raw: string | undefined): boolean | ConfigError {
  if (raw === undefined) return true; // unset, keep default
  const v = raw.trim().toLowerCase();
  if (v === "1" || v === "true" || v === "yes" || v === "on") return true;
  if (v === "0" || v === "false" || v === "no" || v === "off" || v === "") return false;
  return new ConfigError("GRESY_STRICT_STARTUP", `GRESY_STRICT_STARTUP='${raw}' is not a boolean (use 1/true/yes/on or 0/false/no/off)`);
}

/** Boolean env parsing shared by the GRESY_CHAT_* flags (unset = undefined, keep default). */
function parseEnvBoolean(name: string, raw: string): boolean | ConfigError {
  const v = raw.trim().toLowerCase();
  if (v === "1" || v === "true" || v === "yes" || v === "on") return true;
  if (v === "0" || v === "false" || v === "no" || v === "off" || v === "") return false;
  return new ConfigError(name, `${name}='${raw}' is not a boolean (use 1/true/yes/on or 0/false/no/off)`);
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

export function platformConfigPath(): string {
  if (platform() === "win32") {
    return join(process.env.APPDATA ?? join(homedir(), "AppData", "Roaming"), "gresy");
  }
  return join(process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "gresy");
}

/** Platform config DIRECTORY — configCandidates() joins the filenames (config.jsonc, config.json) onto this. */
export function platformLogFile(): string {
  if (platform() === "win32") {
    return join(process.env.LOCALAPPDATA ?? join(homedir(), "AppData", "Local"), "gresy", "logs", "gresy.log");
  }
  return join(process.env.XDG_STATE_HOME ?? join(homedir(), ".local", "state"), "gresy", "gresy.log");
}

/** 1-based { line, column } for a string offset (used in JSONC error messages). */
function offsetToLineColumn(text: string, offset: number): { line: number; column: number } {
  const clamped = Math.max(0, Math.min(offset, text.length));
  let line = 1;
  let column = 1;
  for (let i = 0; i < clamped; i++) {
    if (text.charCodeAt(i) === 10 /* \n */) {
      line++;
      column = 1;
    } else {
      column++;
    }
  }
  return { line, column };
}

/** Parse JSONC (comments + trailing commas; plain JSON is valid JSONC). Throws ConfigError naming the file. */
export function parseJsonc(text: string, path: string): unknown {
  const errors: import("jsonc-parser").ParseError[] = [];
  const parsed = parseJsoncText(text, errors, { allowTrailingComma: true });
  if (errors.length > 0 || parsed === undefined) {
    const first = errors[0];
    const { line, column } = offsetToLineColumn(text, first?.offset ?? 0);
    const detail = first ? `parse error at line ${line}, column ${column}` : "empty document";
    throw new ConfigError(path, `config file ${path} is not valid JSONC: ${detail}`);
  }
  if (!isRecord(parsed)) {
    throw new ConfigError(path, `config file ${path} must contain a JSON object`);
  }
  return parsed;
}

/**
 * Ordered config file candidates: explicit GRESY_CONFIG path wins alone (no
 * fallback); otherwise per location config.jsonc first, then config.json
 * (v2), working directory before the platform dir. platformConfigPath()
 * supplies the platform config DIRECTORY (.../gresy), so the two platform
 * candidates are .../gresy/config.jsonc and .../gresy/config.json.
 */
export function configCandidates(explicitPath: string | undefined, cwd: string = process.cwd()): string[] {
  if (explicitPath) return [explicitPath];
  const platform = platformConfigPath();
  return [
    join(cwd, "config.jsonc"),
    join(cwd, "config.json"),
    join(platform, "config.jsonc"),
    join(platform, "config.json"),
  ];
}

// Test hook: configCandidates is swappable so tests can hide the platform
// config location (a developer machine legitimately has one, and tests that
// assert "no file" defaults must not depend on it). loadConfig() resolves
// every candidate list through this binding.
let candidatesImpl = configCandidates;

/** Swap the candidate resolver (tests only); the returned fn restores it. */
export function __setConfigCandidatesForTest(impl: typeof configCandidates): () => void {
  candidatesImpl = impl;
  return () => {
    candidatesImpl = configCandidates;
  };
}

/** Restore the real candidate resolver (tests only). */
export function __resetConfigCandidatesForTest(): void {
  candidatesImpl = configCandidates;
}

async function readConfigFile(explicitPath: string | undefined, cwd: string): Promise<{ raw: RawConfig; path?: string }> {
  for (const path of candidatesImpl(explicitPath, cwd)) {
    let text: string;
    try {
      text = await readFile(path, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        if (explicitPath) {
          throw new ConfigError("GRESY_CONFIG", `GRESY_CONFIG='${path}' does not exist`);
        }
        continue; // default locations may be absent
      }
      throw new ConfigError(path, `cannot read config file ${path}: ${(err as Error).message}`);
    }
    const parsed = parseJsonc(text, path);
    return { raw: parsed as RawConfig, path };
  }
  return { raw: {} }; // no file anywhere: all defaults apply 
}

const ENV_MAP: Partial<Record<keyof Config, string>> = {
  databaseUrl: "GRESY_DATABASE_URL",
  databaseSchema: "GRESY_DATABASE_SCHEMA",
  embeddingModels: "GRESY_EMBEDDING_MODELS",
  port: "GRESY_PORT",
  host: "GRESY_HOST",
  searchMode: "GRESY_SEARCH_MODE",
  mcpDiscovery: "GRESY_MCP_DISCOVERY",
  strictStartup: "GRESY_STRICT_STARTUP",
  uiDist: "GRESY_UI_DIST",
  jwtSecret: "GRESY_JWT_SECRET",
  logFile: "GRESY_LOG_FILE",
  logLevel: "GRESY_LOG_LEVEL",
  logMaxSize: "GRESY_LOG_MAX_SIZE",
  logMaxFiles: "GRESY_LOG_MAX_FILES",
};

/** String-typed overrides (booleans parsed separately; searchMode stays a string and is enum-validated by the schema). */
const STRING_KEYS = new Set<keyof Config>([
  "databaseUrl", "databaseSchema", "embeddingModels", "host", "searchMode", "mcpDiscovery", "uiDist", "jwtSecret", "logFile",
]);
const NUMBER_KEYS = new Set<keyof Config>(["port", "logMaxSize", "logMaxFiles"]);

export function envOverrides(env: NodeJS.ProcessEnv = process.env): RawConfig {
  const out: RawConfig = {};
  for (const [key, envName] of Object.entries(ENV_MAP) as [keyof Config, string][]) {
    const raw = env[envName];
    if (raw === undefined) continue;
    if (STRING_KEYS.has(key)) out[key] = raw;
    else if (NUMBER_KEYS.has(key)) {
      const n = Number(raw);
      out[key] = raw.trim() === "" || Number.isNaN(n) ? new ConfigError(String(key), `${envName}='${raw}' is not a number`) : n;
    } else if (key === "strictStartup") {
      out[key] = parseStrictStartup(raw);
    }
  }
  const chat = chatEnvOverrides(env);
  if (chat !== undefined) out.chat = chat;
  return out;
}

/**
 * Chat env overrides: GRESY_CHAT (JSON object) replaces the whole file section
 * wholesale (like GRESY_EMBEDDING_MODELS); the granular GRESY_CHAT_ENABLED /
 * GRESY_CHAT_MODEL (JSON) / GRESY_CHAT_ANONYMOUS / GRESY_CHAT_HISTORY_LENGTH /
 * GRESY_CHAT_MODE layer field by field on top of it. Unset everywhere =
 * undefined (keep the file value). Parse failures travel as ConfigError values
 * and throw in validate(), like the other malformed booleans/numbers.
 */
function chatEnvOverrides(env: NodeJS.ProcessEnv): Record<string, unknown> | ConfigError | undefined {
  let section: Record<string, unknown> | undefined;
  const rawWhole = env.GRESY_CHAT;
  if (rawWhole !== undefined && rawWhole.trim() !== "") {
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawWhole);
    } catch {
      return new ConfigError("GRESY_CHAT", `GRESY_CHAT is not valid JSON: ${rawWhole.slice(0, 80)}`);
    }
    if (!isRecord(parsed)) {
      return new ConfigError("GRESY_CHAT", "GRESY_CHAT must be a JSON object");
    }
    section = { ...parsed };
  }

  const enabled = env.GRESY_CHAT_ENABLED;
  if (enabled !== undefined) {
    const v = parseEnvBoolean("GRESY_CHAT_ENABLED", enabled);
    if (v instanceof ConfigError) return v;
    section = { ...(section ?? {}), enabled: v };
  }

  const modelRaw = env.GRESY_CHAT_MODEL;
  if (modelRaw !== undefined && modelRaw.trim() !== "") {
    let parsed: unknown;
    try {
      parsed = JSON.parse(modelRaw);
    } catch {
      return new ConfigError("GRESY_CHAT_MODEL", `GRESY_CHAT_MODEL is not valid JSON: ${modelRaw.slice(0, 80)}`);
    }
    section = { ...(section ?? {}), chatModel: parsed };
  }

  const anonymous = env.GRESY_CHAT_ANONYMOUS;
  if (anonymous !== undefined) {
    const v = parseEnvBoolean("GRESY_CHAT_ANONYMOUS", anonymous);
    if (v instanceof ConfigError) return v;
    section = { ...(section ?? {}), anonymousChat: v };
  }

  const history = env.GRESY_CHAT_HISTORY_LENGTH;
  if (history !== undefined) {
    const n = history.trim() === "" ? Number.NaN : Number(history);
    if (Number.isNaN(n)) {
      return new ConfigError("GRESY_CHAT_HISTORY_LENGTH", `GRESY_CHAT_HISTORY_LENGTH='${history}' is not a number`);
    }
    section = { ...(section ?? {}), historyLength: n };
  }

  const mode = env.GRESY_CHAT_MODE;
  if (mode !== undefined && mode.trim() !== "") {
    const v = mode.trim().toLowerCase();
    if (v !== "rag" && v !== "tools") {
      return new ConfigError("GRESY_CHAT_MODE", `GRESY_CHAT_MODE='${mode}' is not a chat mode (use rag or tools)`);
    }
    section = { ...(section ?? {}), mode: v };
  }

  return section;
}

export function validate(raw: RawConfig): Config {
  // ConfigError instances (bad env booleans/numbers, bad GRESY_CHAT* JSON) are
  // thrown first, before the schema can mis-report them
  for (const v of Object.values(raw)) {
    if (v instanceof ConfigError) throw v;
  }
  const pre = ConfigSchema.safeParse(raw);
  if (!pre.success) {
    const issue = pre.error.issues[0];
    const path = issue ? issue.path.join(".") || "(root)" : "(root)";
    // the chat section's cross-field rule reads exactly as documented
    if (issue?.message.startsWith("chat.")) throw new ConfigError(path, issue.message);
    throw new ConfigError(path, `invalid config field ${path}: ${issue ? issue.message : "invalid config"}`);
  }
  return pre.data;
}

/**
 * Resolve, validate and freeze the effective config. Throws ConfigError
 * naming the offending field. cwd = the directory the cwd-relative config
 * candidates resolve against (tests override it); the platform candidates
 * resolve through configCandidates() (indirection kept so tests can hide the
 * platform config file).
 */
export async function loadConfig(env: NodeJS.ProcessEnv = process.env, cwd: string = process.cwd()): Promise<Config> {
  const explicit = env.GRESY_CONFIG?.trim() || undefined;
  const { raw: fileRaw } = await readConfigFile(explicit, cwd);
  const envRaw = envOverrides(env);
  const merged: RawConfig = { ...fileRaw, ...envRaw };
  return validate(merged);
}

// ---- chat access ------------------------------------------------------------

/**
 * The `chat` section when web chat is usable, otherwise undefined — the one
 * switch every chat consumer (route, home page) reads: absent section or
 * enabled=false = the feature is off. The returned type carries a chatModel,
 * which the schema guarantees whenever enabled=true.
 */
export function chatConfig(): (ChatSection & { chatModel: ChatModel }) | undefined {
  const chat = config().chat;
  if (!chat || !chat.enabled || !chat.chatModel) return undefined;
  return chat as ChatSection & { chatModel: ChatModel };
}

// process-lifetime config (set once by main.ts right after loadConfig)
let current: Config | undefined;

export function setConfig(cfg: Config): void {
  current = cfg;
}

export function config(): Config {
  if (!current) throw new ConfigError("(root)", "config not loaded yet — call loadConfig() first");
  return current;
}

// ---- embedding registry access (v3: one config, N models) --------------------

/**
 * The effective registry: the configured map (file or GRESY_EMBEDDING_MODELS)
 * or the built-in zero-config default (nomic-embed-text @ ollama localhost).
 * Keys are logical model names (what ks.embedding_model stores).
 */
export function embeddingRegistry(): Record<string, EmbeddingModelEntry> {
  return config().embeddingModels ?? DEFAULT_EMBEDDING_MODELS;
}

/**
 * Resolve a ks's embedding settings by its stored LOGICAL model name. Every
 * runtime embedder (search, ingest, check) resolves through this one helper —
 * never forks the lookup . Throws EmbeddingError kind
 * "config" (never network) so callers cannot confuse a missing registry entry
 * with a dead provider: REST maps it to 502/400 loud, `auto` search does NOT
 * keyword-fallback it.
 */
export function resolveEmbeddingEntry(logicalModel: string): EmbeddingModelEntry & { key: string } {
  const registry = embeddingRegistry();
  const entry = registry[logicalModel];
  if (!entry) {
    const known = Object.keys(registry).sort().join(", ");
    throw new EmbeddingError(
      `no embedding configuration for model '${logicalModel}' (configured: ${known || "none"}) — ` +
        "add it to embeddingModels in config or create the ks with a configured model",
      "config",
    );
  }
  return { ...entry, key: logicalModel };
}

/** The provider-side model name for an entry (provider name = logical key when omitted). */
export function providerModelName(entry: { key: string; model?: string }): string {
  return entry.model ?? entry.key;
}

