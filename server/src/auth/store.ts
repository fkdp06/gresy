import type { ApiKeyRow, Role, UserRow } from "../db.js";
import { apiKeyPermissionsTable, apiKeysTable, ksTable, permissionsTable, usersTable } from "../db.js";
import { uuidv7 } from "../util/uuid7.js";
import type { AuthPermission } from "./guard.js";

// User & permission queries: Every function takes a client:
// POST routes call these inside withTransaction() (step-1 helper), GET routes
// inside withReadonly(), and the auth resolver passes the pool directly (its
// per-request lookups are single read-only statements). Callers own the
// transaction; nothing here commits.
//
// Audit columns : created_by/updated_by carry the acting user's id on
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

const USER_COLS = `u.id, u.username, u.password_hash, u.full_name, u.is_active,
  u.created_by, u.updated_by, u.created_at, u.updated_at`;

/** RETURNING cannot use table aliases — plain column names for INSERT/UPDATE. */
const USER_COLS_RET = `id, username, password_hash, full_name, is_active,
  created_by, updated_by, created_at, updated_at`;

function tables(): { users: string; perms: string } {
  return { users: usersTable(), perms: permissionsTable() };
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
    created_by: first.created_by === null ? null : String(first.created_by),
    updated_by: first.updated_by === null ? null : String(first.updated_by),
    created_at: first.created_at instanceof Date ? first.created_at : new Date(String(first.created_at)),
    updated_at: first.updated_at instanceof Date ? first.updated_at : new Date(String(first.updated_at)),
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
/** All ACTIVE users — soft-deleted ones are hidden from listings . */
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

/** Soft delete : is_active=false — login refused, hidden from listings. */
export async function softDeleteUser(client: Queryable, id: string, actorId: string): Promise<boolean> {
  const t = tables();
  const res = await client.query(
    `UPDATE ${t.users} SET is_active = false, updated_by = $2, updated_at = now()
     WHERE id = $1 AND is_active = true`,
    [id, actorId],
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
 * Replace the user's assignments : DELETE all + INSERT the new list, in
 * the caller's transaction. Duplicate (role, ksId) pairs — including two
 * NULL-ksId rows for the same role, which Postgres UNIQUE would accept as
 * distinct — are rejected by the caller before the write . An empty array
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

/**
 * ks id -> alias for the given ids (one query; unknown/deleted ids are simply
 * absent). GET /v1/auth/me uses it so permission rows can carry a readable
 * `ksAlias` next to the raw `ksId` — claim rows reference ks the caller may not
 * be allowed to list ($6 matrix), so the alias is resolved server-side.
 */
export async function ksAliasMap(client: Queryable, ksIds: readonly string[]): Promise<Map<string, string>> {
  const unique = [...new Set(ksIds)];
  if (unique.length === 0) return new Map();
  const res = await client.query(`SELECT id, alias FROM ${ksTable()} WHERE id = ANY($1::uuid[])`, [unique]);
  return new Map((res.rows as { id: string; alias: string }[]).map((r) => [String(r.id), String(r.alias)]));
}

/** ks ids from the input that do not exist — used to validate scoped rows. */
export async function findMissingKsIds(client: Queryable, ksIds: string[]): Promise<string[]> {
  if (ksIds.length === 0) return [];
  const res = await client.query(
    `SELECT id FROM ${ksTable()} WHERE id = ANY($1::uuid[])`,
    [ksIds],
  );
  const present = new Set(res.rows.map((r) => String(r.id)));
  return ksIds.filter((id) => !present.has(id));
}

// ---- user API keys (v2 "Multiple API keys + permissions") ---------------
//
// One row per key in {SCHEMA}.user_api_keys; per-key override rows live in
// {SCHEMA}.user_api_key_permissions (same shape as user_permissions, keyed by
// key_id). Revoke = DELETE the key row (overrides cascade). Every function
// takes a client: POST routes call these inside withTransaction(), GET routes
// inside withReadonly(), and the auth resolver passes the pool directly.

const KEY_COLS = `k.id, k.user_id, k.name, k.key_hash, k.expiry_date, k.last_used_at,
  k.created_by, k.updated_by, k.created_at, k.updated_at`;

/** RETURNING cannot use table aliases — plain column names for INSERT/UPDATE. */
const KEY_COLS_RET = `id, user_id, name, key_hash, expiry_date, last_used_at,
  created_by, updated_by, created_at, updated_at`;

function apiKeyTables(): { keys: string; keyPerms: string } {
  return { keys: apiKeysTable(), keyPerms: apiKeyPermissionsTable() };
}

function assembleApiKey(r: Record<string, unknown>): ApiKeyRow {
  return {
    id: String(r.id),
    user_id: String(r.user_id),
    name: String(r.name ?? ""),
    key_hash: String(r.key_hash),
    // pg's parser already returns Date objects with ms precision — the
    // String() round-trip re-parses JS's default toString() which drops ms.
    expiry_date: r.expiry_date === null || r.expiry_date === undefined ? null : r.expiry_date instanceof Date ? r.expiry_date : new Date(String(r.expiry_date)),
    last_used_at: r.last_used_at === null || r.last_used_at === undefined ? null : r.last_used_at instanceof Date ? r.last_used_at : new Date(String(r.last_used_at)),
    created_by: r.created_by === null || r.created_by === undefined ? null : String(r.created_by),
    updated_by: r.updated_by === null || r.updated_by === undefined ? null : String(r.updated_by),
    created_at: r.created_at instanceof Date ? r.created_at : new Date(String(r.created_at)),
    updated_at: r.updated_at instanceof Date ? r.updated_at : new Date(String(r.updated_at)),
  };
}

/** All keys of one user, newest first (listing + ownership checks). */
export async function listApiKeys(client: Queryable, userId: string): Promise<ApiKeyRow[]> {
  const t = apiKeyTables();
  const res = await client.query(
    `SELECT ${KEY_COLS} FROM ${t.keys} k WHERE k.user_id = $1 ORDER BY k.created_at DESC, k.id`,
    [userId],
  );
  return res.rows.map(assembleApiKey);
}

/** One key row by id — withOwnership scopes every lookup to the caller. */
export async function findApiKeyById(client: Queryable, userId: string, keyId: string): Promise<ApiKeyRow | null> {
  const t = apiKeyTables();
  const res = await client.query(
    `SELECT ${KEY_COLS} FROM ${t.keys} k WHERE k.id = $1 AND k.user_id = $2`,
    [keyId, userId],
  );
  return res.rows[0] ? assembleApiKey(res.rows[0]) : null;
}

/** Override rows of one key (empty = the key inherits the user's roles). */
export async function getApiKeyPermissions(client: Queryable, keyId: string): Promise<AuthPermission[]> {
  const t = apiKeyTables();
  const res = await client.query(
    `SELECT kp.role, kp.ks_id FROM ${t.keyPerms} kp WHERE kp.key_id = $1 ORDER BY kp.role, kp.ks_id`,
    [keyId],
  );
  return (res.rows as { role: string; ks_id: string | null }[]).map((r) => ({
    role: r.role as Role,
    ksId: r.ks_id,
  }));
}

/** All keys + their owner + the owner's permission rows, in one join. */
export interface ApiKeyAuthRow {
  key: ApiKeyRow;
  user: UserRow;
  userPermissions: AuthPermission[];
  keyPermissions: AuthPermission[];
}

/**
 * Auth resolver lookup (called on every API-key request, pool client): the key
 * row, its owner (joined; is_active checked here), the owner's permission
 * rows and the key's override rows — one statement, LEFT JOINs so a key with
 * zero override rows still resolves. Owner/columns pattern as JOIN_SQL above.
 */
const KEY_AUTH_SQL = `
  SELECT ${KEY_COLS}, u.id AS u_id, u.username AS u_username, u.password_hash AS u_password_hash,
         u.full_name AS u_full_name, u.is_active AS u_is_active,
         u.created_by AS u_created_by, u.updated_by AS u_updated_by,
         u.created_at AS u_created_at, u.updated_at AS u_updated_at,
         up.role AS up_role, up.ks_id AS up_ks_id,
         kp.role AS kp_role, kp.ks_id AS kp_ks_id
  FROM {KEYS} k
  JOIN {USERS} u ON u.id = k.user_id AND u.is_active = true
  LEFT JOIN {USER_PERMS} up ON up.user_id = u.id
  LEFT JOIN {KEY_PERMS} kp ON kp.key_id = k.id
  WHERE k.key_hash = $1`;

export async function findApiKeyByKeyHash(client: Queryable, hash: string): Promise<ApiKeyAuthRow | null> {
  const t = apiKeyTables();
  const sql = KEY_AUTH_SQL.replace("{KEYS}", t.keys).replace("{USERS}", usersTable()).replace("{USER_PERMS}", permissionsTable()).replace("{KEY_PERMS}", t.keyPerms);
  const res = await client.query(sql, [hash]);
  if (res.rows.length === 0) return null;
  const first = res.rows[0]!;
  const key = assembleApiKey(first);
  const user: UserRow = {
    id: String(first.u_id),
    username: String(first.u_username),
    password_hash: first.u_password_hash === null ? null : String(first.u_password_hash),
    full_name: String(first.u_full_name ?? ""),
    is_active: first.u_is_active === true,
    created_by: first.u_created_by === null ? null : String(first.u_created_by),
    updated_by: first.u_updated_by === null ? null : String(first.u_updated_by),
    created_at: first.u_created_at instanceof Date ? first.u_created_at : new Date(String(first.u_created_at)),
    updated_at: first.u_updated_at instanceof Date ? first.u_updated_at : new Date(String(first.u_updated_at)),
  };
  const userPermissions: AuthPermission[] = [];
  const keyPermissions: AuthPermission[] = [];
  for (const r of res.rows) {
    if (r.up_role !== null && r.up_role !== undefined) {
      userPermissions.push({ role: r.up_role as Role, ksId: r.up_ks_id === null ? null : String(r.up_ks_id) });
    }
    if (r.kp_role !== null && r.kp_role !== undefined) {
      keyPermissions.push({ role: r.kp_role as Role, ksId: r.kp_ks_id === null ? null : String(r.kp_ks_id) });
    }
  }
  return { key, user, userPermissions, keyPermissions };
}

/**
 * Create a key: insert the row, then the override rows, in the caller's
 * transaction. Duplicates are rejected by the caller . Returns
 * the row with its fresh UUIDv7 id.
 */
export async function createApiKey(
  client: Queryable,
  opts: { userId: string; name: string; keyHash: string; expiryDate: Date | null; actorId: string; permissions: AuthPermission[] },
): Promise<ApiKeyRow> {
  const t = apiKeyTables();
  const res = await client.query(
    `INSERT INTO ${t.keys} (id, user_id, name, key_hash, expiry_date, created_by, updated_by)
     VALUES ($1, $2, $3, $4, $5, $6, $6)
     RETURNING ${KEY_COLS_RET}`,
    [uuidv7(), opts.userId, opts.name, opts.keyHash, opts.expiryDate, opts.actorId],
  );
  const row = assembleApiKey(res.rows[0]!);
  await replaceApiKeyPermissions(client, row.id, opts.permissions);
  return row;
}

/**
 * Replace a key's override rows (create/update path, caller's transaction):
 * DELETE all + INSERT the new list — empty array clears the overrides, which
 * puts the key back on inherit. Same NULL-ksId duplicate rule as the user
 * assignment replace : enforced in code by the caller.
 */
export async function replaceApiKeyPermissions(client: Queryable, keyId: string, wanted: AuthPermission[]): Promise<AuthPermission[]> {
  const t = apiKeyTables();
  await client.query(`DELETE FROM ${t.keyPerms} WHERE key_id = $1`, [keyId]);
  for (const p of wanted) {
    await client.query(
      `INSERT INTO ${t.keyPerms} (key_id, role, ks_id) VALUES ($1, $2, $3)`,
      [keyId, p.role, p.ksId],
    );
  }
  return getApiKeyPermissions(client, keyId);
}

/** Update name / expiry (.../update): only the fields the caller passed. */
export async function updateApiKey(
  client: Queryable,
  userId: string,
  keyId: string,
  patch: { name?: string; expiryDate?: Date | null },
  actorId: string,
): Promise<ApiKeyRow | null> {
  const t = apiKeyTables();
  const vals: unknown[] = [actorId];
  const sets: string[] = ["updated_by = $1", "updated_at = now()"];
  if (patch.name !== undefined) {
    vals.push(patch.name);
    sets.push(`name = $${vals.length}`);
  }
  if (patch.expiryDate !== undefined) {
    vals.push(patch.expiryDate);
    sets.push(`expiry_date = $${vals.length}`);
  }
  vals.push(keyId, userId);
  const res = await client.query(
    `UPDATE ${t.keys} SET ${sets.join(", ")}
     WHERE id = $${vals.length - 1} AND user_id = $${vals.length}
     RETURNING ${KEY_COLS_RET}`,
    vals,
  );
  return res.rows[0] ? assembleApiKey(res.rows[0]) : null;
}

/**
 * Throttled last-used touch : fire-and-forget from the auth resolver —
 * never awaited on the request path, failures only logged. Resolves the key's
 * owner from the hash so the audit columns stay correct.
 */
export async function touchApiKeyLastUsed(client: Queryable, hash: string): Promise<void> {
  const t = apiKeyTables();
  const res = await client.query(
    `UPDATE ${t.keys} k SET last_used_at = now(), updated_at = now(), updated_by = (SELECT user_id FROM ${t.keys} WHERE key_hash = $1)
     WHERE k.key_hash = $1`,
    [hash],
  );
  if ((res.rowCount ?? 0) === 0) {
    // key deleted between auth and touch — nothing to do
  }
}

/** Revoke = DELETE the row (override rows cascade; other keys unaffected). */
export async function deleteApiKey(client: Queryable, userId: string, keyId: string): Promise<boolean> {
  const t = apiKeyTables();
  const res = await client.query(
    `DELETE FROM ${t.keys} WHERE id = $1 AND user_id = $2`,
    [keyId, userId],
  );
  return (res.rowCount ?? 0) > 0;
}
