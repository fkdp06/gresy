import multipart from "@fastify/multipart";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { UrlShape } from "../config.js";
import { ACCESS_MATRIX, isAuthorOnly, requireKsCapability, type AuthUser } from "../auth/guard.js";
import { feedText, feedDocs, loadUploads, looksLikeZip, sourceConflictError, NO_SKIPPED_EXISTING, MAX_TITLE_LEN } from "../core/ingest.js";
import { dbChunkStore } from "../core/entry-store.js";
import { feedUrl, parseSitemapOption, type CrawlerKind, type SitemapMode } from "../core/scrape.js";
import type { FeedProgress } from "../core/progress.js";
import { createFeedJob, getFeedJob, listFeedJobs, runFeedJob, type FeedJob } from "../jobs.js";
import { badRequest, notFound } from "../util/errors.js";
import type { KnowledgeSource } from "../db.js";

/**
 * Write-once fast path : reject a single-document feed whose source name
 * already exists BEFORE any job is created — the answer is a true in-request
 * 400 `document already exists` with nothing embedded and no job row leaked.
 * Used where the source name is known without any conversion: feed/text and
 * single-file uploads (your doc.md re-upload answers 400 instantly; the
 * bytes are never parsed). Zip uploads and crawls produce many sources, so
 * they stay 202 + jobId and the feedDocs pre-flight fails the job instead.
 * skipExisting hands the decision to feedDocs' resume partition instead —
 * an existing source is skipped there, not an error.
 */
async function assertSourceFree(
  ks: KnowledgeSource,
  source: string,
  replace: boolean | undefined,
  skipExisting: boolean | undefined,
): Promise<void> {
  if (replace || skipExisting) return;
  const name = source.trim();
  if (!name) return;
  const existing = await dbChunkStore.sourcesExist?.call(dbChunkStore, ks, [name]);
  if (!existing) return;
  if (existing.has(name)) throw sourceConflictError(name);
}

/**
 * Multi-file write-once fast path : the same rule as assertSourceFree
 * for every plain part of a multi-file request — one sourcesExist query for
 * the whole batch, 400 naming the first conflict. replace/skipExisting hand
 * the decision to the ingest pre-flight / resume partition exactly as the
 * single-file path does.
 */
async function assertSourcesFreeByName(
  ks: KnowledgeSource,
  names: string[],
  replace: boolean | undefined,
  skipExisting: boolean | undefined,
): Promise<void> {
  if (replace || skipExisting) return;
  const wanted = [...new Set(names.map((n) => n.trim()).filter(Boolean))];
  if (wanted.length === 0) return;
  const existing = await dbChunkStore.sourcesExist?.call(dbChunkStore, ks, wanted);
  if (!existing) return;
  const conflict = wanted.find((n) => existing.has(n));
  if (conflict) throw sourceConflictError(conflict, wanted.length);
}

/**
 * Author ownership gate for the feed routes : when the caller's effective
 * role on the ks is exactly Author, replaces are restricted to the documents
 * that author created — handled by the ingest pipeline (pre-flight 403 + the
 * in-txn re-check) through this requireOwnedBy value. Editor/Admin get
 * undefined (unrestricted).
 */
function ownershipGate(user: AuthUser, ks: KnowledgeSource): string | undefined {
  return isAuthorOnly(user.effectiveRoleForKs(ks.id)) ? user.id : undefined;
}

// Feeding (, ingestion pipeline, step 4). Guards
// follow the matrix: feeding is Editor+ on THAT ks (requireKsCapability
// resolves req.ks), job status is readable per-ks (job visibility follows ks
// READ access). Every POST route runs its DB writes inside the ingest store's
// short per-batch transactions — never one txn across a crawl; embeddings
// happen outside any transaction). Progress/ETA/per-item state live in the
// in-memory job registry (src/jobs.ts, single instance, no persistence).
//
// Sync vs async : feed/text is synchronous by default — inputs over
// MAX_SYNC_TEXT_CHARS become background jobs and answer 202 + jobId, as do
// feed/file (multipart upload, always async) and feed/url (crawl, always
// async). Both sync (200) and async (202) answers carry the same job
// snapshot; poll GET /v1/feeds/{jobId} for the final state.

