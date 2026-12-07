import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { chatConfig, config } from "../config.js";
import { withReadonly, type KnowledgeSource } from "../db.js";
import { findKsByAlias } from "../core/ks-store.js";
import {
  getEntry,
  hitToJson,
  listEntries,
  listSources,
  listTags,
  renderFallbackNotice,
  search,
  type FallbackInfo,
  type SearchHit,
  type SearchHitJson,
} from "../core/search.js";
import { resolveChatModel } from "../core/chat.js";
import { isAbortError, isChatError, streamChat, type ChatMessage, type ToolSchema } from "../core/chat-llm.js";
import type { AuthUser } from "../auth/guard.js";
import { forbidden, notFound, unauthorized } from "../util/errors.js";
import type { FastifyRequest } from "fastify";
import type { AppLogger } from "../logger.js";

// Web chat (home page) — POST /v1/chat/stream, the web-chat design 
//
// One POST streams an answer as Server-Sent Events (text/event-stream) through
// reply.hijack() — the same raw-reply pattern as the MCP streamable-HTTP
// endpoint (routes/mcp.ts), no streaming framework:
//
//   event: sources    (rag mode, before the first delta; TWICE when ks are
//                      selected) — 1st { ks: [] } (context lookup starting),
//                      2nd { ks: [{ ks, hits, fallback? }] } (context found)
//   event: delta      { text }                          incremental answer text
//   event: tool_call  { round, id, name, ks, arguments } one per model tool round (tools mode)
//   event: done       { status, ks, mode, history, rounds, tools }   final status
//   event: error      { message, statusCode }           then the stream closes
//
// Guards, in order (every failure answers JSON BEFORE any provider/search
// call — nothing is half-streamed):
//  1. app.optionalAuthenticate (presented credentials must verify);
//   2. chat disabled (no `chat` section / enabled=false) -> 404;
//   3. anonymous caller + chat.anonymousChat=false -> 401;
//   4. per-ks access: signed-in callers through effectiveRoleForKs() (the same
//      helper the MCP endpoint's guard uses, ACCESS_MATRIX "mcp"); anonymous
// callers only through a PUBLIC ks — the same is_public rule that
//      serves /mcp/ks/{alias} without authentication); unknown alias or no
//      access -> 403, before any LLM/search work.
//
// Two modes:
//   rag   (default): for each selected ks one hybrid search through the SAME
//         core as REST POST /v1/ks/{alias}/search and the MCP `search` tool
//         (src/core/search.ts — never forked), hits formatted as context and
//         injected into the prompt; ONE completion call streams the answer.
//         `auto` degradation reports the same fallback object REST reports;
//         hard provider errors surface as `error` events (never swallowed).
//   tools: the five read-only MCP operations, namespaced per ks
//         (`search__<alias>`, ...), are exposed as OpenAI function tools and
//         execute through the same core the MCP endpoint's tools use. The
//         model loops tool-call -> result -> ... until its final answer.
//         Write operations (feed, prune, ks management) are NOT reachable.
//
// History: the client posts its transcript; the server truncates it to the
// last chat.historyLength entries (messages) before building the prompt and
// keeps no state. A client disconnect aborts the upstream provider request.
//
// Chat is POST-only and performs no DB writes: every search/read runs through
// withReadonly() (BEGIN READ ONLY).

type MaybeAuthenticatedRequest = FastifyRequest & { user?: AuthUser | null };

const HistoryEntrySchema = z.object({
  role: z.enum(["user", "assistant"]).describe("who said it — the current question is NOT part of history"),
  content: z.string().min(1).max(20_000),
});

const ChatStreamBodySchema = z.object({
  message: z.string().min(1).max(20_000).describe("the new question (it is not repeated in history)"),
  ks: z
    .array(z.string().regex(/^[a-z0-9]+(-[a-z0-9]+)*$/).max(20))
    .max(10)
    .describe("knowledge source aliases to ground the answer on; empty = plain LLM chat (no retrieval); every alias must be accessible -> 403 otherwise"),
  history: z
    .array(HistoryEntrySchema)
    .max(500)
    .optional()
    .describe("the client-held transcript, oldest first; truncated server-side to the last chat.historyLength entries"),
  // mode is a SERVER setting (chat.mode in config, default "rag") — the body
  // deliberately carries no mode field so one client cannot pick a strategy
  // the instance operator did not enable.
});

