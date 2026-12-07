import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { withReadonly, withTransaction } from "../db.js";
import {
  createUser,
  findMissingKsIds,
  findUserWithPermissionsById,
  listActiveUsers,
  listAllPermissions,
  replaceUserPermissions,
  setUserPassword,
  softDeleteUser,
  updateUserFullName,
  type AssignmentRow,
} from "../auth/store.js";
import { hashPassword, PASSWORD_MAX_LENGTH, PASSWORD_MIN_LENGTH } from "../auth/core.js";
import { RoleSchema, serializePermissions, serializeUser, UserPublicSchema } from "../auth/serialize.js";
import { requireCapability } from "../auth/guard.js";
import type { Role } from "../db.js";
import { badRequest, conflict, notFound } from "../util/errors.js";

// Users admin surface : every route here is
// Admin-only (the access matrix — `users.manage`). Soft-deleted users are hidden from
// every listing/lookup (404). All POSTs run inside withTransaction(); all
// GETs inside withReadonly (pool sessions are read-only by default — ).
//
// Admin-of-record guards (the /users admin UI, simple invariants):
//  - a caller never manages its own record through this surface
//    (update/password/delete/permissions on /users/:id with id = caller) — 400.
//    Self-service lives on /v1/auth/* (update, change-password, api keys);
//    it also keeps an admin from locking itself out or dropping its last
//    global Admin role mid-management.
//  - the Admin role is exactly one row, { Admin, ksId: null } (Admin is
//    global by definition) — any other set carrying Admin is a 400.

const UuidParams = z.object({ id: z.uuid() });

/** One assignment replacement as it is persisted (ksId omitted -> every ks). */
type WantedAssignment = { role: Role; ksId: string | null };

/**
 * The Admin invariant : Admin is always the single row `{ Admin, null }`.
 * Anything else — Admin scoped to one ks, Admin listed with other roles or ks —
 * would claim a global privilege it cannot express, so it is refused.
 */
function assertAdminAssignmentShape(wanted: readonly WantedAssignment[]): void {
  if (!wanted.some((p) => p.role === "Admin")) return;
  if (wanted.length === 1 && wanted[0]!.ksId === null) return;
  throw badRequest("the Admin role must be the single assignment { role: \"Admin\", ksId: null } — no other scope, no other roles alongside it");
}

const CreateUserBodySchema = z.object({
  username: z
    .string()
    .regex(/^[a-z0-9][a-z0-9_.-]{0,31}$/, "1-32 chars: lowercase letter/digit first, then lowercase letters, digits, '_', '.', '-'")
    .describe("login name (immutable after creation)"),
  password: z
    .string()
    .min(PASSWORD_MIN_LENGTH, `must be at least ${PASSWORD_MIN_LENGTH} characters`)
    .max(PASSWORD_MAX_LENGTH)
    .describe(`initial password (${PASSWORD_MIN_LENGTH}-${PASSWORD_MAX_LENGTH} chars, stored bcrypt-hashed)`),
  fullName: z.string().max(200).default("").describe("display name (editable by Admin later)"),
});

const UpdateUserBodySchema = z.object({
  fullName: z.string().max(200).describe("new display name — the ONLY editable user field"),
});

const SetPasswordBodySchema = z.object({
  newPassword: z
    .string()
    .min(PASSWORD_MIN_LENGTH, `must be at least ${PASSWORD_MIN_LENGTH} characters`)
    .max(PASSWORD_MAX_LENGTH)
    .describe(`new password for the target user (${PASSWORD_MIN_LENGTH}-${PASSWORD_MAX_LENGTH} chars)`),
});

const PermissionAssignmentSchema = z.object({
  role: RoleSchema,
  ksId: z.uuid().nullish().describe("null/omitted = every ks (including ks created later)"),
});

const PermissionsListSchema = z.array(z.object({ role: RoleSchema, ksId: z.uuid().nullable() }));
const AllPermissionsSchema = z.array(
  z.object({ userId: z.uuid(), username: z.string(), role: RoleSchema, ksId: z.uuid().nullable() }),
);

