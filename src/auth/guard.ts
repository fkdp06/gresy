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

// RBAC guards (PLAN.md §6). The §6 endpoint access matrix lives here as ONE
// constant (ACCESS_MATRIX) — "one guard constant to change". Guards are
// route-level preHandlers: [app.authenticate, requireCapability("...")].
//
// Two check flavors:
//  - Global capabilities (users, system, mcp): only rows with ks_id NULL
//    qualify. A ks-scoped row (e.g. Admin on one ks) grants ks management for
//    that ks only — never user management or system endpoints.
//  - Per-ks capabilities (step 3+): effectiveRoleForKs() — Admin overrides
//    everything; otherwise the highest-privilege row matching the ks (NULL
//    rows match every ks, §6).

// ---- roles ------------------------------------------------------------------

/** Privilege order — higher wins when combining per-ks rows (§6). */
export const ROLE_RANK: Readonly<Record<Role, number>> = { Admin: 4, Editor: 3, Reader: 2, Mcp: 1 };

export function highestRole(roles: readonly Role[]): Role | null {
  let best: Role | null = null;
  for (const r of roles) {
    if (best === null || ROLE_RANK[r] > ROLE_RANK[best]) best = r;
  }
  return best;
}

// ---- §6 endpoint access matrix (the single place to flip defaults) ----------

export const CAPABILITIES = [
  "ks.create",
  "ks.delete",
  "ks.rename",
  "ks.update",
  "ks.feed",
  "ks.prune",
  "ks.read",
  "search",
  "feeds.read",
  "users.manage",
  "system.init",
  "system.check",
  "mcp",
] as const;

export type Capability = (typeof CAPABILITIES)[number];

/**
 * PLAN.md §6 access matrix, encoded. ks create/delete/rename are management
 * (Admin) — move e.g. "ks.create" to ["Admin","Editor"] by editing this one
 * line ("move it to Editor by flipping one guard").
 */
export const ACCESS_MATRIX: Readonly<Record<Capability, readonly Role[]>> = {
  "ks.create": ["Admin"],
  "ks.delete": ["Admin"],
  "ks.rename": ["Admin"],
  "ks.update": ["Admin", "Editor"],
  "ks.feed": ["Admin", "Editor"],
  "ks.prune": ["Admin", "Editor"],
  "ks.read": ["Admin", "Editor", "Reader"],
  search: ["Admin", "Editor", "Reader"],
  "feeds.read": ["Admin", "Editor", "Reader"],
  "users.manage": ["Admin"],
  "system.init": ["Admin"],
  "system.check": ["Admin", "Editor", "Reader"],
  mcp: ["Admin", "Editor", "Reader", "Mcp"],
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
  /** All permission rows (every scope). */
  permissions: readonly AuthPermission[];
  /** Distinct roles across all rows. */
  roles: readonly Role[];
  /** True when any row grants Admin (Admin overrides everything, §6). */
  isAdmin: boolean;
  /** Global-capability check: any NULL-scoped row whose role is wanted. */
  hasAnyGlobalRole(wanted: readonly Role[]): boolean;
  /**
   * Effective per-ks role (§6): Admin when any matching row is Admin, else the
   * highest-privilege row among NULL-scoped rows and rows scoped to this ks.
   * null = no access to that ks.
   */
  effectiveRoleForKs(ksId: string | null): Role | null;
}

export function makeAuthUser(
  row: { id: string; username: string; full_name: string },
  permissions: readonly AuthPermission[],
  authMethod: AuthUser["authMethod"],
): AuthUser {
  const roles = [...new Set(permissions.map((p) => p.role))];
  const globalRoles = new Set(permissions.filter((p) => p.ksId === null).map((p) => p.role));
  return {
    id: row.id,
    username: row.username,
    fullName: row.full_name,
    authMethod,
    permissions,
    roles,
    isAdmin: roles.includes("Admin"),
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
 * Global capability guard (§6 matrix). Chain after app.authenticate:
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
 * Per-ks guard (§6: effective per-ks role = highest matching row, Admin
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
    if (!user) throw unauthorized("authentication required");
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
