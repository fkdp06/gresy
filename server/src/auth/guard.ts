import type { preHandlerHookHandler } from "fastify";
import type { KnowledgeSource, Role } from "../db.js"; // type-only: guard.ts stays pg-free for pure unit tests
import { badRequest, forbidden, notFound, unauthorized } from "../util/errors.js";

declare module "fastify" {
  interface FastifyRequest {
    /**
     * The ks row resolved by requireKsCapability for routes carrying the
     * `:alias` param (wired in step 3) — handlers reuse the lookup instead of
     * re-querying. Undefined on routes without the per-ks guard.
     */
    ks?: KnowledgeSource;
  }
}

export type { Role };

// RBAC guards: The endpoint access matrix lives here as ONE
// constant (ACCESS_MATRIX) — "one guard constant to change". Guards are
// route-level preHandlers: [app.authenticate, requireCapability("...")].
//
// Two check flavors:
//  - Global capabilities (users, system, mcp): only rows with ks_id NULL
//    qualify. A ks-scoped row (e.g. Admin on one ks) grants ks management for
//    that ks only — never user management or system endpoints.
//  - Per-ks capabilities (step 3+): effectiveRoleForKs() — Admin overrides
//    everything; otherwise the highest-privilege row matching the ks (NULL
//  rows match every ks).

// ---- roles ------------------------------------------------------------------

/** Privilege order — higher wins when combining per-ks rows. */
export const ROLE_RANK: Readonly<Record<Role, number>> = { Admin: 4, Editor: 3, Author: 2, Reader: 1 };

export function highestRole(roles: readonly Role[]): Role | null {
  let best: Role | null = null;
  for (const r of roles) {
    if (best === null || ROLE_RANK[r] > ROLE_RANK[best]) best = r;
  }
  return best;
}

/**
 * Ownership gate for the Author role: true when the caller's effective role on
 * the ks is exactly Author — the write handlers then restrict feed-replace and
 * removal to documents the caller created (draft entries carry created_by).
 * Editor/Admin are ks-wide writable; Reader/null never reach a write handler.
 */
export function isAuthorOnly(role: Role | null): boolean {
  return role === "Author";
}

// ---- endpoint access matrix (the single place to flip defaults) ----------

export const CAPABILITIES = [
  "ks.create",
  "ks.delete",
  "ks.rename",
  "ks.update",
  "ks.feed",
  "ks.prune",
  "ks.read",
  "feeds.read",
  "users.manage",
  "system.init",
  "system.check",
  "mcp",
] as const;

export type Capability = (typeof CAPABILITIES)[number];

/**
 *  access matrix, encoded. ks create/delete/rename are management
 * (Admin) — move e.g. "ks.create" to ["Admin","Editor"] by editing this one
 * line ("move it to Editor by flipping one guard").
 *
 * Author = the AI/notes role: full read of the ks (REST + MCP) plus feed and
 * remove, but ONLY on documents it created. The matrix is role-only; the
 * ownership half is enforced per handler (isAuthorOnly() + the entry store's
 * requireOwnedBy, src/routes/feed.ts / src/routes/search.ts / src/routes/mcp.ts)
 * so Editor/Admin keep unrestricted ks-wide access.
 */
export const ACCESS_MATRIX: Readonly<Record<Capability, readonly Role[]>> = {
  "ks.create": ["Admin"],
  "ks.delete": ["Admin"],
  "ks.rename": ["Admin"],
  "ks.update": ["Admin", "Editor"],
  "ks.feed": ["Admin", "Editor", "Author"],
  "ks.prune": ["Admin", "Editor", "Author"],
  "ks.read": ["Admin", "Editor", "Author"],
  "feeds.read": ["Admin", "Editor", "Author"],
  "users.manage": ["Admin"],
  "system.init": ["Admin"],
  "system.check": ["Admin", "Editor"],
  mcp: ["Admin", "Editor", "Author", "Reader"],
};

// ---- request user (resolved by the authenticate preHandler, src/auth/plugin.ts)

export interface AuthPermission {
  role: Role;
  /** null = every ks (including ks created later); else scoped to that ks id. */
  ksId: string | null;
}

export interface AuthUser {
  id: string;
  username: string;
  fullName: string;
  /** How this request authenticated — never returned to clients, log-safe. */
  authMethod: "jwt" | "api-key";
  /**
   * The {SCHEMA}.user_api_keys row id when authMethod is "api-key"
   * (v2 : per-key permission overrides), null on the JWT path.
   */
  apiKeyId: string | null;
  /** All permission rows (every scope). */
  permissions: readonly AuthPermission[];
  /** Distinct roles across all rows. */
  roles: readonly Role[];
  /** True when any row grants Admin (Admin overrides everything). */
  isAdmin: boolean;
  /** Global-capability check: any NULL-scoped row whose role is wanted. */
  hasAnyGlobalRole(wanted: readonly Role[]): boolean;
  /**
   * Effective per-ks role : Admin when any matching row is Admin, else the
   * highest-privilege row among NULL-scoped rows and rows scoped to this ks.
   * null = no access to that ks.
   */
  effectiveRoleForKs(ksId: string | null): Role | null;
}

/**
 * Per-key override semantics (v2, "Multiple API keys + permissions"):
 *  - a key with NO override rows inherits the owner's permission rows as-is;
 *  - a key WITH override rows has exactly those roles — but each row is
 *    capped by the owner's CURRENT rights (checked on every request, so a
 *    demoted user's keys lose power immediately):
 *      * a concrete-ks row is capped at the owner's effective role for that
 *        ks (rows where the owner has no access are dropped entirely);
 *      * a NULL-scoped row is capped at the owner's best GLOBAL role — a
 *        ks-scoped Admin grant must never leak into global scope.
 * The key can therefore never out-rank its owner. Pure function (no DB) so
 * unit tests cover it without Postgres.
 */