/** SSE `done` payload. */
const ChatDoneSchema = z.object({
  status: z.literal("done"),
  mode: z.enum(["rag", "tools"]),
  ks: z.array(z.string()),
  history: z.number().int().describe("transcript entries sent to the model (after truncation)"),
  rounds: z.number().int().describe("completion calls made (tools mode loops)"),
  tools: z.array(z.string()).optional().describe("tool names executed, in call order (tools mode)"),
});

/** GET /v1/chat/info payload — the only public chat config surface. */
const ChatInfoSchema = z.object({
  enabled: z.boolean().describe("the web chat is usable (chat.enabled=true + a chatModel)"),
  anonymousChat: z.boolean().describe("anonymous (not signed-in) visitors may chat — chat.anonymousChat"),
  mode: z.enum(["rag", "tools"]).optional().describe("the configured retrieval strategy (present only when enabled)"),
});

/** SSE `sources` payload (rag mode). */
const ChatSourcesSchema = z.object({
  ks: z.array(
    z.object({
      ks: z.string(),
      hits: z.array(
        z.object({
          id: z.number().int(),
          source: z.string(),
          title: z.string(),
          chunk_index: z.number().int(),
          score: z.number(),
        }),
      ),
      fallback: z
        .object({ mode: z.literal("keyword"), reason: z.string() })
        .optional()
        .describe("present when auto mode degraded this ks to keyword (same object REST search reports)"),
    }),
  ),
});

/** SSE `error` payload. */
const ChatErrorSchema = z.object({
  message: z.string(),
  statusCode: z.number().int().optional(),
});

/** OpenAPI: the SSE wire format is described as one string payload. */
const ChatStreamResponseSchema = z.string().describe(
  "Server-Sent Events (text/event-stream). Events in order: `sources` (rag mode only, before the first delta) " +
    "{ ks: [{ ks, hits: [{ id, source, title, chunk_index, score }], fallback? }] } — sent once with `ks: []` as soon as the context " +
    "lookup starts, and again with the retrieved hits when sources were selected; `delta` { text } repeated; " +
    "`tool_call` { round, id, name, ks, arguments } (tools mode); then exactly one of `done` { status: \"done\", mode, ks, history, rounds, tools? } " +
    "or `error` { message, statusCode? } — after `error` the stream closes.",
);

// ---- SSE writer ---------------------------------------------------------------

/** Hijacked SSE response: event framing + disconnect detection. */
interface SseSink {
  send: (event: string, data: unknown) => void;
 /** True once the client went away (the upstream request must be aborted). */
  closed: () => boolean;
  signal: AbortSignal;
  end: () => void;
}

function openSse(req: FastifyRequest, raw: import("node:http").ServerResponse): SseSink {
  raw.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache, no-transform",
    connection: "keep-alive",
    "x-accel-buffering": "no",
  });
  raw.flushHeaders?.();
  const controller = new AbortController();
  let ended = false;
  const onClose = (): void => {
    if (ended) return;
    ended = true;
    controller.abort();
  };
  raw.on("close", onClose);
  req.raw.on("aborted", onClose);
  return {
    signal: controller.signal,
    closed: () => ended,
    send(event, data) {
      if (ended || raw.writableEnded) return;
      raw.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    },
    end() {
      ended = true;
      raw.off("close", onClose);
      req.raw.off("aborted", onClose);
      if (!raw.writableEnded) raw.end();
    },
  };
}

// ---- per-ks tool surface (same core as the MCP endpoint) ----------------------

/** The read-only operations a chat ks exposes — exactly the MCP toolset. */
export const CHAT_KS_OPERATIONS = ["search", "get_entry", "list_entries", "list_sources", "list_tags"] as const;
export type ChatKsOperation = (typeof CHAT_KS_OPERATIONS)[number];

export function isChatKsOperation(name: string): name is ChatKsOperation {
  return (CHAT_KS_OPERATIONS as readonly string[]).includes(name);
}

