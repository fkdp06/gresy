import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import bcrypt from "bcrypt";
import type { UserRow } from "../db.js";
import { unauthorized } from "../util/errors.js";

// Credential primitives : bcrypt password hashing, one-API-key-per-
// user (sha-256 stored, plaintext shown once), the seeded-admin first-login
// rule, and a tiny in-memory login throttle. No network, no DB here.

export const BCRYPT_ROUNDS = 10;

/**
 * bcrypt operates on at most 72 bytes; bcrypt(6) silently ignores extra bytes.
 * Schemas cap password inputs at 72 chars and the min length is documented on
 * each zod schema .
 */
export const PASSWORD_MIN_LENGTH = 8;
export const PASSWORD_MAX_LENGTH = 72;

/** Login JWT lifetime (seconds) — sessions renew by re-login. */
export const JWT_TTL_SECONDS = 12 * 3600;

// Precomputed hash of a random secret: compared against when the username is
// unknown/inactive so every login path costs one bcrypt compare (constant-time
// behavior — attacker cannot time user enumeration).
const DUMMY_HASH = bcrypt.hashSync(randomBytes(24).toString("base64url"), BCRYPT_ROUNDS);

export function hashPassword(plain: string): Promise<string> {
  return bcrypt.hash(plain, BCRYPT_ROUNDS);
}

export function verifyPasswordHash(plain: string, hash: string): Promise<boolean> {
  return bcrypt.compare(plain, hash);
}

/** Constant-shape string equality (fixed 32-byte digests under the hood). */
export function timingSafeEquals(a: string, b: string): boolean {
  const da = createHash("sha256").update(a, "utf8").digest();
  const db = createHash("sha256").update(b, "utf8").digest();
  return timingSafeEqual(da, db);
}

// ---- API keys (: at most one per user, hash-only storage, shown once) ------

/** New API key plaintext: `gresy_<43 base64url chars>`. Never log it. */
export function generateApiKey(): string {
  return `gresy_${randomBytes(32).toString("base64url")}`;
}

/** What gets stored in {SCHEMA}.user_api_keys.key_hash — never the plaintext. */
export function apiKeyHash(plaintext: string): string {
  return createHash("sha256").update(plaintext, "utf8").digest("hex");
}

// ---- seeded-admin first-login rule --------------------------------------

/**
 * Login password of the seeded `admin` while its password_hash is still NULL —
 * hardcoded, not configurable (v2, : defaultAdminPassword dropped
 * from config). POST /v1/auth/change-password sets the hash and ends it.
 */
export const SEEDED_ADMIN_PASSWORD = "admin";

export interface LoginAttempt {
  row: (Pick<UserRow, "id" | "username" | "password_hash" | "is_active"> & { full_name: string }) | null;
  password: string;
}

export interface LoginOutcome {
  ok: boolean;
  /** true only on the seeded admin's first login (hash still NULL). */
  passwordChangeRequired: boolean;
}

/**
 * One bcrypt compare on every path (unknown/inactive users compare against a
 * dummy hash) so response timing does not reveal account existence.
 * The literal password `admin` authenticates ONLY the seeded 'admin' user
 * while its password_hash is still NULL; after POST /v1/auth/change-password
 * sets the hash, it stops working.
 */
export async function verifyLogin(attempt: LoginAttempt): Promise<LoginOutcome> {
  const { row, password } = attempt;
  const name = row?.username ?? "";
  if (!row || !row.is_active) {
    await bcrypt.compare(password, DUMMY_HASH);
    return { ok: false, passwordChangeRequired: false };
  }
  if (row.password_hash === null) {
    // Only the seeded admin ever carries a NULL hash (POST /v1/users always
    // sets one); refuse the default password for any other NULL-hash row.
    if (name === "admin" && timingSafeEquals(password, SEEDED_ADMIN_PASSWORD)) {
      return { ok: true, passwordChangeRequired: true };
    }
    await bcrypt.compare(password, DUMMY_HASH);
    return { ok: false, passwordChangeRequired: false };
  }
  return { ok: await bcrypt.compare(password, row.password_hash), passwordChangeRequired: false };
}

/** Uniform 401 for every login failure (no account-existence oracle). */
export function invalidCredentials(): HttpError401 {
  return unauthorized("invalid credentials");
}
type HttpError401 = ReturnType<typeof unauthorized>;

// ---- login throttle (: "rate-limit or constant-time compare" — both) --------

const WINDOW_MS = 60_000;
const MAX_FAILURES_PER_WINDOW = 10;

interface Bucket {
  failures: number;
  resetAt: number;
}
const buckets = new Map<string, Bucket>();

function sweep(now: number): void {
  if (buckets.size < 1024) return;
  for (const [key, b] of buckets) {
    if (b.resetAt <= now) buckets.delete(key);
  }
}

export function loginThrottleKey(ip: string, username: string): string {
  return `${ip}|${username.trim().toLowerCase()}`;
}

/** true when this (ip, username) must be refused right now (429). */
export function loginThrottled(key: string): boolean {
  const b = buckets.get(key);
  return b !== undefined && b.resetAt > Date.now() && b.failures >= MAX_FAILURES_PER_WINDOW;
}

export function recordLoginFailure(key: string): void {
  const now = Date.now();
  sweep(now);
  const b = buckets.get(key);
  if (b === undefined || b.resetAt <= now) {
    buckets.set(key, { failures: 1, resetAt: now + WINDOW_MS });
  } else {
    b.failures += 1;
  }
}

export function clearLoginFailures(key: string): void {
  buckets.delete(key);
}

/** Test hook — the limiter is process-global. */
export function resetLoginThrottle(): void {
  buckets.clear();
}
