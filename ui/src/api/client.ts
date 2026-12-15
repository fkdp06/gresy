// Typed REST client for the gresy API (same-origin /v1 — the Vite dev server
// proxies it to the gresy instance, in production the server serves the SPA
// from the same origin). No axios: a thin fetch wrapper is all the SPA needs.
//
// Error normalization: the API answers failures with
// { error, statusCode, requestId } (src/util/errors.ts) — surfaces here as
// ApiError carrying the HTTP status + the server's message. A network-level
// failure (server down, dev proxy dead) becomes ApiError with status 0 and a
// fixed message so callers can toast it like any other failure.

export class ApiError extends Error {
  /** HTTP status; 0 = the request never got a response (network failure). */
  readonly status: number;
  /** The server's requestId, when the failure produced a response body. */
  readonly requestId: string | null;

  constructor(status: number, message: string, requestId: string | null = null) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.requestId = requestId;
  }
}

/** Shape of { error, statusCode, requestId } error bodies (the README REST section). */
interface ErrorBody {
  error?: unknown;
  requestId?: unknown;
}

function messageFromBody(body: unknown, fallback: string): { message: string; requestId: string | null } {
  if (body !== null && typeof body === "object") {
    const b = body as ErrorBody;
    const message = typeof b.error === "string" && b.error.length > 0 ? b.error : fallback;
    const requestId = typeof b.requestId === "string" ? b.requestId : null;
    return { message, requestId };
  }
  return { message: fallback, requestId: null };
}

/** One JSON request; throws ApiError on any non-2xx or network failure. */
async function request<T>(path: string, init: { method: "GET" | "POST"; body?: unknown; token?: string }): Promise<T> {
  const headers: Record<string, string> = {};
  if (init.body !== undefined) headers["content-type"] = "application/json";
  if (init.token) headers["authorization"] = `Bearer ${init.token}`;

  let res: Response;
  try {
    res = await fetch(`/v1${path}`, {
      method: init.method,
      headers,
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
    });
  } catch {
    throw new ApiError(0, "Cannot reach the server");
  }

  let parsed: unknown = null;
  try {
    parsed = await res.json();
  } catch {
    // empty/HTML body — fall through with parsed = null
  }

  if (!res.ok) {
    const { message, requestId } = messageFromBody(parsed, `Request failed (${res.status})`);
    throw new ApiError(res.status, message, requestId);
  }
  return parsed as T;
}

// ---- response shapes (mirror the server's zod schemas, src/routes/auth.ts) --

