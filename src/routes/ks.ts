import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { AliasSlug, UrlShape, config } from "../config.js";
import { createEntryTable, withReadonly, withTransaction } from "../db.js";
import { probeProvider } from "../core/embedding.js";
import {
  countEntries,
  createKs,
  deleteKs,
  findKsByAlias,
  getKsStats,
  listKsWithEntryCounts,
  renameKs,
  updateKsSettings,
} from "../core/ks-store.js";
import { KsPublicSchema, KsStatsSchema, ProviderSchema, serializeKs } from "../core/ks-serialize.js";
import { requireCapability, requireKsCapability } from "../auth/guard.js";
import { badRequest, conflict, notFound } from "../util/errors.js";

// Knowledge source management (PLAN.md §7 "Knowledge sources", §14 step 3).
// Guards follow the §6 access matrix (see src/auth/guard.ts):
//   create/delete/rename -> management (Admin, global rows)   requireCapability
//   update               -> Editor+ on THAT ks                requireKsCapability
//   read (list/get/stats)-> Reader+ (list global, get/stats per-ks)
// Every POST runs inside one withTransaction() (row + entry table move
// together — create/rename/delete are atomic, §5); every GET runs
// withReadonly(). The provider probe runs BEFORE the transaction opens:
// external I/O never holds a DB transaction (§5). Embedding
// provider/model/dim are immutable after create (§5) — rejected explicitly on
// update. API keys are never returned (masked last-4) and never logged
// (src/logger.ts REDACT_PATHS + scrubbed provider error messages).

const AliasParamsSchema = z.object({ alias: z.string().min(1).max(20) });

const CreateKsBodySchema = z.object({
  alias: AliasSlug.describe("slug identity, 1-20 chars ^[a-z0-9]+(-[a-z0-9]+)*$ — immutable, names the entry table"),
  model: z.string().min(1).max(200).describe("embedding model (immutable after create; probed when dim is omitted)"),
  description: z.string().max(2000).default(""),
  dim: z
    .number()
    .int()
    .min(1)
    .max(16000)
    .optional()
    .describe("known embedding dimension — skips the provider probe and is stored as-is"),
  provider: ProviderSchema.optional().describe("defaults to the configured embeddingProvider (ollama)"),
  url: UrlShape.optional().describe("provider base URL — defaults to the configured embeddingUrl"),
  apiKey: z
    .string()
    .min(1)
    .max(4096)
    .optional()
    .describe("per-ks API key override for openai-compatible providers; omitted -> NULL = use the configured key (never returned, masked in responses)"),
});

const UpdateKsBodySchema = z.object({
  description: z.string().max(2000).optional(),
  url: UrlShape.optional(),
  apiKey: z
    .string()
    .min(1)
    .max(4096)
    .nullable()
    .optional()
    .describe("string = set the per-ks override; null = clear it (use the configured key); omitted = unchanged"),
  // Immutable after create (§5) — accepted in the body only to be rejected
  // explicitly with a clear message instead of a generic validation error:
  provider: ProviderSchema.optional(),
  model: z.string().min(1).optional(),
  dim: z.number().int().min(1).optional(),
});

const RenameKsBodySchema = z.object({
  newAlias: AliasSlug.describe("new slug — row alias and entry table rename together, atomically"),
});

const OkSchema = z.object({ status: z.literal("ok") });

