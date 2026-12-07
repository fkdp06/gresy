import { stat } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import fastifyStatic from "@fastify/static";

// SPA hosting: in production the server serves the
// built `ui/dist` next to the REST + MCP surfaces — same origin, so the SPA's
// relative /v1 calls need no CORS and no API base URL. The directory is
// EXPLICIT config (`uiDist`, env GRESY_UI_DIST); unset = API-only (dev, tests,
// headless deployments). The server still ships no frontend code — this module
// only serves whatever build the operator points it at.
//
// Routing: @fastify/static registers one wildcard GET/HEAD route at the root,
// which Fastify's router ranks below every static route, so /v1/*, /mcp/ks/*,
// /docs, /docs-json and /health keep their handlers. The SPA fallback lives in
// the 404 handler (installSpaFallback): a GET/HEAD for a non-API path that no
// file matched answers index.html, so client-side routes (admin, /profile)
// survive a reload or a deep link. Everything else keeps the project's JSON
// 404 shape { error, statusCode, requestId }.

/** Path prefixes owned by the API/MCP/docs — never answered with index.html. */
const API_PREFIXES = ["/v1", "/mcp", "/docs", "/docs-json", "/health"];

/** Vite build output uses content-hashed names under assets/ — safe to cache forever. */
const IMMUTABLE_PREFIX = "/assets/";

function isApiPath(pathname: string): boolean {
  return API_PREFIXES.some((p) => pathname === p || pathname.startsWith(`${p}/`));
}

/** Strip the query string (and hash, never sent) from a request URL. */
function pathnameOf(url: string): string {
  const q = url.indexOf("?");
  return q === -1 ? url : url.slice(0, q);
}

/** Cache policy per file: hashed assets immutable, everything else revalidated. */
export function cachePolicyFor(filePath: string): { immutable: boolean } {
  return { immutable: filePath.split("\\").join("/").includes(IMMUTABLE_PREFIX) };
}

/** True when `dir` exists and is a directory (the only shape @fastify/static accepts). */
export async function isDirectory(dir: string): Promise<boolean> {
  try {
    return (await stat(dir)).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Resolve the configured uiDist to an absolute directory path. Relative paths
 * resolve against the working directory (the service's workingdirectory is
 * server/, so `../ui/dist` works too). Returns undefined when unset.
 */
export function resolveUiDist(raw: string | undefined, cwd: string = process.cwd()): string | undefined {
  const v = raw?.trim();
  if (!v) return undefined;
  return isAbsolute(v) ? v : join(cwd, v);
}

/**
 * Register static serving for the built SPA. Call after the API routes so the
 * wildcard route is added last (ranking does not depend on order, but the
 * 404 handler installed here would otherwise be shadowed by a later one).
 */
export async function registerSpa(app: FastifyInstance, uiDist: string): Promise<void> {
  await app.register(fastifyStatic, {
    root: uiDist,
    // Default cache for a static hit; setHeaders narrows it per file. Hashed
    // assets may be cached for a long time, index.html and root files (favicon,
    // manifest, logo) must be revalidated so a rebuild is picked up on the
    // next load.
    maxAge: "30d",
    immutable: true,
    setHeaders: (reply, filePath) => {
      const policy = cachePolicyFor(filePath);
      reply.header("cache-control", policy.immutable ? "public, max-age=2592000, immutable" : "no-cache");
    },
  });
  installSpaFallback(app, uiDist);
}

/** SPA fallback in the 404 handler (see the module comment). */
export function installSpaFallback(app: FastifyInstance, uiDist: string): void {
  app.setNotFoundHandler(async (req: FastifyRequest, reply: FastifyReply) => {
    const pathname = pathnameOf(req.url);
    if ((req.method === "GET" || req.method === "HEAD") && !isApiPath(pathname)) {
      // Missing hashed assets must 404, not answer HTML (a stale index.html
      // asking for a deleted chunk should fail loudly in the console).
      if (!pathname.startsWith(IMMUTABLE_PREFIX)) {
        return reply.sendFile("index.html", { maxAge: 0, immutable: false });
      }
    }
    return reply.status(404).send({ error: "not found", statusCode: 404, requestId: req.id });
  });
}