/** Namespaced tool name for one ks: `search__<alias>`. */
export function chatToolName(op: ChatKsOperation, alias: string): string {
  return `${op}__${alias}`;
}

function jsonSchemaOf(schema: z.ZodType): Record<string, unknown> {
  return z.toJSONSchema(schema, { io: "input", target: "draft-7" }) as Record<string, unknown>;
}

const ToolSearchArgs = z.object({
  query: z.string().min(1).describe("Natural language search query"),
  limit: z.number().int().min(1).max(20).optional().describe("Max results (default 8)"),
  tags: z.array(z.string()).max(50).optional().describe("Filter entries by tags (any-of match)"),
  source: z.string().min(1).max(300).optional().describe("Exact-match filter to one ingested document"),
});
const ToolGetEntryArgs = z.object({ id: z.number().int().describe("Entry id from search/list_entries") });
const ToolListEntriesArgs = z.object({
  source: z.string().max(300).optional().describe("Filter by source"),
  limit: z.number().int().min(1).max(100).optional().describe("Max rows (default 20)"),
  offset: z.number().int().min(0).optional().describe("Rows to skip (default 0)"),
});
const ToolListSourcesArgs = z.object({});
const ToolListTagsArgs = z.object({ limit: z.number().int().min(1).max(100).optional().describe("Max tags (default 50)") });

/** OpenAI tool schema per operation (no ks parameter — the name carries it). */
function operationSchema(op: ChatKsOperation): { description: string; parameters: z.ZodType } {
  switch (op) {
    case "search":
      return {
        description: "Hybrid semantic + keyword search in this knowledge source; returns ranked chunks with snippets",
        parameters: ToolSearchArgs,
      };
    case "get_entry":
      return { description: "Fetch one entry (chunk) by id, including full content", parameters: ToolGetEntryArgs };
    case "list_entries":
      return { description: "List entries (id, source, title, chunk index, size)", parameters: ToolListEntriesArgs };
    case "list_sources":
      return { description: "List ingested documents with chunk counts", parameters: ToolListSourcesArgs };
    case "list_tags":
      return { description: "List distinct tags with entry counts", parameters: ToolListTagsArgs };
  }
}

/** Tool schemas for the selected ks, namespaced per ks. */
export function chatToolSchemas(ksList: readonly KnowledgeSource[]): ToolSchema[] {
  const tools: ToolSchema[] = [];
  for (const ks of ksList) {
    for (const op of CHAT_KS_OPERATIONS) {
      const spec = operationSchema(op);
      tools.push({
        type: "function",
        function: {
          name: chatToolName(op, ks.alias),
          description: `${spec.description} (knowledge source '${ks.alias}': ${ks.instructions || ks.description || "no description"})`,
          parameters: jsonSchemaOf(spec.parameters),
        },
      });
    }
  }
  return tools;
}

/**
 * Execute one namespaced tool call through the shared read-only core (the same
 * search/getEntry/listEntries/listSources/listTags the MCP endpoint's tools
 * call). Unknown names and write-shaped operations are refused.
 */
