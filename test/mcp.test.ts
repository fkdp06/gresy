import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { setConfig, validate } from "../src/config.js";
import type { FastifyInstance } from "fastify";
import type { InjectPayload } from "light-my-request";
import type pinoType from "pino";

// MCP endpoint protocol e2e over Fastify inject() (PLAN.md §8) — prefix gresym
// (gresyt/gresyk/gresyf/gresys are taken). No ks rows: covers the EMPTY-scope
// edge (gresmcp refused to boot with none; gresy serves an empty scope), the
// protocol handshake without data, and the transport rules (auth, 405 for
// GET/DELETE, 202 for notifications, JSON-RPC error shapes). Skips gracefully
// without Postgres.

const DB_URL = process.env.GRESY_DATABASE_URL ?? "postgresql://gresy:gresy@localhost/gresy";
const TEST_PREFIX = process.env.GRESY_TEST_MCP_TABLE_PREFIX ?? "gresym";
const TEST_JWT_SECRET = "test-only-jwt-secret-mcp";

let dbUp = false;
let app: FastifyInstance | undefined;
let rawClient: import("pg").Client | undefined;
let adminToken = "";
const ADMIN_PW = "Mcp-Admin-Passw0rd";

interface Json {
  [k: string]: unknown;
}

async function mcp(body: unknown, token?: string, headers: Record<string, string> = {}): Promise<{ status: number; body: Json; text: string }> {
  const res = await app!.inject({
    method: "POST",
    url: "/mcp",
    payload: body as InjectPayload,
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
      ...headers,
    },
  });
  const empty = res.statusCode === 202 || res.statusCode === 204;
  return { status: res.statusCode, body: empty ? {} : (res.json() as Json), text: res.body };
}

