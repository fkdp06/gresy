import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { getPool, withReadonly, withTransaction } from "../db.js";
import {
  apiKeyHash,
  generateApiKey,
  hashPassword,
  invalidCredentials,
  JWT_TTL_SECONDS,
  loginThrottleKey,
  loginThrottled,
  PASSWORD_MAX_LENGTH,
  PASSWORD_MIN_LENGTH,
  recordLoginFailure,
  clearLoginFailures,
  verifyLogin,
} from "../auth/core.js";
import { badRequest, conflict, notFound, tooManyRequests } from "../util/errors.js";
import {
  createApiKey,
  deleteApiKey,
  findApiKeyById,
  findMissingKsIds,
  findUserWithPermissionsByUsername,
  findUserWithPermissionsById,
  getApiKeyPermissions,
  ksAliasMap,
  listApiKeys,
  replaceApiKeyPermissions,
  setUserPassword,
  updateApiKey,
  updateUserFullName,
} from "../auth/store.js";
import type { ApiKeyRow } from "../db.js";
import { capKeyPermissions, type AuthPermission } from "../auth/guard.js";
import { RoleSchema, serializePermissions, serializeUser, UserPublicSchema } from "../auth/serialize.js";

// Auth routes : login (JWT + seeded-admin
// first-login hint), change-password (no current password), the user's
// API-key set (v2 : list / create / update / revoke — self-service),
// me (current user + effective roles).
//
// Login performs zero writes, so it runs plain read-only statements (the pool
// session is read-only by default; a bug here cannot write — ). The other
// POSTs run inside withTransaction().

const LoginBodySchema = z.object({
  username: z.string().min(1).max(64).describe("login name"),
  password: z.string().min(1).max(PASSWORD_MAX_LENGTH).describe("password (max 72 chars — bcrypt input limit)"),
});

const LoginResponseSchema = z.object({
  token: z.string().describe("bearer JWT for the REST API and /mcp"),
  tokenType: z.literal("Bearer"),
  expiresIn: z.number().int().describe("token lifetime in seconds"),
  user: UserPublicSchema,
  /** Present only on the seeded admin's first login (password_hash still NULL). */
  passwordChangeRequired: z.boolean().optional(),
});

const ChangePasswordBodySchema = z.object({
  newPassword: z
    .string()
    .min(PASSWORD_MIN_LENGTH, `must be at least ${PASSWORD_MIN_LENGTH} characters`)
    .max(PASSWORD_MAX_LENGTH)
    .describe(`new password (${PASSWORD_MIN_LENGTH}-${PASSWORD_MAX_LENGTH} chars; no current password required)`),
});

const UpdateMeBodySchema = z.object({
  fullName: z.string().max(200).describe("new display name — a user may edit their own (username/roles never editable)"),
});

const ChangePasswordResponseSchema = z.object({ status: z.literal("ok") });

const ApiKeyPermissionSchema = z.object({
  role: RoleSchema,
  ksId: z.uuid().nullish().describe("null/omitted = every ks (including ks created later)"),
});

const CreateApiKeyBodySchema = z.object({
  name: z.string().max(100).default("").describe("display name for the key (e.g. 'my laptop', 'ci-bot')"),
  permissions: z.array(ApiKeyPermissionSchema).optional().describe(
    "per-key permission overrides (per-key): given, the key has EXACTLY these roles — each capped by the user's own rights; " +
      "omitted/empty, the key inherits the user's roles",
  ),
  expiryDate: z.iso.datetime({ offset: true }).nullish().describe("ISO datetime; null/omitted = never expires"),
});

const UpdateApiKeyBodySchema = z.object({
  name: z.string().max(100).optional().describe("new display name"),
  permissions: z
    .array(ApiKeyPermissionSchema)
    .optional()
    .describe("replaces the override set — empty array = back to inherit)"),
  expiryDate: z.iso.datetime({ offset: true }).nullish().describe("ISO datetime; null = never expires"),
}).refine((b) => b.name !== undefined || b.permissions !== undefined || b.expiryDate !== undefined, {
  message: "nothing to update — pass name, permissions and/or expiryDate",
});

const ApiKeyPublicSchema = z.object({
  id: z.uuid(),
  name: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
  lastUsedAt: z.string().nullable(),
  expiryDate: z.string().nullable(),
  expired: z.boolean().describe("expiry_date in the past — the key authenticates to nothing until updated"),
  permissions: z
    .array(z.object({ role: RoleSchema, ksId: z.uuid().nullable() }))
    .describe("override rows — empty = the key inherits the user's roles)"),
});

