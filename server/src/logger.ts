import fs from "node:fs";
import path from "node:path";
import { Writable } from "node:stream";
import pino, { multistream, type DestinationStream, type Logger as PinoLogger, type StreamEntry } from "pino";
import createRollStream from "pino-roll";
import type { Config } from "./config.js";
import { platformLogFile } from "./config.js";

// Logging per : pino writes structured JSON lines to a size-rotated
// log file (pino-roll) AND to stdout (pino-pretty in dev only). The same pino
// instance is handed to Fastify (loggerInstance) and reused for startup
// checks and feed/MCP error paths via child loggers — no second logging
// framework. System-log mirroring is optional, best effort, never crashes.

export type AppLogger = PinoLogger;

/** Redacted from every record — the log file must never contain secrets . */
export const REDACT_PATHS = [
  "req.headers.authorization",
  "req.headers[\"x-api-key\"]",
  "req.headers.cookie",
  "authorization",
  "x-api-key",
  "password",
  "newPassword",
  "currentPassword",
  "apiKey",
  "api_key",
  "apiKeyHash",
  "api_key_hash",
  "embeddingApiKey",
  "embedding_api_key",
  "jwtSecret",
  // step 2 (auth): tokens, hashes and any plaintext key material — flat and
  // one-level-wildcard forms, since handlers log contextual objects
  "token",
  "passwordHash",
  "password_hash",
  "apiKeyPlain",
  "plaintextApiKey",
  "keyHash",
  "key_hash",
  "*.password",
  "*.newPassword",
  "*.currentPassword",
  "*.passwordHash",
  "*.password_hash",
  "*.apiKey",
  "*.api_key",
  "*.apiKeyHash",
  "*.api_key_hash",
  "*.apiKeyPlain",
  "*.keyHash",
  "*.key_hash",
  "*.token",
] as const;

/** GRESY_LOG_FILE -> explicit path -> platform default; empty/'stderr' = none. */
export function resolveLogTarget(cfg: Config): string | undefined {
  const raw = cfg.logFile.trim();
  if (raw === "stderr") return undefined;
  if (raw !== "") return raw;
  return platformLogFile();
}

let current: AppLogger | undefined;
let roll: (DestinationStream & { flushSync(): void; end(): void }) | undefined;
let currentTarget: string | undefined;

export function getLogger(): AppLogger {
  if (!current) throw new Error("logging not initialized — call initLogging() first");
  return current;
}

/** Resolved log file target, or undefined when logging to stderr only. */
export function logFileTarget(): string | undefined {
  return currentTarget;
}

// ---- system log mirror (optional, best effort — ) -----------------------
// eventlog (Windows) needs a registered event source — an elevation-time
// setup step — so v1 does not attempt it. syslog (Linux/macOS) lights up only
// when operators install the optional modern-syslog package (not in
// package.json). Failures are swallowed by design.

type SyslogModule = {
  open?: (ident: string, option?: number, facility?: number) => void;
  log?: (priority: number, message: string) => boolean;
  LOG_PID?: number;
  LOG_LOCAL0?: number;
};

let syslogFn: ((priority: number, msg: string) => boolean) | undefined;

async function initSystemMirror(): Promise<void> {
  if (process.platform === "win32") return; // see note above (eventlog disabled by default)
  try {
    // @ts-expect-error optional dependency — present only when operators install it
    const mod = (await import("modern-syslog")) as SyslogModule;
    if (typeof mod.open === "function" && typeof mod.log === "function") {
      mod.open("gresy", mod.LOG_PID ?? 0, mod.LOG_LOCAL0 ?? 0);
      syslogFn = (priority, msg) => {
        try {
          return mod.log!(priority, msg);
        } catch {
          return false;
        }
      };
    }
  } catch {
    syslogFn = undefined; // not installed — mirror silently off
  }
}

const SYSLOG_LEVELS: Record<string, number> = { fatal: 2, error: 3, warn: 4, info: 6, debug: 7 };

