import type { Role, UserRow } from "../db.js";
import { ksTableName, permissionsTableName, usersTableName } from "../db.js";
import { config } from "../config.js";
import { uuidv7 } from "../util/uuid7.js";
import type { AuthPermission } from "./guard.js";

// User & permission queries (PLAN.md §5/§6/§7). Every function takes a client:
// POST routes call these inside withTransaction() (step-1 helper), GET routes
// inside withReadonly(), and the auth resolver passes the pool directly (its
// per-request lookups are single read-only statements). Callers own the
// transaction; nothing here commits.
//
// Audit columns (§5): created_by/updated_by carry the acting user's id on
// every write. Bootstrap exception, documented here: initSchema() seeds the
// 'admin' row with audit columns NULL — the row cannot reference itself
// before it exists. Every HTTP write sets them from req.user.id.

/** Minimal query surface shared by Pool and PoolClient (single statements). */
export interface Queryable {
  query(text: string, values?: readonly unknown[]): Promise<{ rows: Record<string, unknown>[]; rowCount: number | null }>;
}

export interface UserWithPermissions {
  user: UserRow;
  permissions: AuthPermission[];
}

const USER_COLS = `u.id, u.username, u.password_hash, u.full_name, u.is_active, u.api_key_hash,
  u.created_by, u.updated_by, u.created_at, u.updated_at`;

/** RETURNING cannot use table aliases — plain column names for INSERT/UPDATE. */
const USER_COLS_RET = `id, username, password_hash, full_name, is_active, api_key_hash,
  created_by, updated_by, created_at, updated_at`;

function tables(): { users: string; perms: string } {
  const prefix = config().tablePrefix;
  return { users: usersTableName(prefix), perms: permissionsTableName(prefix) };
}

/** One statement: user row LEFT JOIN permission rows (works with zero perms). */
const JOIN_SQL = (where: string): string => {
  const t = tables();
  return `SELECT ${USER_COLS}, p.role AS perm_role, p.ks_id AS perm_ks_id
   FROM ${t.users} u LEFT JOIN ${t.perms} p ON p.user_id = u.id
   WHERE ${where}`;
};

type RawUserRow = Record<string, unknown>;

function assemble(rows: RawUserRow[]): UserWithPermissions | null {
  const first = rows[0];
  if (!first) return null;
  const user: UserRow = {
    id: String(first.id),
    username: String(first.username),
    password_hash: first.password_hash === null ? null : String(first.password_hash),
    full_name: String(first.full_name ?? ""),
    is_active: first.is_active === true,
    api_key_hash: first.api_key_hash === null ? null : String(first.api_key_hash),
    created_by: first.created_by === null ? null : String(first.created_by),
    updated_by: first.updated_by === null ? null : String(first.updated_by),
    created_at: new Date(String(first.created_at)),
    updated_at: new Date(String(first.updated_at)),
  };
  const permissions = rows
    .filter((r) => r.perm_role !== null && r.perm_role !== undefined)
    .map((r) => ({ role: String(r.perm_role) as Role, ksId: r.perm_ks_id === null ? null : String(r.perm_ks_id) }));
  return { user, permissions };
}

export async function findUserWithPermissionsById(client: Queryable, id: string): Promise<UserWithPermissions | null> {
  const res = await client.query(JOIN_SQL("u.id = $1"), [id]);
  return assemble(res.rows);
}

export async function findUserWithPermissionsByUsername(
  client: Queryable,
  username: string,
): Promise<UserWithPermissions | null> {
  const res = await client.query(JOIN_SQL("u.username = $1"), [username]);
  return assemble(res.rows);
}

export async function findUserByApiKeyHash(client: Queryable, hash: string): Promise<UserWithPermissions | null> {
  const res = await client.query(JOIN_SQL("u.api_key_hash = $1"), [hash]);
  return assemble(res.rows);
}

/** All ACTIVE users — soft-deleted ones are hidden from listings (§7). */
export async function listActiveUsers(client: Queryable): Promise<UserRow[]> {
  const t = tables();
  const res = await client.query(
    `SELECT ${USER_COLS} FROM ${t.users} u WHERE u.is_active = true ORDER BY u.username`,
  );
  return res.rows.map((r) => assemble([r])!.user);
}

export async function createUser(
  client: Queryable,
  opts: { username: string; passwordHash: string; fullName: string; actorId: string },
): Promise<UserRow> {
  const t = tables();
  const res = await client.query(
    `INSERT INTO ${t.users} (id, username, password_hash, full_name, is_active, created_by, updated_by)
     VALUES ($1, $2, $3, $4, true, $5, $5)
     RETURNING ${USER_COLS_RET}`,
    [uuidv7(), opts.username, opts.passwordHash, opts.fullName, opts.actorId],
  );
  return assemble(res.rows)!.user;
}

