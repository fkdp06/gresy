import { describe, it, expect } from "vitest";
import {
  ACCESS_MATRIX,
  CAPABILITIES,
  highestRole,
  isAuthorOnly,
  makeAuthUser,
  ROLE_RANK,
  type AuthPermission,
} from "../src/auth/guard.js";
import type { Role } from "../src/db.js"; // type-only: keeps this file pg-free
import { forbidden, HttpError, unauthorized } from "../src/util/errors.js";

// Pure RBAC guard tests : the access matrix encoding, effective
// per-ks role resolution (highest matching row, Admin overrides everything,
// NULL-scoped rows match every ks) and the global-capability check. No DB.

function userWith(perms: AuthPermission[] | { role: Role; ksId: string | null }[]) {
  return makeAuthUser(
    { id: "u-1", username: "u", full_name: "U" },
    perms.map((p) => ({ role: p.role, ksId: p.ksId })),
    "jwt",
  );
}

describe(" access matrix encoding", () => {
  it("covers every capability and matches ", () => {
    for (const cap of CAPABILITIES) {
      expect(ACCESS_MATRIX[cap].length).toBeGreaterThan(0);
      // roles listed must be valid
      for (const r of ACCESS_MATRIX[cap]) expect(ROLE_RANK[r]).toBeGreaterThan(0);
    }
    expect(ACCESS_MATRIX["ks.create"]).toEqual(["Admin"]);
    expect(ACCESS_MATRIX["ks.delete"]).toEqual(["Admin"]);
    expect(ACCESS_MATRIX["ks.rename"]).toEqual(["Admin"]);
    expect(ACCESS_MATRIX["ks.update"]).toEqual(["Admin", "Editor"]);
    expect(ACCESS_MATRIX["ks.feed"]).toEqual(["Admin", "Editor", "Author"]);
    expect(ACCESS_MATRIX["ks.prune"]).toEqual(["Admin", "Editor", "Author"]);
    expect(ACCESS_MATRIX["ks.read"]).toEqual(["Admin", "Editor", "Author"]);
    expect(ACCESS_MATRIX["users.manage"]).toEqual(["Admin"]);
    expect(ACCESS_MATRIX["system.init"]).toEqual(["Admin"]);
    expect(ACCESS_MATRIX["system.check"]).toEqual(["Admin", "Editor"]);
    expect(ACCESS_MATRIX["mcp"]).toEqual(["Admin", "Editor", "Author", "Reader"]);
  });

  it("role ranks order Admin > Editor > Author > Reader", () => {
    expect(ROLE_RANK.Admin).toBeGreaterThan(ROLE_RANK.Editor);
    expect(ROLE_RANK.Editor).toBeGreaterThan(ROLE_RANK.Author);
    expect(ROLE_RANK.Author).toBeGreaterThan(ROLE_RANK.Reader);
    expect(highestRole(["Reader", "Editor"])).toBe("Editor");
    expect(highestRole(["Author", "Reader"])).toBe("Author");
    expect(highestRole([])).toBeNull();
  });

  it("Author: full read + feed/prune, never ks management; ownership gate is Author-only", () => {
    const u = userWith([{ role: "Author", ksId: null }]);
    expect(u.effectiveRoleForKs("ks-a")).toBe("Author");
    expect(ACCESS_MATRIX["ks.read"]).toContain(u.effectiveRoleForKs("ks-a")!);
    expect(ACCESS_MATRIX["ks.feed"]).toContain(u.effectiveRoleForKs("ks-a")!);
    expect(ACCESS_MATRIX["ks.update"]).not.toContain("Author");
    expect(ACCESS_MATRIX["ks.rename"]).not.toContain("Author");
    expect(isAuthorOnly("Author")).toBe(true);
    expect(isAuthorOnly("Editor")).toBe(false);
    expect(isAuthorOnly("Admin")).toBe(false);
    expect(isAuthorOnly("Reader")).toBe(false);
    expect(isAuthorOnly(null)).toBe(false);
  });
});

describe("effectiveRoleForKs (: highest privilege among matching rows, Admin overrides)", () => {
  it("NULL-scoped rows match every ks", () => {
    const u = userWith([{ role: "Editor", ksId: null }]);
    expect(u.effectiveRoleForKs("ks-a")).toBe("Editor");
    expect(u.effectiveRoleForKs("ks-b")).toBe("Editor");
    expect(u.effectiveRoleForKs(null)).toBe("Editor");
  });

  it("concrete ks rows match only that ks", () => {
    const u = userWith([
      { role: "Admin", ksId: "ks-1" },
      { role: "Editor", ksId: "ks-2" },
    ]);
    expect(u.effectiveRoleForKs("ks-1")).toBe("Admin");
    expect(u.effectiveRoleForKs("ks-2")).toBe("Editor");
    expect(u.effectiveRoleForKs("ks-3")).toBeNull();
    expect(u.effectiveRoleForKs(null)).toBeNull(); // no global row
  });

  it("highest privilege wins when several rows match one ks", () => {
    const u = userWith([
      { role: "Reader", ksId: null },
      { role: "Editor", ksId: "ks-1" },
      { role: "Reader", ksId: "ks-1" },
    ]);
    expect(u.effectiveRoleForKs("ks-1")).toBe("Editor");
  });

  it("Admin overrides everything (global and per-ks rows)", () => {
    const global = userWith([{ role: "Admin", ksId: null }]);
    expect(global.isAdmin).toBe(true);
    expect(global.effectiveRoleForKs("anything")).toBe("Admin");

    const scoped = userWith([
      { role: "Admin", ksId: "ks-1" },
      { role: "Reader", ksId: "ks-1" },
      { role: "Editor", ksId: null },
    ]);
    expect(scoped.isAdmin).toBe(true);
    expect(scoped.effectiveRoleForKs("ks-1")).toBe("Admin");
    expect(scoped.effectiveRoleForKs("ks-2")).toBe("Editor"); // global row
  });
});

describe("hasAnyGlobalRole (global capabilities need a NULL-scoped row)", () => {
  it("ks-scoped rows never satisfy global capabilities", () => {
    const u = userWith([{ role: "Admin", ksId: "ks-1" }]);
    expect(u.isAdmin).toBe(true); // Admin of that ks
    expect(u.hasAnyGlobalRole(["Admin"])).toBe(false); // but not user management
    expect(u.hasAnyGlobalRole(["Editor", "Reader"])).toBe(false);
  });

  it("NULL-scoped rows satisfy global capabilities", () => {
    const u = userWith([{ role: "Editor", ksId: null }]);
    expect(u.hasAnyGlobalRole(["Admin", "Editor"])).toBe(true);
    expect(u.hasAnyGlobalRole(["Admin"])).toBe(false);
  });
});

describe("guard error shape", () => {
  it("401/403 carry statusCode for the app error handler", () => {
    expect(unauthorized().statusCode).toBe(401);
    expect(forbidden().statusCode).toBe(403);
    expect(new HttpError(404, "x").statusCode).toBe(404);
  });
});