// Hard input caps: Fastify bodyLimit keeps the JSON body bounded; multipart
// has its own fileSize limit (below). Schema max() mirrors bodyLimit so
// clients get a validation error instead of a 413 mid-parse.
const TEXT_BODY_LIMIT = 16 * 1024 * 1024;
const MAX_TEXT_CHARS = 8_000_000;
/** feed/text inputs over this run as background jobs (202 + jobId). */
export const MAX_SYNC_TEXT_CHARS = 200_000;
/** feed/file input caps: per-file multipart limit + max files per request. */
const MULTIPART_FILE_LIMIT = 512 * 1024 * 1024;
const MAX_UPLOAD_FILES = 100;

const AliasParamsSchema = z.object({ alias: z.string().min(1).max(20) });
const JobIdParamsSchema = z.object({ jobId: z.string().min(1).max(64) });

// ---- feed options (: shared by all three variants) ---------------------------

const FeedOptionsShape = {
  title: z.string().min(1).max(MAX_TITLE_LEN).optional().describe(`document title (feed/text auto-derives one from the first heading/line, ≤ 80 chars, when omitted; ≤ ${MAX_TITLE_LEN} chars)`),
  sourceName: z.string().min(1).max(300).optional().describe("source key for idempotency — REQUIRED for feed/text; defaults to the upload filename for feed/file (single-document uploads only — a multi-file request keeps per-file names), the page URL for feed/url. Write-once per ks: an existing sourceName rejects the feed with 400 document already exists unless replace: true"),
  tags: z.array(z.string().min(1).max(100)).max(50).optional().describe("tags merged with document-harvested tags (HTML keywords, og:article:tag)"),
  metadata: z.record(z.string().min(1).max(200), z.string().max(4000)).optional().describe("custom metadata k=v pairs, repeated per key"),
  tagsFromPath: z.boolean().optional().describe("derive tags from zip folder segments + file stem (zip/file feeds)"),
  replace: z.boolean().optional().describe("clean re-ingest: delete the source's existing chunks before inserting — also the override for the write-once rule (an existing sourceName without replace answers 400 document already exists)"),
  dryRun: z.boolean().optional().describe("parse + chunk only — NO embeddings, NO writes (dryRun + replace never deletes)"),
  chunkSize: z.number().int().min(100).max(8000).optional().describe("max chunk length in chars (default 1200)"),
  overlap: z.number().int().min(0).max(4000).optional().describe("chunk overlap in chars (default 180, clamped to chunkSize/4)"),
  batchSize: z.number().int().min(1).max(256).optional().describe("inputs per embedding provider call (default 32)"),
  failOnSkip: z.boolean().optional().describe("the --strict equivalent: the job ends failed when anything was skipped or nothing was ingested"),
  skipExisting: z.boolean().optional().describe("resume: documents whose source already has rows in this ks are skipped whole — no re-ingest, no re-embedding — and only the missing ones are fed (the write-once conflict becomes a skip); ignored when replace is on"),
} as const;

const FeedOptionsSchema = z.object(FeedOptionsShape);

const FeedTextBodySchema = FeedOptionsSchema.extend({
  sourceName: z.string().min(1).max(300).describe("source key for idempotency — required. Write-once per ks: feeding an existing sourceName again answers 400 document already exists unless replace: true"),
  text: z
    .string()
    .min(1)
    .max(MAX_TEXT_CHARS)
    .describe(
      `the document text, chunked as Markdown. Synchronous by default: answers 200 with the job snapshot; ` +
        `inputs over ${MAX_SYNC_TEXT_CHARS.toLocaleString("en-US")} chars run as a background job and answer 202 + jobId.`,
    ),
});

