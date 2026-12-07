import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { config } from "../config.js";
import { getPool, withReadonly, withTransaction, type KnowledgeSource } from "../db.js";
import { listKsRows } from "../core/ks-store.js";
import { deriveTextTitle } from "../core/chunk.js";
import { dbChunkStore, assertSourceOwned, pruneDeleteBySource, pruneEntryVolume } from "../core/entry-store.js";
import { feedText, ksEmbedder, MAX_TITLE_LEN } from "../core/ingest.js";
import { createFeedJob, runFeedJob } from "../jobs.js";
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
import { ACCESS_MATRIX, isAuthorOnly, requireKsCapability } from "../auth/guard.js";
import { unauthorized, notFound } from "../util/errors.js";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { FastifyRequest } from "fastify";
import type { AppLogger } from "../logger.js";
import { APP_VERSION } from "../app.js";

/** A request after the auth preHandlers ran — req.user is settled (: null = anonymous). */
type MaybeAuthenticatedRequest = FastifyRequest & { user?: AuthUser | null };

// MCP endpoint (): streamable HTTP at /mcp/ks/{alias} on the
// API port — one connection per knowledge source — implemented with
// @modelcontextprotocol/sdk's McpServer + StreamableHTTPServerTransport mounted
// on Fastify (the implementation option "mount via the MCP SDK's Streamable
// HTTP transport on the Fastify server"). Mounted at the ROOT (mcp/... — not
// /v1/mcp). Every knowledge source gets its own endpoint; the bare /mcp
// paths are NOT an MCP connection but a read-only DISCOVERY DIRECTORY:
//   GET /mcp, /mcp/ and /mcp/ks -> list the available /mcp/ks/{alias}
//     endpoints (config mcpDiscovery: off | public | all — see below);
//   POST /mcp / POST /mcp/ks   -> 405 + a hint pointing at the directory and
//     the per-ks endpoint (credential-free probing help for scanners).
//
// Two access levels (public ks):
//  - Authenticated (Authorization: Bearer <JWT | API key> or X-API-Key: <api
//    key> — all resolve req.user via src/auth/plugin.ts; the Reader role needs no
//    REST roles): requireKsCapability
//    resolves the alias (unknown -> 404 naming the ks) and checks the effective
//    role (no access -> 403). A PRESENTED credential must verify — a bad token
//    is 401, never an anonymous downgrade.
//  - Anonymous (no Authorization and no X-API-Key header): served ONLY when the ks is_public —
//    a non-public/unknown alias answers 401 (no alias-existence leak). Flipping
//    isPublic via POST /v1/ks/{alias}/update takes effect on the very next
//    request.
//
// Stateless mode (sessionIdGenerator: undefined): every request is independent,
// so the pinned ks is re-resolved on every call and the tool layer is rebuilt
// against the caller's CURRENT access:
//   - the tool scope is exactly the URL's ks — no `ks` parameter anywhere;
//   - Reader-only users reach only /mcp/ks/{alias} (REST routes require REST roles);
// - every other role reaches it by default .
//
// Read-only for the five base tools : they reuse the SAME db/search modules
// as REST — src/core/search.ts search/getEntry/listEntries/listSources/listTags.
// All reads run on the pool, whose sessions are read-only by default (: a bug
// on a read path can never write). The WRITE tools ('feed', 'remove_document')
// are registered only for Admin/Editor/Author connections and reuse the
// REST feed pipeline (feedText) and prune store helpers, so an AI can maintain
// developer notes through MCP alone (Author = own documents only).
//
// enableJsonResponse: JSON responses instead of SSE streams (the MCP spec
// allows either; every client sends Accept: application/json,
// text/event-stream). GET (server-initiated SSE) and DELETE (session
// termination) have no stateless meaning -> 405 per the spec.

/**
 * Build one McpServer pinned to a single knowledge source: fresh tool
 * registrations, per request. `ks` is resolved by the route before the server
 * is built; the tool layer never sees any other ks. `actor` is the
 * authenticated caller (null = anonymous); it decides the toolset (read
 * tools always, the write tools for Admin/Editor/Author) and feeds the
 * audit columns and the Author ownership gate.
 */
