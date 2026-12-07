import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pino from "pino";
import type { FastifyInstance } from "fastify";
import { createApp } from "../src/app.js";
import { cachePolicyFor, resolveUiDist } from "../src/ui-static.js";

// Built-SPA hosting (src/ui-static.ts): uiDist configured -> "/" and unknown
// client-side routes answer index.html, hashed assets are served with the long
// immutable cache, the API surface keeps its routes and its JSON 404s;
// uiDist unset or missing -> API-only (JSON 404 everywhere unknown). No DB
// needed: these paths never reach a handler that touches Postgres.

const INDEX_HTML = '<!doctype html><html><head><title>gresy</title></head><body><div id="app"></div><script type="module" src="/assets/index-abc123.js"></script></body></html>';
const ASSET_JS = "console.log('gresy ui bundle');";
const LOGO_PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

let dist: string;
let app: FastifyInstance | undefined;
let apiOnly: FastifyInstance | undefined;
let missing: FastifyInstance | undefined;

const silent = () => pino({ level: "silent" });

beforeAll(async () => {
  dist = await mkdtemp(join(tmpdir(), "gresy-ui-"));
  await mkdir(join(dist, "assets"), { recursive: true });
  await writeFile(join(dist, "index.html"), INDEX_HTML);
  await writeFile(join(dist, "assets", "index-abc123.js"), ASSET_JS);
  await writeFile(join(dist, "logo.png"), LOGO_PNG);
  await writeFile(join(dist, "favicon.ico"), LOGO_PNG);

  app = await createApp({ logger: silent(), jwtSecret: "test-only-jwt-secret-ui", uiDist: dist });
  await app.ready();
  apiOnly = await createApp({ logger: silent(), jwtSecret: "test-only-jwt-secret-ui" });
  await apiOnly.ready();
  missing = await createApp({ logger: silent(), jwtSecret: "test-only-jwt-secret-ui", uiDist: join(dist, "does-not-exist") });
  await missing.ready();
});

afterAll(async () => {
  await app?.close();
  await apiOnly?.close();
  await missing?.close();
  if (dist) await rm(dist, { recursive: true, force: true });
});

describe("ui-static helpers", () => {
  it("resolveUiDist: blank -> undefined, relative -> cwd-joined, absolute kept", () => {
    expect(resolveUiDist(undefined)).toBeUndefined();
    expect(resolveUiDist("   ")).toBeUndefined();
    expect(resolveUiDist("ui/dist", "C:/repo/server")).toBe(join("C:/repo/server", "ui/dist"));
    expect(resolveUiDist(dist)).toBe(dist);
  });

  it("cachePolicyFor: only hashed assets are immutable", () => {
    expect(cachePolicyFor(join(dist, "assets", "index-abc123.js")).immutable).toBe(true);
    expect(cachePolicyFor(join(dist, "index.html")).immutable).toBe(false);
    expect(cachePolicyFor(join(dist, "favicon.ico")).immutable).toBe(false);
  });
});

describe("SPA serving (uiDist set)", () => {
  it("GET / serves index.html, no-cache", async () => {
    const res = await app!.inject({ method: "GET", url: "/" });
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toContain("text/html");
    expect(res.body).toBe(INDEX_HTML);
    expect(res.headers["cache-control"]).toBe("no-cache");
  });

  it("deep client-side routes fall back to index.html", async () => {
    for (const url of ["/admin", "/profile", "/some/nested/route?x=1"]) {
      const res = await app!.inject({ method: "GET", url });
      expect(res.statusCode).toBe(200);
      expect(res.body).toBe(INDEX_HTML);
    }
  });

  it("HEAD / works too", async () => {
    const res = await app!.inject({ method: "HEAD", url: "/admin" });
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toContain("text/html");
  });

  it("hashed assets are served with the immutable cache", async () => {
    const res = await app!.inject({ method: "GET", url: "/assets/index-abc123.js" });
    expect(res.statusCode).toBe(200);
    expect(res.body).toBe(ASSET_JS);
    expect(res.headers["cache-control"]).toContain("immutable");
    expect(res.headers["cache-control"]).toContain("max-age=2592000");
  });

  it("root files (logo, favicon) are served and revalidated", async () => {
    for (const url of ["/logo.png", "/favicon.ico"]) {
      const res = await app!.inject({ method: "GET", url });
      expect(res.statusCode).toBe(200);
      expect(res.headers["cache-control"]).toBe("no-cache");
    }
  });

  it("a missing hashed asset 404s instead of answering HTML", async () => {
    const res = await app!.inject({ method: "GET", url: "/assets/deleted-chunk.js" });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toMatchObject({ error: "not found", statusCode: 404 });
  });

  it("API paths keep their own handlers and JSON 404s", async () => {
    const health = await app!.inject({ method: "GET", url: "/health" });
    expect(health.statusCode).toBe(200);
    expect(health.json()).toEqual({ status: "ok" });

    const unknown = await app!.inject({ method: "GET", url: "/v1/no-such-route" });
    expect(unknown.statusCode).toBe(404);
    expect(unknown.headers["content-type"]).toContain("application/json");
    expect(unknown.json()).toMatchObject({ error: "not found", statusCode: 404 });
    expect(typeof unknown.json().requestId).toBe("string");

    for (const url of ["/mcp/nope", "/docs-json/nope", "/health/nope"]) {
      const res = await app!.inject({ method: "GET", url });
      expect(res.statusCode).toBe(404);
      expect(res.headers["content-type"]).toContain("application/json");
    }

    const docs = await app!.inject({ method: "GET", url: "/docs" });
    expect([301, 302, 200]).toContain(docs.statusCode);
  });

  it("non-GET unknown paths stay JSON 404 (no index.html for POSTs)", async () => {
    const res = await app!.inject({ method: "POST", url: "/admin" });
    expect(res.statusCode).toBe(404);
    expect(res.headers["content-type"]).toContain("application/json");
    expect(res.json()).toMatchObject({ error: "not found", statusCode: 404 });
  });
});

describe("API-only modes", () => {
  it("uiDist unset: / stays Fastify's JSON 404, health unaffected", async () => {
    const res = await apiOnly!.inject({ method: "GET", url: "/" });
    expect(res.statusCode).toBe(404);
    expect(res.headers["content-type"]).toContain("application/json");
    expect(res.json()).toMatchObject({ statusCode: 404 });
    const health = await apiOnly!.inject({ method: "GET", url: "/health" });
    expect(health.json()).toEqual({ status: "ok" });
  });

  it("uiDist missing on disk: boots API-only instead of failing", async () => {
    const res = await missing!.inject({ method: "GET", url: "/admin" });
    expect(res.statusCode).toBe(404);
    expect(res.headers["content-type"]).toContain("application/json");
    expect(res.json()).toMatchObject({ statusCode: 404 });
    const health = await missing!.inject({ method: "GET", url: "/health" });
    expect(health.json()).toEqual({ status: "ok" });
  });
});
