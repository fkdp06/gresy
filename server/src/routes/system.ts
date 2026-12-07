import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { initSchema, getPool } from "../db.js";
import { runChecks } from "../core/check.js";
import { requireCapability } from "../auth/guard.js";
import { badRequest } from "../util/errors.js";

// System routes , guarded per the access matrix:
// POST /v1/system/init is Admin-only; GET /v1/system/check is
// Admin|Editor Admin|Editor.
//
// GET /v1/system/check serves the FULL environment check suite as JSON
// (src/core/check.ts): Node >= 20, PostgreSQL reachable,
// pgvector version, schema ({SCHEMA}.ks + every entry table present), one
// check per config embeddingModels registry entry, and per-ks checks for
// every existing ks (stamped model resolves in the registry; dim matches).
// ?probe=1 embeds a test string per model to verify dimensions.
//
// Status-code choice (documented in the schema): the check is a DIAGNOSTIC —
// it always answers 200 with per-check results; failing checks are reported,
// not thrown (liveness stays GET /health). Provider errors during probing
// are failed checks carrying the provider's own message — loud, never
// swallowed. Read-only: every statement is an independent single-statement
// read on the read-only-by-default pool — a missing extension or entry
// table is repaired by POST /v1/system/init, never by a GET.

const CheckResultSchema = z.object({
  id: z.string(),
  status: z.enum(["ok", "warn", "fail", "skip"]),
  detail: z.string(),
});

const CheckResponseSchema = z.object({ results: z.array(CheckResultSchema) });

const InitResponseSchema = z.object({
  status: z.literal("ok"),
  /** The configured database schema (config databaseSchema) that was initialized. */
  schema: z.string(),
  seededAdmin: z.boolean(),
  repaired: z.array(z.string()),
});

/** ?probe=1 semantics (a boolean probe): accepted truthy/falsy words, else 400. */
function parseProbe(raw: string | undefined): boolean {
  if (raw === undefined || raw === "") return false;
  const v = raw.trim().toLowerCase();
  if (v === "1" || v === "true" || v === "yes" || v === "on") return true;
  if (v === "0" || v === "false" || v === "no" || v === "off") return false;
  throw badRequest(`probe='${raw}' is not a boolean (use 1/true/yes/on or 0/false/no/off)`);
}

const CheckQuerySchema = z.object({
  probe: z.string().max(5).optional().describe("1/true/yes/on = embed a test string per configured model and per ks to verify dimensions"),
});

/** Typed as FastifyPluginAsyncZod so route schemas infer types . */
const systemRoutes: FastifyPluginAsyncZod = async (app) => {
  app.post(
    "/system/init",
    {
      preHandler: [app.authenticate, requireCapability("system.init")],
      schema: {
        tags: ["system"],
        summary: "Create/repair schema (admin-only) — re-runs the step 6 init",
        response: { 200: InitResponseSchema },
        security: [{ bearerAuth: [] }, { apiKeyAuth: [] }],
      },
    },
    async () => {
      const r = await initSchema();
      return { status: "ok" as const, schema: r.schema, seededAdmin: r.seededAdmin, repaired: r.repaired };
    },
  );

  app.get(
    "/system/check",
    {
      preHandler: [app.authenticate, requireCapability("system.check")],
      schema: {
        tags: ["system"],
        summary: "Full environment check as JSON (admin|editor|reader — matrix)",
        description:
          "The full environment check over HTTP: Node >= 20, PostgreSQL reachable, pgvector version, " +
          "schema ({SCHEMA}.ks + every {SCHEMA}.ks_{alias} entry table present), one check per config embeddingModels " +
          "registry entry (provider reachable, model listed; embedding-models registry is the single embedding configuration, v3), " +
          "and per-ks checks for every existing knowledge source (stamped model resolves; dim matches the served one). " +
          "Query params: ?probe=1 additionally embeds a test string per model to verify dimensions (a dimension mismatch or a provider " +
          "error fails that check loudly with the provider's own message). " +
          "Status-code choice: ALWAYS 200 with per-check results — this is a diagnostic, not a liveness probe " +
          "(GET /health covers liveness); failing checks are reported, not thrown.",
        querystring: CheckQuerySchema,
        response: { 200: CheckResponseSchema },
        security: [{ bearerAuth: [] }, { apiKeyAuth: [] }],
      },
    },
    async (req) => {
      const opts = {
        probe: parseProbe(req.query.probe),
      };
      // Caller-owned pool (Queryable): every statement is an independent
      // single-statement read on a read-only-by-default session ; a dead
      // Postgres surfaces inside the suite as a failed postgres check plus
      // skipped pgvector/schema checks (connect-failure branch).
      return { results: await runChecks(getPool(), opts) };
    },
  );
}

export default systemRoutes;
