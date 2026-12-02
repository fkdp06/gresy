import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { UrlShape } from "../config.js";
import { initSchema, getPool } from "../db.js";
import { runChecks } from "../core/check.js";
import { requireCapability } from "../auth/guard.js";
import { badRequest } from "../util/errors.js";

// System routes (PLAN.md §7 "System"), guarded per the §6 access matrix:
// POST /v1/system/init is Admin-only; GET /v1/system/check is
// Admin|Editor|Reader (the matrix row "ks read").
//
// GET /v1/system/check serves the FULL gresmcp check suite as JSON
// (§4.1/§7/§10 — src/core/check.ts): Node >= 20, PostgreSQL reachable,
// pgvector version, schema ({PREFIX}_ks + every entry table present), the
// configured embedding provider + default model, and per-ks provider/model
// checks for every existing ks. ?probe=1 embeds a test string per model to
// verify dimensions; ?model=/?url= override the default model/URL checked
// (gresmcp check --model/--url).
//
// Status-code choice (documented in the schema): the check is a DIAGNOSTIC —
// it always answers 200 with per-check results; failing checks are reported,
// not thrown (liveness stays GET /health). Provider errors during probing
// are failed checks carrying the provider's own message — loud, never
// swallowed. Read-only: every statement is an independent single-statement
// read on the read-only-by-default pool (§5) — a missing extension or entry
// table is repaired by POST /v1/system/init, never by a GET.

const CheckResultSchema = z.object({
  id: z.string(),
  status: z.enum(["ok", "warn", "fail", "skip"]),
  detail: z.string(),
});

const CheckResponseSchema = z.object({ results: z.array(CheckResultSchema) });

const InitResponseSchema = z.object({
  status: z.literal("ok"),
  prefix: z.string(),
  seededAdmin: z.boolean(),
  repaired: z.array(z.string()),
});

/** ?probe=1 semantics (gresmcp check --probe): accepted truthy/falsy words, else 400. */
function parseProbe(raw: string | undefined): boolean {
  if (raw === undefined || raw === "") return false;
  const v = raw.trim().toLowerCase();
  if (v === "1" || v === "true" || v === "yes" || v === "on") return true;
  if (v === "0" || v === "false" || v === "no" || v === "off") return false;
  throw badRequest(`probe='${raw}' is not a boolean (use 1/true/yes/on or 0/false/no/off)`);
}

const CheckQuerySchema = z.object({
  model: z.string().min(1).max(200).optional().describe("override the default embedding model checked (gresmcp check --model); per-ks models always use the stored ones"),
  url: UrlShape.optional().describe("override the default provider base URL checked (gresmcp check --url)"),
  probe: z.string().max(5).optional().describe("1/true/yes/on = embed a test string for the default model and every ks to verify dimensions (gresmcp check --probe)"),
});

/** Typed as FastifyPluginAsyncZod so route schemas infer types (§7). */
const systemRoutes: FastifyPluginAsyncZod = async (app) => {
  app.post(
    "/system/init",
    {
      preHandler: [app.authenticate, requireCapability("system.init")],
      schema: {
        tags: ["system"],
        summary: "Create/repair schema (admin-only) — re-runs the §4.1 step 6 init",
        response: { 200: InitResponseSchema },
        security: [{ bearerAuth: [] }],
      },
    },
    async () => {
      const r = await initSchema();
      return { status: "ok" as const, prefix: r.prefix, seededAdmin: r.seededAdmin, repaired: r.repaired };
    },
  );

  app.get(
    "/system/check",
    {
      preHandler: [app.authenticate, requireCapability("system.check")],
      schema: {
        tags: ["system"],
        summary: "Full environment check as JSON (admin|editor|reader — §6 matrix)",
        description:
          "The gresmcp check suite over HTTP (PLAN.md §4.1/§7): Node >= 20, PostgreSQL reachable, pgvector version, " +
          "schema ({PREFIX}_ks + every {PREFIX}_ks_{alias} entry table present), the configured embedding provider reachable " +
          "with its default model available, and per-ks provider/model checks for every existing knowledge source. " +
          "Query params: ?model= overrides the default model checked, ?url= overrides the default provider URL, " +
          "?probe=1 additionally embeds a test string per model to verify dimensions (a dimension mismatch or a provider " +
          "error fails that check loudly with the provider's own message). " +
          "Status-code choice: ALWAYS 200 with per-check results — this is a diagnostic, not a liveness probe " +
          "(GET /health covers liveness); failing checks are reported, not thrown.",
        querystring: CheckQuerySchema,
        response: { 200: CheckResponseSchema },
        security: [{ bearerAuth: [] }],
      },
    },
    async (req) => {
      const opts = {
        model: req.query.model,
        url: req.query.url,
        probe: parseProbe(req.query.probe),
      };
      // Caller-owned pool (Queryable): every statement is an independent
      // single-statement read on a read-only-by-default session (§5); a dead
      // Postgres surfaces inside the suite as a failed postgres check plus
      // skipped pgvector/schema checks (gresmcp's connect-failure branch).
      return { results: await runChecks(getPool(), opts) };
    },
  );
}

export default systemRoutes;