async function buildMcpServer(log: AppLogger, ks: KnowledgeSource, actor: AuthUser | null): Promise<McpServer> {
  const role = actor ? actor.effectiveRoleForKs(ks.id) : null;
  const canWrite = actor !== null && (ACCESS_MATRIX["ks.feed"] as readonly (string | null)[]).includes(role);
  const authorId = isAuthorOnly(role) ? actor!.id : undefined;
  const mode = config().searchMode;
  const modeHint =
    mode === "auto"
      ? "The default mode is 'auto': searches run hybrid and automatically fall back to keyword-only when the embedding provider is unreachable at the network level (HTTP errors, missing keys or wrong models fail loudly), so queries still return results."
      : `The default mode is '${mode}' (server config); requests that omit 'mode' use it.`;

  // Server instructions (MCP initialize): the computed default naming the ks,
  // its description, the caller's role + write scope, and the tool hints,
  // followed by the ks's own `instructions` text (when set) after a blank
  // line. The default always leads — the custom text is an ADDENDUM to it,
  // never a replacement — and "" means "default only".
  //
  // The role statement is per connection (the caller's effective role on the
  // pinned ks): Authors learn their own-documents-only rule, Editor/Admin
  // learn they may touch ANY document, and Reader/anonymous connections are
  // told plainly that no modification is possible — without naming the write
  // tools (a read-only connection does not register them).
  const roleLine =
    role === "Admin"
      ? "Your role on this knowledge source is Admin: full write access — you can feed new documents and replace or remove ANY document."
      : role === "Editor"
        ? "Your role on this knowledge source is Editor: you can feed new documents and replace or remove ANY document."
        : role === "Author"
          ? "Your role on this knowledge source is Author: you can feed new documents and replace or remove ONLY the documents you created yourself — an attempt to modify another user's document fails."
          : "Your role on this knowledge source is read-only: search and read only — no modifications to this knowledge source are possible from this connection.";
  const writeHint = canWrite
    ? `\nWRITING: 'feed' adds a text document (developer notes, decisions, task/commit summaries) — give it a stable 'sourceName' of your choosing (e.g. 'notes/<date>/<topic>') so the same note can be updated later; the name is write-once, so pass replace: true to re-ingest an existing sourceName. ` +
      `'remove_document' deletes every chunk of one sourceName. ` +
      `Documents are chunked as Markdown and embedded with this knowledge source's model.`
    : "";
  const defaultInstructions =
    `This server exposes ${canWrite ? "read and write" : "read-only"} access to the Postgres-backed knowledge source '${ks.alias}' (RAG: pgvector + tsvector hybrid search).\n` +
    `${roleLine}\n` +
    `${ks.description || "(no description)"} [model=${ks.embedding_model}, dim=${ks.embedding_dim}]\n` +
    `Use 'search' with hybrid mode for best results, 'get_entry' to read a full chunk, 'list_sources' to see what documents exist, ` +
    `'list_tags' to discover the tags usable with the search 'tags' filter. ${modeHint} ` +
    `The search tool always returns structured content ({results: [...]}) for schema-conformant clients; ` +
    `its 'format' parameter only controls the text payload ('json' returns the serialized JSON).${writeHint}`;
  const customInstructions = ks.instructions.trim();

  const server = new McpServer(
    { name: "gresy", version: APP_VERSION },
    {
      instructions: customInstructions ? `${defaultInstructions}\n\n${customInstructions}` : defaultInstructions,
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
        "Hybrid semantic + keyword search within this knowledge source (pgvector cosine similarity fused with tsvector full-text via reciprocal rank fusion). Returns ranked chunks with snippets and scores. Always returns structured content ({results: [...]}) for schema-conformant clients; 'format' only controls the human-readable text payload.",
      inputSchema: {
        query: z.string().min(1).describe("Natural language search query"),
        mode: z
          .enum(["auto", "hybrid", "vector", "keyword"])
          .optional()
          .describe(
            `auto = hybrid, falling back to keyword ONLY on a network-level provider failure (default; server default is '${mode}'), hybrid = vector+keyword fusion, vector = semantic only, keyword = full-text only`,
          ),
        limit: z.number().int().min(1).max(50).default(8).describe("Max results"),
        tags: z.array(z.string()).max(50).optional().describe("Filter entries by tags (any-of match)"),
        meta: z.record(z.string(), z.string()).optional().describe("Filter entries by metadata key/value pairs (all must match; values compared as text)"),
        source: z
          .string()
          .min(1)
          .max(300)
          .optional()
          .describe("Exact-match filter to one ingested document (a file path/URL as listed by list_sources) — search WITHIN one document; no chunk carries it -> empty results"),
        format: z.enum(["text", "json"]).default("text").describe("Controls only the text payload (structured content is always returned): text = human-readable ranked list; json = the structured content serialized as JSON text"),
      },
      outputSchema: {
        results: z.array(z.object(searchHitShape)),
        fallback: z
          .object({
            mode: z.literal("keyword").describe("Mode the knowledge source was degraded to"),
            reason: z.string().describe("Human-readable reason (the underlying provider error, naming the embedding model)"),
          })
          .optional()
          .describe("Present only in 'auto' mode: the embedding provider was unreachable at the network level and the ks was searched with keyword instead of hybrid"),
      },
      annotations: { readOnlyHint: true },
    },
    async (args) => {
      const { hits, fallback: fb } = await search(getPool(), ks, {
        query: args.query,
        mode: (args.mode ?? mode) as SearchModeArg,
        limit: args.limit,
        tags: args.tags,
        meta: args.meta,
        source: args.source,
      });
      // : degradation is reported three ways — fallback in structuredContent,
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
        id: z.number().int().describe("Entry id as returned by search or list_entries"),
      },
      annotations: { readOnlyHint: true },
    },
    async (args) => {
      const entry = await getEntry(getPool(), ks, args.id);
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
      description: "List entries of the knowledge source (id, source, title, chunk index, size)",
      inputSchema: {
        source: z.string().max(300).optional().describe("Filter by source (e.g. a file path)"),
        limit: z.number().int().min(1).max(200).default(20),
        offset: z.number().int().min(0).default(0),
      },
      annotations: { readOnlyHint: true },
    },
    async (args) => {
      const rows = await listEntries(getPool(), ks, {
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
      description: "List ingested documents/sources (file paths, page URLs or feed source names) with chunk counts",
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    async () => {
      return { content: [{ type: "text" as const, text: JSON.stringify(await listSources(getPool(), [ks]), null, 2) }] };
    },
  );

  server.registerTool(
    "list_tags",
    {
      description:
        "List distinct tags used in the knowledge source with entry counts, sorted by usage (use them with the 'tags' filter of 'search')",
      inputSchema: {
        limit: z.number().int().min(1).max(200).default(50).describe("Max tags (default 50, sorted by usage)"),
      },
      annotations: { readOnlyHint: true },
    },
    async (args) => {
      return { content: [{ type: "text" as const, text: JSON.stringify(await listTags(getPool(), ks, { limit: args.limit }), null, 2) }] };
    },
  );

  // ---- write tools (: Admin/Editor/Author; discovered via tools/list) ------
  // Registered per connection only for callers whose effective role on the ks
  // admits ks.feed — Reader and anonymous connections keep the five read tools.
  // They reuse the REST feed pipeline (feedText) and the prune store helpers, so
  // MCP writes behave exactly like REST writes: same chunking, embeddings,
  // write-once source rule, Author ownership gate and audit columns.

  if (canWrite) {
    server.registerTool(
      "feed",
      {
        description:
          "Add or replace ONE text document in the knowledge source (developer notes, decisions, task/commit summaries, specs). " +
          "The text is chunked as Markdown and embedded with the ks's model. " +
          "IMPORTANT — sourceName: source names are write-once per ks. Omit it to let the server derive a timestamped name for a new note; " +
          "to UPDATE an earlier note, pass the exact sourceName you used (list_sources shows yours) together with replace: true. " +
          "A source that already exists without replace: false fails with 'document already exists'; " +
          "with the Author role, replace only applies to documents the same user created (others fail with 403). " +
          "dryRun chunks + counts without embeddings or writes (replace: true is ignored in dryRun).",
        inputSchema: {
          text: z
            .string()
            .min(1)
            .max(200_000)
            .describe("The document text (Markdown recommended; headings become chunk context)"),
          sourceName: z
            .string()
            .min(1)
            .max(300)
            .optional()
            .describe(
              "Stable source key (write-once). Omitted: derived for new notes as 'notes/<yyyy-mm-dd>/<slug>' (title, else first line; slugged, with -2, -3 … on collisions). Pass the previous sourceName with replace: true to update an existing note",
            ),
          title: z.string().min(1).max(MAX_TITLE_LEN).optional().describe("Document title (default: derived from the first heading/line)"),
          replace: z
            .boolean()
            .optional()
            .describe("true = clean re-ingest (delete the source's chunks, then insert) — the only way to update an existing sourceName"),
          tags: z.array(z.string().min(1).max(100)).max(50).optional().describe("Tags merged into the chunk metadata (searchable via search.tags)"),
          metadata: z.record(z.string().min(1).max(200), z.string().max(4000)).optional().describe("Custom metadata key/value pairs"),
          dryRun: z.boolean().optional().describe("Parse + chunk only — no embeddings, no writes"),
          chunkSize: z.number().int().min(100).max(8000).optional().describe("Max chunk length in chars (default 1200)"),
          overlap: z.number().int().min(0).max(4000).optional().describe("Chunk overlap in chars (default 180)"),
          batchSize: z.number().int().min(1).max(256).optional().describe("Inputs per embedding call (default 32)"),
        },
        annotations: { readOnlyHint: false, idempotentHint: false },
      },
      async (args) => {
        const sourceName = args.sourceName ?? (await deriveSourceName(ks, args.title ?? args.text));
        const job = createFeedJob({
          kind: "text",
          ksId: ks.id,
          ksAlias: ks.alias,
          dryRun: args.dryRun,
          triggeredBy: { id: actor!.id, username: actor!.username },
        });
        const done = await runFeedJob(
          job,
          (progress) =>
            feedText(ks, args.text, {
              title: args.title,
              sourceName,
              tags: args.tags,
              metadata: args.metadata,
              replace: args.replace,
              dryRun: args.dryRun,
              batchSize: args.batchSize,
              maxLen: args.chunkSize,
              overlap: args.overlap,
              actorId: actor!.id,
              requireOwnedBy: authorId,
              embed: ksEmbedder(ks, args.batchSize ?? 32),
              progress,
            }),
          { log },
        );
        if (done.status === "failed") throw new Error(done.error ?? "feed failed");
        const summary = done.summary!;
        const out = {
          status: "done" as const,
          sourceName,
          documents: summary.documents,
          chunks: summary.chunks,
          inserted: summary.inserted,
          unchanged: summary.unchanged,
          deletedForReplace: summary.deletedForReplace,
          chars: summary.chars,
          dryRun: summary.dryRun,
          ...(summary.wouldInsert !== undefined ? { wouldInsert: summary.wouldInsert } : {}),
        };
        const hint = summary.dryRun
          ? "dryRun: nothing was written."
          : args.replace
            ? "Replaced the source."
            : `Saved as source '${sourceName}'. Re-feed with sourceName '${sourceName}', replace: true to update it.`;
        return {
          content: [{ type: "text" as const, text: `${hint}\n${JSON.stringify(out, null, 2)}` }],
          structuredContent: out,
        };
      },
    );

    server.registerTool(
      "remove_document",
      {
        description:
          "Remove a whole document from the knowledge source by its source name — every chunk of that source is deleted (write-once entries: removal is the only other change an author can make). " +
          "Use list_sources to find the exact source name. " +
          (authorId !== undefined
            ? "The Author role removes only documents the same user created; other sources are refused with 403. "
            : "") +
          "Unknown source names fail with 'document not found'.",
        inputSchema: {
          sourceName: z.string().min(1).max(300).describe("Exact source name as listed by list_sources"),
        },
        annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
      },
      async (args) => {
        const source = args.sourceName.trim();
        const removed = await withTransaction(async (client) => {
          if (authorId !== undefined) await assertSourceOwned(client, ks, source, authorId);
          const volume = await pruneEntryVolume(client, ks, { source });
          if (volume.chunks === 0) throw notFound(`document '${source}' not found`);
          const chunks = await pruneDeleteBySource(client, ks, source);
          return { sourceName: source, chunks, chars: volume.chars };
        });
        return {
          content: [{ type: "text" as const, text: `Removed document '${source}': ${removed.chunks} chunk(s).\n${JSON.stringify(removed, null, 2)}` }],
          structuredContent: removed,
        };
      },
    );
  }

  return server;
}

/**
 * Derived source name for an MCP feed without an explicit sourceName:
 * `notes/<yyyy-mm-dd>/<slug>` — the slug comes from the given title (else the
 * first heading/line of the text, else "note"), collisions get -2, -3 … so a
 * note never silently overwrites a colleague's document (the write-once rule
 * would otherwise reject it with 400).
 */
async function deriveSourceName(ks: KnowledgeSource, basis: string): Promise<string> {
  const day = new Date().toISOString().slice(0, 10);
  const raw = deriveTextTitle(basis, MAX_TITLE_LEN) ?? "note";
  const slug = raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80) || "note";
  const base = `notes/${day}/${slug}`;
  const exists = dbChunkStore.sourcesExist?.bind(dbChunkStore);
  if (!exists) return base;
  for (let n = 1; n < 1000; n++) {
    const candidate = n === 1 ? base : `${base}-${n}`;
    const found = await exists(ks, [candidate]);
    if (!found.has(candidate)) return candidate;
  }
  return `${base}-${Date.now()}`;
}

/** GET/DELETE on a stateless MCP endpoint answer a spec-compliant 405 (no SSE listening, no sessions). */
function methodNotAllowed(): { status: 405; body: unknown } {
  return {
    status: 405,
    body: {
      jsonrpc: "2.0",
      error: { code: -32000, message: "Method not allowed. gresy MCP is stateless: POST JSON-RPC messages only." },
      id: null,
    },
  };
}

/**
 * Serve one stateless MCP request: fresh ks-pinned server + transport per
 * request. The transport writes the response itself — take over from Fastify
 * with reply.hijack().
 */
async function serveMcpRequest(
  log: AppLogger,
  ks: KnowledgeSource,
  actor: AuthUser | null,
  raw: IncomingMessage,
  out: ServerResponse,
  body: unknown,
): Promise<void> {
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });
  const server = await buildMcpServer(log, ks, actor);
  await server.connect(transport);
  try {
    await transport.handleRequest(raw, out, body);
  } catch (err) {
    log.error({ err }, "mcp transport error");
    if (!out.headersSent) {
      out.writeHead(500, { "content-type": "application/json" });
    }
    if (!out.writableEnded) {
      out.end(
        JSON.stringify({ jsonrpc: "2.0", error: { code: -32700, message: "internal error handling the MCP request" }, id: null }),
      );
    }
  } finally {
    // The response is fully written when handleRequest resolves (JSON
    // mode) — release the per-request server + transport.
    await server.close().catch(() => {});
  }
}

