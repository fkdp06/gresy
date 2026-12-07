import { normalizeUrl } from "../config.js";
import type { ChatEndpoint } from "./chat.js";

// ---- chat LLM client ----------------------------------------------------------
//
// The chat completion wire for the two providers the chat.chatModel config
// admits (src/core/chat.ts resolveChatModel owns the URL conventions):
//   ollama -> POST {url}/api/chat        (newline-delimited JSON stream)
//   openai -> POST {url}/chat/completions (SSE `data:` stream)
//
// Failure taxonomy mirrors src/core/embedding.ts so the route can answer
// "provider error" (network) vs "provider rejected the request" (HTTP/response)
// consistently, and NEVER leaks the apiKey: error bodies are scrubbed.
//
// This module stays pg-free and dependency-free (global fetch) so route tests
// can point it at a local mock HTTP server.

export type ChatFailureKind = "network" | "http" | "response" | "aborted";

export class ChatError extends Error {
  public readonly kind: ChatFailureKind;
  public readonly status?: number;
  constructor(message: string, kind: ChatFailureKind = "response", status?: number) {
    super(message);
    this.name = "ChatError";
    this.kind = kind;
    this.status = status;
  }
}

export function isChatError(err: unknown): err is ChatError {
  return err instanceof ChatError;
}

/** True when the caller aborted (client disconnect) — the route stays silent. */
export function isAbortError(err: unknown): boolean {
  return isChatError(err) && err.kind === "aborted";
}

export type ChatRole = "system" | "user" | "assistant" | "tool";

/** One wire message. `tool_calls` is set on assistant turns that invoked tools (openai shape). */
export interface ChatMessage {
  role: ChatRole;
  content: string;
  tool_calls?: ToolCall[];
  tool_call_id?: string;
}

/** OpenAI tool-call shape (both providers use it on the wire; ollama since 0.3). */
export interface ToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

/** OpenAI function-tool schema (what the model may call). */
export interface ToolSchema {
  type: "function";
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

export interface ChatRequest {
  messages: ChatMessage[];
  tools?: ToolSchema[];
  temperature?: number;
  /** Provider-side request timeout (whole completion); default 120 s. */
  timeoutMs?: number;
  /** Caller abort (client disconnect) — the upstream request is cancelled. */
  signal?: AbortSignal;
}

/** One parsed streaming event. */
export type ChatEvent =
  | { type: "delta"; text: string }
  | { type: "tool_call"; call: ToolCall };

/** What one completed completion call produced. */
export interface ChatCompletion {
  text: string;
  toolCalls: ToolCall[];
}

export const DEFAULT_CHAT_TIMEOUT_MS = 120_000;
const MAX_ERROR_BODY = 300;

function baseUrl(endpoint: ChatEndpoint): string {
  return normalizeUrl(endpoint.url);
}

function errMsg(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}

/** Replace every occurrence of a secret with [redacted] (never log/echo a key). */
function scrub(text: string, secrets: (string | undefined)[]): string {
  let out = text;
  for (const s of secrets) {
    if (s && s.length >= 4) out = out.split(s).join("[redacted]");
  }
  return out;
}

/**
 * Combined abort signal: the caller's signal plus a provider timeout, whichever
 * fires first. `timer` is unref'd and cleared by streamChat when the stream
 * settles, so a pending completion never keeps the process alive.
 */
function boundedSignal(
  timeoutMs: number,
  external?: AbortSignal,
): { signal: AbortSignal; timeout: AbortSignal; timer: NodeJS.Timeout } {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  if (external) {
    if (external.aborted) controller.abort();
    else {
      const onAbort = (): void => controller.abort();
      external.addEventListener("abort", onAbort, { once: true });
      controller.signal.addEventListener("abort", () => external.removeEventListener("abort", onAbort), { once: true });
    }
  }
  return { signal: controller.signal, timeout: controller.signal, timer };
}

function mapFetchError(err: unknown, endpoint: ChatEndpoint, external: AbortSignal | undefined, timeout: AbortSignal): never {
  if (external?.aborted) throw new ChatError("chat request aborted", "aborted");
  if (timeout.aborted) throw new ChatError(`chat provider at ${baseUrl(endpoint)} timed out`, "network");
  throw new ChatError(`cannot reach chat provider at ${baseUrl(endpoint)} (${errMsg(err)})`, "network");
}

async function errorFromResponse(res: Response, endpoint: ChatEndpoint): Promise<ChatError> {
  const raw = await res.text().catch(() => "");
  const body = scrub(raw.replace(/\s+/g, " ").trim(), [endpoint.apiKey]).slice(0, MAX_ERROR_BODY);
  const hint = res.status === 401 || res.status === 403 ? "check chat.chatModel.apiKey" : undefined;
  return new ChatError(
    `chat provider returned ${res.status}${body ? `: ${body}` : ""}${hint ? ` (${hint})` : ""}`,
    "http",
    res.status,
  );
}

/** Incremental `data:` / NDJSON line reader over a fetch body. */
async function* readLines(body: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let nl: number;
      while ((nl = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, nl).replace(/\r$/, "");
        buffer = buffer.slice(nl + 1);
        yield line;
      }
    }
    buffer += decoder.decode();
    if (buffer.trim() !== "") yield buffer.replace(/\r$/, "");
  } finally {
    reader.releaseLock();
  }
}