const FeedUrlBodySchema = FeedOptionsSchema.extend({
  url: UrlShape.describe("seed URL (absolute http(s))"),
  crawler: z.enum(["auto", "crawlee", "playwright", "puppeteer"]).optional().describe("crawler backend (default auto; playwright/puppeteer must be installed)"),
  sitemap: z.string().max(300).optional().describe("discovery mode: auto (default), sitemap-only, robots-only, html-only, or any other value = CSS selector for link scoping"),
  maxPages: z.number().int().min(1).max(100_000).optional().describe("max pages per crawl (default 999)"),
  depth: z.number().int().min(0).max(50).optional().describe("max link depth (default 5; n/a for sitemaps)"),
  urlFilter: z.array(z.string().min(1).max(500)).max(50).optional().describe("URL globs, any-of; '*' does not cross '/', '**' does; the seed is always fetched"),
  htmlFilter: z.string().min(1).max(500).optional().describe("CSS selector chain ('a -> b') scoping content extraction; Readability is bypassed when set"),
  filePassword: z.string().min(1).max(200).optional().describe("password for encrypted PDF/Word resources linked from pages"),
  crawlDelay: z.number().int().min(0).max(60_000).optional().describe("minimum gap between crawl HTTP requests in milliseconds (default 0); use to stay under small sites' rate limits, e.g. 1000"),
});

// ---- multipart body (feed/file) --------------------------------------------------
// attachFieldsToBody: 'true' wraps plain fields in { value } objects and
// attaches the file part (filename, mimetype, toBuffer()). Values arrive as
// strings — the handler coerces; lists are comma-separated (tags, metadata
// k=v pairs).

const MpField = z.object({ value: z.unknown().optional() }).passthrough().optional();
const MpFile = z
  .object({ filename: z.string().optional(), mimetype: z.string().optional() })
  .passthrough()
  .optional();

/** Repeated `file` parts arrive as an array (attachFieldsToBody) — one file
 * or a list of up to MAX_UPLOAD_FILES files, both accepted. */
const FeedFileBodySchema = z
  .object({
    file: z.union([MpFile, z.array(MpFile)]).describe("the uploaded file(s) — repeated `file` parts feed several documents in one job; each is a document or a .zip archive (walked server-side like a folder, skip rules apply)"),
    title: MpField,
    sourceName: MpField,
    tags: MpField.describe("comma-separated tag list"),
    metadata: MpField.describe("comma-separated k=v pairs"),
    tagsFromPath: MpField,
    replace: MpField,
    dryRun: MpField,
    failOnSkip: MpField,
    chunkSize: MpField,
    overlap: MpField,
    batchSize: MpField,
    filePassword: MpField.describe("password for encrypted PDF/DOC/DOCX uploads"),
  })
  .passthrough();

// ---- job snapshot -----------------------------------------------------------------

const SkippedFileSchema = z.object({
  path: z.string(),
  reason: z.string(),
  severity: z.enum(["filtered", "failed"]),
});

const FeedJobSummarySchema = z.object({
  documents: z.number(),
  chunks: z.number(),
  inserted: z.number(),
  unchanged: z.number(),
  skipped: z.number(),
  skippedExisting: z.number(),
  chars: z.number(),
  deletedForReplace: z.number(),
  dryRun: z.boolean(),
  wouldInsert: z.number().optional(),
});

const FeedJobItemSchema = z.object({
  source: z.string(),
  state: z.enum(["running", "done", "failed"]),
  chunks: z.number(),
  chars: z.number(),
});

const FeedJobSchema = z.object({
  jobId: z.string(),
  kind: z.enum(["text", "file", "url"]),
  ks: z.object({ id: z.string(), alias: z.string() }),
  status: z.enum(["running", "done", "failed"]),
  progress: z.number(),
  etaSeconds: z.number().nullable(),
  message: z.string(),
  items: z.array(FeedJobItemSchema),
  summary: FeedJobSummarySchema.nullable(),
  skippedFiles: z.array(SkippedFileSchema),
  error: z.string().nullable(),
  dryRun: z.boolean(),
  createdAt: z.string(),
  startedAt: z.string().nullable(),
  finishedAt: z.string().nullable(),
  triggeredBy: z.object({ id: z.string(), username: z.string() }),
});

