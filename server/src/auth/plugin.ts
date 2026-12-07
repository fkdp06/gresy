import { randomBytes } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import fastifyJwt from "@fastify/jwt";
import type { AppLogger } from "../logger.js";
import { getPool, withTransaction } from "../db.js";
import { findApiKeyByKeyHash, findUserWithPermissionsById, touchApiKeyLastUsed } from "./store.js";
import { apiKeyHash, invalidCredentials, JWT_TTL_SECONDS } from "./core.js";
import { capKeyPermissions, makeAuthUser, type AuthUser } from "./guard.js";
import { unauthorized } from "../util/errors.js";

// Auth wiring : @fastify/jwt registered once on the root instance
// (it is a fastify-plugin, so its decorations stay app-wide), plus the shared
// `authenticate` preHandler every protected route chains first. It accepts
// `Authorization: Bearer <JWT | API key>` or `X-API-Key: <API key>` and
// resolves req.user (typed via the FastifyJWT augmentation below; helpers live
// in src/auth/guard.ts). X-API-Key carries API keys only — a login JWT travels
// as Bearer exclusively; when both headers are present Authorization wins. The
// user and their permission rows are re-loaded from the DB on every request, so
// soft delete, key rotation and permission changes take effect immediately. The
// optional twin `optionalAuthenticate` lets a route admit anonymous
// callers: a PRESENTED credential must still verify, an ABSENT one stays
// anonymous.

declare module "@fastify/jwt" {
  export interface FastifyJWT {
    payload: { sub: string; username: string };
    /** request.user after app.authenticate — the AuthUser shape (guard.ts). */
    user: AuthUser;
  }
}

declare module "fastify" {
  interface FastifyInstance {
    /** Shared preHandler: Bearer JWT or Bearer API key -> req.user . */
    authenticate: (request: FastifyRequest, reply: FastifyReply) => Promise<void>;
    /**
     * Optional twin : resolves req.user when a credential is PRESENTED
     * (bad credentials still 401 — a failed key never downgrades to
     * anonymous); with neither Authorization nor X-API-Key it resolves
     * nothing and the request proceeds unauthenticated.
     */
    optionalAuthenticate: (request: FastifyRequest, reply: FastifyReply) => Promise<void>;
  }
}

/** Where a presented credential came from (see presentedCredential()). */
export interface PresentedCredential {
  token: string;
  /** "bearer" = Authorization: Bearer (JWT or API key); "x-api-key" = API key only. */
  source: "bearer" | "x-api-key";
}

/**
 * The credential a request presents, or null when neither header is usable.
 * `Authorization: Bearer <token>` wins over `X-API-Key: <key>` (standard
 * precedence); X-API-Key is used raw (no prefix) and carries API keys only.
 */
export function presentedCredential(req: FastifyRequest): PresentedCredential | null {
  const header = req.headers.authorization;
  if (typeof header === "string") {
    const m = /^Bearer\s+(\S+)\s*$/i.exec(header);
    if (m?.[1]) return { token: m[1], source: "bearer" };
  }
  const apiKey = req.headers["x-api-key"];
  const key = (Array.isArray(apiKey) ? apiKey[0] : apiKey)?.trim();
  if (key) return { token: key, source: "x-api-key" };
  return null;
}

export async function authenticate(req: FastifyRequest): Promise<void> {
  const presented = presentedCredential(req);
  if (!presented) throw unauthorized("missing credentials — send Authorization: Bearer <token> or X-API-Key: <api key>");
  const token = presented.token;

  // 1) JWT path — signature + expiry verified by @fastify/jwt; everything
  //    else (existence, is_active, roles) comes from the DB. X-API-Key never
  //    takes this path: a JWT presented there is invalid credentials.
  if (presented.source === "bearer") {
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
  }

  // 2) API-key path (v2 : multiple keys per user, per-key overrides) —
  //    sha-256 the presented token, match user_api_keys.key_hash. The key
  //    may carry its own permission rows: overrides replace the user's set
  //    (capped by the owner's CURRENT rights, guard.ts capKeyPermissions);
  //    no override rows = the key inherits the user's set unchanged.
  const hash = apiKeyHash(token);
  const found = await findApiKeyByKeyHash(getPool(), hash);
  if (!found || !found.user.is_active) throw invalidCredentials();
  const effective = found.keyPermissions.length
    ? capKeyPermissions(found.userPermissions, found.keyPermissions)
    : found.userPermissions;
  req.user = makeAuthUser(found.user, effective, "api-key", found.key.id);

 // expiry (v2): an expired key authenticates to nothing — 401 with a
  // distinct message (the caller presented their own valid-format key, so
  // naming the reason leaks no account info). Rows are kept (no sweeper):
  // the user sees WHY auth failed and can clean up.
  if (found.key.expiry_date !== null && found.key.expiry_date.getTime() <= Date.now()) {
    throw unauthorized("api key expired");
  }

 // last_used_at (v2): throttled best-effort touch, never on the request
  // path. One write per key per window; failure only logs (the request is
  // already authenticated). This is the single intentional write issued off
  // a read path — documented here, the pool session stays read-only by
  // default and the touch opens its own READ WRITE transaction.
  void touchLastUsed(req, hash);
}

// ---- last_used_at throttle (in-memory; single-instance server) ----------

const TOUCH_WINDOW_MS = 60_000;
const touched = new Map<string, number>();

function touchLastUsed(req: FastifyRequest, hash: string): void {
  const now = Date.now();
  const prev = touched.get(hash);
  if (prev !== undefined && prev > now) return;
  if (touched.size > 1024) {
    for (const [h, until] of touched) if (until <= now) touched.delete(h);
  }
  touched.set(hash, now + TOUCH_WINDOW_MS);
  void withTransaction((client) => touchApiKeyLastUsed(client, hash).then(() => undefined)).catch((err) => {
    req.log.debug({ err }, "api-key last_used_at touch failed (non-fatal)");
  });
}

/** True for errors that are not "token failed to verify" (e.g. DB outage). */
function isNotVerificationError(err: unknown): boolean {
  const code = (err as { code?: string } | null)?.code;
  if (typeof code === "string" && code.startsWith("FST_JWT")) return false;
  const name = (err as { name?: string } | null)?.name;
  return name !== "JsonWebTokenError" && name !== "TokenExpiredError" && name !== "NotBeforeError";
}

/** Register JWT support + the authenticate decorator on the root instance. */
/** Register JWT support + the authenticate decorators on the root instance. */
export async function setupAuth(app: FastifyInstance, opts: { jwtSecret?: string; logger: AppLogger }): Promise<void> {
  await app.register(fastifyJwt, {
    // fixed secret from config when set, else a fresh random secret per boot
    // (main.ts logs the warning; sessions do not survive restarts).
    secret: opts.jwtSecret ?? randomBytes(48).toString("base64url"),
    sign: { expiresIn: JWT_TTL_SECONDS },
  });
  // @fastify/jwt already decorated request.user (default null) — we only add
  // the shared preHandlers under which protected routes resolve it.
  app.decorate("authenticate", authenticate);
  app.decorate("optionalAuthenticate", async (req: FastifyRequest): Promise<void> => {
 // No credential -> anonymous on purpose (public-ks MCP); anything
    // PRESENTED must verify — a bad/expired credential 401s, it never
    // downgrades the request to anonymous.
    if (presentedCredential(req) === null) return;
    await authenticate(req);
  });
}