/** Typed as FastifyPluginAsyncZod so request body/params infer from the zod schemas (§7). */
const ksRoutes: FastifyPluginAsyncZod = async (app) => {
  // ---- create ----------------------------------------------------------------

  app.post(
    "/ks",
    {
      preHandler: [app.authenticate, requireCapability("ks.create")],
      schema: {
        tags: ["ks"],
        summary: "Create a knowledge source (admin) — probes the provider to validate the model and detect the dimension unless dim is given",
        description:
          "One transaction inserts the {PREFIX}_ks row and creates the {PREFIX}_ks_{alias} entry table (vector(dim) + tsv + HNSW/GIN/source indexes, §5). " +
          "Provider/model/dim are immutable afterwards. With dim given the probe is skipped entirely (dim is stored as-is).",
        body: CreateKsBodySchema,
        response: { 201: KsPublicSchema },
        security: [{ bearerAuth: [] }],
      },
    },
    async (req, reply) => {
      const body = req.body;
      const alias = body.alias;
      const provider = body.provider ?? config().embeddingProvider;
      const url = body.url ?? config().embeddingUrl;

      // probe before the transaction: external I/O must not hold a DB txn (§5)
      let dim = body.dim;
      if (dim === undefined) {
        // A NULL stored key means "use the config key" at search time (§5) —
        // the probe honors the same fallback so create validates the real
        // setup. Step 5 (search) must replicate this exact rule.
        const probeKey = body.apiKey ?? (provider === "openai" && config().embeddingApiKey ? config().embeddingApiKey : undefined);
        const probe = await probeProvider({ provider, url, apiKey: probeKey }, body.model);
        if (!probe.ok) throw badRequest(`provider probe failed — ${probe.error}`);
        dim = probe.dim;
      }

      try {
        const row = await withTransaction(async (client) => {
          const existing = await findKsByAlias(client, alias);
          if (existing) throw badRequest(`alias '${alias}' already exists`);
          const created = await createKs(client, {
            alias,
            description: body.description,
            provider,
            model: body.model,
            dim,
            url,
            apiKey: body.apiKey ?? null,
            actorId: req.user.id,
          });
          await createEntryTable(client, { embedding_dim: dim }, config().tablePrefix, alias);
          return created;
        });
        return await reply.status(201).send(serializeKs(row));
      } catch (err) {
        // concurrent insert won the race — same answer, conflict status
        if ((err as { code?: string } | null)?.code === "23505") throw conflict(`alias '${alias}' already exists`);
        throw err;
      }
    },
  );

  // ---- read ------------------------------------------------------------------

  app.get(
    "/ks",
    {
      preHandler: [app.authenticate, requireCapability("ks.read")],
      schema: {
        tags: ["ks"],
        summary: "List knowledge sources with provider, model, dim, URL, masked key, audit columns and entry counts",
        response: { 200: z.array(KsPublicSchema) },
        security: [{ bearerAuth: [] }],
      },
    },
    async () => {
      const rows = await withReadonly((client) => listKsWithEntryCounts(client));
      return rows.map(({ row, entryCount }) => serializeKs(row, { entryCount }));
    },
  );

  app.get(
    "/ks/:alias",
    {
      preHandler: [app.authenticate, requireKsCapability("ks.read")],
      schema: {
        tags: ["ks"],
        summary: "One knowledge source (404 when unknown)",
        params: AliasParamsSchema,
        response: { 200: KsPublicSchema },
        security: [{ bearerAuth: [] }],
      },
    },
    async (req) => {
      const ks = req.ks; // resolved by the per-ks guard
      if (!ks) throw notFound("knowledge source not found");
      const entryCount = await withReadonly((client) => countEntries(client, ks.alias));
      return serializeKs(ks, { entryCount });
    },
  );

  app.get(
    "/ks/:alias/stats",
    {
      preHandler: [app.authenticate, requireKsCapability("ks.read")],
      schema: {
        tags: ["ks"],
        summary: "Chunk count, distinct sources, total/avg/min/max content chars, first/last fed, ks metadata",
        params: AliasParamsSchema,
        response: { 200: KsStatsSchema },
        security: [{ bearerAuth: [] }],
      },
    },
    async (req) => {
      const ks = req.ks; // resolved by the per-ks guard
      if (!ks) throw notFound("knowledge source not found");
      const stats = await withReadonly((client) => getKsStats(client, ks.alias));
      return { ks: serializeKs(ks), ...stats };
    },
  );

  // ---- update ----------------------------------------------------------------

  app.post(
    "/ks/:alias/update",
    {
      preHandler: [app.authenticate, requireKsCapability("ks.update")],
      schema: {
        tags: ["ks"],
        summary: "Edit description, embedding url / apiKey (Editor+ on this ks)",
        description:
          "Embedding provider/model/dim are immutable after create (§5) — attempts are rejected explicitly; " +
          "changing the model means deleting and recreating the ks. apiKey null clears the per-ks override (the configured key applies again).",
        params: AliasParamsSchema,
        body: UpdateKsBodySchema,
        response: { 200: KsPublicSchema },
        security: [{ bearerAuth: [] }],
      },
    },
    async (req) => {
      const body = req.body;
      if (body.provider !== undefined || body.model !== undefined || body.dim !== undefined) {
        throw badRequest(
          "embedding provider/model/dim are immutable after create — delete and recreate the knowledge source to change them (§5)",
        );
      }
      const updated = await withTransaction((client) =>
        updateKsSettings(client, req.params.alias, { description: body.description, url: body.url, apiKey: body.apiKey }, req.user.id),
      );
      if (!updated) throw notFound("knowledge source not found");
      return serializeKs(updated);
    },
  );

  // ---- rename ----------------------------------------------------------------

  app.post(
    "/ks/:alias/rename",
    {
      preHandler: [app.authenticate, requireCapability("ks.rename")],
      schema: {
        tags: ["ks"],
        summary: "Rename the alias — row alias and entry table rename together, atomically (admin)",
        description: "One transaction: UPDATE {PREFIX}_ks.alias + ALTER TABLE {PREFIX}_ks_{alias} RENAME TO …; any failure rolls both back (§5).",
        params: AliasParamsSchema,
        body: RenameKsBodySchema,
        response: { 200: KsPublicSchema },
        security: [{ bearerAuth: [] }],
      },
    },
    async (req) => {
      const { alias } = req.params;
      const newAlias = req.body.newAlias;
      if (newAlias === alias) throw badRequest("new alias equals the current alias");
      try {
        const row = await withTransaction((client) => renameKs(client, alias, newAlias, req.user.id));
        if (!row) throw notFound("knowledge source not found");
        return serializeKs(row);
      } catch (err) {
        const code = (err as { code?: string } | null)?.code;
        if (code === "23505") throw badRequest(`alias '${newAlias}' already exists`);
        if (code === "42P04") throw badRequest(`an entry table named '${config().tablePrefix}_ks_${newAlias}' already exists`);
        throw err;
      }
    },
  );

  // ---- delete ----------------------------------------------------------------

  app.post(
    "/ks/:alias/delete",
    {
      preHandler: [app.authenticate, requireCapability("ks.delete")],
      schema: {
        tags: ["ks"],
        summary: "Delete the knowledge source — drops the entry table and the row in one transaction (admin)",
        description: "Permission rows scoped to this ks cascade away (FK ON DELETE CASCADE, §5); NULL-scoped rows are untouched.",
        params: AliasParamsSchema,
        response: { 200: OkSchema },
        security: [{ bearerAuth: [] }],
      },
    },
    async (req) => {
      const ok = await withTransaction((client) => deleteKs(client, req.params.alias));
      if (!ok) throw notFound("knowledge source not found");
      return { status: "ok" as const };
    },
  );
};

export default ksRoutes;