function jobView(job: FeedJob) {
  return {
    jobId: job.jobId,
    kind: job.kind,
    ks: { id: job.ksId, alias: job.ksAlias },
    status: job.status,
    progress: job.progress,
    etaSeconds: job.etaSeconds,
    message: job.message,
    items: job.items,
    summary: job.summary,
    skippedFiles: job.skippedFiles,
    error: job.error,
    dryRun: job.dryRun,
    createdAt: job.createdAt,
    startedAt: job.startedAt,
    finishedAt: job.finishedAt,
    triggeredBy: job.triggeredBy,
  };
}

// ---- multipart helpers -------------------------------------------------------------

type MultipartBody = Record<string, { value?: unknown; filename?: string; mimetype?: string; toBuffer?: () => Promise<Buffer> } | undefined>;

/** A `file` part (attachFieldsToBody) — same shape as MultipartBody values
 * plus the file stream accessors busboy attaches. */
type MultipartFilePart = {
  value?: unknown;
  filename?: string;
  mimetype?: string;
  toBuffer?: () => Promise<Buffer>;
};

function fieldValue(body: MultipartBody, key: string): string | undefined {
  const field = body[key];
  if (!field || typeof field !== "object") return undefined;
  const v = (field as { value?: unknown }).value;
  if (v === undefined || v === null) return undefined;
  return String(v);
}

function fieldBool(body: MultipartBody, key: string): boolean | undefined {
  const raw = fieldValue(body, key);
  if (raw === undefined) return undefined;
  const v = raw.trim().toLowerCase();
  if (v === "true" || v === "1" || v === "yes" || v === "on") return true;
  if (v === "false" || v === "0" || v === "no" || v === "off" || v === "") return false;
  throw badRequest(`form field '${key}' must be a boolean (true/false), got '${raw}'`);
}

function fieldInt(body: MultipartBody, key: string): number | undefined {
  const raw = fieldValue(body, key);
  if (raw === undefined) return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n)) throw badRequest(`form field '${key}' must be an integer, got '${raw}'`);
  return n;
}

function fieldList(body: MultipartBody, key: string): string[] | undefined {
  const raw = fieldValue(body, key);
  if (raw === undefined || raw.trim() === "") return undefined;
  const items = raw.split(",").map((s) => s.trim()).filter((s) => s.length > 0);
  return items.length > 0 ? items : undefined;
}

