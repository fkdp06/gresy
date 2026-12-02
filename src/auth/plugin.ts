import { randomBytes } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import fastifyJwt from "@fastify/jwt";
import type { AppLogger } from "../logger.js";
import { getPool } from "../db.js";
import { findUserByApiKeyHash, findUserWithPermissionsById } from "./store.js";
import { apiKeyHash, invalidCredentials, JWT_TTL_SECONDS } from "./core.js";
import { makeAuthUser, type AuthUser } from "./guard.js";
import { unauthorized } from "../util/errors.js";

// Auth wiring (PLAN.md §6): @fastify/jwt registered once on the root instance
// (it is a fastify-plugin, so its decorations stay app-wide), plus the shared
// `authenticate` preHandler every protected route chains first. It accepts
// Bearer JWT or Bearer API key and resolves req.user (typed via the FastifyJWT
// augmentation below; helpers live in src/auth/guard.ts). The user and their
// permission rows are re-loaded from the DB on every request, so soft delete,
// key rotation and permission changes take effect immediately.

declare module "@fastify/jwt" {
  export interface FastifyJWT {
    payload: { sub: string; username: string };
    /** request.user after app.authenticate — the AuthUser shape (guard.ts). */
    user: AuthUser;
  }
}

declare module "fastify" {
  interface FastifyInstance {
    /** Shared preHandler: Bearer JWT or Bearer API key -> req.user (§6). */
    authenticate: (request: FastifyRequest, reply: FastifyReply) => Promise<void>;
  }
}

/** Extract `Bearer <token>` — null when the header is absent or malformed. */
export function bearerToken(req: FastifyRequest): string | null {
  const header = req.headers.authorization;
  if (typeof header !== "string") return null;
  const m = /^Bearer\s+(\S+)\s*$/i.exec(header);
  return m?.[1] ?? null;
}

export async function authenticate(req: FastifyRequest): Promise<void> {
  const token = bearerToken(req);
  if (!token) throw unauthorized("missing bearer token");

  // 1) JWT path — signature + expiry verified by @fastify/jwt; everything
  //    else (existence, is_active, roles) comes from the DB.
  try {
    const payload = await req.jwtVerify<{ sub: string; username: string }>();
    const found = await findUserWithPermissionsById(getPool(), payload.sub);
    if (!found || !found.user.is_active) throw invalidCredentials();
    req.user = makeAuthUser(found.user, found.permissions, "jwt");
    return;
  } catch (err) {
    // Fall through to the API-key path only for verification failures, not
    // for real DB errors: a 401 must never mask a 500.
    if (isNotVerificationError(err)) throw err;
  }

  // 2) API-key path — sha-256 the presented token, match api_key_hash (§6).
  const found = await findUserByApiKeyHash(getPool(), apiKeyHash(token));
  if (!found || !found.user.is_active) throw invalidCredentials();
  req.user = makeAuthUser(found.user, found.permissions, "api-key");
}

/** True for errors that are not "token failed to verify" (e.g. DB outage). */
function isNotVerificationError(err: unknown): boolean {
  const code = (err as { code?: string } | null)?.code;
  if (typeof code === "string" && code.startsWith("FST_JWT")) return false;
  const name = (err as { name?: string } | null)?.name;
  return name !== "JsonWebTokenError" && name !== "TokenExpiredError" && name !== "NotBeforeError";
}

/** Register JWT support + the authenticate decorator on the root instance. */
export async function setupAuth(app: FastifyInstance, opts: { jwtSecret?: string; logger: AppLogger }): Promise<void> {
  await app.register(fastifyJwt, {
    // fixed secret from config when set, else a fresh random secret per boot
    // (main.ts logs the warning; sessions do not survive restarts, §4).
    secret: opts.jwtSecret ?? randomBytes(48).toString("base64url"),
    sign: { expiresIn: JWT_TTL_SECONDS },
  });
  // @fastify/jwt already decorated request.user (default null) — we only add
  // the shared preHandler under which every protected route resolves it.
  app.decorate("authenticate", authenticate);
}
