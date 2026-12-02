import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { config } from "../config.js";
import { getPool, withReadonly, type KnowledgeSource } from "../db.js";
import { listKsRows, countEntries } from "../core/ks-store.js";
import {
  hitToJson,
  renderFallbackNotice,
  renderHitsText,
  search,
  getEntry,
  listEntries,
  listSources,
  listTags,
  type FallbackInfo,
  type SearchHitJson,
  type SearchModeArg,
} from "../core/search.js";
import type { AuthUser } from "../auth/guard.js";
import type { AppLogger } from "../logger.js";
import { APP_VERSION } from "../app.js";

// MCP endpoint (PLAN.md §8, §14 step 8): streamable HTTP at /mcp on the API
// port, implemented with @modelcontextprotocol/sdk's McpServer +
// StreamableHTTPServerTransport mounted on Fastify (the §8 implementation
// option "mount via the MCP SDK's Streamable HTTP transport on the Fastify
// server"). Mounted at the ROOT (/mcp — not /v1/mcp), authenticated exactly
// like REST (Bearer JWT or API key — both resolve req.user via
// src/auth/plugin.ts; the Mcp role needs no REST roles).
//
// Stateless mode (sessionIdGenerator: undefined): every request is
// independent, so per-call scoping is naturally fresh — the tool layer is
// rebuilt per request against the calling user's CURRENT permission rows:
//   - the tool scope = every ks the user can access (effectiveRoleForKs()
//     non-null, src/auth/guard.ts); per-call `ks` parameters narrow it;
//     unknown ks -> tool error per call (§8 "unknown ks error per call");
//   - Mcp-only users reach only /mcp (REST routes require REST roles);
//   - every other role reaches /mcp by default (§6 matrix).
// gresmcp refused to boot with zero ks — gresy instead serves an empty scope
// (instructions say "(none)"; tools answer with empty results / errors),
// because scope is per-user here, not a startup argument.
//
// Read-only (§8): the six tools reuse the SAME db/search modules as REST —
// src/core/search.ts search/getEntry/listEntries/listSources/listTags and
// src/core/ks-store.ts countEntries. All reads run on the pool, whose
// sessions are read-only by default (§5: a bug on a read path can never
// write); no tool mutates anything.
//
// enableJsonResponse: JSON responses instead of SSE streams (the MCP spec
// allows either; every client sends Accept: application/json,
// text/event-stream). GET (server-initiated SSE) and DELETE (session
// termination) have no stateless meaning -> 405 per the spec.