export async function updateUserFullName(
  client: Queryable,
  id: string,
  fullName: string,
  actorId: string,
): Promise<UserRow | null> {
  const t = tables();
  const res = await client.query(
    `UPDATE ${t.users} SET full_name = $2, updated_by = $3, updated_at = now()
     WHERE id = $1 AND is_active = true
     RETURNING ${USER_COLS_RET}`,
    [id, fullName, actorId],
  );
  return assemble(res.rows)?.user ?? null;
}

export async function setUserPassword(
  client: Queryable,
  id: string,
  passwordHash: string,
  actorId: string,
): Promise<boolean> {
  const t = tables();
  const res = await client.query(
    `UPDATE ${t.users} SET password_hash = $2, updated_by = $3, updated_at = now()
     WHERE id = $1 AND is_active = true`,
    [id, passwordHash, actorId],
  );
  return (res.rowCount ?? 0) > 0;
}

/** Soft delete (§7): is_active=false — login refused, hidden from listings. */
export async function softDeleteUser(client: Queryable, id: string, actorId: string): Promise<boolean> {
  const t = tables();
  const res = await client.query(
    `UPDATE ${t.users} SET is_active = false, updated_by = $2, updated_at = now()
     WHERE id = $1 AND is_active = true`,
    [id, actorId],
  );
  return (res.rowCount ?? 0) > 0;
}

/** Generate-or-rotate (§6): overwriting the hash revokes the previous key. */
export async function setApiKeyHash(client: Queryable, id: string, hash: string, actorId: string): Promise<boolean> {
  const t = tables();
  const res = await client.query(
    `UPDATE ${t.users} SET api_key_hash = $2, updated_by = $3, updated_at = now()
     WHERE id = $1 AND is_active = true`,
    [id, hash, actorId],
  );
  return (res.rowCount ?? 0) > 0;
}

export async function getUserPermissions(client: Queryable, userId: string): Promise<AuthPermission[]> {
  const t = tables();
  const res = await client.query(
    `SELECT p.role, p.ks_id FROM ${t.perms} p WHERE p.user_id = $1 ORDER BY p.role, p.ks_id`,
    [userId],
  );
  return (res.rows as { role: string; ks_id: string | null }[]).map((r) => ({
    role: r.role as Role,
    ksId: r.ks_id,
  }));
}

/**
 * Replace the user's assignments (§7): DELETE all + INSERT the new list, in
 * the caller's transaction. Duplicate (role, ksId) pairs — including two
 * NULL-ksId rows for the same role, which Postgres UNIQUE would accept as
 * distinct — are rejected by the caller before the write (§5). An empty array
 * is allowed (revoke everything).
 */
export async function replaceUserPermissions(
  client: Queryable,
  userId: string,
  wanted: AuthPermission[],
): Promise<AuthPermission[]> {
  const t = tables();
  await client.query(`DELETE FROM ${t.perms} WHERE user_id = $1`, [userId]);
  for (const p of wanted) {
    await client.query(
      `INSERT INTO ${t.perms} (user_id, role, ks_id) VALUES ($1, $2, $3)`,
      [userId, p.role, p.ksId],
    );
  }
  return getUserPermissions(client, userId);
}

/** All assignments across users — active users only, joined for username. */
export interface AssignmentRow extends AuthPermission {
  userId: string;
  username: string;
}

export async function listAllPermissions(client: Queryable): Promise<AssignmentRow[]> {
  const t = tables();
  const res = await client.query(
    `SELECT p.user_id, u.username, p.role, p.ks_id
     FROM ${t.perms} p JOIN ${t.users} u ON u.id = p.user_id
     WHERE u.is_active = true
     ORDER BY u.username, p.role, p.ks_id`,
  );
  return (res.rows as { user_id: string; username: string; role: string; ks_id: string | null }[]).map((r) => ({
    userId: r.user_id,
    username: r.username,
    role: r.role as Role,
    ksId: r.ks_id,
  }));
}

/** ks ids from the input that do not exist — used to validate scoped rows. */
export async function findMissingKsIds(client: Queryable, ksIds: string[]): Promise<string[]> {
  if (ksIds.length === 0) return [];
  const res = await client.query(
    `SELECT id FROM ${ksTableName(config().tablePrefix)} WHERE id = ANY($1::uuid[])`,
    [ksIds],
  );
  const present = new Set(res.rows.map((r) => String(r.id)));
  return ksIds.filter((id) => !present.has(id));
}
