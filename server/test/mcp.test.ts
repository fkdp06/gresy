import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { setConfig, validate } from "../src/config.js";
import { APP_VERSION } from "../src/version.js";
import type { FastifyInstance } from "fastify";
import type { InjectPayload } from "light-my-request";
import type pinoType from "pino";

// MCP endpoint protocol e2e over Fastify inject () — schema
// gresym (gresyt/gresyk/gresyf/gresys are taken). Every MCP connection is
// pinned to ONE knowledge source at /mcp/ks/{alias}: there is no root /mcp.
// Covers the protocol handshake, transport rules (auth, 405 for GET/DELETE,
// 202 for notifications, JSON-RPC error shapes), the five-tool registry, the
// auth/alias contract (401/404/403) and public-ks anonymous access.

const DB_URL = process.env.GRESY_DATABASE_URL ?? "postgresql://gresy:gresy@localhost/gresy_test";
const TEST_SCHEMA = process.env.GRESY_TEST_MCP_SCHEMA ?? "gresym";
const TEST_JWT_SECRET = "test-only-jwt-secret-mcp";

let dbUp = false;
let app: FastifyInstance | undefined;
let rawClient: import("pg").Client | undefined;
let adminToken = "";
const ADMIN_PW = "Reader-Admin-Passw0rd";

interface Json {
  [k: string]: unknown;
}

const initBody = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } } };

/** POST one JSON-RPC message to the per-ks endpoint. */
async function pin(
  alias: string,
  body: unknown,
  token?: string,
  urlSuffix = "",
): Promise<{ status: number; body: Json; text: string }> {
  const res = await app!.inject({
    method: "POST",
    url: `/mcp/ks/${alias}${urlSuffix}`,
    payload: body as InjectPayload,
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
    },
  });
  const empty = res.statusCode === 202 || res.statusCode === 204;
  return { status: res.statusCode, body: empty ? {} : (res.json() as Json), text: res.body };
}

function raw(): import("pg").Client {
  if (!rawClient) throw new Error("raw client not initialized");
  return rawClient;
}

beforeAll(async () => {
  // v3: registry carries "test-model" (dim 3) — the ks creates below are pure
  // registry lookups, no probe, no global default provider.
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
    const c = raw();
    await c.query(`DROP SCHEMA IF EXISTS ${TEST_SCHEMA} CASCADE`);
    await db.initSchema(); // seeds a fresh admin with password_hash NULL
    const pino = (await import("pino")).default as typeof pinoType;
    const { createApp } = await import("../src/app.js");
    app = await createApp({ logger: pino({ level: "silent" }), jwtSecret: TEST_JWT_SECRET });
    const first = await app.inject({ method: "POST", url: "/v1/auth/login", payload: { username: "admin", password: "admin" } });
    expect(first.statusCode).toBe(200);
    adminToken = String((first.json() as Json).token);
    await app.inject({ method: "POST", url: "/v1/auth/change-password", payload: { newPassword: ADMIN_PW }, headers: { authorization: `Bearer ${adminToken}` } });
    const re = await app.inject({ method: "POST", url: "/v1/auth/login", payload: { username: "admin", password: ADMIN_PW } });
    adminToken = String((re.json() as Json).token);
  } catch (err) {
    console.error("[mcp.test] beforeAll setup failed:", err instanceof Error ? (err.stack ?? err.message) : err);
    dbUp = false;
  }
}, 30000);

afterAll(async () => {
  await app?.close();
  if (rawClient && dbUp) {
    try {
      // drop the whole test schema (the next run recreates it via initSchema)
      await rawClient.query(`DROP SCHEMA IF EXISTS ${TEST_SCHEMA} CASCADE`);
    } catch {
      /* best effort */
    }
  }
  await rawClient?.end().catch(() => {});
  const { closePool } = await import("../src/db.js").catch(() => ({ closePool: undefined }) as { closePool?: () => Promise<void> });
  await closePool?.().catch(() => {});
});

const ALPHA = "mcpalpha";
const BETA = "mcpbeta";