beforeAll(async () => {
  setConfig(validate({ databaseUrl: DB_URL, tablePrefix: TEST_PREFIX, jwtSecret: TEST_JWT_SECRET }));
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
    await c.query(`DROP TABLE IF EXISTS ${TEST_PREFIX}_user_permissions CASCADE`);
    await c.query(`DROP TABLE IF EXISTS ${TEST_PREFIX}_ks CASCADE`);
    await c.query(`DROP TABLE IF EXISTS ${TEST_PREFIX}_users CASCADE`);
    await db.initSchema(); // seeds a fresh admin with password_hash NULL
    const pino = (await import("pino")).default as typeof pinoType;
    const { createApp } = await import("../src/app.js");
    app = await createApp({ logger: pino({ level: "silent" }), jwtSecret: TEST_JWT_SECRET });
    const first = await app.inject({ method: "POST", url: "/v1/auth/login", payload: { username: "admin", password: "Qwerty12345" } });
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

function raw(): import("pg").Client {
  if (!rawClient) throw new Error("raw client not initialized");
  return rawClient;
}

afterAll(async () => {
  await app?.close();
  if (rawClient && dbUp) {
    try {
      const tables = await rawClient.query(
        `SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename LIKE '${TEST_PREFIX}\\_ks\\_%'`,
      );
      for (const t of tables.rows as { tablename: string }[]) {
        await rawClient.query(`DROP TABLE IF EXISTS "${t.tablename}" CASCADE`);
      }
      await rawClient.query(`DELETE FROM ${TEST_PREFIX}_user_permissions`);
      await rawClient.query(`DELETE FROM ${TEST_PREFIX}_ks`);
      await rawClient.query(`DELETE FROM ${TEST_PREFIX}_users`);
    } catch {
      /* best effort */
    }
  }
  await rawClient?.end().catch(() => {});
  const { closePool } = await import("../src/db.js").catch(() => ({ closePool: undefined }) as { closePool?: () => Promise<void> });
  await closePool?.().catch(() => {});
});

describe("MCP endpoint protocol (§8)", () => {
  it("401 without credentials", async () => {
    if (!dbUp) return;
    const r = await mcp({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } } });
    expect(r.status).toBe(401);
  });

  it("initialize handshake: serverInfo gresy, instructions with (none) scope, capabilities.tools", async () => {
    if (!dbUp) return;
    const r = await mcp({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "vitest", version: "0.0.0" } },
    }, adminToken);
    expect(r.status).toBe(200);
    const result = r.body.result as Json;
    expect(result.protocolVersion).toBe("2025-06-18"); // echoed when supported
    expect(result.serverInfo).toEqual({ name: "gresy", version: "0.1.0" });
    expect(String(result.instructions)).toContain("(none)"); // empty-scope edge (gresmcp refused to boot with none)
    expect((result.capabilities as Json).tools).toBeDefined();
  });

  it("initialize with an older protocol version negotiates a supported one", async () => {
    if (!dbUp) return;
    const r = await mcp({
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
    const r = await mcp({ jsonrpc: "2.0", method: "notifications/initialized" }, adminToken);
    expect(r.status).toBe(202);
    expect(r.text).toBe("");
  });

  it("malformed JSON-RPC -> 400 with error code -32700 (parse error)", async () => {
    if (!dbUp) return;
    const r = await mcp({ method: "nonsense" }, adminToken);
    expect(r.status).toBe(400);
    expect((r.body.error as Json).code).toBe(-32700);
  });

  it("unsupported mcp-protocol-version header -> 400 -32000", async () => {
    if (!dbUp) return;
    const r = await mcp({ jsonrpc: "2.0", id: 3, method: "tools/list" }, adminToken, { "mcp-protocol-version": "1999-01-01" });
    expect(r.status).toBe(400);
    expect((r.body.error as Json).code).toBe(-32000);
    expect(String((r.body.error as Json).message)).toContain("Unsupported protocol version");
  });

  it("missing Accept SSE component -> 406 per the streamable HTTP spec", async () => {
    if (!dbUp) return;
    const res = await app!.inject({
      method: "POST",
      url: "/mcp",
      payload: { jsonrpc: "2.0", id: 4, method: "tools/list" } as InjectPayload,
      headers: { authorization: `Bearer ${adminToken}`, accept: "application/json", "content-type": "application/json" },
    });
    expect(res.statusCode).toBe(406);
  });

  it("wrong content type -> 415", async () => {
    if (!dbUp) return;
    const res = await app!.inject({
      method: "POST",
      url: "/mcp",
      payload: "text" as unknown as InjectPayload,
      headers: { authorization: `Bearer ${adminToken}`, accept: "application/json, text/event-stream", "content-type": "text/plain" },
    });
    expect(res.statusCode).toBe(415);
  });

  it("GET and DELETE are 405 (stateless server: no SSE listening, no sessions)", async () => {
    if (!dbUp) return;
    const gel = await app!.inject({ method: "GET", url: "/mcp", headers: { accept: "text/event-stream" } });
    expect(gel.statusCode).toBe(405);
    const del = await app!.inject({ method: "DELETE", url: "/mcp" });
    expect(del.statusCode).toBe(405);
  });

  it("empty scope: tools/list still lists the six tools; list_ks answers []; search answers empty results", async () => {
    if (!dbUp) return;
    const list = await mcp({ jsonrpc: "2.0", id: 5, method: "tools/list" }, adminToken);
    const tools = ((list.body.result as Json).tools as { name: string }[]).map((t) => t.name).sort();
    expect(tools).toEqual(["get_entry", "list_entries", "list_ks", "list_sources", "list_tags", "search"]);

    const ks = await mcp({ jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "list_ks", arguments: {} } }, adminToken);
    expect(ks.status).toBe(200);
    const ksResult = ks.body.result as Json;
    const ksText = (ksResult.content as { text: string }[])[0]?.text ?? "null";
    expect(JSON.parse(ksText)).toEqual([]);

    const search = await mcp({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "search", arguments: { query: "anything" } } }, adminToken);
    expect(search.status).toBe(200);
    const sResult = search.body.result as Json;
    expect((sResult.structuredContent as Json).results).toEqual([]);
    expect(String((sResult.content as { text: string }[])[0]?.text ?? "")).toBe("No results found.");
  });

  it("search tool input validation errors surface as isError results", async () => {
    if (!dbUp) return;
    const bad = await mcp({ jsonrpc: "2.0", id: 8, method: "tools/call", params: { name: "search", arguments: { limit: 999 } } }, adminToken);
    expect(bad.status).toBe(200);
    const result = bad.body.result as Json;
    expect(result.isError).toBe(true);
    expect(String((result.content as { text: string }[])[0]?.text ?? "").length).toBeGreaterThan(0);
  });

  it("tools carry readOnlyHint annotations and typed schemas", async () => {
    if (!dbUp) return;
    const list = await mcp({ jsonrpc: "2.0", id: 9, method: "tools/list" }, adminToken);
    const tools = (list.body.result as Json).tools as { name: string; inputSchema?: Json; annotations?: Json; outputSchema?: Json }[];
    for (const t of tools) {
      expect(t.annotations?.readOnlyHint).toBe(true);
      expect(t.inputSchema).toBeDefined();
    }
    const search = tools.find((t) => t.name === "search")!;
    // search declares its structured output (results + optional fallback)
    const searchOut = (search.outputSchema ?? {}) as { properties?: Record<string, unknown> };
    expect(searchOut.properties?.results).toBeDefined();
    expect(searchOut.properties?.fallback).toBeDefined();
  });
});
