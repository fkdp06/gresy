import type { UserRow } from "../db.js";
import type { AuthPermission, Role } from "./guard.js";
import { z } from "zod";

// Shared zod schemas + row -> response mapping for user resources.
// Dates are ISO strings (mapped here, not left as Date objects, so the zod
// serializer validates them as strings). password_hash never leaves the store
// layer; API-key hashes stay in user_api_keys (store.ts, v2).

export const RoleSchema = z.enum(["Admin", "Editor", "Author", "Reader"]);

export const UserPublicSchema = z.object({
  id: z.string().uuid(),
  username: z.string(),
  fullName: z.string(),
  isActive: z.boolean(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export interface SerializedUser {
  id: string;
  username: string;
  fullName: string;
  isActive: boolean;
  createdAt: string;
  updatedAt: string;
}

export function serializeUser(row: UserRow): SerializedUser {
  return {
    id: row.id,
    username: row.username,
    fullName: row.full_name,
    isActive: row.is_active,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

export function serializePermissions(perms: readonly AuthPermission[]): { role: Role; ksId: string | null }[] {
  return perms.map((p) => ({ role: p.role, ksId: p.ksId }));
}