describe("MCP endpoint protocol ", () => {
  let alphaId = "";

  beforeAll(async () => {
    if (!dbUp) return;
    try {
      for (const alias of [ALPHA, BETA]) {
        const r = await app!.inject({
          method: "POST",
          url: "/v1/ks",
          payload: { alias, model: "test-model" },
          headers: { authorization: `Bearer ${adminToken}` },
        });
        expect([201, 409]).toContain(r.statusCode);
      }
      alphaId = String(((await app!.inject({ method: "GET", url: `/v1/ks/${ALPHA}`, headers: { authorization: `Bearer ${adminToken}` } })).json() as Json).id);
    } catch (err) {
      console.error("[mcp.test] protocol beforeAll failed:", err instanceof Error ? err.message : String(err));
    }
  }, 30000);

  it("401 without credentials on a non-public ks (presented credentials are mandatory)", async () => {
    if (!dbUp) return;
    const r = await pin(ALPHA, initBody);
    expect(r.status).toBe(401);
  });

  it("initialize handshake: serverInfo gresy, instructions naming ONLY the pinned ks, capabilities.tools", async () => {
    if (!dbUp) return;
    const r = await pin(ALPHA, initBody, adminToken);
    expect(r.status).toBe(200);
    const result = r.body.result as Json;
    expect(result.protocolVersion).toBe("2025-06-18"); // echoed when supported
    expect(result.serverInfo).toEqual({ name: "gresy", version: APP_VERSION });
    expect(String(result.instructions)).toContain(ALPHA);
    expect(String(result.instructions)).not.toContain(BETA);
    expect((result.capabilities as Json).tools).toBeDefined();
  });

  it("initialize instructions: default template leads, ks.instructions is APPENDED after it; '' = default only", async () => {
    if (!dbUp) return;
    const custom = "Only OpenVue component docs live here. Search for the component name first.";
    const set = await app!.inject({
      method: "POST",
      url: `/v1/ks/${ALPHA}/update`,
      payload: { instructions: custom },
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(set.statusCode).toBe(200);
    expect((set.json() as Json).instructions).toBe(custom);
    try {
      const r = await pin(ALPHA, initBody, adminToken);
      expect(r.status).toBe(200);
      const instructions = String((r.body.result as Json).instructions);
      // the computed default always comes first …
      expect(instructions).toContain("pgvector + tsvector hybrid search");
      expect(instructions).toContain(`'${ALPHA}'`);
      // … and the custom text follows it, after a blank line
      expect(instructions.endsWith(`\n\n${custom}`)).toBe(true);
      // the directory carries the raw stored addendum (the composed text is role-dependent)
      const d = await app!.inject({ method: "GET", url: "/mcp", headers: { authorization: `Bearer ${adminToken}` } });
      const entry = ((d.json() as Json).endpoints as Json[]).find((e) => e.alias === ALPHA)!;
      expect(entry.instructions).toBe(custom);
    } finally {
      const cleared = await app!.inject({
        method: "POST",
        url: `/v1/ks/${ALPHA}/update`,
        payload: { instructions: "" },
        headers: { authorization: `Bearer ${adminToken}` },
      });
      expect(cleared.statusCode).toBe(200);
    }
    const back = await pin(ALPHA, initBody, adminToken);
    const restored = String((back.body.result as Json).instructions);
    expect(restored).toContain(`'${ALPHA}'`); // computed default again
    expect(restored).not.toContain(custom); // no leftover addendum
  });

  it("initialize with an older protocol version negotiates a supported one", async () => {
    if (!dbUp) return;
    const r = await pin(ALPHA, {
      jsonrpc: "2.0",
      id: 2,
      method: "initialize",
      params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "vitest", version: "0.0.0" } },
    }, adminToken);
    expect(r.status).toBe(200);
    const result = r.body.result as Json;
    expect(typeof result.protocolVersion).toBe("string");
    expect(String(result.protocolVersion).length).toBeGreaterThan(0);
  });

  it("notifications answer 202 with an empty body", async () => {
    if (!dbUp) return;
    const r = await pin(ALPHA, { jsonrpc: "2.0", method: "notifications/initialized" }, adminToken);
    expect(r.status).toBe(202);
    expect(r.text).toBe("");
  });

  it("malformed JSON-RPC -> 400 with error code -32700 (parse error)", async () => {
    if (!dbUp) return;
    const r = await pin(ALPHA, { method: "nonsense" }, adminToken);
    expect(r.status).toBe(400);
    expect((r.body.error as Json).code).toBe(-32700);
  });

  it("unsupported mcp-protocol-version header -> 400 -32000", async () => {
    if (!dbUp) return;
    const r = await pin(ALPHA, { jsonrpc: "2.0", id: 3, method: "tools/list" }, adminToken, "");
    expect(r.status).toBe(200); // sanity: a normal tools/list works first
    const bad = await app!.inject({
      method: "POST",
      url: `/mcp/ks/${ALPHA}`,
      payload: { jsonrpc: "2.0", id: 3, method: "tools/list" } as InjectPayload,
      headers: {
        authorization: `Bearer ${adminToken}`,
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
        "mcp-protocol-version": "1999-01-01",
      },
    });
    expect(bad.statusCode).toBe(400);
    const body = bad.json() as Json;
    expect((body.error as Json).code).toBe(-32000);
    expect(String((body.error as Json).message)).toContain("Unsupported protocol version");
  });

  it("missing Accept SSE component -> 406 per the streamable HTTP spec", async () => {
    if (!dbUp) return;
    const res = await app!.inject({
      method: "POST",
      url: `/mcp/ks/${ALPHA}`,
      payload: { jsonrpc: "2.0", id: 4, method: "tools/list" } as InjectPayload,
      headers: { authorization: `Bearer ${adminToken}`, accept: "application/json", "content-type": "application/json" },
    });
    expect(res.statusCode).toBe(406);
  });

  it("wrong content type -> 415", async () => {
    if (!dbUp) return;
    const res = await app!.inject({
      method: "POST",
      url: `/mcp/ks/${ALPHA}`,
      payload: "text" as unknown as InjectPayload,
      headers: { authorization: `Bearer ${adminToken}`, accept: "application/json, text/event-stream", "content-type": "text/plain" },
    });
    expect(res.statusCode).toBe(415);
  });

  it("GET and DELETE are 405 (stateless server: no SSE listening, no sessions)", async () => {
    if (!dbUp) return;
    const gel = await app!.inject({ method: "GET", url: `/mcp/ks/${ALPHA}`, headers: { authorization: `Bearer ${adminToken}`, accept: "text/event-stream" } });
    expect(gel.statusCode).toBe(405);
    const del = await app!.inject({ method: "DELETE", url: `/mcp/ks/${ALPHA}`, headers: { authorization: `Bearer ${adminToken}` } });
    expect(del.statusCode).toBe(405);
  });

  it("there is no root /mcp MCP endpoint: POST answers 405 with a hint naming the directory and the per-ks shape", async () => {
    if (!dbUp) return;
    const res = await app!.inject({
      method: "POST",
      url: "/mcp",
      payload: initBody as InjectPayload,
      headers: { authorization: `Bearer ${adminToken}`, accept: "application/json, text/event-stream", "content-type": "application/json" },
    });
    expect(res.statusCode).toBe(405);
    expect(res.headers.allow).toBe("GET");
    const body = res.json() as Json;
    // JSON-RPC error shape so a probing client can parse it (server/discover-style probe)
    expect(body.jsonrpc).toBe("2.0");
    expect((body.error as Json).code).toBe(-32000);
    expect(String((body.error as Json).message)).toContain("GET /mcp");
    expect(String((body.error as Json).message)).toContain("/mcp/ks/{alias}");
  });

  it("a PRESENTED bad credential is 401, never downgraded to anonymous ", async () => {
    if (!dbUp) return;
    const r = await pin(ALPHA, initBody, "gresy_not-a-real-key");
    expect(r.status).toBe(401);
    const jwt = await pin(ALPHA, initBody, "not.a.jwt");
    expect(jwt.status).toBe(401);
  });

  it("tools/list lists exactly the five read tools + the write tools for an admin", async () => {
    if (!dbUp) return;
    const list = await pin(ALPHA, { jsonrpc: "2.0", id: 5, method: "tools/list" }, adminToken);
    const tools = ((list.body.result as Json).tools as { name: string }[]).map((t) => t.name).sort();
    expect(tools).toEqual(["feed", "get_entry", "list_entries", "list_sources", "list_tags", "remove_document", "search"]);
  });

  it("search on an empty ks answers empty results", async () => {
    if (!dbUp) return;
    // keyword mode: no embedding-provider call (the pinned model is a fake
    // endpoint) — the empty ks must still answer [] cleanly
    const search = await pin(ALPHA, { jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "search", arguments: { query: "anything", mode: "keyword" } } }, adminToken);
    expect(search.status).toBe(200);
    const sResult = search.body.result as Json;
    expect((sResult.structuredContent as Json).results).toEqual([]);
    expect(String((sResult.content as { text: string }[])[0]?.text ?? "")).toBe("No results found.");
  });

  it("search tool input validation errors surface as isError results", async () => {
    if (!dbUp) return;
    const bad = await pin(ALPHA, { jsonrpc: "2.0", id: 8, method: "tools/call", params: { name: "search", arguments: { limit: 999 } } }, adminToken);
    expect(bad.status).toBe(200);
    const result = bad.body.result as Json;
    expect(result.isError).toBe(true);
    expect(String((result.content as { text: string }[])[0]?.text ?? "").length).toBeGreaterThan(0);
  });

  it("read tools carry readOnlyHint annotations and typed schemas (no ks parameter anywhere)", async () => {
    if (!dbUp) return;
    const list = await pin(ALPHA, { jsonrpc: "2.0", id: 9, method: "tools/list" }, adminToken);
    const tools = (list.body.result as Json).tools as { name: string; inputSchema?: Json; annotations?: Json; outputSchema?: Json }[];
    const readTools = tools.filter((t) => !["feed", "remove_document"].includes(t.name));
    expect(readTools).toHaveLength(5);
    for (const t of readTools) {
      expect(t.annotations?.readOnlyHint).toBe(true);
      expect(t.inputSchema).toBeDefined();
      const props = ((t.inputSchema ?? {}) as { properties?: Record<string, unknown> }).properties ?? {};
      expect(props.ks).toBeUndefined();
    }
    const search = tools.find((t) => t.name === "search")!;
    // search declares its structured output (results + optional fallback)
    const searchOut = (search.outputSchema ?? {}) as { properties?: Record<string, unknown> };
    expect(searchOut.properties?.results).toBeDefined();
    expect(searchOut.properties?.fallback).toBeDefined();
    expect(alphaId).toBeTruthy();
  });
});

