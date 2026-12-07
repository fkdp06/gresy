import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { AliasSlug, resolveEmbeddingEntry, config } from "../config.js";
import { createEntryTable, withReadonly, withTransaction } from "../db.js";
import {
  countEntries,
  createKs,
  deleteKs,
  findKsByAlias,
  getKsStats,
  listKsWithEntryCounts,
  renameKs,
  resolveActors,
  updateKsSettings,
} from "../core/ks-store.js";
import { KsPublicSchema, KsStatsSchema, serializeKs } from "../core/ks-serialize.js";
import { requireCapability, requireKsCapability } from "../auth/guard.js";
import { badRequest, conflict, notFound } from "../util/errors.js";

// Knowledge source management (, step 3).
// Guards follow the access matrix (see src/auth/guard.ts):
//   create/delete/rename -> management (Admin, global rows)   requireCapability
//   update               -> Editor+ on THAT ks                requireKsCapability
//   read (list/get/stats)-> Editor+ (list global, get/stats per-ks)
// Every POST runs inside one withTransaction() (row + entry table move
// together — create/rename/delete are atomic); every GET runs
// withReadonly(). v3: the embedding model registry lives in config
// (embeddingModels) — create resolves the body's logical `model` against it
// (400 "no embedding configuration" when missing; optional dim cross-check)
// and stamps model + dim on the row. No provider I/O at create (pure lookup).
// The stamped model/dim are immutable after create — rejected explicitly on
// update. No per-ks keys exist anymore; keys live in the registry.

const AliasParamsSchema = z.object({ alias: z.string().min(1).max(20) });

/**
 * `instructions` body field: trimmed before the max check, so surrounding
 * whitespace can never eat the budget and a whitespace-only value lands as ""
 * (the computed default) instead of a non-empty addendum.
 */
const InstructionsBody = z.string().trim().max(4000);

const CreateKsBodySchema = z.object({
  alias: AliasSlug.describe("slug identity, 1-20 chars ^[a-z0-9]+(-[a-z0-9]+)*$ — immutable, names the entry table"),
  description: z.string().max(2000).default(""),
  instructions: InstructionsBody.default("")
    .describe(
      "AI guidance appended after the computed default in the MCP initialize `instructions` on every connection (max 4000 chars, surrounding whitespace trimmed); '' or whitespace-only = the default template only (names the ks, its description, the caller's role and the tool hints)",
    ),
  /** LOGICAL model name — must be a key of the config embeddingModels registry (v3). */
  model: z.string().min(1).max(100).describe("embedding model — a logical name configured in the config embeddingModels registry; immutable after create"),
  /** Optional cross-check: must equal the registry entry's dim when given (400 otherwise). */
  dim: z
    .number()
    .int()
    .min(1)
    .max(16000)
    .optional()
    .describe("expected embedding dimension — optional cross-check against the registry entry's dim (400 on mismatch); omitted = the registry dim applies"),
});

const UpdateKsBodySchema = z.object({
  description: z.string().max(2000).optional(),
  instructions: InstructionsBody.optional().describe(
    "AI guidance appended after the computed default in the MCP initialize `instructions` (max 4000 chars, surrounding whitespace trimmed); '' or whitespace-only restores the default template only; omitted = unchanged",
  ),
  isPublic: z
    .boolean()
    .optional()
    .describe("true = serve this ks on /mcp and /mcp/ks/{alias} WITHOUT authentication ; omitted = unchanged"),
  // Immutable after create (v3) — accepted in the body only to be rejected
  // explicitly with a clear message instead of a generic validation error:
  model: z.string().min(1).optional(),
  dim: z.number().int().min(1).optional(),
});

const RenameKsBodySchema = z.object({
  newAlias: AliasSlug.describe("new slug — row alias and entry table rename together, atomically"),
});

const OkSchema = z.object({ status: z.literal("ok") });

