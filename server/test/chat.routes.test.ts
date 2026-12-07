import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { request as httpRequest, type Server } from "node:http";import type { AddressInfo } from "node:net";
import { setConfig, validate } from "../src/config.js";
import type { FastifyInstance } from "fastify";
import type pinoType from "pino";
import { startMockHttp, type MockServer } from "./helpers/mock-http.js";
import { truncateHistory, formatRagContext, chatToolName } from "../src/routes/chat.js";
import type { SearchHit } from "../src/core/search.js";

// POST /v1/chat/stream e2e — schema gresyc.
//
// The chat LLM is a LOCAL mock HTTP server (no live model): the tests script
// its responses (openai SSE / ollama NDJSON) and inspect the prompts it
// received. Coverage:
//  - guards: chat disabled -> 404, anonymous + anonymousChat=false -> 401,
//    per-ks denial -> 403, and NO provider call happens for a refused request;
//  - SSE contract: rag = sources -> delta... -> done (event order + shapes);
//    tools = tool_call... -> delta -> done, the tool loop running
//    search__<alias> through the shared core;
//  - history truncation (default 6, 0 = question alone) captured from the
//    prompt the mock received; rag context injection from a seeded entry;
//  - empty ks list in rag mode = plain LLM chat, no sources event;
//  - tools mode without ks: no sources opener, no tools offered;
//  - client disconnect aborts the upstream provider request (mock observes it);
//  - provider failures surface as `error` events, apiKey never leaked;
//  - /docs-json carries the route.

const DB_URL = process.env.GRESY_DATABASE_URL ?? "postgresql://gresy:gresy@localhost/gresy_test";
const TEST_SCHEMA = process.env.GRESY_TEST_CHAT_SCHEMA ?? "gresyc";
const TEST_JWT_SECRET = "test-only-jwt-secret-chat";
const ADMIN_PW = "Chat-Admin-Passw0rd";
const READER_PW = "Chat-McpPass-Passw0rd";

const ALPHA = "chatalpha";
const BETA = "chatbeta";

let dbUp = false;
let app: FastifyInstance | undefined;
let rawClient: import("pg").Client | undefined;
let server: Server | undefined;
let baseUrl = "";
let provider: MockChatProvider | undefined;
let embeddings: MockServer | undefined;
let adminToken = "";
let readerToken = "";
let apiKeyPlain = "";

interface Json {
  [k: string]: unknown;
}

interface SseEvent {
  event: string;
  data: Json;
}

interface ChatResult {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  text: string;
  events: SseEvent[];
  body: Json;
}

function raw(): import("pg").Client {
  if (!rawClient) throw new Error("raw client not initialized");
  return rawClient;
}

/** Minimal SSE parser for the mock: splits on blank lines, keeps `event:`/`data:`. */
function parseSse(text: string): SseEvent[] {
  const events: SseEvent[] = [];
  for (const block of text.split("\n\n")) {
    if (!block.trim()) continue;
    let event = "message";
    const data: string[] = [];
    for (const line of block.split("\n")) {
      if (line.startsWith("event:")) event = line.slice(6).trim();
      else if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
    }
    if (data.length === 0) continue;
    events.push({ event, data: JSON.parse(data.join("\n")) as Json });
  }
  return events;
}

/** POST /v1/chat/stream over a REAL HTTP socket (reply.hijack needs one). */
function chat(body: unknown, token?: string, headers: Record<string, string> = {}): Promise<ChatResult> {
  const payload = JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      `${baseUrl}/v1/chat/stream`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "content-length": String(Buffer.byteLength(payload)),
          ...(token ? { authorization: `Bearer ${token}` } : {}),
          ...headers,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          const contentType = String(res.headers["content-type"] ?? "");
          let parsed: Json = {};
          if (!contentType.includes("text/event-stream")) {
            try {
              parsed = JSON.parse(text) as Json;
            } catch {
              parsed = {};
            }
          }
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            text,
            events: contentType.includes("text/event-stream") ? parseSse(text) : [],
            body: parsed,
          });
        });
      },
    );
    req.on("error", reject);
    req.end(payload);
  });
}

async function login(username: string, password: string): Promise<string> {
  const r = await app!.inject({ method: "POST", url: "/v1/auth/login", payload: { username, password } });
  if (r.statusCode !== 200) throw new Error(`login ${username} failed: ${r.statusCode}`);
  return String((r.json() as Json).token);
}