/** Mcp alias params schema (shared 404 shape: the error names the alias). */
const McpKsParamsSchema = z.object({
  alias: z.string().regex(/^[a-z0-9]+(-[a-z0-9]+)*$/).max(20),
});

// ---- discovery directory (GET /mcp) ------------------------------------------

/** The read-only toolset every endpoint carries — ks-pinned (see the tools above). */
export const MCP_TOOLS = ["search", "get_entry", "list_entries", "list_sources", "list_tags"] as const;

/** The write tools (Admin/Editor/Author connections only) — advertised so AI clients can discover them. */
export const MCP_WRITE_TOOLS = ["feed", "remove_document"] as const;

export const McpEndpointEntrySchema = z.object({
  alias: z.string().describe("Knowledge source alias"),
  url: z.string().describe("MCP streamable HTTP endpoint path on this host"),
  description: z.string(),
  instructions: z
    .string()
    .describe(
      "AI guidance appended after the computed default in the MCP initialize `instructions`; '' = the computed default template only",
    ),
  isPublic: z.boolean().describe("true = served without credentials"),
  auth: z
    .enum(["optional", "required"])
    .describe(
      "optional = public ks: works without credentials, presented credentials must still be valid; " +
        "required = Authorization: Bearer <token> (a login JWT or a per-user API key) or X-API-Key: <api key>",
    ),
  transport: z.literal("streamable-http"),
  tools: z
    .array(z.string())
    .describe(
      "tools on the endpoint; none takes a ks parameter. The five read tools are always present; 'feed' and 'remove_document' " +
        "(write tools) are registered only for callers whose role on this ks can feed (Admin, Editor, Author)",
    ),
});