export async function executeChatTool(
  ks: KnowledgeSource,
  op: ChatKsOperation,
  args: Record<string, unknown>,
): Promise<{ text: string; fallback?: FallbackInfo }> {
  switch (op) {
    case "search": {
      const parsed = ToolSearchArgs.parse(args);
      const out = await withReadonly((client) =>
        search(client, ks, { query: parsed.query, limit: parsed.limit ?? 8, tags: parsed.tags, source: parsed.source }),
      );
      const structured: { results: SearchHitJson[]; fallback?: FallbackInfo } = { results: out.hits.map(hitToJson) };
      if (out.fallback) structured.fallback = out.fallback;
      const notice = out.fallback ? `${renderFallbackNotice(out.fallback)}\n\n` : "";
      return { text: `${notice}${JSON.stringify(structured)}`, ...(out.fallback ? { fallback: out.fallback } : {}) };
    }
    case "get_entry": {
      const parsed = ToolGetEntryArgs.parse(args);
      const entry = await withReadonly((client) => getEntry(client, ks, parsed.id));
      if (!entry) return { text: `Entry ${parsed.id} not found in knowledge source '${ks.alias}'` };
      return {
        text: JSON.stringify({
          id: Number(entry.id),
          source: entry.source,
          title: entry.title,
          chunk_index: entry.chunk_index,
          content: entry.content,
          metadata: entry.metadata,
          created_at: entry.created_at,
        }),
      };
    }
    case "list_entries": {
      const parsed = ToolListEntriesArgs.parse(args);
      const rows = await withReadonly((client) =>
        listEntries(client, ks, { source: parsed.source, limit: parsed.limit ?? 20, offset: parsed.offset ?? 0 }),
      );
      return { text: JSON.stringify(rows) };
    }
    case "list_sources": {
      const rows = await withReadonly((client) => listSources(client, [ks]));
      return { text: JSON.stringify(rows) };
    }
    case "list_tags": {
      const parsed = ToolListTagsArgs.parse(args);
      const rows = await withReadonly((client) => listTags(client, ks, { limit: parsed.limit ?? 50 }));
      return { text: JSON.stringify(rows) };
    }
  }
}

// ---- prompt building ----------------------------------------------------------

const SYSTEM_PROMPT =
  "You are gresy, an assistant answering questions from a Postgres-backed knowledge source (ks) server. " +
  "Answer in the language of the question, concisely, and cite the sources you used as [ks/source]. " +
  "When the provided context does not contain the answer, say so plainly instead of inventing it.";

const TOOLS_SYSTEM_PROMPT =
  "You are gresy, an assistant with read-only access to Postgres-backed knowledge sources (ks). " +
  "Use the provided tools (named <operation>__<ks>) to search or read before answering; cite the sources you used as [ks/source]. " +
  "When the tools do not contain the answer, say so plainly instead of inventing it.";

/** How many hits per ks feed the rag context. */
const RAG_HITS_PER_KS = 8;
/** Chars of snippet content per hit kept in the context block. */
const RAG_SNIPPET_CHARS = 700;

export interface ChatTranscriptEntry {
  role: "user" | "assistant";
  content: string;
}

/** Truncate a client transcript to its last `length` entries (0 = none). */
export function truncateHistory(history: readonly ChatTranscriptEntry[], length: number): ChatTranscriptEntry[] {
  if (length <= 0) return [];
  return history.slice(Math.max(0, history.length - length));
}

/** Render rag search hits as one context block (ks alias + source + title + snippet). */
export function formatRagContext(perKs: ReadonlyArray<{ ks: string; hits: SearchHit[] }>): string {
  const blocks: string[] = [];
  for (const { ks, hits } of perKs) {
    if (hits.length === 0) continue;
    const lines = hits.map(
      (h, i) =>
        `[${i + 1}] ks=${ks} id=${h.id} source=${h.source}${h.title ? ` title=${h.title}` : ""} chunk=${h.chunk_index}\n` +
        `${h.snippet.replace(/\s+/g, " ").trim().slice(0, RAG_SNIPPET_CHARS)}`,
    );
    blocks.push(`### ${ks}\n${lines.join("\n\n")}`);
  }
  if (blocks.length === 0) return "";
  return `Context retrieved from the selected knowledge sources (ranked hybrid search results):\n\n${blocks.join("\n\n")}`;
}

/** Build the provider messages: system prompt, truncated history, current question. */
export function buildMessages(
  mode: "rag" | "tools",
  history: readonly ChatTranscriptEntry[],
  message: string,
  context: string,
): ChatMessage[] {
  const messages: ChatMessage[] = [{ role: "system", content: mode === "rag" ? SYSTEM_PROMPT : TOOLS_SYSTEM_PROMPT }];
  for (const h of history) messages.push({ role: h.role, content: h.content });
  const question = context ? `${context}\n\nQuestion: ${message}` : message;
  messages.push({ role: "user", content: question });
  return messages;
}

// ---- guards -------------------------------------------------------------------

/**
 * Resolve the chat section + caller + the accessible ks rows, or throw the
 * JSON error (404/401/403) before anything is streamed. Duplicate aliases are
 * collapsed (order kept).
 */