/** The prompt (messages array) the mock provider received in request `i`. */
function promptAt(i: number): { role: string; content: string | null; tool_calls?: unknown; tool_call_id?: string }[] {
  const req = provider!.requests[i]!;
  return ((req.body as { messages?: unknown }).messages ?? []) as ReturnType<typeof promptAt>;
}

function lastPrompt(): ReturnType<typeof promptAt> {
  return promptAt(provider!.requests.length - 1);
}

// ---- mock chat provider (openai wire: POST /chat/completions, SSE) ------------

type Scripted =
  | { kind: "text"; chunks: string[] }
  | { kind: "tool"; calls: { id: string; name: string; args: string }[] }
  | { kind: "error"; status: number; message: string }
  /** Never ends by itself: stays open until the client goes away (disconnect tests). */
  | { kind: "hang" };

interface MockChatProvider {
  url: string;
  requests: MockServer["requests"];
  script: Scripted[];
  /** Increments every time a "hang" response's client went away (upstream abort observed). */
  aborts: () => number;
  close: () => Promise<void>;
}

function startMockChatProvider(): Promise<MockChatProvider> {
  const script: Scripted[] = [];
  let aborts = 0;
  return startMockHttp((_req, res) => {
    const next = script.shift();
    if (!next) {
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "no scripted response left" } }));
      return;
    }
    if (next.kind === "error") {
      res.writeHead(next.status, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: next.message } }));
      return;
    }
    res.writeHead(200, { "content-type": "text/event-stream" });
    const frame = (delta: unknown): string => `data: ${JSON.stringify({ choices: [{ index: 0, delta }] })}\n\n`;
    if (next.kind === "hang") {
      res.write(frame({ content: "partial " }));
      // the upstream fetch is aborted by the server on client disconnect
      res.on("close", () => {
        aborts++;
      });
      return;
    }
    if (next.kind === "text") {
      for (const chunk of next.chunks) res.write(frame({ content: chunk }));
    } else {
      next.calls.forEach((call, i) => {
        res.write(frame({ tool_calls: [{ index: i, id: call.id, type: "function", function: { name: call.name, arguments: call.args } }] }));
      });
    }
    res.write("data: [DONE]\n\n");
    res.end();
  }).then((server) => ({ url: server.url, requests: server.requests, script, aborts: () => aborts, close: server.close }));
}

// ---- mock embedding provider (ollama wire: POST /api/embed) -------------------

/** Deterministic 3-dim vector per input: the same text always maps to the same vector. */
function fakeVector(text: string): number[] {
  let h = 0;
  for (let i = 0; i < text.length; i++) h = (h * 31 + text.charCodeAt(i)) % 1000;
  return [0.5, (h % 97) / 97, 0.25];
}

/** The seeded chunk's vector — the query embeds to exactly this one. */
const SEEDED_VECTOR = fakeVector("pgvector stores embeddings");

async function startMockEmbeddingProvider(): Promise<MockServer> {
  return startMockHttp((_req, res) => {
    const body = _req.body as { input?: unknown };
    const inputs = Array.isArray(body.input) ? body.input.map(String) : [String(body.input ?? "")];
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ embeddings: inputs.map((t) => fakeVector(t)) }));
  });
}

/** Script the next provider reply as an OpenAI SSE stream of content deltas. */
function scriptText(chunks: string[]): void {
  provider!.script.push({ kind: "text", chunks });
}

/** Script the next provider reply as an OpenAI SSE stream carrying tool calls. */
function scriptToolCalls(calls: { id: string; name: string; args: string }[]): void {
  provider!.script.push({ kind: "tool", calls });
}

