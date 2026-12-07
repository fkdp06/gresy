import { describe, it, expect } from "vitest";
import { capKeyPermissions } from "../src/auth/guard.js";
import type { Role } from "../src/db.js";

// capKeyPermissions is the pure per-key override capping (v2): a key
// row may never out-rank its owner, at the same scope or at a wider one.
// Roles: Admin > Editor > Reader.

const P = (role: Role, ksId: string | null) => ({ role, ksId });

describe("capKeyPermissions ( v2: per-key overrides, capped by the owner)", () => {
  it("a key row within the owner's rights passes through", () => {
    const owner = [P("Admin", null), P("Editor", "ks-1")];
    expect(capKeyPermissions(owner, [P("Editor", "ks-1")])).toEqual([P("Editor", "ks-1")]);
    expect(capKeyPermissions(owner, [P("Admin", null)])).toEqual([P("Admin", null)]);
  });

  it("a row ABOVE the owner's rights is dropped (never an escalation hole)", () => {
    const owner = [P("Editor", null)];
    expect(capKeyPermissions(owner, [P("Admin", null)])).toEqual([]);
    expect(capKeyPermissions(owner, [P("Admin", "ks-1")])).toEqual([]);
    // owner has ks-scoped Admin only -> global Admin row is dropped even
    // though the owner holds Admin on that ks (scope must not leak)
    const scopedOwner = [P("Admin", "ks-1")];
    expect(capKeyPermissions(scopedOwner, [P("Admin", null)])).toEqual([]);
  });

  it("a NULL-scoped row is capped at the owner's best GLOBAL role", () => {
    // owner: global Editor + ks-scoped Admin -> a global Admin key row
    // exceeds the global cap (Editor) and is dropped, not downgraded
    const owner = [P("Editor", null), P("Admin", "ks-1")];
    expect(capKeyPermissions(owner, [P("Admin", null)])).toEqual([]);
    // equal rank passes
    expect(capKeyPermissions(owner, [P("Editor", null)])).toEqual([P("Editor", null)]);
  });

  it("a ks-scoped row is capped at the owner's effective role for that ks", () => {
    // owner: global Admin (matches every ks) -> ks row Admin passes
    const owner = [P("Admin", null)];
    expect(capKeyPermissions(owner, [P("Admin", "ks-9")])).toEqual([P("Admin", "ks-9")]);
    // owner: ks-scoped Editor on ks-2 -> Admin row on ks-2 dropped
    expect(capKeyPermissions([P("Editor", "ks-2")], [P("Admin", "ks-2")])).toEqual([]);
    // NULL owner rows match every ks 
    expect(capKeyPermissions([P("Editor", null)], [P("Editor", "ks-3")])).toEqual([P("Editor", "ks-3")]);
  });

  it("rows for ks where the owner has NO access are dropped", () => {
    const owner = [P("Editor", "ks-1")];
    expect(capKeyPermissions(owner, [P("Editor", "ks-2")])).toEqual([]);
  });

  it("mixed sets are filtered row by row, order preserved", () => {
    // owner: global Admin (matches every ks) + Editor on ks-2 — Admin on
    // ks-2 passes (the global Admin row caps that ks at Admin); Reader passes
    // (rank ≤ Admin); a global Editor row is dropped (Admin required)
    const owner = [P("Admin", null), P("Editor", "ks-2")];
    const key = [P("Editor", null), P("Editor", "ks-2"), P("Admin", "ks-2"), P("Reader", null)];
    expect(capKeyPermissions(owner, key)).toEqual([P("Editor", null), P("Editor", "ks-2"), P("Admin", "ks-2"), P("Reader", null)]);
  });

  it("empty key overrides -> [] (callers then inherit the owner's rows)", () => {
    expect(capKeyPermissions([P("Admin", null)], [])).toEqual([]);
  });

  it("Author ranks between Editor and Reader", () => {
    // an Author owner can key an Author row (same rank) but never an Editor/Admin one
    expect(capKeyPermissions([P("Author", null)], [P("Author", "ks-1")])).toEqual([P("Author", "ks-1")]);
    expect(capKeyPermissions([P("Author", null)], [P("Editor", "ks-1")])).toEqual([]);
    // an Editor owner may key an Author row (lower rank)
    expect(capKeyPermissions([P("Editor", null)], [P("Author", "ks-1")])).toEqual([P("Author", "ks-1")]);
  });
});