async function guard(
  req: MaybeAuthenticatedRequest,
  aliases: readonly string[],
): Promise<{ chat: NonNullable<ReturnType<typeof chatConfig>>; user: AuthUser | null; ksList: KnowledgeSource[] }> {
  const chat = chatConfig();
  if (!chat) throw notFound("chat is disabled");
  const user = req.user ?? null;
  if (!user && !chat.anonymousChat) throw unauthorized("chat requires sign-in (chat.anonymousChat is false)");
  const unique = [...new Set(aliases)];
  const ksList: KnowledgeSource[] = [];
  for (const alias of unique) {
    const ks = await withReadonly((client) => findKsByAlias(client, alias));
    // Unknown and inaccessible aliases answer the same 403 (no existence leak
    // for callers without rights; the same message as the per-ks guard).
    if (!ks) throw forbidden(`forbidden — knowledge source '${alias}' is not accessible`);
    const role = user?.effectiveRoleForKs(ks.id) ?? null;
    // Anonymous callers are served only PUBLIC ks — the rule that also
    // serves /mcp/ks/{alias} without authentication; a signed-in caller still
    // needs a role (the MCP guard's semantics). Unknown alias, private ks and
    // no-access answer the SAME 403 — an anonymous caller cannot tell them
    // apart (no existence leak).
    if (!role && !(ks.is_public && !user)) throw forbidden(`forbidden — no access to ks '${alias}'`);
    ksList.push(ks);
  }
  return { chat, user, ksList };
}

// ---- streaming pipeline --------------------------------------------------------

interface RunContext {
  log: AppLogger;
  endpoint: ReturnType<typeof resolveChatModel>;
  mode: "rag" | "tools";
  ksList: KnowledgeSource[];
  history: ChatTranscriptEntry[];
  message: string;
  sink: SseSink;
  reqId: string;
}

function logError(ctx: RunContext, err: unknown, event: string): void {
  ctx.log.error(
    { err, reqId: ctx.reqId, event, route: "/v1/chat/stream", stack: err instanceof Error ? err.stack : undefined },
    "chat stream error",
  );
}

/** rag: one hybrid search per ks (shared core), then one streaming completion. */
async function runRag(ctx: RunContext): Promise<{ rounds: number }> {
  const sources: Array<{ ks: string; hits: SearchHit[] }> = [];
  const sourcesEvent: z.infer<typeof ChatSourcesSchema> = { ks: [] };
  // The `sources` event was already announced by streamChatAnswer (empty list);
  // this one carries the selected ks and their hits — and is sent only when at
  // least one ks is selected (the `if` below). With an empty ks list rag mode
  // therefore emits ONE `sources` ({ ks: [] }), the "no retrieval" opener the
  // SPA client keys on (ui/src/api/client.ts, HomeView onSources). A ks that
  // retrieved zero hits still appears in the second event with `hits: []`.

  for (const ks of ctx.ksList) {
    if (ctx.sink.closed()) throw new Error("client disconnected");
    const out = await searchOnce(ctx, ks, ctx.message);
    if (out.fallback) {
      // Same degradation REST search reports (auto mode, network-level only).
      ctx.log.warn({ reqId: ctx.reqId, ks: ks.alias, fallback: out.fallback }, "chat rag search fallback");
    }
    sources.push({ ks: ks.alias, hits: out.hits });
    sourcesEvent.ks.push({
      ks: ks.alias,
      hits: out.hits.map((h) => ({ id: h.id, source: h.source, title: h.title, chunk_index: h.chunk_index, score: h.score })),
      ...(out.fallback ? { fallback: out.fallback } : {}),
    });
  }
  if (ctx.ksList.length > 0) ctx.sink.send("sources", sourcesEvent);
  const messages = buildMessages("rag", ctx.history, ctx.message, formatRagContext(sources));
  await streamChat(ctx.endpoint, { messages, signal: ctx.sink.signal }, (ev) => {
    if (ev.type === "delta") ctx.sink.send("delta", { text: ev.text });
  });
  return { rounds: 1 };
}