describe("Per-ks MCP endpoint /mcp/ks/{alias} ", () => {
  // Two ks ("alpha" empty, "beta" empty) + a credential with Reader on alpha
  // ONLY: the URL's alias is the whole scope — unknown -> 404, no access -> 403.
  let scopedToken = "";
  const SCOPED_PW = "Reader-Scoped-Passw0rd";

  beforeAll(async () => {
    if (!dbUp) return;
    try {
      // a user whose ONLY permission is Reader on ALPHA (per-ks row)
      const created = await app!.inject({
        method: "POST",
        url: "/v1/users",
        payload: { username: "e2e-mcp-scoped", password: SCOPED_PW, fullName: "scoped" },
        headers: { authorization: `Bearer ${adminToken}` },
      });
      expect(created.statusCode).toBe(201);
      const scopedId = String((created.json() as Json).id);
      const perms = await app!.inject({
        method: "POST",
        url: `/v1/users/${scopedId}/permissions`,
        payload: [{ role: "Reader", ksId: String(((await app!.inject({ method: "GET", url: `/v1/ks/${ALPHA}`, headers: { authorization: `Bearer ${adminToken}` } })).json() as Json).id) }],
        headers: { authorization: `Bearer ${adminToken}` },
      });
      expect(perms.statusCode).toBe(200);
      scopedToken = String((await app!.inject({ method: "POST", url: "/v1/auth/login", payload: { username: "e2e-mcp-scoped", password: SCOPED_PW } })).json().token ?? "");
      scopedReaderState.token = scopedToken;
      expect(scopedToken).toBeTruthy();
    } catch (err) {
      console.error("[mcp.test] per-ks beforeAll failed:", err instanceof Error ? err.message : String(err));
    }
  }, 30000);

  it("401 anonymous (no alias-existence leak: unknown alias also 401s)", async () => {
    if (!dbUp) return;
    expect((await pin(ALPHA, initBody)).status).toBe(401);
    expect((await pin("does-not-exist", initBody)).status).toBe(401);
  });

  it("404 unknown alias, body names the ks", async () => {
    if (!dbUp) return;
    const r = await pin("does-not-exist", initBody, adminToken);
    expect(r.status).toBe(404);
    expect(String(r.body.error ?? r.body.message ?? r.text)).toContain("knowledge source 'does-not-exist' not found");
  });

  it("403 known alias without access (scoped user on beta)", async () => {
    if (!dbUp) return;
    const r = await pin(BETA, initBody, scopedToken);
    expect(r.status).toBe(403);
    expect(String(r.body.error ?? r.body.message ?? r.text)).toContain("forbidden");
  });

  it("trailing slash also works; GET/DELETE are 405", async () => {
    if (!dbUp) return;
    const slashed = await pin(ALPHA, initBody, adminToken, "/");
    expect(slashed.status).toBe(200);
    expect(String((slashed.body.result as Json).instructions)).toContain(ALPHA);
    const gel = await app!.inject({ method: "GET", url: `/mcp/ks/${ALPHA}`, headers: { authorization: `Bearer ${adminToken}` } });
    expect(gel.statusCode).toBe(405);
    const del = await app!.inject({ method: "DELETE", url: `/mcp/ks/${ALPHA}`, headers: { authorization: `Bearer ${adminToken}` } });
    expect(del.statusCode).toBe(405);
  });

  it("scope is the URL's ks: initialize names that ks only — even for a global admin", async () => {
    if (!dbUp) return;
    for (const alias of [ALPHA, BETA]) {
      const init = await pin(alias, initBody, adminToken);
      expect(init.status).toBe(200);
      const instructions = String((init.body.result as Json).instructions);
      expect(instructions).toContain(alias);
      expect(instructions).not.toContain(alias === ALPHA ? BETA : ALPHA);
    }
  });

  it("ks-scoped Reader: reachable on alpha, 403 on beta (permission-scoped, URL narrows)", async () => {
    if (!dbUp) return;
    const init = await pin(ALPHA, initBody, scopedToken);
    expect(init.status).toBe(200);
    const instructions = String((init.body.result as Json).instructions);
    expect(instructions).toContain(ALPHA);
    expect(instructions).not.toContain(BETA);

    const tags = await pin(ALPHA, { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "list_tags", arguments: {} } }, scopedToken);
    expect(tags.status).toBe(200);
    expect((tags.body.result as Json).isError).toBeUndefined();
  });
});