export const McpDirectorySchema = z.object({
  endpoints: z.array(McpEndpointEntrySchema).describe("Sorted by alias"),
});

export type McpEndpointEntry = z.infer<typeof McpEndpointEntrySchema>;

function endpointEntry(ks: KnowledgeSource): McpEndpointEntry {
  return {
    alias: ks.alias,
    url: `/mcp/ks/${ks.alias}`,
    description: ks.description,
    instructions: ks.instructions,
    isPublic: ks.is_public,
    auth: ks.is_public ? "optional" : "required",
    transport: "streamable-http",
    tools: [...MCP_TOOLS, ...MCP_WRITE_TOOLS],
  };
}

/**
 * Which ks a caller may discover (config mcpDiscovery):
 *  - "public" -> public ks for everyone; every ks (public or not) for an
 *    authenticated caller who holds ANY role on it;
 *  - "all"    -> every ks for everyone.
 * ("off" never reaches this helper — the directory route 404s first.)
 * effectiveRoleForKs() is non-null exactly for the roles the `mcp` capability
 * (ACCESS_MATRIX) admits, so the directory can never list an endpoint the
 * guard would refuse.
 */
export function discoverableKs(
  rows: readonly KnowledgeSource[],
  user: AuthUser | null,
  mode: "public" | "all",
): KnowledgeSource[] {
  return rows.filter((ks) => {
    if (mode === "all") return true;
    if (ks.is_public) return true;
    return user !== null && user.effectiveRoleForKs(ks.id) !== null;
  });
}