/** metadata arrives as comma-separated k=v pairs (first '=' splits). */
function fieldMetadata(body: MultipartBody): Record<string, string> | undefined {
  const raw = fieldValue(body, "metadata");
  if (raw === undefined || raw.trim() === "") return undefined;
  const out: Record<string, string> = {};
  for (const pair of raw.split(",")) {
    const item = pair.trim();
    if (!item) continue;
    const eq = item.indexOf("=");
    if (eq <= 0) throw badRequest(`metadata field must be k=v pairs, got '${item.slice(0, 50)}'`);
    out[item.slice(0, eq).trim()] = item.slice(eq + 1).trim();
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function parseSitemapMode(value: string | undefined): SitemapMode | undefined {
  if (value === undefined) return undefined;
  try {
    return parseSitemapOption(value);
  } catch (err) {
    throw badRequest(err instanceof Error ? err.message : "invalid sitemap option");
  }
}

// job visibility : the caller needs ks READ access on the job's ks
function canReadKs(user: AuthUser | null | undefined, ksId: string): boolean {
  if (!user) return false;
  const role = user.effectiveRoleForKs(ksId);
  return role !== null && (ACCESS_MATRIX["ks.read"] as readonly string[]).includes(role);
}

const feedRoutes: FastifyPluginAsyncZod = async (app) => {
  await app.register(multipart, {
    attachFieldsToBody: true,
    limits: {
      fileSize: MULTIPART_FILE_LIMIT,
      // repeated `file` parts are the multi-file upload: one request may
      // carry up to MAX_UPLOAD_FILES files (each capped at fileSize)
      files: MAX_UPLOAD_FILES,
      fields: 50,
    },
  });

  const requireKsFeed = requireKsCapability("ks.feed");

  // ---- POST /ks/:alias/feed/text ------------------------------------------------

  app.post(
    "/ks/:alias/feed/text",
    {
      bodyLimit: TEXT_BODY_LIMIT,
      preHandler: [app.authenticate, requireKsFeed],
      schema: {
        tags: ["feed"],
        summary: "Feed manual text (Editor+ on this ks; the Author role replaces only its own documents) — synchronous by default, 202 + jobId for huge inputs",
        description:
          "Chunks the text as Markdown, embeds via the ks's own provider and inserts the chunks in short per-batch transactions . " +
          "sourceName is required and write-once: feeding an existing sourceName again answers 400 document already exists (identical content included) unless replace: true. " +
          "Idempotent under replace: unchanged (source, chunk_index, content_hash) chunks are skipped; replace re-ingests; dryRun parses/chunks without embeddings or writes. " +
          `Answers 200 (sync) or 202 (async job) with the same job snapshot — poll GET /v1/feeds/{jobId}. ` +
          `Inputs over ${MAX_SYNC_TEXT_CHARS.toLocaleString("en-US")} chars always run as a background job.`,
        params: AliasParamsSchema,
        body: FeedTextBodySchema,
        response: { 200: FeedJobSchema, 202: FeedJobSchema },
        security: [{ bearerAuth: [] }, { apiKeyAuth: [] }],
      },
    },
    async (req, reply) => {
      const body = req.body;
      const ks = req.ks!;
      // write-once fast path : 400 before any job/embedding when the
      // source name already exists (sourceName is required, so it is known
      // without any conversion) — unless skipExisting hands the decision to
      // feedDocs' resume partition (the feed then ingests nothing new)
      await assertSourceFree(ks, body.sourceName, body.replace, body.skipExisting);
      const actor = { id: req.user.id, username: req.user.username };
      const job = createFeedJob({ kind: "text", ksId: ks.id, ksAlias: ks.alias, dryRun: body.dryRun, triggeredBy: actor });
      const work = (progress: FeedProgress) =>
        feedText(ks, body.text, {
          title: body.title,
          sourceName: body.sourceName,
          tags: body.tags,
          metadata: body.metadata,
          replace: body.replace,
          skipExisting: body.skipExisting,
          dryRun: body.dryRun,
          batchSize: body.batchSize,
          maxLen: body.chunkSize,
          overlap: body.overlap,
          actorId: req.user.id,
          requireOwnedBy: ownershipGate(req.user, ks),
          progress,
        });
      if (body.text.length > MAX_SYNC_TEXT_CHARS) {
        void runFeedJob(job, work, { failOnSkip: body.failOnSkip, log: req.log });
        return await reply.status(202).send(jobView(job));
      }
      const done = await runFeedJob(job, work, { failOnSkip: body.failOnSkip, log: req.log });
      return await reply.send(jobView(done));
    },
  );

  // ---- POST /ks/:alias/feed/file ------------------------------------------------

  app.post(
    "/ks/:alias/feed/file",
    {
      preHandler: [app.authenticate, requireKsFeed],
      schema: {
        tags: ["feed"],
        summary: "Feed uploaded file(s) or .zip archive(s) (Editor+ on this ks; the Author role replaces only its own documents) — multipart, answers 202 + jobId",
        description:
          "Multipart form: one or more `file` parts (repeat the part to feed several files in one request, max 100). Each part is a document (md/html/txt/code/pdf/docx/doc/epub) or a .zip archive that is walked server-side " +
          "like a folder (skip rules: unsupported extensions, SKIP_DIRS folders, binary content, image-only PDFs, encrypted zip entries). " +
          "Source names are write-once: a single file whose name (or sourceName field) already exists answers 400 document already exists unless replace: true; in a multi-file request every known file name is checked in one query (the first conflicts answers 400); a .zip whose entries already exist answers 202 and the job FAILS naming the conflicts (pass replace: true to re-ingest). " +
          "Plain form fields (all optional): title (≤ 255 chars), sourceName (≤ 300 chars — single-document uploads only), tags (comma-separated), metadata (comma-separated k=v), tagsFromPath, replace, dryRun, failOnSkip, chunkSize, overlap, batchSize, filePassword. " +
          "Always answers 202 + jobId — poll GET /v1/feeds/{jobId} for progress, summary and the skipped-file list.",
        params: AliasParamsSchema,
        body: FeedFileBodySchema,
        response: { 202: FeedJobSchema },
        security: [{ bearerAuth: [] }, { apiKeyAuth: [] }],
      },
    },
    async (req, reply) => {
      const body: MultipartBody = (req.body as MultipartBody | undefined) ?? {};
      // one or many `file` parts: attachFieldsToBody wraps a single file as
      // one part and repeats as an array — normalize both to a list.
      const rawFile = body.file as MultipartFilePart | MultipartFilePart[] | undefined;
      const parts = rawFile === undefined ? [] : Array.isArray(rawFile) ? rawFile : [rawFile];
      const uploads: { name: string; buf: Buffer }[] = [];
      for (const part of parts) {
        if (!part || typeof part !== "object" || typeof part.toBuffer !== "function") continue;
        const buf = await part.toBuffer();
        if (buf.length === 0) continue; // zero-length parts are ignored (a directory-style pick)
        const name = part.filename ?? part.mimetype ?? "upload";
        if (uploads.some((u) => u.name === name)) {
          throw badRequest(`duplicate file name '${name}' — every uploaded file must have a distinct name`);
        }
        uploads.push({ name, buf });
      }
      if (uploads.length === 0) {
        throw badRequest("multipart body must include at least one 'file' part");
      }
      const ks = req.ks!;
      // write-once fast path : single-file uploads know their source
      // name (sourceName field or the filename) without any conversion —
      // a conflicting doc.md/pdf answers 400 in-request. Zip archives are
      // many documents: the feedDocs pre-flight fails the 202 job instead.
      // Multi-file requests: every plain (non-zip) part's name is known too
      // (its basename), so they are all checked in one sourcesExist query;
      // zip parts defer to the job pre-flight (entries unknown until unzip).
      const replaceOpt = fieldBool(body, "replace");
      const skipOpt = fieldBool(body, "skipExisting");
      if (uploads.length === 1) {
        if (!looksLikeZip(uploads[0]!.name, uploads[0]!.buf)) {
          await assertSourceFree(ks, fieldValue(body, "sourceName")?.trim() || uploads[0]!.name, replaceOpt, skipOpt);
        }
      } else {
        const plainNames = uploads.filter((u) => !looksLikeZip(u.name, u.buf)).map((u) => u.name);
        if (plainNames.length > 0) await assertSourcesFreeByName(ks, plainNames, replaceOpt, skipOpt);
      }
      const actor = { id: req.user.id, username: req.user.username };
      const job = createFeedJob({ kind: "file", ksId: ks.id, ksAlias: ks.alias, triggeredBy: actor });

      // the multipart fields are coerced, not zod-validated: enforce the same
      // bounds as the JSON schemas before anything is parsed or stored.
      const title = fieldValue(body, "title")?.trim();
      const sourceName = fieldValue(body, "sourceName")?.trim();
      if (title && title.length > MAX_TITLE_LEN) throw badRequest(`form field 'title' exceeds ${MAX_TITLE_LEN} chars`);
      if (sourceName && sourceName.length > 300) throw badRequest(`form field 'sourceName' exceeds 300 chars`);

      const opts = {
        title,
        sourceName,
        tags: fieldList(body, "tags"),
        metadata: fieldMetadata(body),
        tagsFromPath: fieldBool(body, "tagsFromPath"),
        replace: replaceOpt,
        skipExisting: skipOpt,
        dryRun: fieldBool(body, "dryRun"),
        failOnSkip: fieldBool(body, "failOnSkip"),
        batchSize: fieldInt(body, "batchSize"),
        chunkSize: fieldInt(body, "chunkSize"),
        overlap: fieldInt(body, "overlap"),
        filePassword: fieldValue(body, "filePassword"),
      };

      void runFeedJob(
        job,
        (progress) => runFilesFeed(ks, uploads, opts, req.user.id, ownershipGate(req.user, ks), progress),
        { failOnSkip: opts.failOnSkip, log: req.log },
      );
      return await reply.status(202).send(jobView(job));
    },
  );

  // ---- POST /ks/:alias/feed/url -------------------------------------------------

  app.post(
    "/ks/:alias/feed/url",
    {
      bodyLimit: 1024 * 1024,
      preHandler: [app.authenticate, requireKsFeed],
      schema: {
        tags: ["feed"],
        summary: "Crawl a website and ingest the pages (Editor+ on this ks; the Author role replaces only its own documents) — long-running, answers 202 + jobId immediately",
        description:
          "Same-host crawl via the built-in crawler: sitemap discovery (auto / sitemap-only / robots-only / html-only / CSS selector), " +
          "urlFilter globs, htmlFilter content scoping, maxPages/depth limits, linked md/pdf/docx/doc/epub resources; page metadata gets source_url/crawled_at. " +
          "Page sources are write-once: re-crawling a site whose URLs are already fed answers 202 and the job FAILS naming the conflicts — pass replace: true to re-ingest. " +
          "Writes happen per batch after embeddings exist — never one transaction across the whole crawl . " +
          "Always answers 202 + jobId — poll GET /v1/feeds/{jobId}.",
        params: AliasParamsSchema,
        body: FeedUrlBodySchema,
        response: { 202: FeedJobSchema },
        security: [{ bearerAuth: [] }, { apiKeyAuth: [] }],
      },
    },
    async (req, reply) => {
      const body = req.body;
      const ks = req.ks!;
      const actor = { id: req.user.id, username: req.user.username };
      const job = createFeedJob({ kind: "url", ksId: ks.id, ksAlias: ks.alias, dryRun: body.dryRun, triggeredBy: actor });
      const work = (progress: FeedProgress) =>
        feedUrl(ks, body.url, {
          crawler: body.crawler as CrawlerKind | undefined,
          sitemap: parseSitemapMode(body.sitemap),
          maxPages: body.maxPages,
          depth: body.depth,
          urlFilter: body.urlFilter,
          htmlFilter: body.htmlFilter,
          filePassword: body.filePassword,
          crawlDelay: body.crawlDelay,
          replace: body.replace,
          skipExisting: body.skipExisting,
          dryRun: body.dryRun,
          batchSize: body.batchSize,
          maxLen: body.chunkSize,
          overlap: body.overlap,
          tags: body.tags,
          metadata: body.metadata,
          actorId: req.user.id,
          requireOwnedBy: ownershipGate(req.user, ks),
          progress,
        });
      void runFeedJob(job, work, { failOnSkip: body.failOnSkip, log: req.log });
      return await reply.status(202).send(jobView(job));
    },
  );

  // ---- GET /feeds/:jobId ----------------------------------------------------------

  app.get(
    "/feeds/:jobId",
    {
      preHandler: [app.authenticate],
      schema: {
        tags: ["feed"],
        summary: "Feed job status: running/done/failed, progress %, ETA, per-item state, summary, skipped-file list",
        description: "Visibility follows ks READ access : only callers who can read the job's knowledge source see the job; unknown or invisible jobs answer 404.",
        params: JobIdParamsSchema,
        response: { 200: FeedJobSchema },
        security: [{ bearerAuth: [] }, { apiKeyAuth: [] }],
      },
    },
    async (req) => {
      const job = getFeedJob(req.params.jobId);
      // 404 also for jobs the caller cannot see — no existence leak
      if (!job || !canReadKs(req.user as AuthUser | null, job.ksId)) {
        throw notFound("feed job not found");
      }
      return jobView(job);
    },
  );

  // ---- GET /feeds -----------------------------------------------------------------

  app.get(
    "/feeds",
    {
      preHandler: [app.authenticate],
      schema: {
        tags: ["feed"],
        summary: "Recent feed jobs (newest first) — filtered to ks the caller can read",
        response: { 200: z.array(FeedJobSchema) },
        security: [{ bearerAuth: [] }, { apiKeyAuth: [] }],
      },
    },
    async (req) => {
      const user = req.user as AuthUser | null;
      return listFeedJobs()
        .filter((job) => canReadKs(user, job.ksId))
        .map(jobView);
    },
  );
};

// ---- file feed runner (load + optional title/source overrides + feedDocs) -------

interface FileFeedOpts {
  title?: string;
  sourceName?: string;
  tags?: string[];
  metadata?: Record<string, string>;
  tagsFromPath?: boolean;
  replace?: boolean;
  /** Resume : skip documents whose source already has rows (see FeedDocsOptions). */
  skipExisting?: boolean;
  dryRun?: boolean;
  batchSize?: number;
  chunkSize?: number;
  overlap?: number;
  filePassword?: string;
}

async function runFilesFeed(
  ks: KnowledgeSource,
  uploads: { name: string; buf: Buffer }[],
  opts: FileFeedOpts,
  actorId: string,
  requireOwnedBy: string | undefined,
  progress: FeedProgress,
) {
  const loaded = await loadUploads(
    uploads.map((u) => ({ path: u.name, buf: u.buf })),
    {
      maxLen: opts.chunkSize ?? 1200,
      overlap: opts.overlap ?? 180,
      htmlFilter: undefined,
      filePassword: opts.filePassword,
      // semantics: path tags come from FOLDER walks (zip entries) — plain
      // uploads are flat names with no folder structure to derive tags from;
      // loadFiles applies it per virtual file, so zip entries keep their
      // folder-segment tags while plain parts never grow any
      tagsFromPath: opts.tagsFromPath,
      progress,
    },
  );
  for (const s of loaded.skipped) progress.log(`skipped ${s.path}: ${s.reason}`);
  const totalChars = loaded.docs.reduce((n, d) => n + d.chunks.reduce((m, c) => m + c.content.length, 0), 0);
  progress.setTotals(loaded.docs.length, loaded.skipped.length, totalChars);
  // sourceName/title overrides: apply only when a single document came out of the upload
  const docs = loaded.docs.map((d) => ({
    ...d,
    source: opts.sourceName && loaded.docs.length === 1 ? opts.sourceName : d.source,
    title: opts.title && loaded.docs.length === 1 ? opts.title : d.title,
  }));
  if (opts.sourceName && loaded.docs.length !== 1) {
    progress.log(`sourceName option ignored: ${loaded.docs.length} documents in the upload (per-file names kept)`);
  }
  if (opts.title && loaded.docs.length > 1) progress.log(`title option ignored: ${loaded.docs.length} documents in the upload (per-file titles kept)`);
  const summary = await feedDocs(ks, docs, {
    replace: opts.replace,
    skipExisting: opts.skipExisting,
    dryRun: opts.dryRun,
    batchSize: opts.batchSize,
    tags: opts.tags,
    metadata: opts.metadata,
    actorId,
    requireOwnedBy,
    progress,
  });
  return {
    ...summary,
    skippedExisting: summary.skippedExisting ?? NO_SKIPPED_EXISTING,
    skippedFiles: [...summary.skippedFiles, ...loaded.skipped],
  };
}

export default feedRoutes;