/** Build one user-scoped McpServer: fresh scope, fresh tool registrations, per request. */
async function buildMcpServer(log: AppLogger, user: AuthUser): Promise<McpServer> {
  // Scope per call (§8): every ks the user can access RIGHT NOW (union of
  // permission rows — NULL rows match every ks, concrete rows that ks).
  const scoped = await withReadonly(async (client) => {
    const all = await listKsRows(client);
    return all.filter((ks) => user.effectiveRoleForKs(ks.id) !== null);
  });

  const descriptions = scoped.length
    ? scoped.map((k) => `- ${k.alias}: ${k.description || "(no description)"} [model=${k.embedding_model}, dim=${k.embedding_dim}]`).join("\n")
    : "(none)";
  const mode = config().searchMode;
  const modeHint =
    mode === "auto"
      ? "The default mode is 'auto': searches run hybrid and automatically fall back to keyword-only for knowledge sources whose embedding provider is unreachable at the network level (HTTP errors, missing keys or wrong models fail loudly), so queries still return results."
      : `The default mode is '${mode}' (server config); requests that omit 'mode' use it.`;

  const server = new McpServer(
    { name: "gresy", version: APP_VERSION },
    {
      instructions:
        `This server exposes read-only access to Postgres-backed knowledge sources (RAG: pgvector + tsvector hybrid search).\n` +
        `Available knowledge sources:\n${descriptions}\n` +
        `Use 'search' with hybrid mode for best results, 'get_entry' to read a full chunk, 'list_sources' to see what documents exist, ` +
        `'list_tags' to discover the tags usable with the search 'tags' filter. ${modeHint} ` +
        `The search tool always returns structured content ({results: [...]}) for schema-conformant clients; ` +
        `its 'format' parameter only controls the text payload ('json' returns the serialized JSON).`,
    },
  );

  const ksRef = z
    .string()
    .min(1)
    .max(20)
    .optional()
    .describe("Knowledge source alias; optional when the server has exactly one");

  function resolveKs(name?: string): KnowledgeSource {
    if (!name) {
      if (scoped.length === 1) return scoped[0]!;
      throw new Error(
        `Multiple knowledge sources configured (${scoped.map((k) => k.alias).join(", ")}); specify one with the 'ks' parameter`,
      );
    }
    const ks = scoped.find((k) => k.alias === name);
    if (!ks) {
      throw new Error(
        `Knowledge source '${name}' is not configured on this server; configured: ${scoped.map((k) => k.alias).join(", ")}`,
      );
    }
    return ks;
  }

  function filterKs(names?: string[]): KnowledgeSource[] {
    if (!names || names.length === 0) return scoped;
    const out: KnowledgeSource[] = [];
    for (const name of names) {
      const ks = scoped.find((k) => k.alias === name);
      if (!ks) {
        throw new Error(
          `Knowledge source '${name}' is not configured on this server; configured: ${scoped.map((k) => k.alias).join(", ")}`,
        );
      }
      out.push(ks);
    }
    return out;
  }

  server.registerTool(
    "list_ks",
    {
      description: "List the knowledge sources this user can access, with entry counts",
      annotations: { readOnlyHint: true },
    },
    async () => {
      const out = [];
      for (const ks of scoped) {
        out.push({
          alias: ks.alias,
          description: ks.description,
          entries: await countEntries(getPool(), ks.alias),
          embedding_model: ks.embedding_model,
          embedding_dim: ks.embedding_dim,
          search_mode: mode,
        });
      }
      return { content: [{ type: "text" as const, text: JSON.stringify(out, null, 2) }] };
    },
  );

  const searchHitShape = {
    ks: z.string().describe("Knowledge source alias the hit came from"),
    id: z.number().int().describe("Entry id (usable with get_entry / list_entries)"),
    source: z.string(),
    title: z.string(),
    chunk_index: z.number().int(),
    score: z.number(),
    snippet: z.string(),
    metadata: z.record(z.string(), z.unknown()),
    created_at: z.string().describe("Ingest time (ISO 8601)"),
  };

  server.registerTool(
    "search",
    {
      description:
        "Hybrid semantic + keyword search across knowledge sources (pgvector cosine similarity fused with tsvector full-text via reciprocal rank fusion). Returns ranked chunks with snippets and scores. Always returns structured content ({results: [...]}) for schema-conformant clients; 'format' only controls the human-readable text payload.",
      inputSchema: {
        query: z.string().min(1).describe("Natural language search query"),
        ks: z.array(z.string()).max(50).optional().describe("Restrict search to these knowledge source aliases (default: all accessible)"),
        mode: z
          .enum(["auto", "hybrid", "vector", "keyword"])
          .optional()
          .describe(
            `auto = hybrid, falling back to keyword per ks ONLY on a network-level provider failure (default; server default is '${mode}'), hybrid = vector+keyword fusion, vector = semantic only, keyword = full-text only`,
          ),
        limit: z.number().int().min(1).max(50).default(8).describe("Max results"),
        tags: z.array(z.string()).max(50).optional().describe("Filter entries by tags (any-of match)"),
        meta: z.record(z.string(), z.string()).optional().describe("Filter entries by metadata key/value pairs (all must match; values compared as text)"),
        format: z.enum(["text", "json"]).default("text").describe("Controls only the text payload (structured content is always returned): text = human-readable ranked list; json = the structured content serialized as JSON text"),
      },
      outputSchema: {
        results: z.array(z.object(searchHitShape)),
        fallback: z
          .object({
            mode: z.literal("keyword").describe("Mode the affected ks were degraded to"),
            ks: z.array(z.string()).describe("Knowledge sources that fell back"),
            reason: z.string().describe("Human-readable reason (the underlying provider error)"),
          })
          .optional()
          .describe("Present only in 'auto' mode: ks whose embedding provider was unreachable at the network level and were searched with keyword instead of hybrid"),
      },
      annotations: { readOnlyHint: true },
    },
    async (args) => {
      const { hits, fallback: fb } = await search(getPool(), filterKs(args.ks), {
        query: args.query,
        mode: (args.mode ?? mode) as SearchModeArg,
        limit: args.limit,
        tags: args.tags,
        meta: args.meta,
      });
      // §8: degradation is reported three ways — fallback in structuredContent,
      // a notice prepended to the text payload, and a server-side warning log.
      if (fb) {
        log.warn({ event: "mcp_search_fallback", fallback: fb }, renderFallbackNotice(fb));
      }
      const structured: { results: SearchHitJson[]; fallback?: FallbackInfo } = { results: hits.map(hitToJson) };
      if (fb) structured.fallback = fb;
      const notice = fb ? `${renderFallbackNotice(fb)}\n\n` : "";
      const text = args.format === "json" ? JSON.stringify(structured) : `${notice}${renderHitsText(hits)}`;
      return { content: [{ type: "text" as const, text }], structuredContent: structured };
    },
  );

  server.registerTool(
    "get_entry",
    {
      description: "Fetch a single knowledge entry (chunk) by id, including full content and metadata",
      inputSchema: {
        ks: ksRef,
        id: z.number().int().describe("Entry id as returned by search or list_entries"),
      },
      annotations: { readOnlyHint: true },
    },
    async (args) => {
      const entry = await getEntry(getPool(), resolveKs(args.ks), args.id);
      if (!entry) throw new Error(`Entry ${args.id} not found`);
      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify(
              {
                id: Number(entry.id),
                source: entry.source,
                title: entry.title,
                chunk_index: entry.chunk_index,
                content: entry.content,
                metadata: entry.metadata,
                created_at: entry.created_at,
              },
              null,
              2,
            ),
          },
        ],
      };
    },
  );

  server.registerTool(
    "list_entries",
    {
      description: "List entries of a knowledge source (id, source, title, chunk index, size)",
      inputSchema: {
        ks: ksRef,
        source: z.string().max(300).optional().describe("Filter by source (e.g. a file path)"),
        limit: z.number().int().min(1).max(200).default(20),
        offset: z.number().int().min(0).default(0),
      },
      annotations: { readOnlyHint: true },
    },
    async (args) => {
      const rows = await listEntries(getPool(), resolveKs(args.ks), {
        source: args.source,
        limit: args.limit,
        offset: args.offset,
      });
      return { content: [{ type: "text" as const, text: JSON.stringify(rows, null, 2) }] };
    },
  );

  server.registerTool(
    "list_sources",
    {
      description: "List ingested documents/sources (file paths or manual source names) with chunk counts",
      inputSchema: {
        ks: ksRef,
      },
      annotations: { readOnlyHint: true },
    },
    async (args) => {
      const ks = args.ks ? [resolveKs(args.ks)] : scoped;
      return { content: [{ type: "text" as const, text: JSON.stringify(await listSources(getPool(), ks), null, 2) }] };
    },
  );

  server.registerTool(
    "list_tags",
    {
      description:
        "List distinct tags used in a knowledge source with entry counts, sorted by usage (use them with the 'tags' filter of 'search')",
      inputSchema: {
        ks: ksRef,
        limit: z.number().int().min(1).max(200).default(50).describe("Max tags (default 50, sorted by usage)"),
      },
      annotations: { readOnlyHint: true },
    },
    async (args) => {
      return { content: [{ type: "text" as const, text: JSON.stringify(await listTags(getPool(), resolveKs(args.ks), { limit: args.limit }), null, 2) }] };
    },
  );

  return server;
}