describe("MCP write tools (: feed + remove_document for Admin/Editor/Author)", () => {
  // Write access over MCP alone: the toolset is decided per connection by the
  // caller's effective role on the pinned ks — Reader/anonymous keep the five
  // read tools; Admin/Editor/Author also see and can call 'feed' and
  // 'remove_document' (reusing the REST feed pipeline + prune store helpers).
  // The Author ownership rule applies exactly as over REST.
  const WRITE = "mcpwrite";
  let writeTools: string[] = [];
  let editorToken = "";
  let authorToken = "";
  let embedServer: import("node:http").Server | undefined;
  let embedBase = "";
  const EDITOR_PW = "Writer-Editor-Passw0rd";
  const AUTHOR_PW = "Writer-Author-Passw0rd";

  function baseConfig(): Record<string, unknown> {
    return {
      databaseUrl: DB_URL,
      databaseSchema: TEST_SCHEMA,
      jwtSecret: TEST_JWT_SECRET,
      embeddingModels: { "test-model": { provider: "ollama", url: "http://localhost:11434", dim: 3 } },
    };
  }

  async function toolNames(alias: string, token?: string): Promise<string[]> {
    const list = await pin(alias, { jsonrpc: "2.0", id: 100, method: "tools/list" }, token);
    expect(list.status).toBe(200);
    return ((list.body.result as Json).tools as { name: string }[]).map((t) => t.name).sort();
  }

  async function call(token: string, name: string, args: Record<string, unknown>): Promise<Json> {
    const r = await pin(WRITE, { jsonrpc: "2.0", id: 200, method: "tools/call", params: { name, arguments: args } }, token);
    expect(r.status).toBe(200);
    return r.body.result as Json;
  }

  // A failed write tool: the SDK reports `isError: true` with the message in content.
  async function callError(token: string, name: string, args: Record<string, unknown>): Promise<string> {
    const r = await pin(WRITE, { jsonrpc: "2.0", id: 201, method: "tools/call", params: { name, arguments: args } }, token);
    expect(r.status).toBe(200);
    const result = r.body.result as Json | undefined;
    const text = String((result?.content as { text: string }[] | undefined)?.[0]?.text ?? "");
    if (result?.isError === true) return text;
    throw new Error(`expected an error, got ${JSON.stringify(result ?? r.body.error)}`);
  }

  async function ensureUser(username: string, password: string, role: string): Promise<string> {
    const created = await app!.inject({
      method: "POST",
      url: "/v1/users",
      payload: { username, password, fullName: username },
      headers: { authorization: `Bearer ${adminToken}` },
    });
    let id: string;
    if (created.statusCode === 201) id = String((created.json() as Json).id);
    else {
      const all = (await app!.inject({ method: "GET", url: "/v1/users", headers: { authorization: `Bearer ${adminToken}` } })).json() as Json[];
      id = String(all.find((u) => u.username === username)!.id);
    }
    const perms = await app!.inject({
      method: "POST",
      url: `/v1/users/${id}/permissions`,
      payload: [{ role }],
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(perms.statusCode).toBe(200);
    return String((await app!.inject({ method: "POST", url: "/v1/auth/login", payload: { username, password } })).json().token ?? "");
  }

  beforeAll(async () => {
    if (!dbUp) return;
    try {
      // deterministic local embedder (3-dim, matching "test-model")
      const { createServer } = await import("node:http");
      const buffer = Buffer.from(JSON.stringify({ data: [{ embedding: [0.1, 0.2, 0.3] }], model: "test-model" }));
      embedServer = createServer((req, res) => {
        (req as import("node:http").IncomingMessage & { resume: () => void }).resume();
        res.writeHead(200, { "Content-Type": "application/json", "Content-Length": String(buffer.length) });
        res.end(buffer);
      });
      await new Promise<void>((resolve) => embedServer!.listen(0, "127.0.0.1", resolve));
      embedBase = `http://127.0.0.1:${(embedServer.address() as import("node:net").AddressInfo).port}`;
      const created = await app!.inject({
        method: "POST",
        url: "/v1/ks",
        payload: { alias: WRITE, model: "test-model" },
        headers: { authorization: `Bearer ${adminToken}` },
      });
      expect([201, 409]).toContain(created.statusCode);
      // the read toolset every role gets; write-capable roles add the two write tools
      writeTools = ["feed", "get_entry", "list_entries", "list_sources", "list_tags", "remove_document", "search"];
      // the MCP feed tool embeds through the ks's provider: point the registry
      // at a local deterministic embedder (the fake ollama URL of the shared
      // config would 404 the feed)
      setConfig(validate({ ...baseConfig(), embeddingModels: { "test-model": { provider: "openai", url: embedBase, apiKey: "test", dim: 3 } } }));
      editorToken = await ensureUser("e2e-mcp-writer-editor", EDITOR_PW, "Editor");
      authorToken = await ensureUser("e2e-mcp-writer-author", AUTHOR_PW, "Author");
      expect(editorToken).toBeTruthy();
      expect(authorToken).toBeTruthy();
      // a public ks for the anonymous read-only instruction check (this block
      // runs before the Anonymous-MCP block that creates "mcpgamma")
      const pub = await app!.inject({
        method: "POST",
        url: "/v1/ks",
        payload: { alias: "mcpwritepub", model: "test-model" },
        headers: { authorization: `Bearer ${adminToken}` },
      });
      expect([201, 409]).toContain(pub.statusCode);
      const flipped = await app!.inject({
        method: "POST",
        url: `/v1/ks/mcpwritepub/update`,
        payload: { isPublic: true },
        headers: { authorization: `Bearer ${adminToken}` },
      });
      expect(flipped.statusCode).toBe(200);
    } catch (err) {
      console.error("[mcp.test] write-tools beforeAll failed:", err instanceof Error ? err.message : String(err));
    }
  }, 30000);

  afterAll(async () => {
    await new Promise<void>((resolve) => {
      embedServer?.closeAllConnections();
      embedServer?.close(() => resolve());
      if (!embedServer) resolve();
    });
    setConfig(validate(baseConfig()));
  });

  it("tools/list is role-gated: Reader/anonymous see the read tools only, Admin/Editor/Author also get the write tools", async () => {
    if (!dbUp) return;
    expect(await toolNames(WRITE, adminToken)).toEqual(writeTools);
    expect(await toolNames(WRITE, editorToken)).toEqual(writeTools);
    expect(await toolNames(WRITE, authorToken)).toEqual(writeTools);
    // the scoped Reader from the per-ks block — read-only toolset
    expect(await toolNames(ALPHA, scopedReaderToken())).toEqual(["get_entry", "list_entries", "list_sources", "list_tags", "search"]);
  });

  it("initialize instructions state the caller's role + write scope, and the tool hints only for write-capable connections", async () => {
    if (!dbUp) return;
    const adminInit = await pin(WRITE, initBody, adminToken);
    const adminInstructions = String((adminInit.body.result as Json).instructions);
    expect(adminInstructions).toContain("'feed'");
    expect(adminInstructions).toContain("'remove_document'");
    expect(adminInstructions).toContain("role on this knowledge source is Admin");
    expect(adminInstructions).toContain("ANY document");

    const editorInit = await pin(WRITE, initBody, editorToken);
    const editorInstructions = String((editorInit.body.result as Json).instructions);
    expect(editorInstructions).toContain("role on this knowledge source is Editor");
    expect(editorInstructions).toContain("ANY document");

    const authorInit = await pin(WRITE, initBody, authorToken);
    const authorInstructions = String((authorInit.body.result as Json).instructions);
    expect(authorInstructions).toContain("role on this knowledge source is Author");
    expect(authorInstructions).toContain("ONLY the documents you created yourself");

    const readerInit = await pin(ALPHA, initBody, scopedReaderToken());
    const readerInstructions = String((readerInit.body.result as Json).instructions);
    expect(readerInstructions).toContain("read-only");
    expect(readerInstructions).toContain("no modifications to this knowledge source are possible");
    // a read-only connection must not advertise the write tools
    expect(readerInstructions).not.toContain("'feed'");
    expect(readerInstructions).not.toContain("'remove_document'");

    // anonymous (public ks): same read-only statement, no write tools
    const anonInit = await pin("mcpwritepub", initBody);
    const anonInstructions = String((anonInit.body.result as Json).instructions);
    expect(anonInstructions).toContain("read-only");
    expect(anonInstructions).not.toContain("'feed'");
  });

  it("feed creates a note; re-feed without replace fails; replace updates it (Editor path)", async () => {
    if (!dbUp) return;
    const first = await call(editorToken, "feed", { text: "# Decision\n\nUse RRF for hybrid ranking.", sourceName: "notes/decision" });
    expect(first.isError, `feed failed: ${JSON.stringify(first.content)}`).toBeUndefined();
    const out = first.structuredContent as Json;
    expect(out.sourceName).toBe("notes/decision");
    expect(Number(out.inserted)).toBeGreaterThan(0);
    // write-once: same name without replace is an error result naming the rule
    const dupMsg = await callError(editorToken, "feed", { text: "# Decision\n\nChanged.", sourceName: "notes/decision" });
    expect(dupMsg).toContain("document already exists");
    // replace re-ingests
    const replaced = await call(editorToken, "feed", { text: "# Decision v2\n\nRRF everywhere.", sourceName: "notes/decision", replace: true });
    expect(replaced.isError).toBeUndefined();
    expect(Number((replaced.structuredContent as Json).deletedForReplace)).toBeGreaterThan(0);
    // the note is searchable through the same endpoint
    const search = await call(editorToken, "search", { query: "RRF", mode: "keyword" });
    expect(((search.structuredContent as Json).results as Json[]).some((r) => r.source === "notes/decision")).toBe(true);
  });

  it("sourceName is optional: derived as notes/<date>/<slug>; dryRun writes nothing", async () => {
    if (!dbUp) return;
    const dry = await call(editorToken, "feed", { text: "# Dry Run Note\n\nNothing stored.", dryRun: true });
    expect(dry.isError).toBeUndefined();
    expect((dry.structuredContent as Json).dryRun).toBe(true);
    expect((dry.structuredContent as Json).inserted).toBe(0);
    const sourcesResult = await call(editorToken, "list_sources", {});
    const sources = JSON.parse(String((sourcesResult.content as { text: string }[])[0]!.text)) as { source: string }[];
    expect(sources.some((s) => s.source.includes("dry-run-note"))).toBe(false);
    const fed = await call(editorToken, "feed", { text: "# Commit Summary 2026-12-06\n\nShipped the Author role." });
    expect(fed.isError).toBeUndefined();
    const name = String((fed.structuredContent as Json).sourceName);
    expect(name).toMatch(/^notes\/\d{4}-\d{2}-\d{2}\/commit-summary-2026-12-06$/);
    // a second note with the same basis gets a fresh suffix instead of a 400
    const second = await call(editorToken, "feed", { text: "# Commit Summary 2026-12-06\n\nSecond entry." });
    expect(String((second.structuredContent as Json).sourceName)).toBe(`${name}-2`);
  });

  it("Author over MCP: feeds and replaces its own note, cannot touch the editor's, removes only its own", async () => {
    if (!dbUp) return;
    // the editor's source this test probes (depends on the earlier note test)
    const editorNote = await call(editorToken, "feed", { text: "# Decision\n\nUse RRF for hybrid ranking.", sourceName: "notes/decision", replace: true });
    expect(editorNote.isError, `editor seed failed: ${JSON.stringify(editorNote.content)}`).toBeUndefined();
    const mine = await call(authorToken, "feed", { text: "# Author Memo\n\nMy own note.", sourceName: "author/memo" });
    expect(mine.isError, `author feed failed: ${JSON.stringify(mine.content)}`).toBeUndefined();
    // replace on the editor's source -> ownership 403
    const foreignMsg = await callError(authorToken, "feed", { text: "# Hijack\n\nNope.", sourceName: "notes/decision", replace: true });
    expect(foreignMsg).toContain("belongs to another user");
    // own replace works
    const own = await call(authorToken, "feed", { text: "# Author Memo v2\n\nUpdated.", sourceName: "author/memo", replace: true });
    expect(own.isError).toBeUndefined();
    // remove_document: foreign refused, missing refused, own removed
    expect(await callError(authorToken, "remove_document", { sourceName: "notes/decision" })).toContain("belongs to another user");
    expect(await callError(authorToken, "remove_document", { sourceName: "does/not/exist" })).toContain("not found");
    const ownRemove = await call(authorToken, "remove_document", { sourceName: "author/memo" });
    expect(ownRemove.isError).toBeUndefined();
    expect(Number((ownRemove.structuredContent as Json).chunks)).toBeGreaterThan(0);
    // the editor's note survived
    const search = await call(editorToken, "search", { query: "RRF", mode: "keyword" });
    expect(((search.structuredContent as Json).results as Json[]).some((r) => r.source === "notes/decision")).toBe(true);
  });

  it("the discovery directory advertises the write tools with a role-gating note", async () => {
    if (!dbUp) return;
    const d = await app!.inject({ method: "GET", url: "/mcp", headers: { authorization: `Bearer ${adminToken}` } });
    const entry = ((d.json() as Json).endpoints as Json[]).find((e) => e.alias === WRITE)!;
    expect(entry.tools).toEqual(["search", "get_entry", "list_entries", "list_sources", "list_tags", "feed", "remove_document"]);
  });
});

/** Bearer token of the scoped Reader user created in the per-ks block. */
const scopedReaderState: { token?: string } = {};
function scopedReaderToken(): string {
  return String(scopedReaderState.token ?? "");
}

describe("Anonymous MCP on public ks ", () => {

  // Third ks GAMMA, flipped isPublic via the update route (the real path —
  // the flag must be settable through the API the tests already exercise).
  const GAMMA = "mcpgamma";

  beforeAll(async () => {
    if (!dbUp) return;
    try {
      const created = await app!.inject({
        method: "POST",
        url: "/v1/ks",
        payload: { alias: GAMMA, model: "test-model" },
        headers: { authorization: `Bearer ${adminToken}` },
      });
      expect([201, 409]).toContain(created.statusCode);
      const flipped = await app!.inject({
        method: "POST",
        url: `/v1/ks/${GAMMA}/update`,
        payload: { isPublic: true },
        headers: { authorization: `Bearer ${adminToken}` },
      });
      expect(flipped.statusCode).toBe(200);
      expect((flipped.json() as Json).isPublic).toBe(true);
    } catch (err) {
      console.error("[mcp.test] public-ks beforeAll failed:", err instanceof Error ? err.message : String(err));
    }
  }, 30000);

  it("anonymous pin on a public ks: 200, instructions name gamma only; search works without credentials", async () => {
    if (!dbUp) return;
    const r = await pin(GAMMA, initBody);
    expect(r.status).toBe(200);
    const result = r.body.result as Json;
    expect(String(result.instructions)).toContain(GAMMA);
    expect(String(result.instructions)).not.toContain(ALPHA);

    const search = await pin(GAMMA, { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "search", arguments: { query: "anything", mode: "keyword" } } });
    expect(search.status).toBe(200);
    const sResult = search.body.result as Json;
    expect((sResult.structuredContent as Json).results).toEqual([]); // gamma is empty — but the CALL succeeded anonymously
    // (mode keyword: no embedding-provider call — gamma's fake model would fail loudly in hybrid, correctly)
  });

  it("anonymous pin: non-public alpha 401, unknown alias 401 (no leak)", async () => {
    if (!dbUp) return;
    expect((await pin(ALPHA, initBody)).status).toBe(401);
    expect((await pin("does-not-exist", initBody)).status).toBe(401);
  });

  it("authenticated callers are NOT restricted by is_public (flag opens, never closes)", async () => {
    if (!dbUp) return;
    const r = await pin(ALPHA, initBody, adminToken);
    expect(r.status).toBe(200);
    const g = await pin(GAMMA, initBody, adminToken);
    expect(g.status).toBe(200);
  });

  it("un-flagging gamma closes anonymous access again (dynamic, per call)", async () => {
    if (!dbUp) return;
    const off = await app!.inject({
      method: "POST",
      url: `/v1/ks/${GAMMA}/update`,
      payload: { isPublic: false },
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(off.statusCode).toBe(200);
    expect((await pin(GAMMA, initBody)).status).toBe(401);
    // restore for any later suites / re-runs of this block
    const on = await app!.inject({
      method: "POST",
      url: `/v1/ks/${GAMMA}/update`,
      payload: { isPublic: true },
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(on.statusCode).toBe(200);
  });
});

describe("MCP endpoint discovery GET /mcp (config mcpDiscovery)", () => {
  // Directory: /mcp, /mcp/ and /mcp/ks are the same read-only listing.
  // Anonymous: public ks only (default mode "public"); authenticated: public
  // ks + every ks the caller holds any role on (Reader-only users included);
  // config mcpDiscovery "off" -> 404, "all" -> every ks for everyone.
  const GAMMA = "mcpgamma"; // public since the block above
  let alphaId = "";
  let betaId = "";
  let scopedToken = ""; // Reader on ALPHA only
  let mcpToken = ""; // Reader role on BETA only — no REST roles at all
  let apiKey = "";
  let noAccessToken = ""; // no permissions whatsoever
  const SCOPED_PW = "Reader-Scoped-Passw0rd";
  const MCP_PW = "Reader-Only-Passw0rd";
  const NOACCESS_PW = "Reader-NoAccess-Passw0rd";

  function baseConfig(): Record<string, unknown> {
    return {
      databaseUrl: DB_URL,
      databaseSchema: TEST_SCHEMA,
      jwtSecret: TEST_JWT_SECRET,
      embeddingModels: { "test-model": { provider: "ollama", url: "http://localhost:11434", dim: 3 } },
    };
  }

  async function jwtFor(username: string, password: string): Promise<string> {
    const r = await app!.inject({ method: "POST", url: "/v1/auth/login", payload: { username, password } });
    expect(r.statusCode).toBe(200);
    return String((r.json() as Json).token);
  }

  /** GET the directory with an optional bearer token. */
  async function dir(token?: string, url = "/mcp"): Promise<{ status: number; aliases: string[]; body: Json }> {
    const res = await app!.inject({ method: "GET", url, headers: token ? { authorization: `Bearer ${token}` } : {} });
    const body = (res.statusCode === 200 ? res.json() : {}) as Json;
    const endpoints = (body.endpoints ?? []) as { alias: string }[];
    return { status: res.statusCode, aliases: endpoints.map((e) => e.alias), body };
  }

  beforeAll(async () => {
    if (!dbUp) return;
    try {
      const ksId = async (alias: string): Promise<string> =>
        String(((await app!.inject({ method: "GET", url: `/v1/ks/${alias}`, headers: { authorization: `Bearer ${adminToken}` } })).json() as Json).id);
      alphaId = await ksId(ALPHA);
      betaId = await ksId(BETA);
      // Earlier blocks already created some of these users; the fixture below
      // SETS their full assignment sets, so this suite is repeatable either way.
      await ensureUser("e2e-mcp-scoped", SCOPED_PW, [{ role: "Reader", ksId: alphaId }]);
      await ensureUser("e2e-mcp-only", MCP_PW, [{ role: "Reader", ksId: betaId }]);
      await ensureUser("e2e-mcp-noaccess", NOACCESS_PW, []);
      scopedToken = await jwtFor("e2e-mcp-scoped", SCOPED_PW);
      mcpToken = await jwtFor("e2e-mcp-only", MCP_PW);
      noAccessToken = await jwtFor("e2e-mcp-noaccess", NOACCESS_PW);
      // an API key for the Reader-only user: same header, same directory view
      const key = await app!.inject({
        method: "POST",
        url: "/v1/auth/api-keys",
        payload: { name: "discovery-test" },
        headers: { authorization: `Bearer ${mcpToken}` },
      });
      expect(key.statusCode).toBe(201);
      apiKey = String((key.json() as Json).apiKey);
      expect(apiKey).toBeTruthy();
    } catch (err) {
      console.error("[mcp.test] discovery beforeAll failed:", err instanceof Error ? err.message : String(err));
    }
  }, 30000);

  /** Create the user (or reuse it), then REPLACE its assignment set. */
  async function ensureUser(username: string, password: string, assignments: { role: string; ksId: string | null }[]): Promise<void> {
    const created = await app!.inject({
      method: "POST",
      url: "/v1/users",
      payload: { username, password, fullName: username },
      headers: { authorization: `Bearer ${adminToken}` },
    });
    let id: string;
    if (created.statusCode === 201) {
      id = String((created.json() as Json).id);
    } else {
      // already exists from an earlier block: users are listed by username
      const all = (await app!.inject({ method: "GET", url: "/v1/users", headers: { authorization: `Bearer ${adminToken}` } })).json() as Json[];
      const found = all.find((u) => u.username === username);
      if (!found) throw new Error(`user '${username}' exists but is not listed`);
      id = String(found.id);
    }
    const perms = await app!.inject({
      method: "POST",
      url: `/v1/users/${id}/permissions`,
      payload: assignments,
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(perms.statusCode).toBe(200);
  }

  it("anonymous: public ks only — no alias leak for non-public ks (default mode 'public')", async () => {
    if (!dbUp) return;
    const d = await dir();
    expect(d.status).toBe(200);
    expect(d.aliases).toContain(GAMMA);
    expect(d.aliases).not.toContain(ALPHA);
    expect(d.aliases).not.toContain(BETA);
    // sorted by alias
    expect([...d.aliases]).toEqual([...d.aliases].sort());
    const gamma = (d.body.endpoints as Json[]).find((e) => e.alias === GAMMA)!;
    expect(gamma.url).toBe(`/mcp/ks/${GAMMA}`);
    expect(gamma.isPublic).toBe(true);
    expect(gamma.auth).toBe("optional");
    expect(gamma.transport).toBe("streamable-http");
    expect(gamma.tools).toEqual(["search", "get_entry", "list_entries", "list_sources", "list_tags", "feed", "remove_document"]);
  });

  it("/mcp, /mcp/ and /mcp/ks answer the same directory", async () => {
    if (!dbUp) return;
    const base = await dir();
    for (const url of ["/mcp/", "/mcp/ks"]) {
      const twin = await dir(undefined, url);
      expect(twin.status).toBe(200);
      expect(twin.aliases).toEqual(base.aliases);
    }
  });

  it("a PRESENTED bad credential on the directory is 401, never an anonymous downgrade", async () => {
    if (!dbUp) return;
    expect((await dir("gresy_not-a-real-key")).status).toBe(401);
    expect((await dir("not.a.jwt")).status).toBe(401);
  });

  it("authenticated Reader user: public ks + the ks they have access to (non-public alpha listed as auth: required)", async () => {
    if (!dbUp) return;
    const d = await dir(scopedToken);
    expect(d.status).toBe(200);
    expect(d.aliases).toEqual(expect.arrayContaining([GAMMA, ALPHA]));
    expect(d.aliases).not.toContain(BETA);
    const alpha = (d.body.endpoints as Json[]).find((e) => e.alias === ALPHA)!;
    expect(alpha.isPublic).toBe(false);
    expect(alpha.auth).toBe("required");
  });

  it("authenticated admin sees every ks", async () => {
    if (!dbUp) return;
    const d = await dir(adminToken);
    expect(d.aliases).toEqual(expect.arrayContaining([ALPHA, BETA, GAMMA]));
  });

  it("Reader-only user: discovery works with a JWT and with an API key, and the REST list is scoped", async () => {
    if (!dbUp) return;
    const viaJwt = await dir(mcpToken);
    expect(viaJwt.status).toBe(200);
    expect(viaJwt.aliases).toContain(BETA);
    expect(viaJwt.aliases).not.toContain(ALPHA);
    const viaKey = await dir(apiKey);
    expect(viaKey.status).toBe(200);
    expect(viaKey.aliases).toEqual(viaJwt.aliases);
    // the REST listing is open to Reader-only users too — filtered to their ks
    // (GET /v1/ks is accessible to every authenticated user, list-scoped)
    const rest = await app!.inject({ method: "GET", url: "/v1/ks", headers: { authorization: `Bearer ${mcpToken}` } });
    expect(rest.statusCode).toBe(200);
    const aliases = ((rest.json() as Json[]).map((k) => String(k.alias))).sort();
    expect(aliases).toEqual([BETA].sort());
    // ...while the per-ks REST reads keep following the matrix (no ks.read)
    const one = await app!.inject({ method: "GET", url: `/v1/ks/${BETA}`, headers: { authorization: `Bearer ${mcpToken}` } });
    expect(one.statusCode).toBe(403);
    // ...and the endpoint the directory advertises really accepts that caller
    const init = await pin(BETA, initBody, mcpToken);
    expect(init.status).toBe(200);
  });

  it("X-API-Key header: an API key authenticates the per-ks endpoint and the directory", async () => {
    if (!dbUp) return;
    const keyRes = await app!.inject({
      method: "POST",
      url: "/v1/auth/api-keys",
      payload: { name: "x-header-mcp" },
      headers: { authorization: `Bearer ${mcpToken}` },
    });
    expect(keyRes.statusCode).toBe(201);
    const key = String((keyRes.json() as Json).apiKey);
    const post = (value: string) =>
      app!.inject({
        method: "POST",
        url: `/mcp/ks/${BETA}`,
        payload: initBody as InjectPayload,
        headers: { "x-api-key": value, accept: "application/json, text/event-stream", "content-type": "application/json" },
      });

    const ok = await post(key);
    expect(ok.statusCode).toBe(200);
    expect(String((ok.json() as Json).result).length).toBeGreaterThan(0);

    // a presented bad credential is 401, never an anonymous downgrade
    expect((await post("gresy_not-a-real-key-0000000000000000000000000")).statusCode).toBe(401);

    // the directory accepts it too (same ks visibility as the JWT)
    const d = await app!.inject({ method: "GET", url: "/mcp", headers: { "x-api-key": key } });
    expect(d.statusCode).toBe(200);
    const aliases = ((d.json() as Json).endpoints as { alias: string }[]).map((e) => e.alias);
    expect(aliases).toContain(BETA);
    expect(aliases).not.toContain(ALPHA);
  });

  it("a user with no permissions sees public ks only", async () => {
    if (!dbUp) return;
    const d = await dir(noAccessToken);
    // every public ks (mcpwritepub was flipped public by the write-tools block)
    expect(d.aliases).toEqual(expect.arrayContaining([GAMMA]));
    expect(d.aliases.every((a) => a === GAMMA || a === "mcpwritepub")).toBe(true);
  });

  it("config mcpDiscovery 'off' -> 404 on every spelling", async () => {
    if (!dbUp) return;
    setConfig(validate({ ...baseConfig(), mcpDiscovery: "off" }));
    try {
      for (const url of ["/mcp", "/mcp/", "/mcp/ks"]) expect((await dir(undefined, url)).status).toBe(404);
    } finally {
      setConfig(validate(baseConfig()));
    }
  });

  it("config mcpDiscovery 'all' -> every ks for anonymous callers too", async () => {
    if (!dbUp) return;
    setConfig(validate({ ...baseConfig(), mcpDiscovery: "all" }));
    try {
      const d = await dir();
      expect(d.aliases).toEqual(expect.arrayContaining([ALPHA, BETA, GAMMA]));
    } finally {
      setConfig(validate(baseConfig()));
    }
  });

  it("the directory route is in /docs-json with its 200 schema; the POST hint stays hidden", async () => {
    if (!dbUp) return;
    const doc = (await app!.inject({ method: "GET", url: "/docs-json" })).json() as { paths: Record<string, Json> };
    expect(doc.paths["/mcp"]?.get).toBeDefined();
    expect(doc.paths["/mcp"]?.post).toBeUndefined();
    const getMcp = doc.paths["/mcp"]!.get as { responses?: Record<string, Json> };
    expect(getMcp.responses?.["200"]).toBeDefined();
  });
});