export function capKeyPermissions(
  ownerPerms: readonly AuthPermission[],
  keyPerms: readonly AuthPermission[],
): AuthPermission[] {
  const capped: AuthPermission[] = [];
  for (const kp of keyPerms) {
    if (kp.ksId === null) {
      // global row: the owner's best global role caps it
      const ownerGlobal = highestRole(ownerPerms.filter((p) => p.ksId === null).map((p) => p.role));
      if (ownerGlobal && ROLE_RANK[kp.role] <= ROLE_RANK[ownerGlobal]) capped.push(kp);
    } else {
      const ownerRole = ownerPerms
        .filter((p) => p.ksId === null || p.ksId === kp.ksId)
        .reduce<Role | null>((best, p) => (best === null || ROLE_RANK[p.role] > ROLE_RANK[best] ? p.role : best), null);
      if (ownerRole && ROLE_RANK[kp.role] <= ROLE_RANK[ownerRole]) capped.push(kp);
    }
  }
  return capped;
}

export function makeAuthUser(
  row: { id: string; username: string; full_name: string },
  permissions: readonly AuthPermission[],
  authMethod: AuthUser["authMethod"],
  apiKeyId: string | null = null,
): AuthUser {
  const roles = [...new Set(permissions.map((p) => p.role))];
  const globalRoles = new Set(permissions.filter((p) => p.ksId === null).map((p) => p.role));
  return {
    id: row.id,
    username: row.username,
    fullName: row.full_name,
    authMethod,
    apiKeyId,
    roles,
    isAdmin: roles.includes("Admin"),
    permissions,
    hasAnyGlobalRole(wanted) {
      return wanted.some((r) => globalRoles.has(r));
    },
    effectiveRoleForKs(ksId) {
      const matching = permissions.filter((p) => p.ksId === null || p.ksId === ksId);
      if (matching.some((p) => p.role === "Admin")) return "Admin";
      return highestRole(matching.map((p) => p.role));
    },
  };
}

// ---- guard factories ---------------------------------------------------------

/** Roles allowed for a capability, as "Admin, Editor" — used in 403 messages. */
function roleList(roles: readonly Role[]): string {
  return [...roles].sort((a, b) => ROLE_RANK[b] - ROLE_RANK[a]).join(", ");
}

/**
 * Global capability guard . Chain after app.authenticate:
 * `preHandler: [app.authenticate, requireCapability("users.manage")]`.
 * Anonymous -> 401, authenticated without a qualifying NULL-scoped row -> 403.
 */
export function requireCapability(capability: Capability): preHandlerHookHandler {
  const wanted = ACCESS_MATRIX[capability];
  return async (req) => {
    const user = req.user as AuthUser | null;
    if (!user) throw unauthorized("authentication required");
    if (!user.hasAnyGlobalRole(wanted)) {
      throw forbidden(`forbidden — '${capability}' requires role: ${roleList(wanted)}`);
    }
  };
}

/**
 * Per-ks guard (: effective per-ks role = highest matching row, Admin
 * overrides everything). Wired in step 3 (this was the documented stub):
 * resolves the ks row by `req.params[ksAliasParam]`, stashes it on `req.ks`
 * for the handler, then checks the effective role against the capability's
 * matrix roles. Unknown alias -> 404 (no role leak), anonymous -> 401,
 * authenticated without a matching row -> 403.
 *
 * The ks lookup imports the store lazily (dynamic import inside the handler):
 * guard.ts stays import-time pg-free so pure unit tests can load it without a
 * DB (see test/auth.guard.test.ts) — the store is only loaded when a per-ks
 * route actually runs.
 */
export function requireKsCapability(capability: Capability, ksAliasParam = "alias"): preHandlerHookHandler {
  const wanted = ACCESS_MATRIX[capability];
  return async (req) => {
    const user = req.user as AuthUser | null;
    const alias = (req.params as Record<string, string | undefined>)[ksAliasParam];
    if (!alias) {
      // programming error: the guard was chained on a route without the param
      throw badRequest(`route is missing the ':${ksAliasParam}' path parameter`);
    }
    const [{ getPool }, { findKsByAlias }] = await Promise.all([
      import("../db.js"),
      import("../core/ks-store.js"),
    ]);
    const ks = await findKsByAlias(getPool(), alias);
    if (!user) {
      // : the /mcp/ks/{alias} route chains this guard behind
      // optionalAuthenticate for the anonymous public-ks path — the guard
      // stays the per-ks permission check and leaves the anonymous decision
      // (serve when is_public, else 401 with no alias leak) to the handler.
      // Any other route still chains app.authenticate first, so `user` is
      // never null there and this branch is unreachable on REST routes.
      req.ks = ks ?? undefined; // public pin: handlers reuse the row; unknown: handler 401s
      if (!ks || !ks.is_public) throw unauthorized();
      return;
    }
    if (!ks) throw notFound(`knowledge source '${alias}' not found`);
    req.ks = ks; // handlers reuse the resolved row (no second lookup)
    const role = user.effectiveRoleForKs(ks.id);
    if (!role || !wanted.includes(role)) {
      throw forbidden(
        `forbidden — '${capability}' on ks '${alias}' requires role: ${roleList(wanted)}${role ? ` (effective: ${role})` : " (no access to this ks)"}`,
      );
    }
  };
}