export interface AuthUser {
  id: string;
  username: string;
  fullName: string;
  isActive: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface LoginResponse {
  token: string;
  tokenType: "Bearer";
  expiresIn: number;
  user: AuthUser;
  /** Present only on the seeded admin's first login (password_hash still NULL). */
  passwordChangeRequired?: boolean;
}

export interface MePermission {
  role: string;
  /** null = every ks (including ks created later). */
  ksId: string | null;
  /** Alias of the scoped ks, resolved server-side; null on a global row. */
  ksAlias: string | null;
}

export interface MeResponse {
  user: AuthUser;
  permissions: MePermission[];
  roles: string[];
  isAdmin: boolean;
}

// ---- endpoints ---------------------------------------------------------------

export function apiLogin(username: string, password: string): Promise<LoginResponse> {
  return request<LoginResponse>("/auth/login", { method: "POST", body: { username, password } });
}

export function apiMe(token: string): Promise<MeResponse> {
  return request<MeResponse>("/auth/me", { method: "GET", token });
}

/** Set own password (POST /v1/auth/change-password, no current password required). */
export function apiChangePassword(token: string, newPassword: string): Promise<{ status: "ok" }> {
  return request<{ status: "ok" }>("/auth/change-password", { method: "POST", body: { newPassword }, token });
}

// ---- profile page: API keys (self-service, v2 ) ----------------------------

/** One permission override row of an API key (server: ApiKeyPermissionSchema). */
export interface ApiKeyPermission {
  role: string;
  /** null = every ks (server-capped by the owner's current rights). */
  ksId: string | null;
}

/** One GET /v1/auth/api-keys row (server: ApiKeyPublicSchema) — never a hash. */
export interface ApiKeyPublic {
  id: string;
  name: string;
  createdAt: string;
  updatedAt: string;
  lastUsedAt: string | null;
  expiryDate: string | null;
  /** expiry_date in the past — the key authenticates to nothing. */
  expired: boolean;
  /** Override rows — empty = the key inherits the user's roles. */
  permissions: ApiKeyPermission[];
}

/** List the caller's API keys (GET /v1/auth/api-keys). */
export function apiListApiKeys(token: string): Promise<ApiKeyPublic[]> {
  return request<ApiKeyPublic[]>("/auth/api-keys", { method: "GET", token });
}

/**
 * Create an API key (POST /v1/auth/api-keys). The plaintext is returned exactly
 * once — it is never stored client-side. Permissions omitted/empty = the key
 * inherits the user's roles; expiryDate null = never expires.
 */
export function apiCreateApiKey(
  token: string,
  body: { name?: string; permissions?: ApiKeyPermission[]; expiryDate?: string | null },
): Promise<{ apiKey: string; key: ApiKeyPublic }> {
  return request<{ apiKey: string; key: ApiKeyPublic }>("/auth/api-keys", { method: "POST", body, token });
}

/** Revoke one of the caller's API keys (POST /v1/auth/api-keys/{id}/delete). */
export function apiDeleteApiKey(token: string, id: string): Promise<{ status: "ok" }> {
  return request<{ status: "ok" }>(`/auth/api-keys/${id}/delete`, { method: "POST", token });
}

/**
 * One GET /v1/ks row — the server's full KsPublicSchema (src/core/ks-serialize.ts,
 * camelCase, entryCount included). The API-key permission picker feeds the ks
 * options from it; the Manage Sources table (SourcesView) reads model, dim,
 * isPublic and updatedAt off the same rows.
 */
export type AccessibleKs = KsPublic;

export async function apiListKs(token: string): Promise<AccessibleKs[]> {
  const rows = await request<AccessibleKs[]>("/ks", { method: "GET", token });
  return Array.isArray(rows) ? rows : [];
}

// ---- manage sources: models + ks CRUD (GET /v1/models, GET/POST /v1/ks*) -----
//
// The Manage Sources pages (ui/src/views/SourcesView.vue, SourceEditView.vue —
// ui stage 2). Reads need Editor+ per the access matrix, create/delete are
// Admin-only and update Editor+ on that ks — the views disable the Admin-only
// controls the same way the Users views do. Server shapes are camelCase here
// (src/core/ks-serialize.ts); url/apiKey of an embedding entry never appear in
// any response.

/** One GET /v1/models row (server: ModelInfoSchema) — a config registry entry. */
export interface EmbeddingModelInfo {
  /** Logical model name — what POST /v1/ks takes as `model`, what ks rows store. */
  name: string;
  provider: "ollama" | "openai";
  /** Declared embedding dimension (entry tables are physically vector(dim)). */
  dim: number;
}

/** The configured embedding models (GET /v1/models, Admin|Editor), name-sorted. */
export async function apiListModels(token: string): Promise<EmbeddingModelInfo[]> {
  const rows = await request<EmbeddingModelInfo[]>("/models", { method: "GET", token });
  return Array.isArray(rows) ? rows : [];
}

/** One /v1/ks* row (server: KsPublicSchema) — camelCase by design. */
export interface KsPublic {
  id: string;
  alias: string;
  description: string;
  /** AI guidance appended after the computed default in the MCP instructions ("" = default template only). */
  instructions: string;
  /** true = served on /mcp + /mcp/ks/{alias} without authentication. */
  isPublic: boolean;
  /** Logical embedding model name (a config registry key) — immutable after create. */
  model: string;
  /** Embedding dimension the entry table is physically vector(dim). */
  dim: number;
  /** Chunk count — set by list/get, absent at create. */
  entryCount?: number;
  createdBy: string | null;
  updatedBy: string | null;
  /** Actor names — resolved on list/get/stats (absent = not resolved, e.g. on create/update). */
  createdByName?: string | null;
  createdByFullName?: string | null;
  updatedByName?: string | null;
  updatedByFullName?: string | null;
  createdAt: string;
  updatedAt: string;
}

/** GET /v1/ks/{alias}/stats (server: KsStatsSchema) — content statistics. */
export interface KsStats {
  ks: KsPublic;
  chunks: number;
  sources: number;
  totalChars: number;
  avgChars: number | null;
  minChars: number | null;
  maxChars: number | null;
  firstFedAt: string | null;
  lastFedAt: string | null;
}

/**
 * Create a knowledge source (POST /v1/ks, Admin-only). `model` must be a
 * logical name of the config embeddingModels registry (400 "no embedding
 * configuration" otherwise); the registry's dim wins — an explicit dim must
 * match it (400). 400 when the alias is taken (an insert race answers 409).
 */
export function apiCreateKs(
  token: string,
  body: { alias: string; description: string; instructions?: string; model: string; dim?: number },
): Promise<KsPublic> {
  return request<KsPublic>("/ks", { method: "POST", body, token });
}

/** Edit description/instructions/isPublic (POST /v1/ks/{alias}/update, Editor+ on the ks). */
export function apiUpdateKs(
  token: string,
  alias: string,
  body: { description?: string; instructions?: string; isPublic?: boolean },
): Promise<KsPublic> {
  return request<KsPublic>(`/ks/${alias}/update`, { method: "POST", body, token });
}

/** Delete the ks (POST /v1/ks/{alias}/delete, Admin-only) — row + entry table in one transaction. */
export function apiDeleteKs(token: string, alias: string): Promise<{ status: "ok" }> {
  return request<{ status: "ok" }>(`/ks/${alias}/delete`, { method: "POST", token });
}

/** One knowledge source (GET /v1/ks/{alias}); 404 when unknown or inaccessible. */
export function apiGetKs(token: string, alias: string): Promise<KsPublic> {
  return request<KsPublic>(`/ks/${alias}`, { method: "GET", token });
}

/** Chunk/source statistics for one ks (GET /v1/ks/{alias}/stats). */
export function apiGetKsStats(token: string, alias: string): Promise<KsStats> {
  return request<KsStats>(`/ks/${alias}/stats`, { method: "GET", token });
}

// ---- source edit page: documents + prune + feed jobs (ui stage 3) --------------
//
// The per-ks edit page (ui/src/views/SourceEditView.vue): the Documents tab
// lists/prunes a ks's ingested sources, the Feeding tab starts feed jobs and
// follows them. Source rows are snake_case on purpose — they mirror the entry
// listing (the same shape the MCP list_sources tool returns,
// src/routes/search.ts); everything else stays camelCase. Feed jobs are the
// in-memory registry snapshots (src/jobs.ts) — poll while running.

/** One row of GET /v1/ks/{alias}/sources (server: SourceInfoSchema) — snake_case. */
export interface KsSourceRow {
  ks: string;
  source: string;
  title: string;
  chunks: number;
  chars: number;
  tags: string[];
  first_fed_at: string;
  last_fed_at: string;
}

/** List the ingested documents of one ks with per-source counts (read-only). */
export async function apiGetKsSources(token: string, alias: string): Promise<KsSourceRow[]> {
  const rows = await request<KsSourceRow[]>(`/ks/${alias}/sources`, { method: "GET", token });
  return Array.isArray(rows) ? rows : [];
}

/** The answer of POST /v1/ks/{alias}/prune (server: PruneResponseSchema). */
export interface PruneResult {
  /** Chunks removed. */
  chunks: number;
  /** Content chars removed. */
  chars: number;
  /** ids mode only — never present for sourceName deletes. */
  notFound?: number;
}

/** Delete every chunk of one document (POST /v1/ks/{alias}/prune by sourceName, Editor+). */
export function apiPruneSource(token: string, alias: string, sourceName: string): Promise<PruneResult> {
  return request<PruneResult>(`/ks/${alias}/prune`, { method: "POST", body: { sourceName }, token });
}

/** One per-document row of a feed job's item list (server: FeedJobItemSchema). */
export interface FeedJobItem {
  source: string;
  state: "running" | "done" | "failed";
  chunks: number;
  chars: number;
}

/** One skipped file of a feed job (server: SkippedFileSchema). */
export interface FeedJobSkippedFile {
  path: string;
  reason: string;
  severity: "filtered" | "failed";
}

/** Feed outcome counters (server: FeedJobSummarySchema) — null while the job runs. */
export interface FeedJobSummary {
  documents: number;
  chunks: number;
  inserted: number;
  unchanged: number;
  skipped: number;
  /** Resume (skipExisting): whole documents skipped because their source was already fed. */
  skippedExisting: number;
  chars: number;
  deletedForReplace: number;
  dryRun: boolean;
  wouldInsert?: number;
}

/** One feed job snapshot (the answer of every feed POST + GET /v1/feeds[/id]). */
export interface FeedJob {
  jobId: string;
  kind: "text" | "file" | "url";
  ks: { id: string; alias: string };
  status: "running" | "done" | "failed";
  progress: number;
  etaSeconds: number | null;
  message: string;
  items: FeedJobItem[];
  summary: FeedJobSummary | null;
  skippedFiles: FeedJobSkippedFile[];
  error: string | null;
  dryRun: boolean;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  triggeredBy: { id: string; username: string };
}

/** One feed job (GET /v1/feeds/{jobId}); 404 when unknown or unreadable. */
export function apiGetFeedJob(token: string, jobId: string): Promise<FeedJob> {
  return request<FeedJob>(`/feeds/${jobId}`, { method: "GET", token });
}

/** Recent feed jobs, newest first, already filtered to readable ks (GET /v1/feeds). */
export async function apiListFeedJobs(token: string): Promise<FeedJob[]> {
  const rows = await request<FeedJob[]>("/feeds", { method: "GET", token });
  return Array.isArray(rows) ? rows : [];
}

// ---- feeding (POST /v1/ks/{alias}/feed/*) ---------------------------------------
//
// The shared feed options (server: FeedOptionsShape, src/routes/feed.ts).
// The multipart file variant takes the same options as plain form fields
// (lists comma-separated, booleans as strings) — the handler coerces.

/** Options shared by feed/text, feed/url and feed/file (server: FeedOptionsShape). */
export interface FeedOptionsBody {
  /** ≤ 255 chars; auto-derived (≤ 80) when omitted. */
  title?: string;
  /** Write-once idempotency key per ks; required for feed/text, defaulted (filename / page URL) for the others. */
  sourceName?: string;
  /** Merged with tags harvested from the document (HTML keywords, og:article:tag). */
  tags?: string[];
  metadata?: Record<string, string>;
  /** Clean re-ingest — also the override for the write-once rule. */
  replace?: boolean;
  /**
   * Resume: documents whose source already has rows in the ks are skipped
   * whole — no re-ingest, no re-embedding — and only the missing ones are
   * fed (the write-once conflict becomes a skip). Ignored when replace is on.
   */
  skipExisting?: boolean;
  /** Parse + chunk only — no embeddings, no writes. */
  dryRun?: boolean;
  /** Max chunk length in chars (100–8000, default 1200). */
  chunkSize?: number;
  /** Chunk overlap in chars (0–4000, default 180). */
  overlap?: number;
  /** Documents per embedding call (1–256, default 32). */
  batchSize?: number;
  /** The job fails when anything was skipped or nothing was ingested. */
  failOnSkip?: boolean;
}

/** POST /v1/ks/{alias}/feed/text body — sourceName + text required. */
export interface FeedTextBody extends FeedOptionsBody {
  sourceName: string;
  text: string;
}

export type FeedCrawler = "auto" | "crawlee" | "playwright" | "puppeteer";

/** POST /v1/ks/{alias}/feed/url body (server: FeedUrlBodySchema). */
export interface FeedUrlBody extends FeedOptionsBody {
  url: string;
  crawler?: FeedCrawler;
  /** "auto" (default) / "sitemap-only" / "robots-only" / "html-only" / a CSS selector scoping link discovery. */
  sitemap?: string;
  maxPages?: number;
  depth?: number;
  /** Minimum gap between crawl HTTP requests in ms (0–60000, default 0) — stays under small sites' rate limits. */
  crawlDelay?: number;
  /** URL globs (any-of); '*' does not cross '/', '**' does. */
  urlFilter?: string[];
  htmlFilter?: string;
  filePassword?: string;
}

/**
 * Feed manual text (POST /v1/ks/{alias}/feed/text, Editor+ on the ks).
 * 200 when synchronous (≤ 200k chars — the snapshot is already finished),
 * 202 + a running job otherwise; both carry the same FeedJob shape.
 */
export function apiFeedText(token: string, alias: string, body: FeedTextBody): Promise<FeedJob> {
  return request<FeedJob>(`/ks/${alias}/feed/text`, { method: "POST", body, token });
}

/** Crawl a website and ingest the pages (POST /v1/ks/{alias}/feed/url) — always 202 + a running job. */
export function apiFeedUrl(token: string, alias: string, body: FeedUrlBody): Promise<FeedJob> {
  return request<FeedJob>(`/ks/${alias}/feed/url`, { method: "POST", body, token });
}

/**
 * Feed one or more uploaded files (POST /v1/ks/{alias}/feed/file) — always
 * 202 + a running job. Deliberately NOT the request() helper: FormData
 * carries its own content-type + boundary, so the header must stay unset or
 * the server cannot parse the multipart body. Plain fields go in as strings
 * (lists comma-separated, booleans "true"/"false"), mirroring what the
 * handler coerces (fieldBool/fieldInt/fieldList/fieldMetadata in feed.ts).
 * Every file is appended under the `file` part name (repeated parts = one
 * job per server contract).
 */
export async function apiFeedFile(
  token: string,
  alias: string,
  files: File[],
  fields: Record<string, string> = {},
): Promise<FeedJob> {
  const form = new FormData();
  for (const file of files) form.append("file", file, file.name);
  for (const [key, value] of Object.entries(fields)) form.append(key, value);

  const headers: Record<string, string> = {};
  if (token) headers.authorization = `Bearer ${token}`;

  let res: Response;
  try {
    res = await fetch(`/v1/ks/${alias}/feed/file`, { method: "POST", headers, body: form });
  } catch {
    throw new ApiError(0, "Cannot reach the server");
  }

  let parsed: unknown = null;
  try {
    parsed = await res.json();
  } catch {
    // empty/HTML body — fall through with parsed = null
  }
  if (!res.ok) {
    const { message, requestId } = messageFromBody(parsed, `Request failed (${res.status})`);
    throw new ApiError(res.status, message, requestId);
  }
  return parsed as FeedJob;
}

// ---- admin: users (GET/POST /v1/users*, Admin only) --------------------------
//
// The admin "Users" pages (ui/src/views/UsersView.vue, UserEditView.vue). Every
// route here needs the Admin role; the caller always manages OTHER users —
// the server answers 400 (and the views disable the controls) on the caller's
// own record, because that is what the profile page is for.

/** The role names the server's RoleSchema accepts (src/auth/serialize.ts). */
export const ROLES = ["Admin", "Editor", "Author", "Reader"] as const;
export type Role = (typeof ROLES)[number];

/** One row of GET /v1/permissions (server: all assignments, active users only). */
export interface UserPermissionRow {
  userId: string;
  username: string;
  role: string;
  /** null = every ks (including ks created later). */
  ksId: string | null;
}

/** One row of GET/POST /v1/users/{id}/permissions (server: PermissionsListSchema). */
export interface UserPermissionAssignment {
  role: string;
  ksId: string | null;
}

/** List every active user (GET /v1/users). */
export async function apiListUsers(token: string): Promise<AuthUser[]> {
  const rows = await request<AuthUser[]>("/users", { method: "GET", token });
  return Array.isArray(rows) ? rows : [];
}

/** One user (GET /v1/users/{id}); 404 once soft-deleted. */
export function apiGetUser(token: string, id: string): Promise<AuthUser> {
  return request<AuthUser>(`/users/${id}`, { method: "GET", token });
}

/**
 * Create a user (POST /v1/users). Username rules are the server's:
 * /^[a-z0-9][a-z0-9_.-]{0,31}$/, password 8–72 chars. 409 when the username
 * is taken.
 */
export function apiCreateUser(
  token: string,
  body: { username: string; password: string; fullName?: string },
): Promise<AuthUser> {
  return request<AuthUser>("/users", { method: "POST", body, token });
}

/** Edit the display name only (POST /v1/users/{id}/update) — never your own id. */
export function apiUpdateUser(token: string, id: string, fullName: string): Promise<AuthUser> {
  return request<AuthUser>(`/users/${id}/update`, { method: "POST", body: { fullName }, token });
}

/** Admin sets another user's password (POST /v1/users/{id}/password) — never your own id. */
export function apiSetUserPassword(token: string, id: string, newPassword: string): Promise<{ status: "ok" }> {
  return request<{ status: "ok" }>(`/users/${id}/password`, { method: "POST", body: { newPassword }, token });
}

/** Soft delete (POST /v1/users/{id}/delete): login refused, the user disappears from listings. */
export function apiDeleteUser(token: string, id: string): Promise<{ status: "ok" }> {
  return request<{ status: "ok" }>(`/users/${id}/delete`, { method: "POST", token });
}

/** A user's role assignments (GET /v1/users/{id}/permissions). */
export function apiGetUserPermissions(token: string, id: string): Promise<UserPermissionAssignment[]> {
  return request<UserPermissionAssignment[]>(`/users/${id}/permissions`, { method: "GET", token });
}

/**
 * Replace a user's whole assignment set (POST /v1/users/{id}/permissions).
 * Empty array = revoke everything. The Admin role must be the single
 * `{ role: "Admin", ksId: null }` row when present (server-enforced 400).
 */
export function apiSetUserPermissions(
  token: string,
  id: string,
  permissions: UserPermissionAssignment[],
): Promise<UserPermissionAssignment[]> {
  return request<UserPermissionAssignment[]>(`/users/${id}/permissions`, { method: "POST", body: permissions, token });
}

/** Every assignment across users (GET /v1/permissions) — the Users list groups it by userId. */
export async function apiListPermissions(token: string): Promise<UserPermissionRow[]> {
  const rows = await request<UserPermissionRow[]>("/permissions", { method: "GET", token });
  return Array.isArray(rows) ? rows : [];
}

// ---- home page: chat availability + knowledge sources -------------------------

/**
 * What GET /v1/chat/info (public) says about the web chat.
 *
 * The route is registered unconditionally and always answers 200 — chat
 * disabled reads `{ enabled: false, anonymousChat: false }` — so the home page
 * needs no POST probe and no config leak: an anonymous visitor sees the chat
 * only when the instance actually allows anonymous chatting. A fetch failure
 * (dev proxy without the route, server down) returns null = no chat.
 */
export interface ChatInfo {
  enabled: boolean;
  anonymousChat: boolean;
  mode?: "rag" | "tools";
}

export async function apiChatInfo(): Promise<ChatInfo | null> {
  let res: Response;
  try {
    res = await fetch("/v1/chat/info", { headers: { accept: "application/json" }, cache: "no-store" });
  } catch {
    return null;
  }
  if (!res.ok) return null;
  try {
    const body = (await res.json()) as { enabled?: unknown; anonymousChat?: unknown; mode?: unknown };
    if (typeof body.enabled !== "boolean" || typeof body.anonymousChat !== "boolean") return null;
    const mode = body.mode === "rag" || body.mode === "tools" ? body.mode : undefined;
    return { enabled: body.enabled, anonymousChat: body.anonymousChat, mode };
  } catch {
    return null;
  }
}

/** One row of the GET /mcp discovery directory (server: McpEndpointEntrySchema). */
export interface McpEndpoint {
  alias: string;
  /** MCP streamable HTTP endpoint path on this host (/mcp/ks/{alias}). */
  url: string;
  description: string;
  /** AI guidance sent as the MCP initialize instructions ("" = computed default). */
  instructions: string;
  isPublic: boolean;
  auth: "optional" | "required";
  transport: "streamable-http";
  tools: string[];
}

/**
 * GET /mcp — the RBAC-aware MCP discovery directory; reused as the home page's
 * knowledge source list (the web-chat design , no new endpoint). 404
 * (`mcpDiscovery: "off"`) and any other failure surface as ApiError; the home
 * page then hides the panel and chats without RAG.
 */
export async function apiMcpDirectory(token: string | null): Promise<{ endpoints: McpEndpoint[] }> {
  const headers: Record<string, string> = { accept: "application/json" };
  if (token) headers.authorization = `Bearer ${token}`;
  let res: Response;
  try {
    res = await fetch("/mcp", { method: "GET", headers });
  } catch {
    throw new ApiError(0, "Cannot reach the server");
  }
  let parsed: unknown = null;
  try {
    parsed = await res.json();
  } catch {
    // empty/HTML body
  }
  if (!res.ok) {
    const { message, requestId } = messageFromBody(parsed, `Request failed (${res.status})`);
    throw new ApiError(res.status, message, requestId);
  }
  const endpoints = (parsed as { endpoints?: unknown } | null)?.endpoints;
  return { endpoints: Array.isArray(endpoints) ? (endpoints as McpEndpoint[]) : [] };
}

// ---- home page: chat SSE (POST /v1/chat/stream, the web-chat design ) -----

/**
 * The retrieval strategy the server reports in `done.mode` — the instance's
 * `chat.mode` config setting (rag default, tools); never a request field.
 */
export type ChatMode = "rag" | "tools";

/** One transcript entry as the server accepts it (history, oldest first). */
export interface ChatHistoryEntry {
  role: "user" | "assistant";
  content: string;
}

export interface ChatRequest {
  message: string;
  ks: string[];
  history?: ChatHistoryEntry[];
  // mode is the server's chat.mode config setting — not client-selectable.
}

/** SSE `sources` payload: per selected ks the hits that became context. */
export interface ChatSourcesEvent {
  ks: {
    ks: string;
    hits: { id: number; source: string; title: string; chunk_index: number; score: number }[];
    fallback?: { mode: "keyword"; reason: string };
  }[];
}

/** SSE `tool_call` payload (tools mode): one model tool round. */
export interface ChatToolCallEvent {
  round: number;
  id: string;
  name: string;
  ks: string | null;
  arguments: Record<string, unknown>;
}

/** SSE `done` payload. */
export interface ChatDoneEvent {
  status: "done";
  mode: ChatMode;
  ks: string[];
  history: number;
  rounds: number;
  tools?: string[];
}

/** Friendly failure for an `error` event inside the stream (or a broken one). */
export class ChatStreamError extends Error {
  /** The server's statusCode for the failure (502 provider, 401, 403, ...), when known. */
  readonly status: number | null;
  constructor(message: string, status: number | null = null) {
    super(message);
    this.name = "ChatStreamError";
    this.status = status;
  }
}

/**
 * Stream one chat answer. EventSource cannot POST, so this is fetch + a
 * ReadableStream SSE parser (event:/data: lines, blank-line framed, `: ping`
 * comments skipped). Handlers run as events arrive; `sources` arrives twice in
 * rag mode (first { ks: [] } = lookup started, then the real hits) and once
 * with { ks: [] } in tools mode. Resolves after the terminal `done`; throws
 * ApiError for a JSON guard failure (404/401/403 before the stream), and
 * ChatStreamError for an `error` event inside the stream or a stream that
 * ends without `done`/`error`.
 */
export async function apiChatStream(
  req: ChatRequest,
  handlers: {
    onSources?: (ev: ChatSourcesEvent) => void;
    onDelta?: (text: string) => void;
    onToolCall?: (ev: ChatToolCallEvent) => void;
  },
  options: { token?: string | null; signal?: AbortSignal } = {},
): Promise<ChatDoneEvent> {
  if (options.signal?.aborted) throw new DOMException("aborted", "AbortError");

  const headers: Record<string, string> = { "content-type": "application/json", accept: "text/event-stream" };
  if (options.token) headers.authorization = `Bearer ${options.token}`;

  let res: Response;
  try {
    res = await fetch("/v1/chat/stream", {
      method: "POST",
      headers,
      body: JSON.stringify(req),
      signal: options.signal,
    });
  } catch (err) {
    if (options.signal?.aborted) throw err;
    throw new ApiError(0, "Cannot reach the server");
  }

  // Guard failures (chat disabled / sign-in required / inaccessible ks) answer
  // JSON, possibly AFTER a 200 + first `sources` event — callers handle both.
  if (!res.ok) {
    let parsed: unknown = null;
    try {
      parsed = await res.json();
    } catch {
      // non-JSON body
    }
    const { message, requestId } = messageFromBody(parsed, `Request failed (${res.status})`);
    throw new ApiError(res.status, message, requestId);
  }
  if (!res.body) throw new ChatStreamError("The server sent an empty stream");

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let eventName = "";
  const dataLines: string[] = [];
  let done: ChatDoneEvent | null = null;
  let failure: ChatStreamError | null = null;
  // Built per call so a terminal event can end the loop from inside dispatch().
  const finish = (): ChatDoneEvent => {
    if (done) return done;
    throw failure ?? new ChatStreamError("The answer stream ended before it finished");
  };

  /** Dispatch one framed event; returns false once the stream is over. */
  const dispatch = (): boolean => {
    const name = eventName || "message";
    const raw = dataLines.join("\n");
    eventName = "";
    dataLines.length = 0;
    if (raw === "") return true;

    let payload: unknown;
    try {
      payload = JSON.parse(raw);
    } catch {
      return true; // an unparsable frame is skipped, the terminal events decide
    }
    switch (name) {
      case "sources":
        handlers.onSources?.(payload as ChatSourcesEvent);
        return true;
      case "delta": {
        const text = (payload as { text?: unknown }).text;
        if (typeof text === "string" && text.length > 0) handlers.onDelta?.(text);
        return true;
      }
      case "tool_call":
        handlers.onToolCall?.(payload as ChatToolCallEvent);
        return true;
      case "done":
        done = payload as ChatDoneEvent;
        return false;
      case "error": {
        const p = payload as { message?: unknown; statusCode?: unknown };
        failure = new ChatStreamError(
          typeof p.message === "string" && p.message.length > 0 ? p.message : "Chat failed",
          typeof p.statusCode === "number" ? p.statusCode : null,
        );
        return false;
      }
      default:
        return true; // unknown events (`ping`, forward-compatible additions) are ignored
    }
  };

  try {
    for (;;) {
      const { done: streamDone, value } = await reader.read();
      if (streamDone) break;
      buffer += decoder.decode(value, { stream: true });
      for (;;) {
        const nl = buffer.indexOf("\n");
        if (nl < 0) break;
        const line = buffer.slice(0, nl).replace(/\r$/, "");
        buffer = buffer.slice(nl + 1);
        if (line === "") {
          if (!dispatch()) return finish();
        } else if (line.startsWith("event:")) {
          eventName = line.slice(6).trim();
        } else if (line.startsWith("data:")) {
          dataLines.push(line.slice(5).replace(/^ /, ""));
        }
        // `id:`/`retry:`/`: comment` lines carry nothing the chat UI needs
      }
    }
    // Trailing frame without the final blank line.
    if (buffer.trim() !== "") {
      for (const line of buffer.split("\n")) {
        if (line.startsWith("event:")) eventName = line.slice(6).trim();
        else if (line.startsWith("data:")) dataLines.push(line.slice(5).replace(/^ /, ""));
      }
      buffer = "";
      if (!dispatch()) return finish();
    }
  } finally {
    // Ends the body stream without touching the caller's signal.
    if (done === null && failure === null) {
      try {
        await reader.cancel();
      } catch {
        // already closed
      }
    }
    reader.releaseLock();
  }
  return finish();
}