const OkSchema = z.object({ status: z.literal("ok") });

const MeResponseSchema = z.object({
  user: UserPublicSchema,
  permissions: z.array(
    z.object({
      role: RoleSchema,
      ksId: z.uuid().nullable(),
      ksAlias: z
        .string()
        .nullable()
        .describe("alias of the scoped ks (resolved server-side, so it is readable even for ks the caller cannot list); null = every ks"),
    }),
  ),
  roles: z.array(RoleSchema),
  isAdmin: z.boolean(),
});

/** Typed as FastifyPluginAsyncZod so request body/params infer from the zod schemas . */
const authRoutes: FastifyPluginAsyncZod = async (app) => {
  app.post(
    "/auth/login",
    {
      schema: {
        tags: ["auth"],
        summary: "Login with username + password -> bearer JWT",
        description:
          "Public. The seeded 'admin' user authenticates with the literal password 'admin' (hardcoded, not " +
          "configurable) only while its password_hash is still NULL; that response carries passwordChangeRequired=true " +
          "and stops working after POST /v1/auth/change-password sets the hash.",
        body: LoginBodySchema,
        response: { 200: LoginResponseSchema },
      },
    },
    async (req) => {
      const { username, password } = req.body;
      const throttleKey = loginThrottleKey(req.ip, username);
      if (loginThrottled(throttleKey)) {
        throw tooManyRequests("too many failed login attempts — retry later");
      }
      const found = await findUserWithPermissionsByUsername(getPool(), username);
      const outcome = await verifyLogin({
        row: found?.user ?? null,
        password,
      });
      if (!outcome.ok) {
        recordLoginFailure(throttleKey);
        throw invalidCredentials();
      }
      clearLoginFailures(throttleKey);
      const user = found!.user;
      const token = app.jwt.sign({ sub: user.id, username: user.username });
      return {
        token,
        tokenType: "Bearer" as const,
        expiresIn: JWT_TTL_SECONDS,
        user: serializeUser(user),
        ...(outcome.passwordChangeRequired ? { passwordChangeRequired: true } : {}),
      };
    },
  );

  app.post(
    "/auth/change-password",
    {
      preHandler: app.authenticate,
      schema: {
        tags: ["auth"],
        summary: "Set own password (no current password required)",
        body: ChangePasswordBodySchema,
        response: { 200: ChangePasswordResponseSchema },
        security: [{ bearerAuth: [] }, { apiKeyAuth: [] }],
      },
    },
    async (req) => {
      const user = req.user;
      const hash = await hashPassword(req.body.newPassword);
      await withTransaction((client) => setUserPassword(client, user.id, hash, user.id));
      // The default admin password stops working from here on .
      return { status: "ok" as const };
    },
  );

  app.post(
    "/auth/update",
    {
      preHandler: app.authenticate,
      schema: {
        tags: ["auth"],
        summary: "Edit own display name (username/roles are never editable)",
        description:
          "Self-service twin of POST /v1/users/{id}/update, scoped to the caller. The response mirrors /v1/auth/me's user " +
          "object so the client can refresh its snapshot in one round-trip.",
        body: UpdateMeBodySchema,
        response: { 200: UserPublicSchema },
        security: [{ bearerAuth: [] }, { apiKeyAuth: [] }],
      },
    },
    async (req) => {
      const row = await withTransaction((client) =>
        updateUserFullName(client, req.user.id, req.body.fullName, req.user.id),
      );
      if (!row) throw invalidCredentials(); // soft-deleted mid-session — the token is dead anyway
      return serializeUser(row);
    },
  );

  // ---- API keys (v2 "Multiple API keys + permissions") ------------------
  //
  // Self-service only (decision): every user manages their OWN keys here —
  // every store call is scoped by user_id, another user's key is 404. Rows
  // carry name/hash/expiry/last_used; per-key permission rows live in
  // {SCHEMA}.user_api_key_permissions. A key WITHOUT override rows inherits
  // the user's roles; override rows REPLACE the set, capped by the user's
  // current rights (validated at write time, re-capped on every request).
  // Only the sha-256 hash is stored; the plaintext is returned exactly once.

  /** Validate + normalize the override set ( pattern: duplicates in code). */
  async function resolveOverrides(wanted: { role: z.infer<typeof RoleSchema>; ksId?: string | null }[]): Promise<AuthPermission[]> {
    const seen = new Set<string>();
    const out: AuthPermission[] = [];
    for (const p of wanted) {
      const key = `${p.role}|${p.ksId ?? ""}`;
      if (seen.has(key)) throw badRequest(`duplicate key permission: role ${p.role}${p.ksId ? ` on ks ${p.ksId}` : " (every ks)"}`);
      seen.add(key);
      out.push({ role: p.role, ksId: p.ksId ?? null });
    }
 // every concrete ksId must exist (assignment pattern)
    const missing = await withReadonly((client) =>
      findMissingKsIds(client, out.filter((p) => p.ksId !== null).map((p) => p.ksId as string)),
    );
    if (missing.length > 0) throw badRequest(`unknown ksId: ${missing.join(", ")}`);
    return out;
  }

  /**
 * Write-time validation (v2): which requested override rows exceed the
   * user's CURRENT rights (empty = none — request-time capping in the auth
   * resolver stays as defense in depth). Reuses capKeyPermissions: a row it
   * drops is a row the user could not grant.
   */
  function overReach(userPerms: readonly AuthPermission[], wanted: readonly AuthPermission[]): AuthPermission[] {
    return wanted.filter((p) => !capKeyPermissions(userPerms, [p]).some((q) => q.role === p.role && q.ksId === p.ksId));
  }

  function serializeApiKey(row: ApiKeyRow, overrides: AuthPermission[]): z.infer<typeof ApiKeyPublicSchema> {
    return {
      id: row.id,
      name: row.name,
      createdAt: row.created_at.toISOString(),
      updatedAt: row.updated_at.toISOString(),
      lastUsedAt: row.last_used_at?.toISOString() ?? null,
      expiryDate: row.expiry_date?.toISOString() ?? null,
      expired: row.expiry_date !== null && row.expiry_date.getTime() <= Date.now(),
      permissions: serializePermissions(overrides),
    };
  }

  app.get(
    "/auth/api-keys",
    {
      preHandler: app.authenticate,
      schema: {
        tags: ["auth"],
        summary: "List the caller's API keys (no hashes — plaintext is never stored)",
        description:
          "Per-key permission rows are listed as 'permissions'; empty = the key inherits the user's roles). " +
          "expired=true means expiry_date has passed — the key authenticates to nothing until updated or revoked.",
        response: { 200: z.array(ApiKeyPublicSchema) },
        security: [{ bearerAuth: [] }, { apiKeyAuth: [] }],
      },
    },
    async (req) => {
      return withReadonly(async (client) => {
        const keys = await listApiKeys(client, req.user.id);
        const out: z.infer<typeof ApiKeyPublicSchema>[] = [];
        for (const k of keys) out.push(serializeApiKey(k, await getApiKeyPermissions(client, k.id)));
        return out;
      });
    },
  );

  app.post(
    "/auth/api-keys",
    {
      preHandler: app.authenticate,
      schema: {
        tags: ["auth"],
        summary: "Create an API key: { name?, permissions?, expiryDate? } — plaintext returned once",
        description:
          "Multiple keys per user   permissions omitted/empty = inherit the user's roles; given, they REPLACE " +
          "the set — every row is validated against the user's CURRENT rights and re-capped on every request, so a key " +
          "can never out-rank its owner. expiryDate must be in the future; null/omitted = never expires. " +
          "The plaintext is shown exactly once; only its sha-256 hash is stored.",
        body: CreateApiKeyBodySchema,
        response: { 201: z.object({ apiKey: z.string().describe("plaintext API key — shown exactly once"), key: ApiKeyPublicSchema }) },
        security: [{ bearerAuth: [] }, { apiKeyAuth: [] }],
      },
    },
    async (req, reply) => {
      const user = req.user;
      const overrides = await resolveOverrides(req.body.permissions ?? []);
      if (overrides.length > 0) {
        // write-time validation: overrides beyond the user's rights are rejected
        // (request-time capping stays as defense in depth — v2)
        const over = overReach(user.permissions, overrides);
        if (over.length > 0) {
          throw badRequest(
            `key permission exceeds your own rights: ${over.map((p) => `${p.role}${p.ksId ? ` on ks ${p.ksId}` : " (every ks)"}`).join(", ")}`,
          );
        }
      }
      const expiryDate = req.body.expiryDate ? new Date(req.body.expiryDate) : null;
      if (expiryDate !== null && expiryDate.getTime() <= Date.now()) {
        throw badRequest("expiryDate must be in the future — to kill a key now, revoke it instead");
      }
      const plaintext = generateApiKey();
      const created = await withTransaction((client) =>
        createApiKey(client, {
          userId: user.id,
          name: req.body.name,
          keyHash: apiKeyHash(plaintext),
          expiryDate,
          actorId: user.id,
          permissions: overrides,
        }),
      );
      return await reply.status(201).send({
        apiKey: plaintext,
        key: serializeApiKey(created, overrides),
      });
    },
  );

  app.post(
    "/auth/api-keys/:id/update",
    {
      preHandler: app.authenticate,
      schema: {
        tags: ["auth"],
        summary: "Update one of your keys: { name?, permissions?, expiryDate? }",
        description:
          "Renames and/or replaces the override set / expiry. permissions=[] clears the overrides (back to inherit); " +
          "expiryDate=null clears the expiry. Overrides are validated against your CURRENT rights). " +
          "Only your own keys are reachable — another user's id is 404.",
        params: z.object({ id: z.uuid() }),
        body: UpdateApiKeyBodySchema,
        response: { 200: ApiKeyPublicSchema },
        security: [{ bearerAuth: [] }, { apiKeyAuth: [] }],
      },
    },
    async (req) => {
      const user = req.user;
      const { id } = req.params;
      return withTransaction(async (client) => {
        const existing = await findApiKeyById(client, user.id, id);
        if (!existing) throw notFound("api key not found");
        if (req.body.permissions !== undefined) {
          const overrides = await resolveOverrides(req.body.permissions);
          if (overrides.length > 0) {
            const over = overReach(user.permissions, overrides);
            if (over.length > 0) {
              throw badRequest(
                `key permission exceeds your own rights: ${over.map((p) => `${p.role}${p.ksId ? ` on ks ${p.ksId}` : " (every ks)"}`).join(", ")}`,
              );
            }
          }
          await replaceApiKeyPermissions(client, id, overrides);
        }
        let updated: ApiKeyRow | null = existing;
        if (req.body.name !== undefined || req.body.expiryDate !== undefined) {
          const expiryDate =
            req.body.expiryDate === undefined ? undefined : req.body.expiryDate === null ? null : new Date(req.body.expiryDate);
          // a PAST expiryDate is legal here — force-expiring a live key is the
          // documented way to kill it without revoking (the create route
          // rejects past dates; update accepts them, test/auth.routes.test.ts)
          updated = await updateApiKey(client, user.id, id, { name: req.body.name, expiryDate }, user.id);
          if (!updated) throw notFound("api key not found");
        }
        return serializeApiKey(updated!, await getApiKeyPermissions(client, id));
      });
    },
  );

  app.post(
    "/auth/api-keys/:id/delete",
    {
      preHandler: app.authenticate,
      schema: {
        tags: ["auth"],
        summary: "Revoke one of your API keys (row deleted, overrides cascade)",
        description:
          "The key stops authenticating immediately (rows are re-read per request). Only your own keys are " +
          "reachable — another user's id is 404. Other keys of yours are unaffected.",
        params: z.object({ id: z.uuid() }),
        response: { 200: OkSchema },
        security: [{ bearerAuth: [] }, { apiKeyAuth: [] }],
      },
    },
    async (req) => {
      const ok = await withTransaction((client) => deleteApiKey(client, req.user.id, req.params.id));
      if (!ok) throw notFound("api key not found");
      return { status: "ok" as const };
    },
  );

  app.get("/auth/me",
    {
      preHandler: app.authenticate,
      schema: {
        tags: ["auth"],
        summary: "Current user + effective roles",
        response: { 200: MeResponseSchema },
        security: [{ bearerAuth: [] }, { apiKeyAuth: [] }],
      },
    },
    async (req) => {
      // Read-only lookups (user + permission rows + one ks-alias map), so a
      // plain pool statement set is enough — the pool session is read-only.
      const pool = getPool();
      const found = await findUserWithPermissionsById(pool, req.user.id);
      if (!found || !found.user.is_active) throw invalidCredentials();
      // v2 (per-key overrides): on an API-key request the effective set is
      // the key's (already capped by the owner's rights in the auth resolver),
      // so the caller sees the powers the PRESENTED CREDENTIAL carries; the
      // user object is always the owner's row.
      const permissions = req.user.authMethod === "api-key" ? req.user.permissions : found.permissions;
      const roles = [...new Set(permissions.map((p) => p.role))];
      const aliases = await ksAliasMap(
        pool,
        permissions.map((p) => p.ksId).filter((id): id is string => id !== null),
      );
      return {
        user: serializeUser(found.user),
        permissions: permissions.map((p) => ({
          role: p.role,
          ksId: p.ksId,
          ksAlias: p.ksId === null ? null : (aliases.get(p.ksId) ?? null),
        })),
        roles,
        isAdmin: roles.includes("Admin"),
      };
    },
  );
}

export default authRoutes;
