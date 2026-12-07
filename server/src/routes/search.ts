import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { withReadonly, withTransaction } from "../db.js";
import {
  entryToJson,
  getEntry,
  hitToJson,
  listEntries,
  listSources,
  listTags,
  search,
  type FallbackInfo,
  type SearchHitJson,
} from "../core/search.js";
import {
  assertSourceOwned,
  pruneDeleteByIds,
  pruneDeleteBySource,
  pruneEntryVolume,
} from "../core/entry-store.js";
import { isAuthorOnly, requireKsCapability } from "../auth/guard.js";
import { badRequest, notFound, HttpError } from "../util/errors.js";
import { isEmbeddingError } from "../core/embedding.js";

// Search & reading (, step 5). Guards follow the 
// access matrix (src/auth/guard.ts):
//
//   POST /v1/ks/:alias/search       -> requireKsCapability("ks.read")
//   GET  /v1/ks/:alias/entries      -> requireKsCapability("ks.read")
//   GET  /v1/ks/:alias/entries/:id  -> requireKsCapability("ks.read")
//   GET  /v1/ks/:alias/sources      -> requireKsCapability("ks.read")
//   GET  /v1/ks/:alias/tags         -> requireKsCapability("ks.read")
//   POST /v1/ks/:alias/prune        -> requireKsCapability("ks.prune") (Editor+ on that ks; the
//                                      Author role may only remove by sourceName, own documents)
//
// Search parity : POST /v1/ks/{alias}/search and the MCP `search` tool
// (pinned to one ks) call the SAME src/core/search.ts search() with the same
// single-ks scope — one implementation, never forked. The REST response
// mirrors the MCP tool's structuredContent exactly ({ results, fallback? })
// so rankings can be diffed 1:1 in tests.
//
// Transactions : POST /v1/ks/:alias/search is a read (it writes nothing)
// but still runs as ONE transaction — READ ONLY, so a bug on the read path can
// never write; it may briefly span the query-embedding provider call (bounded
// by the embed timeout, no locks held). prune is the write: one READ WRITE
// transaction computes the volume, deletes and returns the counts — a failed
// request leaves no partial deletes. All GETs run withReadonly().
//
// Provider failures (hard rule): an embedding-provider HTTP/config/model/dim
// error during search is LOUD — mapped to 502 with the provider's message —
// never a silent degradation. Only network-level failures fall back to
// keyword, and only in `auto` mode (src/core/search.ts).

const AliasParamsSchema = z.object({ alias: z.string().min(1).max(20) });

const SearchBodySchema = z.object({
  query: z.string().min(1).max(4000).describe("natural language search query"),
  mode: z
    .enum(["auto", "hybrid", "vector", "keyword"])
    .optional()
    .describe(
      "auto (default, from config searchMode) = hybrid, falling back to keyword ONLY on a network-level provider failure; hybrid = vector+keyword RRF fusion; vector = pgvector cosine; keyword = tsvector full-text",
    ),
  limit: z.number().int().min(1).max(50).optional().describe("max results (default 8)"),
  tags: z.array(z.string().min(1).max(100)).max(50).optional().describe("filter entries by tags (any-of match)"),
  meta: z
    .record(z.string().min(1).max(200), z.string().max(4000))
    .optional()
    .describe("filter entries by metadata key/value pairs (all must match; values compared as text)"),
  source: z
    .string()
    .min(1)
    .max(300)
    .optional()
    .describe("exact-match filter to a single ingested document (a file path/URL as listed by list_sources) — empty results when no chunk carries it"),
})
  // The path decides the ks (one ks per search) and the body must not carry a
  // leftover `ks` array from the old multi-ks API: strict = 400 on unknown keys.
  .strict();

const SearchHitSchema = z.object({
  ks: z.string().describe("knowledge source alias the hit came from"),
  id: z.number().int().describe("entry id (usable with GET /v1/ks/{alias}/entries/{id} and MCP get_entry)"),
  source: z.string(),
  title: z.string(),
  chunk_index: z.number().int(),
  score: z.number(),
  snippet: z.string(),
  metadata: z.record(z.string(), z.unknown()),
  created_at: z.string().describe("ingest time (ISO 8601)"),
});

