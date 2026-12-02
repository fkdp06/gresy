import { describe, it, expect, beforeEach } from "vitest";
import {
  apiKeyHash,
  clearLoginFailures,
  generateApiKey,
  hashPassword,
  loginThrottleKey,
  loginThrottled,
  PASSWORD_MAX_LENGTH,
  PASSWORD_MIN_LENGTH,
  recordLoginFailure,
  resetLoginThrottle,
  timingSafeEquals,
  verifyLogin,
  verifyPasswordHash,
  JWT_TTL_SECONDS,
} from "../src/auth/core.js";

// Pure credential tests (PLAN.md §6): bcrypt hashing, API-key shape + sha-256
// storage, the seeded-admin first-login rule (default password only while the
// hash is NULL) and the login throttle. No DB, no pg import.

describe("password hashing", () => {
  it("round-trips and never matches for the wrong password", async () => {
    const hash = await hashPassword("CorrectHorse9");
    expect(hash).toMatch(/^\$2[aby]\$/);
    expect(await verifyPasswordHash("CorrectHorse9", hash)).toBe(true);
    expect(await verifyPasswordHash("wrong", hash)).toBe(false);
  });

  it("documents the 8-72 char bounds (bcrypt consumes at most 72 bytes)", () => {
    expect(PASSWORD_MIN_LENGTH).toBe(8);
    expect(PASSWORD_MAX_LENGTH).toBe(72);
    expect(JWT_TTL_SECONDS).toBe(12 * 3600);
  });
});

describe("api keys", () => {
  it("generateApiKey returns a prefixed high-entropy string; hash is sha-256 hex", () => {
    const key = generateApiKey();
    expect(key).toMatch(/^gresy_[A-Za-z0-9_-]{43}$/);
    expect(apiKeyHash(key)).toMatch(/^[0-9a-f]{64}$/);
    expect(apiKeyHash(key)).toBe(apiKeyHash(key));
    expect(apiKeyHash(generateApiKey())).not.toBe(apiKeyHash(key));
  });
});

describe("seeded-admin first-login rule (§6)", () => {
  const row = (over: Partial<{ username: string; password_hash: string | null; is_active: boolean }> = {}) => ({
    id: "u-1",
    username: "admin",
    password_hash: null,
    is_active: true,
    full_name: "",
    ...over,
  });
  const DEFAULT = "Qwerty12345";

  it("admin with NULL hash: default password accepted + passwordChangeRequired", async () => {
    const r = await verifyLogin({ row: row(), password: DEFAULT, defaultAdminPassword: DEFAULT });
    expect(r).toEqual({ ok: true, passwordChangeRequired: true });
  });

  it("admin with NULL hash: wrong default password refused", async () => {
    const r = await verifyLogin({ row: row(), password: "nope", defaultAdminPassword: DEFAULT });
    expect(r.ok).toBe(false);
  });

  it("after change-password sets the hash, the default password stops working", async () => {
    const hash = await hashPassword("BrandNewPass1");
    const r = await verifyLogin({ row: row({ password_hash: hash }), password: DEFAULT, defaultAdminPassword: DEFAULT });
    expect(r.ok).toBe(false);
    const ok = await verifyLogin({ row: row({ password_hash: hash }), password: "BrandNewPass1", defaultAdminPassword: DEFAULT });
    expect(ok).toEqual({ ok: true, passwordChangeRequired: false });
  });

  it("any other NULL-hash user cannot use the default admin password", async () => {
    const r = await verifyLogin({
      row: row({ username: "ghost" }),
      password: DEFAULT,
      defaultAdminPassword: DEFAULT,
    });
    expect(r.ok).toBe(false);
  });

  it("inactive users are refused", async () => {
    const r = await verifyLogin({ row: row({ is_active: false }), password: DEFAULT, defaultAdminPassword: DEFAULT });
    expect(r.ok).toBe(false);
  });

  it("unknown users are refused (and the path still costs one bcrypt compare)", async () => {
    const r = await verifyLogin({ row: null, password: "whatever", defaultAdminPassword: DEFAULT });
    expect(r.ok).toBe(false);
  });
});

describe("timing-safe string equality", () => {
  it("matches equal strings only", () => {
    expect(timingSafeEquals("abc", "abc")).toBe(true);
    expect(timingSafeEquals("abc", "abd")).toBe(false);
    expect(timingSafeEquals("abc", "abcd")).toBe(false);
  });
});

describe("login throttle", () => {
  beforeEach(() => resetLoginThrottle());

  it("allows until 10 failures in the window, then throttles", () => {
    const key = loginThrottleKey("127.0.0.1", "throttle-test");
    for (let i = 0; i < 10; i++) {
      expect(loginThrottled(key)).toBe(false);
      recordLoginFailure(key);
    }
    expect(loginThrottled(key)).toBe(true);
    clearLoginFailures(key);
    expect(loginThrottled(key)).toBe(false);
  });

  it("keys are per ip+username", () => {
    const a = loginThrottleKey("10.0.0.1", "Alice");
    const b = loginThrottleKey("10.0.0.2", "Alice");
    recordLoginFailure(a);
    expect(loginThrottled(a)).toBe(false); // 1 < 10
    expect(loginThrottled(b)).toBe(false);
    expect(loginThrottleKey("10.0.0.1", "ALICE")).toBe(a); // case-insensitive
  });
});