const mcpRoutes: FastifyPluginAsyncZod = async (app) => {
  // ---- discovery directory ---------------------------------------------------
  //
  // GET /mcp (= /mcp/ = /mcp/ks): the list of available per-ks endpoints.
  // Anonymous-friendly via optionalAuthenticate (a PRESENTED bad credential is
  // still 401 — same rule as the per-ks endpoint). Config mcpDiscovery gates
  // who sees what: "off" -> 404 (feature disabled), "public" (default) ->
  // public ks for everyone + every accessible ks for authenticated callers,
  // "all" -> every ks for everyone. Reads run read-only (withReadonly).
  const directory = async (req: MaybeAuthenticatedRequest): Promise<{ endpoints: McpEndpointEntry[] }> => {
    const mode = config().mcpDiscovery;
    if (mode === "off") throw notFound("MCP discovery is disabled");
    const rows = await withReadonly((client) => listKsRows(client));
    return { endpoints: discoverableKs(rows, req.user ?? null, mode).map(endpointEntry) };
  };

  const directorySchema = {
    tags: ["mcp"],
    summary: "MCP endpoint discovery — the available /mcp/ks/{alias} endpoints (config mcpDiscovery)",
    description:
      "Read-only directory of MCP streamable HTTP endpoints, sorted by alias. Anonymous callers see public ks only; " +
      "authenticated callers (Authorization: Bearer <JWT or API key>, or X-API-Key: <api key>) also see every ks they have access to. " +
      "Config mcpDiscovery: 'off' disables the directory (404), 'public' (default) is the mode described here, " +
      "'all' lists every ks to everyone (perimeter-protected instances). " +
      "Credentials for 'auth: required' endpoints are any credential the REST API accepts — a login JWT or a per-user API key as Authorization: Bearer, or an API key as X-API-Key. " +
      `Each entry's 'instructions' is the ks's own addendum text: the MCP initialize handshake sends the computed default (which names the ks, its description, the caller's role and the tool hints) first and appends this text after it; '' = the default only. The per-ks 'url' is relative — resolve it against the origin serving this directory.`,
    security: [{ bearerAuth: [] }, { apiKeyAuth: [] }, {}],
    response: { 200: McpDirectorySchema },
  } as const;

  for (const url of ["/mcp", "/mcp/", "/mcp/ks"]) {
    app.get(
      url,
      {
        preHandler: [app.optionalAuthenticate],
        schema: url === "/mcp" ? directorySchema : { ...directorySchema, hide: true },
      },
      async (req) => directory(req as MaybeAuthenticatedRequest),
    );
  }

  // POST on the bare /mcp paths is not an MCP connection: answer the
  // credential-free probing case (a scanner POSTing initialize to /mcp) with a
  // 405 + a hint naming the directory and the per-ks endpoint shape.
  for (const url of ["/mcp", "/mcp/", "/mcp/ks"]) {
    app.post(
      url,
      {
        schema: {
          hide: true,
          response: {
            405: z.object({ jsonrpc: z.literal("2.0"), error: z.object({ code: z.number(), message: z.string() }), id: z.null() }),
          },
        },
      },
      async (_req, reply) => {
        reply.header("allow", "GET");
        return reply.status(405).send({
          jsonrpc: "2.0",
          error: {
            code: -32000,
            message:
              "gresy serves one MCP endpoint per knowledge source — GET /mcp lists them; " +
              "send JSON-RPC to /mcp/ks/{alias} (streamable HTTP: POST, Accept: application/json, text/event-stream).",
          },
          id: null,
        });
      },
    );
  }

  // One connection per knowledge source. Authenticated callers: the alias must
  // exist (404 names it) and be accessible (403 otherwise) — settled by
  // requireKsCapability. Anonymous : served ONLY when the pinned ks is
  // public — a non-public or unknown alias 401s (no alias-existence leak).
  const pinnedKs = async (req: MaybeAuthenticatedRequest): Promise<KnowledgeSource> => {
    const ks = req.ks; // resolved by requireKsCapability
    if (!ks) throw req.user ? notFound("knowledge source not found") : unauthorized();
    return ks;
  };

  app.post(
    "/mcp/ks/:alias",
    {
      preHandler: [app.optionalAuthenticate, requireKsCapability("mcp")],
      schema: {
        tags: ["mcp"],
        params: McpKsParamsSchema,
        summary: "MCP streamable HTTP endpoint pinned to one knowledge source (authenticated: ks permission; anonymous: only when the ks is public)",
        description:
          "MCP (Model Context Protocol) streamable HTTP at /mcp/ks/{alias} on the API port: the toolset is scoped to the alias in the URL. " +
          "Stateless. Anonymous callers are served only when the ks is public (isPublic) — otherwise 401; " +
          "authenticated: unknown alias -> 404 naming the ks, no access on it -> 403. " +
          "Read tools (every role): search, get_entry, list_entries, list_sources, list_tags (see the README MCP section). " +
          "Write tools (Admin/Editor/Author roles only, discovered via tools/list): feed { text, title?, sourceName?, replace?, tags?, metadata?, dryRun?, chunkSize?, overlap?, batchSize? } " +
          "and remove_document { sourceName } — the Author role may replace/remove only documents it created. " +
          "search and list_entries accept a 'source' filter: exact-match to one ingested document (a file path/URL as listed by list_sources) — search/list WITHIN one document; no chunk carries it -> empty results.",
        security: [{ bearerAuth: [] }, { apiKeyAuth: [] }, {}],
      },
    },
    async (req, reply) => {
      const reqUser = req as MaybeAuthenticatedRequest;
      const ks = await pinnedKs(reqUser);
      reply.hijack();
      await serveMcpRequest(req.log as AppLogger, ks, reqUser.user ?? null, req.raw, reply.raw, req.body);
    },
  );

  // Trailing-slash twin for the per-ks endpoint (canonical form has none):
  // hand-written client URLs drift, so both spellings work.
  app.post(
    "/mcp/ks/:alias/",
    { preHandler: [app.optionalAuthenticate, requireKsCapability("mcp")], schema: { hide: true } },
    async (req, reply) => {
      const reqUser = req as MaybeAuthenticatedRequest;
      const ks = await pinnedKs(reqUser);
      reply.hijack();
      await serveMcpRequest(req.log as AppLogger, ks, reqUser.user ?? null, req.raw, reply.raw, req.body);
    },
  );

  // GET/DELETE on the per-ks endpoint: stateless 405.
  app.get(
    "/mcp/ks/:alias",
    { schema: { hide: true } },
    async (_req, reply) => {
      const r = methodNotAllowed();
      return reply.status(r.status).send(r.body);
    },
  );

  app.delete(
    "/mcp/ks/:alias",
    { schema: { hide: true } },
    async (_req, reply) => {
      const r = methodNotAllowed();
      return reply.status(r.status).send(r.body);
    },
  );
};

export default mcpRoutes;
