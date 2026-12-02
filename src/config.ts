import { readFile } from "node:fs/promises";
import { homedir, platform } from "node:os";
import { join } from "node:path";
import { z } from "zod";

// ---- shape (copied from gresmcp config.ts: env-first override semantics,
// rewritten for gresy per PLAN.md §4) --------------------------------------

export const DEFAULT_DATABASE_URL = "postgresql://gres:gres@localhost/gres";
export const DEFAULT_EMBEDDING_URL = "http://localhost:11434";

export const TablePrefix = z
  .string()
  .regex(/^[a-z][a-z0-9_]{0,5}$/, "must match ^[a-z][a-z0-9_]{0,5}$ (1-6 chars: lowercase letter, then lowercase/digits/underscore)");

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

export const ConfigSchema = z.object({
  databaseUrl: z.string().min(1).default(DEFAULT_DATABASE_URL),
  tablePrefix: TablePrefix.default("gres"),
  embeddingProvider: z.enum(["ollama", "openai"]).default("ollama"),
  embeddingUrl: UrlShape.default(DEFAULT_EMBEDDING_URL),
  embeddingApiKey: z.string().default(""),
  embeddingModel: z.string().min(1).default("nomic-embed-text"),
  port: z.number().int().min(1).max(65535).default(8080),
  host: z
    .string()
    .min(1)
    .refine((h) => !/[\s/\\]/.test(h), "must be a hostname, IP address or interface (no whitespace or slashes)")
    .default("::"),
  searchMode: z.enum(["auto", "hybrid", "vector", "keyword"]).default("auto"),
  strictStartup: z.boolean().default(false),
  jwtSecret: z.string().min(1).optional(),
  defaultAdminPassword: z.string().default("Qwerty12345"),
  logFile: z.string().default(""),
  logLevel: z.enum(["trace", "debug", "info", "warn", "error", "fatal"]).default("info"),
  logMaxSize: z.number().int().min(1024).default(10485760),
  logMaxFiles: z.number().int().min(1).max(100).default(5),
});

export type Config = z.infer<typeof ConfigSchema>;
export type RawConfig = Partial<Record<keyof Config, unknown>>;

export class ConfigError extends Error {
  /** The offending config field / env var name (e.g. "tablePrefix", "GRESY_CONFIG"). */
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

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

export function platformConfigPath(): string {
  if (platform() === "win32") {
    return join(process.env.APPDATA ?? join(homedir(), "AppData", "Roaming"), "gresy", "config.json");
  }
  return join(process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "gresy", "config.json");
}

export function platformLogFile(): string {
  if (platform() === "win32") {
    return join(process.env.LOCALAPPDATA ?? join(homedir(), "AppData", "Local"), "gresy", "logs", "gresy.log");
  }
  return join(process.env.XDG_STATE_HOME ?? join(homedir(), ".local", "state"), "gresy", "gresy.log");
}

async function readConfigFile(explicitPath: string | undefined): Promise<{ raw: RawConfig; path?: string }> {
  const candidates: string[] = [];
  if (explicitPath) candidates.push(explicitPath);
  else {
    candidates.push(join(process.cwd(), "config.json"));
    candidates.push(platformConfigPath());
  }
  for (const path of candidates) {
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
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch (err) {
      throw new ConfigError(path, `config file ${path} is not valid JSON: ${(err as Error).message}`);
    }
    if (!isRecord(parsed)) {
      throw new ConfigError(path, `config file ${path} must contain a JSON object`);
    }
    return { raw: parsed, path };
  }
  return { raw: {} }; // no file anywhere: all defaults apply (PLAN.md §4)
}

const ENV_MAP: Partial<Record<keyof Config, string>> = {
  databaseUrl: "GRESY_DATABASE_URL",
  tablePrefix: "GRESY_TABLE_PREFIX",
  embeddingProvider: "GRESY_EMBEDDING_PROVIDER",
  embeddingUrl: "GRESY_EMBEDDING_URL",
  embeddingApiKey: "GRESY_EMBEDDING_API_KEY",
  embeddingModel: "GRESY_EMBEDDING_MODEL",
  port: "GRESY_PORT",
  host: "GRESY_HOST",
  searchMode: "GRESY_SEARCH_MODE",
  strictStartup: "GRESY_STRICT_STARTUP",
  jwtSecret: "GRESY_JWT_SECRET",
  defaultAdminPassword: "GRESY_DEFAULT_ADMIN_PASSWORD",
  logFile: "GRESY_LOG_FILE",
  logLevel: "GRESY_LOG_LEVEL",
  logMaxSize: "GRESY_LOG_MAX_SIZE",
  logMaxFiles: "GRESY_LOG_MAX_FILES",
};

/** String-typed overrides (booleans parsed separately; searchMode stays a string and is enum-validated by the schema). */
const STRING_KEYS = new Set<keyof Config>([
  "databaseUrl", "tablePrefix", "embeddingProvider", "embeddingUrl", "embeddingApiKey",
  "embeddingModel", "host", "searchMode", "jwtSecret", "defaultAdminPassword", "logFile",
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
  return out;
}

export function validate(raw: RawConfig): Config {
  // ConfigError instances (bad env booleans/numbers) are thrown first, before the schema can mis-report them
  for (const v of Object.values(raw)) {
    if (v instanceof ConfigError) throw v;
  }
  const pre = ConfigSchema.safeParse(raw);
  if (!pre.success) {
    const issue = pre.error.issues[0];
    const path = issue ? issue.path.join(".") || "(root)" : "(root)";
    throw new ConfigError(path, `invalid config field ${path}: ${issue ? issue.message : "invalid config"}`);
  }
  return pre.data;
}

/** Resolve, validate and freeze the effective config. Throws ConfigError naming the offending field. */
export async function loadConfig(env: NodeJS.ProcessEnv = process.env, cwd: string = process.cwd()): Promise<Config> {
  const explicit = env.GRESY_CONFIG?.trim() || undefined;
  const { raw: fileRaw } = await readConfigFile(explicit);
  const envRaw = envOverrides(env);
  const merged: RawConfig = { ...fileRaw, ...envRaw };
  return validate(merged);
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

