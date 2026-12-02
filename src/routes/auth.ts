import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { config } from "../config.js";
import { getPool, withTransaction } from "../db.js";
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
import { tooManyRequests } from "../util/errors.js";
import { findUserWithPermissionsByUsername, findUserWithPermissionsById, setApiKeyHash, setUserPassword } from "../auth/store.js";
import { RoleSchema, serializeUser, serializePermissions, UserPublicSchema } from "../auth/serialize.js";

// Auth routes (PLAN.md §7 "Auth & users"): login (JWT + seeded-admin
// first-login hint), change-password (no current password, §6), api-key
// generate/rotate (plaintext returned once), me (current user + roles).
//
// Login performs zero writes, so it runs plain read-only statements (the pool
// session is read-only by default; a bug here cannot write — §5). The other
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
    .describe(`new password (${PASSWORD_MIN_LENGTH}-${PASSWORD_MAX_LENGTH} chars; no current password required — §6)`),
});

const ChangePasswordResponseSchema = z.object({ status: z.literal("ok") });

const ApiKeyResponseSchema = z.object({
  apiKey: z.string().describe("plaintext API key — shown exactly once, only its sha-256 hash is stored"),
});

const MeResponseSchema = z.object({
  user: UserPublicSchema,
  permissions: z.array(z.object({ role: RoleSchema, ksId: z.uuid().nullable() })),
  roles: z.array(RoleSchema),
  isAdmin: z.boolean(),
});

/** Typed as FastifyPluginAsyncZod so request body/params infer from the zod schemas (§7). */
const authRoutes: FastifyPluginAsyncZod = async (app) => {
  app.post(
    "/auth/login",
    {
      schema: {
        tags: ["auth"],
        summary: "Login with username + password -> bearer JWT",
        description:
          "Public. The seeded 'admin' user authenticates with the configured defaultAdminPassword only while its " +
          "password_hash is still NULL; that response carries passwordChangeRequired=true and stops working after " +
          "POST /v1/auth/change-password sets the hash.",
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
        defaultAdminPassword: config().defaultAdminPassword,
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
        security: [{ bearerAuth: [] }],
      },
    },
    async (req) => {
      const user = req.user;
      const hash = await hashPassword(req.body.newPassword);
      await withTransaction((client) => setUserPassword(client, user.id, hash, user.id));
      // The default admin password stops working from here on (§6).
      return { status: "ok" as const };
    },
  );

  app.post(
    "/auth/api-key",
    {
      preHandler: app.authenticate,
      schema: {
        tags: ["auth"],
        summary: "Generate or rotate the caller's API key (plaintext returned once)",
        description:
          "At most one key per user: generating a new one revokes the old. Only the sha-256 hash is stored. " +
          "Works on /mcp and, for users with REST roles, as a Bearer alternative to the JWT.",
        response: { 200: ApiKeyResponseSchema },
        security: [{ bearerAuth: [] }],
      },
    },
    async (req) => {
      const user = req.user;
      const plaintext = generateApiKey();
      await withTransaction((client) => setApiKeyHash(client, user.id, apiKeyHash(plaintext), user.id));
      return { apiKey: plaintext };
    },
  );

  app.get(
    "/auth/me",
    {
      preHandler: app.authenticate,
      schema: {
        tags: ["auth"],
        summary: "Current user + effective roles",
        response: { 200: MeResponseSchema },
        security: [{ bearerAuth: [] }],
      },
    },
    async (req) => {
      const found = await findUserWithPermissionsById(getPool(), req.user.id);
      if (!found || !found.user.is_active) throw invalidCredentials();
      const roles = [...new Set(found.permissions.map((p) => p.role))];
      return {
        user: serializeUser(found.user),
        permissions: serializePermissions(found.permissions),
        roles,
        isAdmin: roles.includes("Admin"),
      };
    },
  );
}

export default authRoutes;