const FallbackSchema = z
  .object({
    mode: z.literal("keyword").describe("mode the knowledge source was degraded to"),
    reason: z.string().describe("human-readable reason (the underlying provider error, naming the embedding model)"),
  })
  .describe(
    "present only in auto mode: the ks's embedding provider failed at the network level and it was searched with keyword instead of hybrid",
  );

const SearchResponseSchema = z.object({
  results: z.array(SearchHitSchema),
  fallback: FallbackSchema.optional(),
});

const EntryListItemSchema = z.object({
  id: z.number().int(),
  source: z.string(),
  title: z.string(),
  chunk_index: z.number().int(),
  chars: z.number().int(),
  created_at: z.string(),
});

const EntryDetailSchema = z.object({
  id: z.number().int(),
  source: z.string(),
  title: z.string(),
  chunk_index: z.number().int(),
  content: z.string(),
  metadata: z.record(z.string(), z.unknown()),
  created_at: z.string(),
});

const SourceInfoSchema = z.object({
  ks: z.string(),
  source: z.string(),
  title: z.string(),
  chunks: z.number().int(),
  chars: z.number(),
  tags: z.array(z.string()),
  first_fed_at: z.string(),
  last_fed_at: z.string(),
});

const TagCountSchema = z.object({
  tag: z.string(),
  entries_count: z.number().int(),
});

const PruneBodySchema = z.object({
  ids: z.array(z.number().int().min(1)).max(10_000).optional().describe("entry chunk ids to delete (exactly one of ids / sourceName; Editor+)"),
  sourceName: z
    .string()
    .min(1)
    .max(300)
    .optional()
    .describe("delete every chunk of this source (exactly one of ids / sourceName; the Author role removes only its own sources)"),
});

const PruneResponseSchema = z.object({
  chunks: z.number().int().describe("chunks removed"),
  chars: z.number().describe("content chars removed"),
  notFound: z.number().int().optional().describe("ids mode only: requested ids that did not exist"),
});