/** Typed as FastifyPluginAsyncZod so request body/params infer from the zod schemas . */
const ksRoutes: FastifyPluginAsyncZod = async (app) => {
  // ---- create ----------------------------------------------------------------

  app.post(
    "/ks",
    {
      preHandler: [app.authenticate, requireCapability("ks.create")],
      schema: {
        tags: ["ks"],
        summary: "Create a knowledge source (admin) — resolves `model` against the config embeddingModels registry",
        description:
          "One transaction inserts the {SCHEMA}.ks row and creates the {SCHEMA}.ks_{alias} entry table (vector(dim) + tsv + HNSW/GIN/source indexes). " +
          "`model` must be a logical name in the config embeddingModels registry (400 'no embedding configuration' otherwise); the registry entry's dim " +
          "becomes the entry table's vector(dim) — an explicit body dim must match it (400). Pure lookup, no provider I/O. model/dim are immutable afterwards.",
        body: CreateKsBodySchema,
        response: { 201: KsPublicSchema },
        security: [{ bearerAuth: [] }, { apiKeyAuth: [] }],
      },
    },
    async (req, reply) => {
      const body = req.body;
      const alias = body.alias;
      // v3: pure registry lookup — no provider I/O at create. The registry
      // entry is authoritative (dim included); an explicit body dim must
      // agree (client-side cross-check). A missing entry is a plain 400
      // (bad request — caught here so it is not the generic embedding 502).
      let entry;
      try {
        entry = resolveEmbeddingEntry(body.model);
      } catch (err) {
        throw badRequest(err instanceof Error ? err.message : String(err));
      }
      const dim = entry.dim;
      if (body.dim !== undefined && body.dim !== dim) {
        throw badRequest(
          `embedding dimension mismatch for model '${entry.key}': the registry declares dim=${dim} but the request says dim=${body.dim} — omit dim or fix the registry entry`,
        );
      }
      if (entry.provider === "openai" && !entry.apiKey) {
        throw badRequest(
          `embedding model '${entry.key}' is configured for an openai-compatible provider without an apiKey — set apiKey on its embeddingModels entry in config`,
        );
      }

      try {
        const row = await withTransaction(async (client) => {
          const existing = await findKsByAlias(client, alias);
          if (existing) throw badRequest(`alias '${alias}' already exists`);
          const created = await createKs(client, {
            alias,
            description: body.description,
            instructions: body.instructions,
            model: entry.key,
            dim,
            actorId: req.user.id,
          });
          await createEntryTable(client, { embedding_dim: dim }, alias);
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
      preHandler: [app.authenticate],
      schema: {
        tags: ["ks"],
        summary: "List the knowledge sources the caller can access (any role row, global or scoped)",
        description:
          "Every authenticated user may call this, including Reader-only users (no REST role otherwise): the list is " +
          "filtered to the ks where the caller holds ANY permission row — global or ks-scoped. Rows carry model, dim, " +
          "isPublic, audit columns and entry counts. Public ks without a permission row are NOT listed (the create-key " +
          "permission picker relies on this: every listed ks accepts an override row).",
        response: { 200: z.array(KsPublicSchema) },
        security: [{ bearerAuth: [] }, { apiKeyAuth: [] }],
      },
    },
    async (req) => {
      const visible = (await withReadonly((client) => listKsWithEntryCounts(client))).filter(
        ({ row }) => req.user.effectiveRoleForKs(row.id) !== null,
      );
      // actor display names for the whole page — ONE batched lookup (read-only)
      const actors = await withReadonly((client) =>
        resolveActors(client, visible.flatMap(({ row }) => [row.created_by, row.updated_by])),
      );
      return visible.map(({ row, entryCount }) => serializeKs(row, { entryCount, actors }));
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
        security: [{ bearerAuth: [] }, { apiKeyAuth: [] }],
      },
    },
    async (req) => {
      const ks = req.ks; // resolved by the per-ks guard
      if (!ks) throw notFound("knowledge source not found");
      const got = await withReadonly(async (client) => ({
        entryCount: await countEntries(client, ks.alias),
        actors: await resolveActors(client, [ks.created_by, ks.updated_by]),
      }));
      return serializeKs(ks, got);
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
        security: [{ bearerAuth: [] }, { apiKeyAuth: [] }],
      },
    },
    async (req) => {
      const ks = req.ks; // resolved by the per-ks guard
      if (!ks) throw notFound("knowledge source not found");
      const got = await withReadonly(async (client) => ({
        stats: await getKsStats(client, ks.alias),
        actors: await resolveActors(client, [ks.created_by, ks.updated_by]),
      }));
      return { ks: serializeKs(ks, { actors: got.actors }), ...got.stats };
    },
  );

  // ---- update ----------------------------------------------------------------

  app.post(
    "/ks/:alias/update",
    {
      preHandler: [app.authenticate, requireKsCapability("ks.update")],
      schema: {
        tags: ["ks"],
        summary: "Edit description, instructions, isPublic (Editor+ on this ks)",
        description:
          "The embedding model/dim are stamped at create and immutable (v3 registry in config) — attempts are rejected explicitly; " +
          "changing the model means deleting and recreating the ks. " +
          "isPublic true exposes the ks on /mcp + /mcp/ks/{alias} without authentication — effective on the next request.",
        params: AliasParamsSchema,
        body: UpdateKsBodySchema,
        response: { 200: KsPublicSchema },
        security: [{ bearerAuth: [] }, { apiKeyAuth: [] }],
      },
    },
    async (req) => {
      const body = req.body;
      if (body.model !== undefined || body.dim !== undefined) {
        throw badRequest(
          "the embedding model/dim are stamped at create and immutable — delete and recreate the knowledge source to change them; provider/url/key details live in the config embeddingModels registry",
        );
      }
      const updated = await withTransaction((client) =>
        updateKsSettings(
          client,
          req.params.alias,
          { description: body.description, instructions: body.instructions, isPublic: body.isPublic },
          req.user.id,
        ),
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
        description: "One transaction: UPDATE {SCHEMA}.ks.alias + ALTER TABLE {SCHEMA}.ks_{alias} RENAME TO …; any failure rolls both back .",
        params: AliasParamsSchema,
        body: RenameKsBodySchema,
        response: { 200: KsPublicSchema },
        security: [{ bearerAuth: [] }, { apiKeyAuth: [] }],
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
        if (code === "42P04") throw badRequest(`an entry table named '${config().databaseSchema}.ks_${newAlias}' already exists`);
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
        description: "Permission rows scoped to this ks cascade away (FK ON DELETE CASCADE); NULL-scoped rows are untouched.",
        params: AliasParamsSchema,
        response: { 200: OkSchema },
        security: [{ bearerAuth: [] }, { apiKeyAuth: [] }],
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