/** Register GET/DELETE /mcp as spec-compliant 405s (stateless server: no SSE listening, no sessions). */
function methodNotAllowed(): { status: 405; body: unknown } {
  return {
    status: 405,
    body: {
      jsonrpc: "2.0",
      error: { code: -32000, message: "Method not allowed. gresy /mcp is stateless: POST JSON-RPC messages only." },
      id: null,
    },
  };
}

const mcpRoutes: FastifyPluginAsyncZod = async (app) => {
  app.post(
    "/mcp",
    {
      preHandler: [app.authenticate],
      schema: {
        tags: ["mcp"],
        summary: "MCP streamable HTTP endpoint (JSON-RPC over POST) — read-only tools scoped to the authenticated user's ks permissions",
        description:
          "MCP (Model Context Protocol) streamable HTTP at /mcp on the API port. Stateless: every POST is independent, " +
          "authenticated with a Bearer JWT or API key exactly like the REST API. Tools (read-only): search, get_entry, " +
          "list_entries, list_sources, list_tags, list_ks — all scoped per call to the user's ks permissions. " +
          "Use any MCP client pointed at this URL with an Authorization header (see README §MCP).",
        security: [{ bearerAuth: [] }],
      },
    },
    async (req, reply) => {
      const user = req.user; // resolved by app.authenticate (JWT or API key)
      // Fresh transport + user-scoped server per request (stateless mode).
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: true,
      });
      const server = await buildMcpServer(req.log as AppLogger, user);
      await server.connect(transport);
      // The transport writes the response itself — take over from Fastify.
      reply.hijack();
      try {
        await transport.handleRequest(req.raw, reply.raw, req.body);
      } catch (err) {
        req.log.error({ err }, "mcp transport error");
        if (!reply.raw.headersSent) {
          reply.raw.writeHead(500, { "content-type": "application/json" });
        }
        if (!reply.raw.writableEnded) {
          reply.raw.end(
            JSON.stringify({ jsonrpc: "2.0", error: { code: -32700, message: "internal error handling the MCP request" }, id: null }),
          );
        }
      } finally {
        // The response is fully written when handleRequest resolves (JSON
        // mode) — release the per-request server + transport.
        await server.close().catch(() => {});
      }
    },
  );

  app.get(
    "/mcp",
    { schema: { hide: true } },
    async (_req, reply) => {
      const r = methodNotAllowed();
      return reply.status(r.status).send(r.body);
    },
  );

  app.delete(
    "/mcp",
    { schema: { hide: true } },
    async (_req, reply) => {
      const r = methodNotAllowed();
      return reply.status(r.status).send(r.body);
    },
  );
};

export default mcpRoutes;