/** Normalize provider tool-call fragments (id may arrive once, name/args split across deltas). */
function mergeToolCall(acc: Map<number, { id?: string; name: string; arguments: string }>, raw: unknown, index: number): void {
  const o = (raw ?? {}) as { id?: unknown; function?: { name?: unknown; arguments?: unknown } };
  const cur = acc.get(index) ?? { name: "", arguments: "" };
  if (typeof o.id === "string" && o.id) cur.id = o.id;
  if (typeof o.function?.name === "string") cur.name += o.function.name;
  if (typeof o.function?.arguments === "string") cur.arguments += o.function.arguments;
  acc.set(index, cur);
}

function finishToolCalls(acc: Map<number, { id?: string; name: string; arguments: string }>): ToolCall[] {
  return [...acc.entries()]
    .sort((a, b) => a[0] - b[0])
    .filter(([, v]) => v.name !== "")
    .map(([i, v], n) => ({
      id: v.id ?? `call_${i}_${n}`,
      type: "function" as const,
      function: { name: v.name, arguments: v.arguments || "{}" },
    }));
}

/** Build the provider-specific request payload. */
function buildPayload(endpoint: ChatEndpoint, req: ChatRequest): Record<string, unknown> {
  if (endpoint.provider === "ollama") {
    const payload: Record<string, unknown> = {
      model: endpoint.model,
      messages: req.messages.map((m) => {
        if (m.role === "tool") return { role: "tool", content: m.content };
        if (m.tool_calls?.length) return { role: m.role, content: m.content, tool_calls: m.tool_calls };
        return { role: m.role, content: m.content };
      }),
      stream: true,
    };
    if (req.tools?.length) payload.tools = req.tools;
    if (req.temperature !== undefined) payload.options = { temperature: req.temperature };
    return payload;
  }
  const payload: Record<string, unknown> = {
    model: endpoint.model,
    messages: req.messages.map((m) => {
      if (m.role === "tool") return { role: "tool", tool_call_id: m.tool_call_id, content: m.content };
      if (m.tool_calls?.length) return { role: m.role, content: m.content || null, tool_calls: m.tool_calls };
      return { role: m.role, content: m.content };
    }),
    stream: true,
  };
  if (req.tools?.length) payload.tools = req.tools;
  if (req.temperature !== undefined) payload.temperature = req.temperature;
  return payload;
}

