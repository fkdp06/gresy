import pino from "pino";
import { loadConfig, setConfig, ConfigError, type Config } from "./config.js";
import { initLogging, closeLogging, logFileTarget, type AppLogger } from "./logger.js";
import { runStartupChecks } from "./startup.js";
import { resolveHttpHost } from "./server.js";
import { createApp } from "./app.js";
import { closePool } from "./db.js";

// Boot sequence per PLAN.md §4.1: config+logging, Node, Postgres (5 s),
// pgvector, provider probe (non-fatal unless strictStartup), schema init,
// listen. Each step logged ✔/✘; invalid config exits 1 naming the field.
// The Fastify app itself is built in src/app.ts (createApp) so tests can use
// it with inject() (§13).

let log: AppLogger = pino({ level: "warn" }, process.stderr); // pre-init fallback

function mark(ok: boolean): string {
  return ok ? "✔" : "✘";
}

function fail(msg: string): never {
  log.error(msg);
  closeLogging();
  process.exit(1);
}

async function main(): Promise<void> {
  // 1. config & logging — from here on every failure also lands in the log
  let cfg: Config;
  try {
    cfg = await loadConfig();
  } catch (err) {
    if (err instanceof ConfigError) {
      process.stderr.write(`gresy: invalid config (${err.field}) — ${err.message}\n`);
      process.exit(1);
    }
    throw err;
  }
  setConfig(cfg);
  log = await initLogging(cfg);
  if (!cfg.jwtSecret) {
    log.warn("jwtSecret not set — using a random secret this boot (sessions will not survive restarts; set GRESY_JWT_SECRET in production)");
  }
  log.info(`${mark(true)} config: resolved (log file: ${logFileTarget() ?? "stderr only"})`);

  // startup checks 2-6 (Node, Postgres, pgvector, provider, schema init)
  const failure = await runStartupChecks({
    logger: log,
    config: {
      databaseUrl: cfg.databaseUrl,
      embeddingProvider: cfg.embeddingProvider,
      embeddingUrl: cfg.embeddingUrl,
      embeddingApiKey: cfg.embeddingApiKey,
      embeddingModel: cfg.embeddingModel,
      strictStartup: cfg.strictStartup,
    },
  });
  if (failure) {
    fail(`startup check failed at '${failure.step}': ${failure.detail}`);
  }

  // 7. listen — one pino instance for Fastify and the app (no second logger)
  const app = await createApp({ logger: log, jwtSecret: cfg.jwtSecret });

  const host = await resolveHttpHost(cfg.host, (m) => log.warn(m));
  try {
    await app.listen({ port: cfg.port, host });
  } catch (err) {
    fail(`cannot listen on ${host}:${cfg.port} — ${err instanceof Error ? err.message : String(err)}`);
  }
  log.info(`${mark(true)} listen: ${host}:${cfg.port} (health /health, docs /docs, openapi /docs-json)`);

  const shutdown = async (signal: string) => {
    log.info(`received ${signal} — shutting down`);
    try {
      await app.close();
    } finally {
      closePool().catch(() => {});
      closeLogging();
      process.exit(0);
    }
  };
  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
}

main().catch((err) => {
  log.error(`fatal boot error — ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
  closeLogging();
  process.exit(1);
});