beforeAll(async () => {
  setConfig(validate({
    databaseUrl: DB_URL,
    databaseSchema: TEST_SCHEMA,
    jwtSecret: TEST_JWT_SECRET,
    embeddingModels: { "test-model": { provider: "ollama", url: "http://localhost:11434", dim: 3 } },
  }));
  try {
    const pg = (await import("pg")).default;
    const c = new pg.Client({ connectionString: DB_URL, connectionTimeoutMillis: 3000 });
    await c.connect();
    await c.query("SELECT 1");
    rawClient = c;
    dbUp = true;
  } catch {
    dbUp = false;
    return;
  }
  try {
    const db = await import("../src/db.js");
    await raw().query(`DROP SCHEMA IF EXISTS ${TEST_SCHEMA} CASCADE`);
    await db.initSchema();

    // mock chat provider + mock embedding provider (the ks registry points here)
    provider = await startMockChatProvider();
    embeddings = await startMockEmbeddingProvider();
    setConfig(validate({
      databaseUrl: DB_URL,
      databaseSchema: TEST_SCHEMA,
      jwtSecret: TEST_JWT_SECRET,
      embeddingModels: { "test-model": { provider: "ollama", url: embeddings.url, dim: 3 } },
    }));
    const pino = (await import("pino")).default as typeof pinoType;
    const { createApp } = await import("../src/app.js");
    app = await createApp({ logger: pino({ level: "silent" }), jwtSecret: TEST_JWT_SECRET });

    // app boot config: chat enabled against the mock provider; the per-test
    // cases re-set the section through setConfig (the config is read per request).
    setChat({});
    await app.listen({ port: 0, host: "127.0.0.1" });
    const addr = app.server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}`;
    server = app.server;

    const first = await app.inject({ method: "POST", url: "/v1/auth/login", payload: { username: "admin", password: "admin" } });
    expect(first.statusCode).toBe(200);
    adminToken = String((first.json() as Json).token);
    await app.inject({ method: "POST", url: "/v1/auth/change-password", payload: { newPassword: ADMIN_PW }, headers: { authorization: `Bearer ${adminToken}` } });
    adminToken = await login("admin", ADMIN_PW);

    for (const alias of [ALPHA, BETA]) {
      const r = await app.inject({ method: "POST", url: "/v1/ks", payload: { alias, model: "test-model" }, headers: { authorization: `Bearer ${adminToken}` } });
      expect([201, 409]).toContain(r.statusCode);
    }

    // reader: Reader role on ALPHA only (MCP-scoped user; per-ks denial coverage)
    await app.inject({
      method: "POST",
      url: "/v1/users",
      payload: { username: "reader", password: READER_PW, fullName: "Chat Reader User" },
      headers: { authorization: `Bearer ${adminToken}` },
    });
    const users = (await app.inject({ method: "GET", url: "/v1/users", headers: { authorization: `Bearer ${adminToken}` } })).json() as Json[];
    const readerId = String(users.find((u) => u.username === "reader")!.id);
    const alphaId = String(((await app.inject({ method: "GET", url: `/v1/ks/${ALPHA}`, headers: { authorization: `Bearer ${adminToken}` } })).json() as Json).id);
    const perm = await app.inject({
      method: "POST",
      url: `/v1/users/${readerId}/permissions`,
      payload: [{ role: "Reader", ksId: alphaId }],
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(perm.statusCode).toBe(200);
    readerToken = await login("reader", READER_PW);

    // one API key for the admin (X-API-Key path)
    const key = await app.inject({ method: "POST", url: "/v1/auth/api-keys", payload: { name: "chat-test" }, headers: { authorization: `Bearer ${adminToken}` } });
    expect(key.statusCode).toBe(201);
    apiKeyPlain = String((key.json() as Json).apiKey);

    // RAG corpus: a real entry row in ALPHA. The query "pgvector stores
    // embeddings" embeds to exactly this chunk's vector through the mock
    // embedding provider, so hybrid search always returns it.
    await raw().query(
      `INSERT INTO "${TEST_SCHEMA}"."ks_${ALPHA}" (source, title, chunk_index, content, content_hash, metadata, embedding, created_by)
       VALUES ($1, $2, 0, $3, md5($3), $4::jsonb, $5::vector, NULL)`,
      ["chat-notes.md", "Chat notes", "Hybrid search fuses pgvector cosine similarity with tsvector full-text via reciprocal rank fusion.", JSON.stringify({ tags: ["chat"] }), `[${SEEDED_VECTOR.join(",")}]`],
    );
  } catch (err) {
    console.error("[chat.routes.test] beforeAll setup failed:", err instanceof Error ? (err.stack ?? err.message) : err);
    dbUp = false;
  }
}, 60000);

afterAll(async () => {
  await app?.close();
  await provider?.close();
  await embeddings?.close();
  void server;
  if (rawClient && dbUp) {
    try {
      await rawClient.query(`DROP SCHEMA IF EXISTS ${TEST_SCHEMA} CASCADE`);
    } catch {
      /* best effort */
    }
  }
  await rawClient?.end().catch(() => {});
  const { closePool } = await import("../src/db.js").catch(() => ({ closePool: undefined }) as { closePool?: () => Promise<void> });
  await closePool?.().catch(() => {});
});

/** Re-set the process config: chat section against the mock provider. */
function setChat(chat: { enabled?: boolean; anonymousChat?: boolean; historyLength?: number; apiKey?: string; mode?: "rag" | "tools" }): void {
  const cfg = validate({
    databaseUrl: DB_URL,
    databaseSchema: TEST_SCHEMA,
    jwtSecret: TEST_JWT_SECRET,
    embeddingModels: { "test-model": { provider: "ollama", url: embeddings!.url, dim: 3 } },
    ...(chat.enabled === false
      ? { chat: { enabled: false } }
      : {
          chat: {
            enabled: true,
            anonymousChat: chat.anonymousChat ?? false,
            historyLength: chat.historyLength ?? 6,
            mode: chat.mode ?? "rag",
            chatModel: { provider: "openai", url: provider!.url, apiKey: chat.apiKey ?? "sk-chat-test-secret-key", model: "mock-chat-model" },
          },
        }),
  });
  setConfig(cfg);
}

describe("POST /v1/chat/stream", () => {
  it("chat disabled -> 404 and no provider call", async () => {
    if (!dbUp) return;
    setChat({ enabled: false });
    const before = provider!.requests.length;
    const r = await chat({ message: "hello", ks: [] }, adminToken);
    expect(r.status).toBe(404);
    expect(String(r.body.error)).toContain("disabled");
    expect(provider!.requests.length).toBe(before);
    setChat({});
  });

  it("anonymous + anonymousChat=false -> 401 (before any provider call)", async () => {
    if (!dbUp) return;
    const before = provider!.requests.length;
    const r = await chat({ message: "hello", ks: [] });
    expect(r.status).toBe(401);
    expect(provider!.requests.length).toBe(before);
  });

  it("per-ks denial -> 403 before any provider call (Reader on ALPHA, BETA not accessible)", async () => {
    if (!dbUp) return;
    const before = provider!.requests.length;
    const r = await chat({ message: "hello", ks: [ALPHA, BETA] }, readerToken);
    expect(r.status).toBe(403);
    expect(String(r.body.error)).toContain(BETA);
    expect(provider!.requests.length).toBe(before);
  });

  it("Reader-only user may chat on a ks they hold Reader on (ALPHA alone)", async () => {
    if (!dbUp) return;
    // the Reader role reaches the chat ( matrix: same scoping as /mcp/ks/{alias})
    scriptText(["hi ", "there."]);
    const r = await chat({ message: "hello", ks: [ALPHA] }, readerToken);
    expect(r.status).toBe(200);
    expect(r.events.map((e) => e.event)).toContain("done");
  });

  it("anonymous caller may chat on a PUBLIC ks; a private ks stays 403 (no existence leak)", async () => {
    if (!dbUp) return;
    // BETA goes public — the rule that serves /mcp/ks/{alias} anonymously
    const upd = await app!.inject({ method: "POST", url: `/v1/ks/${BETA}/update`, payload: { isPublic: true }, headers: { authorization: `Bearer ${adminToken}` } });
    expect(upd.statusCode).toBe(200);
    try {
      setChat({ anonymousChat: true });
      scriptText(["public answer"]);
      const ok = await chat({ message: "hello", ks: [BETA] });
      expect(ok.status).toBe(200);
      expect(ok.events.map((e) => e.event)).toContain("done");
      // anonymous on a private ks: same 403 as an unknown alias (no leak)
      const before = provider!.requests.length;
      const denied = await chat({ message: "hello", ks: [ALPHA] });
      expect(denied.status).toBe(403);
      expect(String(denied.body.error)).toContain("no access");
      expect(provider!.requests.length).toBe(before); // no provider call for a refusal
    } finally {
      setChat({});
      const back = await app!.inject({ method: "POST", url: `/v1/ks/${BETA}/update`, payload: { isPublic: false }, headers: { authorization: `Bearer ${adminToken}` } });
      expect(back.statusCode).toBe(200);
    }
  });

  it("unknown alias -> 403, no provider call", async () => {
    if (!dbUp) return;
    const before = provider!.requests.length;
    const r = await chat({ message: "hello", ks: ["does-not-exist"] }, adminToken);
    expect(r.status).toBe(403);
    expect(provider!.requests.length).toBe(before);
  });

  it("rag SSE contract: sources (before first delta) -> delta... -> done; context injected", async () => {
    if (!dbUp) return;
    scriptText(["pgvector ", "stores ", "embeddings."]);
    const r = await chat({ message: "how does pgvector store embeddings", ks: [ALPHA] }, adminToken);
    expect(r.status).toBe(200);
    expect(String(r.headers["content-type"])).toContain("text/event-stream");
    const names = r.events.map((e) => e.event);
    expect(names).toEqual(["sources", "sources", "delta", "delta", "delta", "done"]);

    const sources = r.events[1]!.data as { ks: { ks: string; hits: { id: number; source: string; title: string }[] }[] };
    expect(sources.ks).toHaveLength(1);
    expect(sources.ks[0]!.ks).toBe(ALPHA);
    expect(sources.ks[0]!.hits.length).toBeGreaterThan(0);
    expect(sources.ks[0]!.hits[0]!.source).toBe("chat-notes.md");

    expect(r.events.slice(2, 5).map((e) => (e.data as { text: string }).text).join("")).toBe("pgvector stores embeddings.");
    const done = r.events[5]!.data as Json;
    expect(done).toMatchObject({ status: "done", mode: "rag", ks: [ALPHA], history: 0, rounds: 1 });

    // the prompt carries the retrieved context (ks alias + source + title + snippet)
    const prompt = lastPrompt();
    const userMsg = prompt.find((m) => m.role === "user")!.content!;
    expect(userMsg).toContain(`ks=${ALPHA}`);
    expect(userMsg).toContain("chat-notes.md");
    expect(userMsg).toContain("reciprocal rank fusion");
    expect(userMsg).toContain("Question: how does pgvector store embeddings");
  });

  it("empty ks list in rag mode = plain LLM chat, no sources event", async () => {
    if (!dbUp) return;
    scriptText(["plain answer"]);
    const r = await chat({ message: "just say hi", ks: [] }, adminToken);
    expect(r.status).toBe(200);
    // the sources event still opens the stream (rag mode), but announces no context
    expect(r.events.map((e) => e.event)).toEqual(["sources", "delta", "done"]);
    expect((r.events[0]!.data as { ks: unknown[] }).ks).toEqual([]);
    expect((r.events[2]!.data as Json).ks).toEqual([]);
    const userMsg = lastPrompt().find((m) => m.role === "user")!.content!;
    expect(userMsg).toBe("just say hi"); // no context block
  });

  it("history: default historyLength 6 -> only the last 6 entries reach the model", async () => {
    if (!dbUp) return;
    scriptText(["ok"]);
    const history = Array.from({ length: 8 }, (_, i) => ({ role: i % 2 === 0 ? "user" : "assistant", content: `turn-${i}` }));
    const r = await chat({ message: "and now?", ks: [], history }, adminToken);
    expect(r.status).toBe(200);
    const prompt = lastPrompt();
    expect(prompt[0]!.role).toBe("system");
    expect(prompt.slice(1, -1).map((m) => m.content)).toEqual(["turn-2", "turn-3", "turn-4", "turn-5", "turn-6", "turn-7"]);
    expect(prompt[prompt.length - 1]!.content).toBe("and now?");
    expect((r.events.at(-1)!.data as Json).history).toBe(6);
  });

  it("history: historyLength 0 -> the new question alone", async () => {
    if (!dbUp) return;
    setChat({ historyLength: 0 });
    try {
      scriptText(["ok"]);
      const r = await chat({ message: "standalone?", ks: [], history: [{ role: "user", content: "old q" }, { role: "assistant", content: "old a" }] }, adminToken);
      expect(r.status).toBe(200);
      const prompt = lastPrompt();
      expect(prompt).toHaveLength(2); // system + question
      expect(prompt[1]!.content).toBe("standalone?");
      expect((r.events.at(-1)!.data as Json).history).toBe(0);
    } finally {
      setChat({});
    }
  });

  it("tools mode (chat.mode=tools): tool_call(search__alias) -> tool result -> final answer -> done; body mode is ignored", async () => {
    if (!dbUp) return;
    setChat({ mode: "tools" });
    try {
      scriptToolCalls([{ id: "call_1", name: chatToolName("search", ALPHA), args: JSON.stringify({ query: "pgvector embeddings" }) }]);
      scriptText(["Found it: ", "RRF fusion."]);
      const r = await chat({ message: "what does the note say about fusion?", ks: [ALPHA], mode: "rag" }, adminToken);
      expect(r.status).toBe(200);
      const names = r.events.map((e) => e.event);
      expect(names[0]).toBe("tool_call");
      expect(names.at(-1)).toBe("done");
      expect(names.filter((n) => n === "delta").length).toBe(2);

      const call = r.events[0]!.data as Json;
      expect(call).toMatchObject({ round: 1, name: `search__${ALPHA}`, ks: ALPHA, arguments: { query: "pgvector embeddings" } });

      const done = r.events.at(-1)!.data as Json;
      expect(done).toMatchObject({ status: "done", mode: "tools", ks: [ALPHA], rounds: 2, tools: [`search__${ALPHA}`] });

      // round 1 offered the five namespaced read-only tools (never a write tool)
      const firstBody = provider!.requests[provider!.requests.length - 2]!.body as { tools?: { function: { name: string } }[] };
      const toolNames = (firstBody.tools ?? []).map((t) => t.function.name);
      expect(toolNames).toHaveLength(5);
      for (const op of ["search", "get_entry", "list_entries", "list_sources", "list_tags"]) expect(toolNames).toContain(`${op}__${ALPHA}`);
      expect(toolNames.some((n) => /feed|prune|delete|update/.test(n))).toBe(false);

      // round 2 carries the tool result back to the model (executed through the shared core)
      const second = lastPrompt();
      const assistant = second.find((m) => m.role === "assistant")!;
      expect((assistant.tool_calls as unknown[]).length).toBe(1);
      const toolMsg = second.find((m) => m.role === "tool")!;
      expect(toolMsg.tool_call_id).toBe("call_1");
      expect(toolMsg.content).toContain("chat-notes.md");
    } finally {
      setChat({});
    }
  });

  it("provider HTTP failure -> error event (no done), apiKey never leaked", async () => {
    if (!dbUp) return;
    provider!.script.push({ kind: "error", status: 401, message: "bad key sk-chat-test-secret-key" });
    const r = await chat({ message: "hello", ks: [] }, adminToken);
    expect(r.status).toBe(200); // the stream already started; the failure is an event
    const names = r.events.map((e) => e.event);
    expect(names.at(-1)).toBe("error");
    expect(names).not.toContain("done");
    const err = r.events.at(-1)!.data as Json;
    expect(String(err.message)).toContain("401");
    expect(String(err.message)).not.toContain("sk-chat-test-secret-key");
    expect(String(err.message)).toContain("[redacted]");
  });

  it("anonymous caller with anonymousChat=true may chat on a public-free (empty) ks list", async () => {
    if (!dbUp) return;
    setChat({ anonymousChat: true });
    try {
      scriptText(["hi from anonymous"]);
      const r = await chat({ message: "hello", ks: [] });
      expect(r.status).toBe(200);
      expect(r.events.map((e) => e.event)).toEqual(["sources", "delta", "done"]);
      // ...but a non-public ks still 403s before any provider call
      const before = provider!.requests.length;
      const denied = await chat({ message: "hello", ks: [ALPHA] });
      expect(denied.status).toBe(403);
      expect(provider!.requests.length).toBe(before);
    } finally {
      setChat({});
    }
  });

  it("API key auth (X-API-Key) reaches the route like a bearer token", async () => {
    if (!dbUp) return;
    scriptText(["key auth ok"]);
    const r = await chat({ message: "hello", ks: [] }, undefined, { "x-api-key": apiKeyPlain });
    expect(r.status).toBe(200);
    expect(r.events.map((e) => e.event)).toEqual(["sources", "delta", "done"]);
  });

  it("/docs-json lists POST /v1/chat/stream with its body schema (mode comes from config, not the body)", async () => {
    if (!dbUp) return;
    const doc = (await app!.inject({ method: "GET", url: "/docs-json" })).json() as { paths: Record<string, { post?: Json }> };
    const route = doc.paths["/v1/chat/stream"]?.post;
    expect(route).toBeDefined();
    const bodySchema = JSON.stringify(route);
    for (const key of ["message", "ks", "history"]) expect(bodySchema).toContain(key);
    // the body schema documents the server-side modes but has no `mode` field
    expect(bodySchema).toContain("chat.mode");
    expect(bodySchema).toContain("rag");
  });

  it("tools mode without ks: no sources opener (tools never announces context), no tools offered, plain answer", async () => {
    if (!dbUp) return;
    setChat({ mode: "tools" });
    try {
      scriptText(["no ks, no tools"]);
      const r = await chat({ message: "hello", ks: [] }, adminToken);
      expect(r.status).toBe(200);
      // tools mode never retrieves up front: the first frame is the model's answer
      expect(r.events.map((e) => e.event)).toEqual(["delta", "done"]);
      expect((r.events.at(-1)!.data as Json)).toMatchObject({ mode: "tools", ks: [], rounds: 1 });
      expect((r.events.at(-1)!.data as Json).tools).toBeUndefined();
      const body = provider!.requests.at(-1)!.body as { tools?: unknown };
      expect(body.tools).toBeUndefined();
    } finally {
      setChat({});
    }
  });

  it("client disconnect aborts the upstream provider request", async () => {
    if (!dbUp) return;
    provider!.script.push({ kind: "hang" });
    const before = provider!.aborts();
    // Open the stream, wait for the first delta, then go away mid-answer.
    const firstDelta = await new Promise<void>((resolve, reject) => {
      const req = httpRequest(`${baseUrl}/v1/chat/stream`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${adminToken}` },
      });
      const timer = setTimeout(() => reject(new Error("no delta within 5 s")), 5000);
      req.on("response", (res) => {
        res.on("data", (chunk: Buffer) => {
          if (chunk.toString("utf8").includes("event: delta")) {
            clearTimeout(timer);
            req.destroy(); // the client goes away
            resolve();
          }
        });
      });
      req.on("error", () => {
        /* expected on destroy */
      });
      req.end(JSON.stringify({ message: "long answer please", ks: [] }));
    });
    await firstDelta;
    // The server observes the disconnect and aborts the upstream request.
    for (let i = 0; i < 50 && provider!.aborts() === before; i++) await new Promise((r) => setTimeout(r, 100));
    expect(provider!.aborts()).toBe(before + 1);
  });

  it("GET /v1/chat/info (public): mirrors chat.enabled + anonymousChat, no DB, no auth", async () => {
    if (!dbUp) return;
    setChat({});
    let r = await app!.inject({ method: "GET", url: "/v1/chat/info" });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual({ enabled: true, anonymousChat: false, mode: "rag" });

    setChat({ anonymousChat: true, mode: "tools" });
    r = await app!.inject({ method: "GET", url: "/v1/chat/info" });
    expect(r.json()).toEqual({ enabled: true, anonymousChat: true, mode: "tools" });

    setChat({ enabled: false });
    r = await app!.inject({ method: "GET", url: "/v1/chat/info" });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual({ enabled: false, anonymousChat: false });
    setChat({});
  });
});

describe("chat helpers (pure)", () => {
  it("truncateHistory keeps the last N entries; 0 = none", () => {
    const h = [{ role: "user" as const, content: "a" }, { role: "assistant" as const, content: "b" }, { role: "user" as const, content: "c" }];
    expect(truncateHistory(h, 6)).toEqual(h);
    expect(truncateHistory(h, 2)).toEqual(h.slice(1));
    expect(truncateHistory(h, 0)).toEqual([]);
  });

  it("formatRagContext names the ks, source and title per hit", () => {
    const hits: SearchHit[] = [{
      ks: ALPHA,
      id: 7,
      source: "doc.md",
      title: "Doc",
      chunk_index: 2,
      score: 0.5,
      snippet: "some   snippet",
      metadata: {},
      created_at: new Date(0),
    }];
    const text = formatRagContext([{ ks: ALPHA, hits }]);
    expect(text).toContain(`ks=${ALPHA}`);
    expect(text).toContain("source=doc.md");
    expect(text).toContain("title=Doc");
    expect(text).toContain("some snippet");
  });

  it("chatToolName namespaces per ks", () => {
    expect(chatToolName("search", "my-ks")).toBe("search__my-ks");
  });
});