/** tools: loop completion -> tool calls -> results until the model answers. */
async function runTools(ctx: RunContext): Promise<{ rounds: number; tools: string[] }> {
  const byAlias = new Map(ctx.ksList.map((ks) => [ks.alias, ks]));
  const tools = chatToolSchemas(ctx.ksList);
  const messages = buildMessages("tools", ctx.history, ctx.message, "");
  const used: string[] = [];
  let round = 0;
  for (;;) {
    if (ctx.sink.closed()) throw new Error("client disconnected");
    round++;
    const completion = await streamChat(
      ctx.endpoint,
      { messages, tools: tools.length > 0 ? tools : undefined, signal: ctx.sink.signal },
      (ev) => {
        if (ev.type === "delta") ctx.sink.send("delta", { text: ev.text });
      },
    );
    if (completion.toolCalls.length === 0) {
      return { rounds: round, tools: used };
    }
    // The model asked for tools: record the assistant turn, run every call
    // read-only, and feed each result back.
    messages.push({ role: "assistant", content: completion.text, tool_calls: completion.toolCalls });
    for (const call of completion.toolCalls) {
      const { op, ks } = resolveToolCall(byAlias, call.function.name);
      let summary: Record<string, unknown>;
      try {
        summary = call.function.arguments ? (JSON.parse(call.function.arguments) as Record<string, unknown>) : {};
      } catch {
        summary = { raw: call.function.arguments };
      }
      ctx.sink.send("tool_call", { round, id: call.id, name: call.function.name, ks: ks?.alias ?? null, arguments: summary });
      let text: string;
      if (!op || !ks) {
        text = `Tool '${call.function.name}' is not available — only the read-only tools of the selected knowledge sources exist.`;
      } else {
        used.push(call.function.name);
        try {
          text = (await executeChatTool(ks, op, summary)).text;
        } catch (err) {
          // A tool failure is reported back to the model (it can retry another
          // way); the stream keeps going. Hard errors are still logged.
          logError(ctx, err, "chat_tool_error");
          text = `Tool '${call.function.name}' failed: ${err instanceof Error ? err.message : String(err)}`;
        }
      }
      messages.push({
        role: "tool",
        tool_call_id: call.id,
        content: text.slice(0, 20_000),
      });
    }
  }
}

/** `search__<alias>` -> operation + ks row; unknown names resolve to nulls. */
function resolveToolCall(byAlias: ReadonlyMap<string, KnowledgeSource>, name: string): { op?: ChatKsOperation; ks?: KnowledgeSource } {
  const sep = name.indexOf("__");
  if (sep < 0) return {};
  const op = name.slice(0, sep);
  const alias = name.slice(sep + 2);
  if (!isChatKsOperation(op)) return {};
  const ks = byAlias.get(alias);
  return ks ? { op, ks } : {};
}

/** Drive one streamed chat: guards already passed; everything lands as SSE events. */
async function streamChatAnswer(ctx: RunContext): Promise<void> {
  // rag always announces the context (even an empty ks list: `sources.ks = []`
  // is the "no retrieval" signal, so a client never waits for it in vain).
  if (ctx.mode === "rag") ctx.sink.send("sources", { ks: [] } satisfies z.infer<typeof ChatSourcesSchema>);
  try {
    const result: { rounds: number; tools?: string[] } = ctx.mode === "rag" ? await runRag(ctx) : await runTools(ctx);
    const done: z.infer<typeof ChatDoneSchema> = {
      status: "done",
      mode: ctx.mode,
      ks: ctx.ksList.map((k) => k.alias),
      history: ctx.history.length,
      rounds: result.rounds,
      ...(result.tools && result.tools.length > 0 ? { tools: result.tools } : {}),
    };
    ctx.sink.send("done", done);
  } catch (err) {
    if (isAbortError(err) || ctx.sink.closed()) {
      // Client disconnect: the upstream request is already aborted; nothing to report.
      ctx.log.info({ reqId: ctx.reqId, event: "chat_stream_aborted", ks: ctx.ksList.map((k) => k.alias) }, "chat stream aborted by client");
      return;
    }
    logError(ctx, err, "chat_stream_error");
    const statusCode = isChatError(err) ? (err.status ?? 502) : 502;
    ctx.sink.send("error", { message: err instanceof Error ? err.message : String(err), statusCode });
  } finally {
    ctx.sink.end();
  }
}