/** Typed as FastifyPluginAsyncZod so request body/params infer from the zod schemas . */
const searchRoutes: FastifyPluginAsyncZod = async (app) => {
  // Loud provider errors (hard rule): an EmbeddingError from the search core
  // (HTTP status from the provider, missing/invalid key, missing model,
  // dimension mismatch, malformed response — everything that is NOT
  // network-level, which auto already degraded) becomes 502 Bad Gateway with
  // the provider's own message. Never swallowed, never a silent degradation.
  app.setErrorHandler((err: Error & { statusCode?: number; validation?: unknown }, req, reply) => {
    const status = err.statusCode;
    if (isEmbeddingError(err)) {
      req.log.warn({ err, event: "search_provider_error", ks: (req.ks as { alias?: string } | undefined)?.alias }, "search provider error (loud)");
      return reply.status(502).send({ error: err.message, statusCode: 502, requestId: req.id });
    }
    if (err instanceof HttpError) {
      req.log.warn({ err, reqId: req.id, route: req.routeOptions?.url }, "request error");
      return reply.status(err.statusCode).send({ error: err.message, statusCode: err.statusCode, requestId: req.id });
    }
    // Validation errors (Fastify/zod) carry their statusCode (400) — honor it
    // so a bad params/querystring/body shape answers 400 with the message.
    if (typeof status === "number" && status >= 400 && status <= 599) {
      req.log.warn({ err, reqId: req.id, route: req.routeOptions?.url }, "request error");
      const body: Record<string, unknown> = { error: err.message, statusCode: status, requestId: req.id };
      if (err.validation) body.validation = err.validation;
      return reply.status(status).send(body);
    }
    req.log.error({ err, reqId: req.id, route: req.routeOptions?.url, stack: err.stack }, "request error");
    return reply.status(500).send({ error: "internal server error", statusCode: 500, requestId: req.id });
  });

  // ---- search (parity with the MCP `search` tool) ----------------------------

  app.post(
    "/ks/:alias/search",
    {
      preHandler: [app.authenticate, requireKsCapability("ks.read")],
      schema: {
        tags: ["search"],
        summary: "Hybrid semantic + keyword search within one knowledge source (same engine as MCP search)",
        description:
          "pgvector cosine similarity fused with tsvector full-text via reciprocal rank fusion (score = Σ 1/(60 + rank)), " +
          "restricted to the knowledge source in the path (unknown alias -> 404, no access -> 403). " +
          "Optional source narrows to a single ingested document (exact match — search WITHIN one document). " +
          "auto mode falls back to keyword ONLY on a network-level provider failure (fallback object present); " +
          "provider HTTP/config/model/dimension errors fail loudly (502) — never a silent degradation.",
        params: AliasParamsSchema,
        body: SearchBodySchema,
        response: { 200: SearchResponseSchema },
        security: [{ bearerAuth: [] }, { apiKeyAuth: [] }],
      },
    },
    async (req) => {
      const ks = req.ks; // resolved by the per-ks guard
      if (!ks) throw notFound("knowledge source not found");
      const body = req.body;
      const out = await withReadonly((client) =>
        search(client, ks, {
          query: body.query,
          mode: body.mode,
          limit: body.limit,
          tags: body.tags,
          meta: body.meta,
          source: body.source,
        }),
      );
      const results: SearchHitJson[] = out.hits.map(hitToJson);
      const response: { results: SearchHitJson[]; fallback?: FallbackInfo } = { results };
      if (out.fallback) response.fallback = out.fallback;
      return response;
    },
  );

  // ---- reading ---------------------------------------------------------------

  app.get(
    "/ks/:alias/entries",
    {
      preHandler: [app.authenticate, requireKsCapability("ks.read")],
      schema: {
        tags: ["reading"],
        summary: "Paginated entries of one knowledge source (id, source, title, chunk index, size)",
        params: AliasParamsSchema,
        querystring: z.object({
          source: z.string().max(300).optional().describe("filter by source (e.g. a file path)"),
          limit: z.coerce.number().int().min(1).max(200).default(20).describe("page size (default 20, max 200)"),
          offset: z.coerce.number().int().min(0).default(0),
        }),
        response: { 200: z.array(EntryListItemSchema) },
        security: [{ bearerAuth: [] }, { apiKeyAuth: [] }],
      },
    },
    async (req) => {
      const ks = req.ks; // resolved by the per-ks guard
      if (!ks) throw notFound("knowledge source not found");
      const rows = await withReadonly((client) =>
        listEntries(client, ks, { source: req.query.source, limit: req.query.limit, offset: req.query.offset }),
      );
      return rows.map(entryToJson);
    },
  );

  app.get(
    "/ks/:alias/entries/:id",
    {
      preHandler: [app.authenticate, requireKsCapability("ks.read")],
      schema: {
        tags: ["reading"],
        summary: "One entry chunk: full content, metadata, ingest time (404 when unknown)",
        params: z.object({ alias: z.string().min(1).max(20), id: z.string().regex(/^\d+$/, "must be an entry id") }),
        response: { 200: EntryDetailSchema },
        security: [{ bearerAuth: [] }, { apiKeyAuth: [] }],
      },
    },
    async (req) => {
      const ks = req.ks; // resolved by the per-ks guard
      if (!ks) throw notFound("knowledge source not found");
      const entry = await withReadonly((client) => getEntry(client, ks, Number(req.params.id)));
      if (!entry) throw notFound(`entry ${req.params.id} not found`);
      return {
        id: Number(entry.id),
        source: entry.source,
        title: entry.title,
        chunk_index: entry.chunk_index,
        content: entry.content,
        metadata: entry.metadata,
        created_at: entry.created_at.toISOString(),
      };
    },
  );

  app.get(
    "/ks/:alias/sources",
    {
      preHandler: [app.authenticate, requireKsCapability("ks.read")],
      schema: {
        tags: ["reading"],
        summary: "Ingested documents with chunk counts, first/last fed and the tag union per source",
        params: AliasParamsSchema,
        response: { 200: z.array(SourceInfoSchema) },
        security: [{ bearerAuth: [] }, { apiKeyAuth: [] }],
      },
    },
    async (req) => {
      const ks = req.ks; // resolved by the per-ks guard
      if (!ks) throw notFound("knowledge source not found");
      const rows = await withReadonly((client) => listSources(client, [ks]));
      return rows.map((r) => ({
        ...r,
        first_fed_at: r.first_fed_at.toISOString(),
        last_fed_at: r.last_fed_at.toISOString(),
      }));
    },
  );

  app.get(
    "/ks/:alias/tags",
    {
      preHandler: [app.authenticate, requireKsCapability("ks.read")],
      schema: {
        tags: ["reading"],
        summary: "Distinct tags with entry counts, sorted by usage (usable with the search tags filter)",
        params: AliasParamsSchema,
        querystring: z.object({
          limit: z.coerce.number().int().min(1).max(200).default(50).describe("max tags (default 50)"),
        }),
        response: { 200: z.array(TagCountSchema) },
        security: [{ bearerAuth: [] }, { apiKeyAuth: [] }],
      },
    },
    async (req) => {
      const ks = req.ks; // resolved by the per-ks guard
      if (!ks) throw notFound("knowledge source not found");
      return withReadonly((client) => listTags(client, ks, { limit: req.query.limit }));
    },
  );

  // ---- prune (write — one READ WRITE transaction) -------------------------

  app.post(
    "/ks/:alias/prune",
    {
      preHandler: [app.authenticate, requireKsCapability("ks.prune")],
      schema: {
        tags: ["reading"],
        summary: "Remove entries: specific chunk ids, or every chunk of one source (Editor+; the Author role removes only its own sources)",
        description:
          "Exactly one of ids / sourceName. " +
          "The Author role may only remove by sourceName, and only documents it created (other sources answer 403; ids mode is 403 for Authors). " +
          "One transaction: ownership check + volume computation + deletes roll back together; answers with the chunks + chars removed.",
        params: AliasParamsSchema,
        body: PruneBodySchema,
        response: { 200: PruneResponseSchema },
        security: [{ bearerAuth: [] }, { apiKeyAuth: [] }],
      },
    },
    async (req) => {
      const body = req.body;
      const ks = req.ks; // resolved by the per-ks guard
      if (!ks) throw notFound("knowledge source not found");
      const authorId = isAuthorOnly(req.user.effectiveRoleForKs(ks.id)) ? req.user.id : undefined;
      const hasIds = body.ids !== undefined;
      const hasSource = body.sourceName !== undefined;
      if (hasIds === hasSource) throw badRequest("provide exactly one of 'ids' or 'sourceName'");
      if (hasIds && authorId !== undefined) {
        throw new HttpError(403, "the Author role removes documents by source name only — pass sourceName instead of ids");
      }
      let ids: number[] = [];
      let source: string | undefined;
      if (hasIds) {
        ids = [...new Set(body.ids!)];
        if (ids.length === 0) throw badRequest("no entry ids given; pass ids: [id, id, ...]");
      } else {
        source = body.sourceName!.trim();
        if (!source) throw badRequest("provide exactly one of 'ids' or 'sourceName'");
      }
      return withTransaction(async (client) => {
        // Author ownership : checked inside the same transaction as the
        // delete — a foreign or missing source rolls the whole prune back.
        if (authorId !== undefined) await assertSourceOwned(client, ks, source!, authorId);
        const volume = await pruneEntryVolume(client, ks, ids.length > 0 ? { ids } : { source: source! });
        const deleted =
          ids.length > 0 ? await pruneDeleteByIds(client, ks, ids) : await pruneDeleteBySource(client, ks, source!);
        const out: { chunks: number; chars: number; notFound?: number } = { chunks: deleted, chars: volume.chars };
        if (ids.length > 0 && ids.length > deleted) out.notFound = ids.length - deleted;
        return out;
      });
    },
  );
};

export default searchRoutes;