// multistream entry at level 'error': receives error/fatal records only.
const mirrorStream = new Writable({
  write(chunk, _enc, cb) {
    try {
      if (syslogFn) {
        const line = Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk);
        const rec = JSON.parse(line) as { level?: unknown; msg?: unknown };
        const pri = SYSLOG_LEVELS[String(rec.level)] ?? SYSLOG_LEVELS.info!;
        syslogFn(pri, String(rec.msg ?? line));
      }
    } catch {
      /* mirroring never crashes the server */
    }
    cb();
  },
});
mirrorStream.on("error", () => {});

// ---- dev pretty output -----------------------------------------------------

async function stdoutStream(): Promise<DestinationStream> {
  if (process.env.NODE_ENV !== "production") {
    try {
      // pino-pretty dev only (a devDependency — NOT shipped in the installer
      // payload), loaded lazily so a production bundle never resolves it:
      // ESM resolves every static import at boot, and the installed payload's
      // node_modules has no pino-pretty (--omit=dev), which would crash the
      // service before main() even runs. Dynamic import keeps that path
      // dead in production and the try/catch absorbs a missing dev install.
      const mod = (await import("pino-pretty")) as unknown as {
        default: (opts: { translateTime: string; ignore?: string }) => DestinationStream;
      };
      const pretty = mod.default({ translateTime: "SYS:HH:MM:ss.l", ignore: "pid" });
      (pretty as { on?: (event: string, listener: () => void) => unknown }).on?.("error", () => {});
      return pretty;
    } catch {
      // not installed — raw JSON on stdout
    }
  }
  return process.stdout;
}

/**
 * Open the rotated log file and build the shared pino logger (file + stdout,
 * plus the error-level system-log mirror when available). Called at 
 * step 1 — every later failure lands in the file. When the file target is
 * disabled or not writable the logger falls back to stderr with a boot
 * warning. Returns the root logger; hand it to Fastify as loggerInstance.
 */
export async function initLogging(cfg: Config): Promise<AppLogger> {
  await initSystemMirror();

  const streams: StreamEntry[] = [];
  const target = resolveLogTarget(cfg);

  // Eagerly create the directory (pino-roll does not mkdir) and open the
  // rotated destination: size threshold in exact bytes ('b' suffix — bare
  // numbers are read as MB), keep cfg.logMaxFiles rolled files.
  if (target) {
    try {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      const dest = await createRollStream({
        file: target,
        size: `${cfg.logMaxSize}b`,
        limit: { count: cfg.logMaxFiles },
        sync: false,
      });
      dest.on?.("error", () => {
        /* keep serving on stdout/stderr; file logging degrades silently */
      });
      roll = dest as DestinationStream & { flushSync(): void; end(): void };
      streams.push({ level: cfg.logLevel, stream: roll });
      currentTarget = target;
    } catch {
      roll = undefined;
      currentTarget = undefined;
    }
  }

  if (currentTarget) {
    streams.push({ level: cfg.logLevel, stream: await stdoutStream() });
  } else {
    streams.push({ level: cfg.logLevel, stream: process.stderr });
  }
  if (syslogFn) streams.push({ level: "error", stream: mirrorStream });

  const root = pino(
    {
      level: cfg.logLevel,
      redact: { paths: [...REDACT_PATHS], censor: "[redacted]" },
      timestamp: pino.stdTimeFunctions.isoTime,
      formatters: { level: (label) => ({ level: label }) },
      base: { pid: process.pid },
    },
    multistream(streams),
  );
  current = root;

  if (!target) {
    root.warn("log file disabled by config (logFile empty or 'stderr') — logging to stderr only");
  } else if (!currentTarget) {
    root.warn(`log file not writable (${target}) — logging to stderr only`);
  }
  return root;
}

/** Flush and close the log file (called on graceful shutdown / fatal exit). */
export function closeLogging(): void {
  if (current) {
    try {
      current.flush();
    } catch {
      /* ignore */
    }
  }
  if (roll) {
    try {
      roll.flushSync();
    } catch {
      /* ignore */
    }
    try {
      roll.end();
    } catch {
      /* ignore */
    }
    roll = undefined;
  }
  current = undefined;
  currentTarget = undefined;
}