/**
 * ONE per-ks hybrid search through the shared core. The chat endpoint must
 * not write, so searches run inside withReadonly() (BEGIN READ ONLY). If the
 * entry table of an accessible ks is somehow absent (half-created row), the
 * ks contributes no context instead of failing the whole answer.
 */
async function searchOnce(
  ctx: Pick<RunContext, "log" | "reqId">,
  ks: KnowledgeSource,
  query: string,
): Promise<Awaited<ReturnType<typeof search>>> {
  const missingTable = (err: unknown): boolean => (err as { code?: unknown } | null)?.code === "42P01";
  try {
    return await withReadonly((client) => search(client, ks, { query, mode: config().searchMode, limit: RAG_HITS_PER_KS }));
  } catch (err) {
    if (!missingTable(err)) throw err;
    ctx.log.warn({ reqId: ctx.reqId, ks: ks.alias }, "chat rag search skipped: entry table missing");
    return { hits: [] };
  }
}

const chatRoutes: FastifyPluginAsyncZod = async (app) => {
  app.post(
    "/chat/stream",
    {
      preHandler: [app.optionalAuthenticate],
      schema: {
        tags: ["chat"],
        summary: "Web chat — stream an answer as Server-Sent Events (mode from the server's chat.mode config: rag = hybrid-search context, tools = read-only MCP tool loop)",
        description:
          "POST-only, no DB writes. Streams `sources` (rag), `delta`, `tool_call` (tools) and a final `done` — or `error` — as SSE. " +
          "The retrieval mode is the server's `chat.mode` config setting (default `rag`), not a per-request choice. " +
          "chat.enabled=false -> 404; anonymous callers need chat.anonymousChat=true (401 otherwise) and may use PUBLIC ks only " +
          "(signed-in callers need a role); every alias in `ks` must be accessible — 403 before any LLM or search call, and unknown/private/inaccessible aliases answer the same 403. " +
          "`history` is truncated to the last chat.historyLength entries. " +
          "A client disconnect aborts the upstream provider request.",
        body: ChatStreamBodySchema,
        response: { 200: ChatStreamResponseSchema },
        security: [{ bearerAuth: [] }, { apiKeyAuth: [] }, {}],
      },
    },
    async (req, reply) => {
      const body = req.body;
      // Guards settle everything that can answer JSON; the stream starts only
      // after the last one passed.
      const { chat, ksList } = await guard(req as MaybeAuthenticatedRequest, body.ks);
      // chat.mode (config, default "rag") decides the strategy — the request
      // body carries no mode field.
      const mode = chat.mode;
      const endpoint = resolveChatModel(chat.chatModel);
      const history = truncateHistory(body.history ?? [], chat.historyLength);
      const log = req.log as AppLogger;

      reply.hijack();
      const sink = openSse(req, reply.raw);
      await streamChatAnswer({
        log,
        endpoint,
        mode,
        ksList,
        history,
        message: body.message,
        sink,
        reqId: String(req.id),
      });
    },
  );

  // Public availability probe (no auth, no DB): the home page reads this
  // instead of guessing from /docs-json, so an anonymous visitor sees the chat
  // only when the instance actually allows anonymous chatting.
  app.get(
    "/chat/info",
    {
      schema: {
        tags: ["chat"],
        summary: "Web chat availability (public) — no config details beyond the two flags",
        description:
          "GET-only, no auth, no DB. `enabled` = the web chat is usable (chat.enabled=true + a chatModel); " +
          "`anonymousChat` = not-signed-in visitors may chat (chat.anonymousChat). Registered unconditionally, so it " +
          "always answers 200 — chat disabled reads `{ enabled: false, anonymousChat: false }`. " +
          "`mode` names the configured retrieval strategy when enabled.",
        response: { 200: ChatInfoSchema },
      },
    },
    async () => {
      const chat = chatConfig();
      if (!chat) return { enabled: false, anonymousChat: false };
      return { enabled: true, anonymousChat: chat.anonymousChat, mode: chat.mode };
    },
  );
};

export default chatRoutes;