/** Parse one stream line into zero or more ChatEvents (provider-specific). */
function parseLine(endpoint: ChatEndpoint, line: string): { events: ChatEvent[]; toolAcc?: (acc: Map<number, { id?: string; name: string; arguments: string }>) => void } {
  if (endpoint.provider === "ollama") {
    const trimmed = line.trim();
    if (!trimmed) return { events: [] };
    let obj: Record<string, unknown>;
    try {
      obj = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      return { events: [] };
    }
    if (typeof obj.error === "string" && obj.error) {
      throw new ChatError(`chat provider error: ${scrub(obj.error, [endpoint.apiKey]).slice(0, MAX_ERROR_BODY)}`, "response");
    }
    const msg = (obj.message ?? {}) as { content?: unknown; tool_calls?: unknown };
    const events: ChatEvent[] = [];
    if (typeof msg.content === "string" && msg.content !== "") events.push({ type: "delta", text: msg.content });
    const calls = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
    for (let i = 0; i < calls.length; i++) {
      const c = calls[i] as { id?: unknown; function?: { name?: unknown; arguments?: unknown } };
      events.push({
        type: "tool_call",
        call: {
          id: typeof c.id === "string" && c.id ? c.id : `call_${i}`,
          type: "function",
          function: {
            name: typeof c.function?.name === "string" ? c.function.name : "",
            arguments:
              typeof c.function?.arguments === "string"
                ? c.function.arguments
                : JSON.stringify(c.function?.arguments ?? {}),
          },
        },
      });
    }
    return { events };
  }
  // openai SSE
  const trimmed = line.trim();
  if (!trimmed.startsWith("data:")) return { events: [] }; // `:` comments, `event:`, blank separators
  const data = trimmed.slice(5).trim();
  if (data === "" || data === "[DONE]") return { events: [] };
  let obj: Record<string, unknown>;
  try {
    obj = JSON.parse(data) as Record<string, unknown>;
  } catch {
    return { events: [] };
  }
  if (obj.error !== undefined) {
    const e = obj.error as { message?: unknown } | null;
    const message = typeof e?.message === "string" ? e.message : JSON.stringify(obj.error);
    throw new ChatError(`chat provider error: ${scrub(message, [endpoint.apiKey]).slice(0, MAX_ERROR_BODY)}`, "response");
  }
  const choices = Array.isArray(obj.choices) ? obj.choices : [];
  const events: ChatEvent[] = [];
  const acc = new Map<number, { id?: string; name: string; arguments: string }>();
  for (const choice of choices) {
    const delta = ((choice as { delta?: Record<string, unknown> } | null)?.delta ?? {}) as {
      content?: unknown;
      tool_calls?: unknown;
    };
    if (typeof delta.content === "string" && delta.content !== "") events.push({ type: "delta", text: delta.content });
    const calls = Array.isArray(delta.tool_calls) ? delta.tool_calls : [];
    calls.forEach((c, arrival) => {
      const idx = typeof (c as { index?: unknown })?.index === "number" ? (c as { index: number }).index : arrival;
      mergeToolCall(acc, c, idx);
    });
  }
  if (acc.size === 0) return { events };
  return {
    events,
    toolAcc: (target) => {
      for (const [k, v] of acc) {
        const cur = target.get(k) ?? { name: "", arguments: "" };
        target.set(k, { id: v.id ?? cur.id, name: cur.name + v.name, arguments: cur.arguments + v.arguments });
      }
    },
  };
}

/**
 * Run ONE streaming chat completion: stream deltas/tool-calls through onEvent
 * (called synchronously as they arrive) and resolve with the aggregated
 * result. Throws ChatError on network/HTTP/response failures; an abort (client
 * disconnect) throws ChatError kind "aborted".
 */
export async function streamChat(
  endpoint: ChatEndpoint,
  req: ChatRequest,
  onEvent: (ev: ChatEvent) => void,
): Promise<ChatCompletion> {
  const url = baseUrl(endpoint);
  const headers: Record<string, string> = { "content-type": "application/json", accept: "text/event-stream, application/json" };
  if (endpoint.provider === "openai") headers.authorization = `Bearer ${endpoint.apiKey}`;
  const { signal, timeout, timer } = boundedSignal(req.timeoutMs ?? DEFAULT_CHAT_TIMEOUT_MS, req.signal);

  let res: Response;
  try {
    res = await fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify(buildPayload(endpoint, req)),
      signal,
    });
  } catch (err) {
    clearTimeout(timer);
    mapFetchError(err, endpoint, req.signal, timeout);
  }
  if (!res.ok) throw await errorFromResponse(res, endpoint);
  if (!res.body) {
    clearTimeout(timer);
    throw new ChatError(`chat provider at ${url} returned an empty body`, "response", res.status);
  }

  let text = "";
  const acc = new Map<number, { id?: string; name: string; arguments: string }>();
  try {
    for await (const line of readLines(res.body)) {
      const parsed = parseLine(endpoint, line);
      parsed.toolAcc?.(acc);
      for (const ev of parsed.events) {
        if (ev.type === "delta") text += ev.text;
        onEvent(ev);
      }
    }
  } catch (err) {
    if (isChatError(err)) throw err;
    if (req.signal?.aborted) throw new ChatError("chat request aborted", "aborted");
    if (timeout.aborted) throw new ChatError(`chat provider at ${url} timed out mid-stream`, "network");
    throw new ChatError(`chat stream from ${url} failed (${errMsg(err)})`, "response");
  } finally {
    clearTimeout(timer);
  }
  const toolCalls = finishToolCalls(acc);
  if (text === "" && toolCalls.length === 0) {
    throw new ChatError(`chat provider at ${url} returned no content`, "response", res.status);
  }
  return { text, toolCalls };
}