const OkSchema = z.object({ status: z.literal("ok") });

/** Typed as FastifyPluginAsyncZod so request body/params infer from the zod schemas . */
const usersRoutes: FastifyPluginAsyncZod = async (app) => {
  const admin = [app.authenticate, requireCapability("users.manage")] as const;

  /** Self-management is refused on every mutating /users/:id route (see header). */
  function refuseSelf(id: string, actorId: string): void {
    if (id === actorId) throw badRequest("you cannot manage your own user record here — use the profile page for your own account");
  }

  // ---- users ---------------------------------------------------------------

  app.get(
    "/users",
    {
      preHandler: [...admin],
      schema: {
        tags: ["users"],
        summary: "List users (admin) — soft-deleted users are hidden",
        response: { 200: z.array(UserPublicSchema) },
        security: [{ bearerAuth: [] }, { apiKeyAuth: [] }],
      },
    },
    async () => {
      const users = await withReadonly((client) => listActiveUsers(client));
      return users.map(serializeUser);
    },
  );

  app.get(
    "/users/:id",
    {
      preHandler: [...admin],
      schema: {
        tags: ["users"],
        summary: "One user (admin)",
        params: UuidParams,
        response: { 200: UserPublicSchema },
        security: [{ bearerAuth: [] }, { apiKeyAuth: [] }],
      },
    },
    async (req) => {
      const found = await withReadonly((client) => findUserWithPermissionsById(client, req.params.id));
      if (!found || !found.user.is_active) throw notFound("user not found");
      return serializeUser(found.user);
    },
  );

  app.post(
    "/users",
    {
      preHandler: [...admin],
      schema: {
        tags: ["users"],
        summary: "Create user: { username, password, fullName? } (admin)",
        description: "Username and role assignments are immutable-by-design: roles change only via the permissions endpoints, the username never changes .",
        body: CreateUserBodySchema,
        response: { 201: UserPublicSchema },
        security: [{ bearerAuth: [] }, { apiKeyAuth: [] }],
      },
    },
    async (req, reply) => {
      const actor = req.user.id;
      const body = req.body;
      const passwordHash = await hashPassword(body.password);
      try {
        const row = await withTransaction((client) =>
          createUser(client, { username: body.username, passwordHash, fullName: body.fullName, actorId: actor }),
        );
        return await reply.status(201).send(serializeUser(row));
      } catch (err) {
        if ((err as { code?: string } | null)?.code === "23505") throw conflict("username already exists");
        throw err;
      }
    },
  );

  app.post(
    "/users/:id/update",
    {
      preHandler: [...admin],
      schema: {
        tags: ["users"],
        summary: "Edit full name only (admin) — username/roles are never editable",
        params: UuidParams,
        body: UpdateUserBodySchema,
        response: { 200: UserPublicSchema },
        security: [{ bearerAuth: [] }, { apiKeyAuth: [] }],
      },
    },
    async (req) => {
      refuseSelf(req.params.id, req.user.id);
      const row = await withTransaction((client) =>
        updateUserFullName(client, req.params.id, req.body.fullName, req.user.id),
      );
      if (!row) throw notFound("user not found");
      return serializeUser(row);
    },
  );

  app.post(
    "/users/:id/password",
    {
      preHandler: [...admin],
      schema: {
        tags: ["users"],
        summary: "Admin sets any user's password (no current password required)",
        params: UuidParams,
        body: SetPasswordBodySchema,
        response: { 200: OkSchema },
        security: [{ bearerAuth: [] }, { apiKeyAuth: [] }],
      },
    },
    async (req) => {
      refuseSelf(req.params.id, req.user.id);
      const passwordHash = await hashPassword(req.body.newPassword);
      const ok = await withTransaction((client) =>
        setUserPassword(client, req.params.id, passwordHash, req.user.id),
      );
      if (!ok) throw notFound("user not found");
      return { status: "ok" as const };
    },
  );

  app.post(
    "/users/:id/delete",
    {
      preHandler: [...admin],
      schema: {
        tags: ["users"],
        summary: "Soft delete: is_active=false — login refused, hidden from listings",
        params: UuidParams,
        response: { 200: OkSchema },
        security: [{ bearerAuth: [] }, { apiKeyAuth: [] }],
      },
    },
    async (req) => {
      refuseSelf(req.params.id, req.user.id);
      const ok = await withTransaction((client) => softDeleteUser(client, req.params.id, req.user.id));
      if (!ok) throw notFound("user not found");
      return { status: "ok" as const };
    },
  );

  // ---- permissions ----------------------------------------------------------

  app.get(
    "/users/:id/permissions",
    {
      preHandler: [...admin],
      schema: {
        tags: ["permissions"],
        summary: "List a user's role assignments (admin)",
        params: UuidParams,
        response: { 200: PermissionsListSchema },
        security: [{ bearerAuth: [] }, { apiKeyAuth: [] }],
      },
    },
    async (req) => {
      return withReadonly(async (client) => {
        const found = await findUserWithPermissionsById(client, req.params.id);
        if (!found || !found.user.is_active) throw notFound("user not found");
        return serializePermissions(found.permissions);
      });
    },
  );

  app.post(
    "/users/:id/permissions",
    {
      preHandler: [...admin],
      schema: {
        tags: ["permissions"],
        summary: "Replace the user's assignments with an array of { role, ksId?|null } (admin)",
        description:
          "Replaces the whole assignment set (empty array = revoke everything). ksId null/omitted means 'every ks'. " +
          "Duplicate (role, ksId) pairs are rejected — Postgres UNIQUE treats NULL ks_id rows as distinct, so " +
          "uniqueness for NULL-scoped rows is enforced here in code . ksId must reference an existing ks. " +
          "The Admin role must be the single row { role: 'Admin', ksId: null } when present. " +
          "A caller can never replace its own assignments (400).",
        params: UuidParams,
        body: z.array(PermissionAssignmentSchema),
        response: { 200: PermissionsListSchema },
        security: [{ bearerAuth: [] }, { apiKeyAuth: [] }],
      },
    },
    async (req) => {
      refuseSelf(req.params.id, req.user.id);
      const wanted: WantedAssignment[] = req.body.map((p) => ({ role: p.role, ksId: p.ksId ?? null }));

      // uniqueness in code for NULL ks_id rows 
      const seen = new Set<string>();
      for (const p of wanted) {
        const key = `${p.role}|${p.ksId ?? ""}`;
        if (seen.has(key)) throw badRequest(`duplicate assignment: role ${p.role}${p.ksId ? ` on ks ${p.ksId}` : " (every ks)"}`);
        seen.add(key);
      }
      assertAdminAssignmentShape(wanted);
      // every concrete ksId must exist
      const missing = await withReadonly((client) => findMissingKsIds(client, wanted.filter((p) => p.ksId !== null).map((p) => p.ksId as string)));
      if (missing.length > 0) throw badRequest(`unknown ksId: ${missing.join(", ")}`);

      const replaced = await withTransaction(async (client) => {
        const found = await findUserWithPermissionsById(client, req.params.id);
        if (!found || !found.user.is_active) throw notFound("user not found");
        return replaceUserPermissions(client, req.params.id, wanted);
      });
      return serializePermissions(replaced);
    },
  );

  app.get(
    "/permissions",
    {
      preHandler: [...admin],
      schema: {
        tags: ["permissions"],
        summary: "List all assignments across users (admin, active users only)",
        response: { 200: AllPermissionsSchema },
        security: [{ bearerAuth: [] }, { apiKeyAuth: [] }],
      },
    },
    async (): Promise<AssignmentRow[]> => {
      const rows = await withReadonly((client) => listAllPermissions(client));
      return rows;
    },
  );
}

export default usersRoutes;
