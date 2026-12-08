import path from "node:path";
import AdmZip from "adm-zip";
import { chunkMarkdown, chunkPlain, deriveTextTitle, mdTitle, type Chunk } from "./chunk.js";
import { docToDoc, type OfficeDoc } from "./doc.js";
import { epubFromBuffer, type EpubDoc } from "./epub.js";
import { htmlToMarkdown } from "./html.js";
import { contentHash, type KnowledgeSource } from "../db.js";
import { HttpError, badRequest } from "../util/errors.js";
import { embedBatch } from "./embedding.js";
import { resolveEmbeddingEntry, providerModelName } from "../config.js";
import { pdfToDoc, type PdfDoc } from "./pdf.js";
import { unionTags } from "./text.js";
import type { FeedProgress } from "./progress.js";

// Ingestion pipeline ported from the original ingest.ts  and
// adapted for the API server:
//  - the CLI filesystem walk became VIRTUAL FILES: feed/file uploads (single
//    file or a .zip walked server-side) arrive as {path, buf} pairs, so every
//    conversion/skip rule below is byte-for-byte the upstream logic fed from
//    memory instead of disk;
//  - direct db helpers became an injectable IngestChunkStore — the
//    pg implementation (src/core/entry-store.ts) runs every write inside its
//  own withTransaction (: writes stay short, embeddings never run inside
//    a transaction) and re-checks (source, chunk_index, content_hash) inside
//    the transaction (no unique constraint, app-side idempotency);
//  - the FeedProgress class became the FeedProgress interface
//    (src/core/progress.ts) implemented by the job registry (src/jobs.ts);
//  - gresy adds audit columns: every inserted chunk records the feeding user.
//
// Postgres text/JSONB cannot store NUL — the sanitize path below covers every
// input source, and text files with a NUL byte are treated as binary.
//
// Source names are write-once per ks : feedDocs rejects any
// feed (identical content included) whose source already has rows, unless
// `replace` forces a clean re-ingest. `manual` is the append-only exception.

export const MD_EXT = new Set([".md", ".markdown", ".mdx"]);
export const HTML_EXT = new Set([".html", ".htm", ".xhtml"]);
export const PDF_EXT = new Set([".pdf"]);
export const DOC_EXT = new Set([".doc", ".docx"]);
export const EPUB_EXT = new Set([".epub"]);
export const TEXT_EXT = new Set([
  ".txt", ".text", ".log", ".csv", ".tsv", ".json", ".jsonl", ".yaml", ".yml",
  ".toml", ".ini", ".cfg", ".conf", ".xml", ".rst", ".adoc",
]);
export const CODE_EXT = new Set([
  ".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx", ".py", ".go", ".rs", ".java",
  ".kt", ".kts", ".rb", ".php", ".c", ".h", ".cpp", ".hpp", ".cc", ".cs",
  ".sh", ".bash", ".zsh", ".ps1", ".psm1", ".bat", ".cmd", ".sql", ".css",
  ".scss", ".less", ".vue", ".svelte", ".astro", ".swift", ".scala", ".pl",
  ".lua", ".r", ".dart", ".gradle", ".cmake", ".dockerfile", ".makefile", ".proto", ".graphql",
]);

// Postgres text/JSONB cannot store the NUL character; PDF/EPUB/Word extractors can emit it — strip before ingest
function stripNul(s: string): string {
  return s.replaceAll("\u0000", "");
}

function sanitizeDocMeta(meta: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(meta)) {
    if (typeof value === "string") out[key] = stripNul(value);
    else if (Array.isArray(value) && value.every((v) => typeof v === "string")) out[key] = value.map((v) => stripNul(v as string));
    else out[key] = value;
  }
  return out;
}

/**
 * Column bounds shared by the entry table (`source varchar(1024)`,
 * `title varchar(255)`) and the API. `source` is the write-once idempotency
 * key, so it is never clipped — an over-long source (a pathological URL or
 * zip path) fails its entry loudly instead. `title` is display-only metadata,
 * so an over-long one (crawled `<title>`, PDF/EPUB metadata, a long file stem)
 * is clipped to fit rather than failing the feed.
 */
export const MAX_SOURCE_LEN = 1024;
export const MAX_TITLE_LEN = 255;

function sanitizeDoc(doc: LoadedDoc): LoadedDoc {
  const title = stripNul(doc.title);
  return {
    ...doc,
    title: title.length > MAX_TITLE_LEN ? title.slice(0, MAX_TITLE_LEN) : title,
    chunks: doc.chunks.map((c) => (c.content.includes("\u0000") ? { ...c, content: stripNul(c.content) } : c)),
    metadata: doc.metadata ? sanitizeDocMeta(doc.metadata) : doc.metadata,
  };
}

const SKIP_DIRS = new Set([
  "node_modules", ".git", ".hg", ".svn", "dist", "build", "out", ".next",
  ".nuxt", ".venv", "venv", "__pycache__", ".idea", ".vscode", "target",
  "coverage", ".turbo", ".cache",
]);

// zip-walk extras (gresy): archive metadata folders are never content
const SKIP_ZIP_ENTRY_RE = /(^|\/)(__MACOSX|\.DS_Store)(\/|$)/i;

export interface LoadedDoc {
  source: string;
  title: string;
  chunks: Chunk[];
  metadata?: Record<string, unknown>;
}

export type SkipSeverity = "filtered" | "failed";

export interface SkippedFile {
  path: string;
  reason: string;
  severity: SkipSeverity;
}

/** One input file for the conversion pipeline (upload buffer, zip entry). */
export interface VirtualFile {
  /** Display path — upload basename or zip-relative path (stable per re-feed: it becomes the source). */
  path: string;
  buf: Buffer;
}

export interface LoadResult {
  docs: LoadedDoc[];
  fileCount: number;
  skipped: SkippedFile[];
}

function isAllowed(ext: string): boolean {
  return MD_EXT.has(ext) || HTML_EXT.has(ext) || TEXT_EXT.has(ext) || CODE_EXT.has(ext) || PDF_EXT.has(ext) || DOC_EXT.has(ext) || EPUB_EXT.has(ext);
}

/**
 * tagsFromPath for virtual files (pathTags with the directory root
 * factored out): folder segments + file stem of the relative path.
 */
export function pathTags(relPath: string): string[] | undefined {
  const parts = relPath.split(/[\\/]/).filter((p) => p && p !== "." && p !== "..");
  if (parts.length === 0) return undefined;
  const stem = path.parse(parts[parts.length - 1]!).name;
  const tags = [...parts.slice(0, -1), stem];
  return tags.length > 0 ? tags : undefined;
}

export interface LoadFilesOptions {
  maxLen: number;
  overlap: number;
  htmlFilter?: string;
  filePassword?: string;
  tagsFromPath?: boolean;
  progress?: FeedProgress;
}

/**
 * Convert virtual files into chunked LoadedDocs. The per-file conversion
 * branches (PDF / Word / EPUB / HTML / Markdown / code / plain text) are
 * copied as-is from loadTarget loop — only the file sourcing
 * changed (buffer in, display path out). Skip rules identical: unsupported
 * extension, unreadable/failed conversion, empty text, image-only PDF,
 * binary content (NUL byte), no chunks produced.
 */
export async function loadFiles(files: VirtualFile[], opts: LoadFilesOptions): Promise<LoadResult> {
  const docs: LoadedDoc[] = [];
  const skipped: SkippedFile[] = [];

  for (const file of files) {
    const ext = path.extname(file.path).toLowerCase();
    if (!isAllowed(ext)) {
      skipped.push({ path: file.path, severity: "filtered", reason: `unsupported extension '${ext || "(none)"}'` });
      continue;
    }
    const buf = file.buf;
    let text = "";
    let title = "";
    let docMeta: Record<string, unknown> | undefined;
    let chunks: Chunk[] = [];
    if (PDF_EXT.has(ext)) {
      let pdf: PdfDoc;
      try {
        opts.progress?.status(`converting ${file.path}…`, file.path);
        pdf = await pdfToDoc(new Uint8Array(buf), {
          password: opts.filePassword,
          onProgress: (done, total) => opts.progress?.status(`converting ${file.path} (${done}/${total} pages)`, file.path),
        });
      } catch (err) {
        skipped.push({ path: file.path, severity: "failed", reason: err instanceof Error ? err.message : "PDF parse failed" });
        continue;
      }
      text = pdf.markdown;
      title = pdf.title ?? "";
      if (pdf.pageCount > 0) docMeta = { pdf_pages: pdf.pageCount };
      if (pdf.imageOnlyPages.length > 0) {
        docMeta = { ...docMeta, pdf_image_only_pages: pdf.imageOnlyPages.length };
      }
      if (pdf.author) docMeta = { ...docMeta, author: pdf.author };
      if (!text.trim()) {
        skipped.push({
          path: file.path,
          severity: "failed",
          reason:
            pdf.pageCount > 0 && pdf.imageOnlyPages.length === pdf.pageCount
              ? "image-only PDF (no text layer; likely scanned)"
              : "no extractable text from PDF",
        });
        continue;
      }
      chunks = chunkMarkdown(text, opts);
    } else if (DOC_EXT.has(ext)) {
      let word: OfficeDoc;
      try {
        opts.progress?.status(`converting ${file.path}…`, file.path);
        word = await docToDoc(new Uint8Array(buf), { password: opts.filePassword });
      } catch (err) {
        skipped.push({ path: file.path, severity: "failed", reason: err instanceof Error ? err.message : "Word document parse failed" });
        continue;
      }
      text = word.markdown;
      title = word.title ?? "";
      docMeta = { doc_format: word.format };
      if (word.encrypted) docMeta.doc_encrypted = true;
      if (word.author) docMeta.author = word.author;
      if (word.lang) docMeta.lang = word.lang;
      if (!text.trim()) {
        skipped.push({ path: file.path, severity: "failed", reason: "no extractable text from Word document" });
        continue;
      }
      chunks = word.format === "docx" ? chunkMarkdown(text, opts) : chunkPlain(text, opts);
    } else if (EPUB_EXT.has(ext)) {
      let epub: EpubDoc;
      try {
        opts.progress?.status(`converting ${file.path}…`, file.path);
        epub = await epubFromBuffer(buf, {
          onProgress: (done, total) => opts.progress?.status(`converting ${file.path} (chapter ${done}/${total})`, file.path),
        });
      } catch (err) {
        skipped.push({ path: file.path, severity: "failed", reason: err instanceof Error ? err.message : "EPUB parse failed" });
        continue;
      }
      text = epub.markdown;
      title = epub.title ?? "";
      docMeta = { epub_chapters: epub.chapters };
      if (epub.author) docMeta.author = epub.author;
      if (epub.language) docMeta.lang = epub.language;
      if (epub.encrypted) docMeta.epub_encrypted = true;
      chunks = chunkMarkdown(text, opts);
    } else {
      const raw = buf.toString("utf8");
      if (raw.includes("\u0000")) {
        skipped.push({ path: file.path, severity: "failed", reason: "binary content" });
        continue;
      }
      text = raw;
      if (HTML_EXT.has(ext)) {
        const conv = htmlToMarkdown(raw, { filter: opts.htmlFilter });
        text = conv.markdown;
        title = conv.title ?? "";
        const meta: Record<string, unknown> = {};
        if (conv.description) meta.description = conv.description;
        if (conv.tags?.length) meta.tags = conv.tags;
        if (conv.lang) meta.lang = conv.lang;
        if (conv.author) meta.author = conv.author;
        if (Object.keys(meta).length > 0) docMeta = meta;
      } else if (MD_EXT.has(ext)) {
        title = mdTitle(raw) ?? "";
      }
      if (!text.trim()) {
        skipped.push({
          path: file.path,
          severity: "failed",
          reason: HTML_EXT.has(ext) && !!opts.htmlFilter
            ? `html filter '${opts.htmlFilter}' matched nothing`
            : "empty",
        });
        continue;
      }
      chunks = HTML_EXT.has(ext) || MD_EXT.has(ext)
        ? chunkMarkdown(text, opts)
        : chunkPlain(text, opts);
    }
    if (chunks.length === 0) {
      skipped.push({ path: file.path, severity: "failed", reason: "no chunks produced" });
      continue;
    }
    if (!title) title = path.basename(file.path);
    if (opts.tagsFromPath) {
      const docTags = Array.isArray(docMeta?.tags) ? (docMeta!.tags as string[]) : undefined;
      const merged = unionTags(pathTags(file.path), docTags);
      if (merged) docMeta = { ...docMeta, tags: merged };
    }
    docs.push({ source: file.path, title, chunks, metadata: docMeta });
  }
  return { docs, fileCount: files.length, skipped };
}

// ---- .zip archive walk (feed/file, : "walked like a folder") -------

const ZIP_MAGIC = Buffer.from([0x50, 0x4b, 0x03, 0x04]);

export function looksLikeZip(name: string | undefined, buf: Buffer): boolean {
  const ext = name ? path.extname(name).toLowerCase() : "";
  return ext === ".zip" || (buf.length >= 4 && buf.subarray(0, 4).equals(ZIP_MAGIC));
}

/**
 * Walk a .zip upload server-side like a folder : directory
 * entries and SKIP_DIRS are skipped, entry paths are sanitized
 * against zip-slip (no absolute paths, no `..` escapes), archive metadata
 * (__MACOSX, .DS_Store) is ignored, and encrypted entries (adm-zip cannot
 * decrypt) are reported as failed skips. Allowed extensions carry their
 * bytes into the conversion pipeline; everything else is a "filtered" skip
 * (same rule as walk + loadTarget).
 */
export function unzipToFiles(buf: Buffer, zipName: string): { files: VirtualFile[]; skipped: SkippedFile[]; entryCount: number } {
  const zip = new AdmZip(buf);
  const files: VirtualFile[] = [];
  const skipped: SkippedFile[] = [];
  let entryCount = 0;

  for (const entry of zip.getEntries()) {
    if (entry.isDirectory) continue;
    const entryName = entry.entryName.replace(/\\/g, "/");
    entryCount++;
    const parts = entryName.split("/").filter((p) => p.length > 0);
    if (
      parts.length === 0 ||
      parts.some((p) => p === ".." || p === "." || p.includes(".."))
    ) {
      skipped.push({ path: entryName, severity: "failed", reason: "unsafe zip path" });
      continue;
    }
    if (parts.some((p) => SKIP_DIRS.has(p)) || SKIP_ZIP_ENTRY_RE.test(entryName)) continue;
    const ext = path.extname(entryName).toLowerCase();
    if (!isAllowed(ext)) {
      skipped.push({ path: entryName, severity: "filtered", reason: `unsupported extension '${ext || "(none)"}'` });
      continue;
    }
    // general-purpose bit 0 = encrypted (adm-zip has no decryption support)
    if ((entry.header.flags & 0x1) !== 0) {
      skipped.push({ path: entryName, severity: "failed", reason: "encrypted zip entry (password-protected archives are not supported)" });
      continue;
    }
    files.push({ path: entryName, buf: entry.getData() });
  }
  if (files.length === 0 && skipped.length === 0) {
    skipped.push({ path: zipName, severity: "failed", reason: "empty zip archive" });
  }
  return { files, skipped, entryCount };
}

/**
 * feed/file input handling : a single uploaded file, or a .zip
 * archive walked server-side. The upload's basename / the zip-relative entry
 * paths become the doc `source` — stable across re-feeds so idempotency
 * works.
 */
export async function loadUpload(file: VirtualFile, opts: LoadFilesOptions): Promise<LoadResult> {
  return loadUploads([file], opts);
}

/**
 * Multi-file feed/file input: several uploaded parts in one request. Each
 * part is expanded independently — a .zip part is walked server-side (its
 * entry paths become the sources), every other part converts as a single
 * document whose basename is the source. The merged virtual-file list goes
 * through the same loadFiles conversion/skip rules as the single-upload path,
 * so skip rules are byte-identical.
 */
export async function loadUploads(uploads: VirtualFile[], opts: LoadFilesOptions): Promise<LoadResult> {
  const virtualFiles: VirtualFile[] = [];
  const skipped: SkippedFile[] = [];
  let fileCount = 0;
  for (const upload of uploads) {
    const safeName = path.basename(upload.path).replace(/\\/g, "/").split("/").pop() || "upload";
    if (looksLikeZip(safeName, upload.buf)) {
      const { files, skipped: zipSkipped, entryCount } = unzipToFiles(upload.buf, safeName);
      fileCount += entryCount;
      virtualFiles.push(...files);
      skipped.push(...zipSkipped);
    } else {
      fileCount++;
      virtualFiles.push({ path: safeName, buf: upload.buf });
    }
  }
  if (virtualFiles.length === 0) {
    return { docs: [], fileCount, skipped };
  }
  const loaded = await loadFiles(virtualFiles, opts);
  return {
    docs: loaded.docs,
    fileCount,
    skipped: [...skipped, ...loaded.skipped],
  };
}

// ---- chunk store (gresy: injectable db access, transactions) ------

export interface ChunkInsert {
  source: string;
  title: string;
  chunk_index: number;
  content: string;
  metadata: Record<string, unknown>;
  embedding: number[];
}

/**
 * The db-facing side of feedDocs. The pg implementation
 * (src/core/entry-store.ts) runs each operation inside ONE withTransaction;
 * unit tests inject an in-memory store. Idempotency contract : there is
 * NO unique constraint — the store re-checks (source, chunk_index,
 * content_hash) INSIDE the write transaction and skips survivors it finds
 * unchanged.
 */
export interface IngestChunkStore {
  /** Existing chunk hashes of one source: index -> content_hash (read-only). */
  chunkHashes(ks: KnowledgeSource, source: string): Promise<Map<number, string>>;
  /**
   * Write-once guard : the subset of these source names that already have
   * rows in the ks. Read-only; called once per feed batch (never per doc).
   * Optional so the in-memory test stores keep working; feedDocs treats a
   * missing implementation as "nothing exists".
   */
  sourcesExist?(ks: KnowledgeSource, sources: string[]): Promise<Set<string>>;
  /**
   * created_by owner sets of the requested sources — source -> the distinct
   * created_by values its rows carry (empty set = no rows). Backs the Author
   * ownership rule (, pre-flight).
   */
  sourceOwners?(ks: KnowledgeSource, sources: string[]): Promise<Map<string, Set<string | null>>>;
  /** Insert new rows after the in-txn idempotency check. */
  insertNew(ks: KnowledgeSource, rows: ChunkInsert[], actorId: string): Promise<{ inserted: number; unchanged: number }>;
  /**
   * replace: delete all rows of the source, then insert the new ones — one txn.
   * requireOwnedBy re-checks ownership INSIDE the transaction (any row whose
   * created_by differs → 403 sourceOwnershipError, rollback, no writes).
   */
  replaceSource(
    ks: KnowledgeSource,
    source: string,
    rows: ChunkInsert[],
    actorId: string,
    opts?: { requireOwnedBy?: string },
  ): Promise<{ inserted: number; deleted: number }>;
}

// ---- FeedSummary (: inserted / unchanged / skipped) -------------

export interface FeedSummary {
  documents: number;
  chunks: number;
  inserted: number;
  /** chunks skipped because (source, chunk_index, content_hash) was unchanged */
  unchanged: number;
  /** files/pages skipped (unsupported, failed conversion, filtered, …) */
  skipped: number;
  /** skipExisting only: whole documents skipped because their source already had rows (never re-ingested or re-embedded). Optional: legacy call sites may omit it — consumers default it to 0. */
  readonly skippedExisting?: number;
  /** chars inserted (0 on dryRun) */
  chars: number;
  deletedForReplace: number;
  dryRun: boolean;
  /** dryRun only: chunks that WOULD have been embedded + written */
  wouldInsert?: number;
  skippedFiles: SkippedFile[];
}

/** The skippedExisting default for summaries produced without the resume partition. */
export const NO_SKIPPED_EXISTING = 0;

export interface FeedDocsOptions {
  replace?: boolean;
  /**
   * Resume : every document whose source already has rows in the ks is
   * skipped WHOLE — no re-ingest, no re-embedding — and only the missing ones
   * are fed. The write-once pre-flight never sees the skipped sources (they
   * are the point), so a failed crawl/zip feed can simply be re-run and
   * continues where it stopped. `replace` wins when both are set.
   */
  skipExisting?: boolean;
  dryRun?: boolean;
  batchSize?: number;
  tags?: string[];
  metadata?: Record<string, unknown>;
  /** The feeding user (entry created_by + the ks row's updated_by/updated_at — ). */
  actorId: string;
  /**
   * Author-role ownership gate : when set, every existing source
   * the feed would touch must be owned by this user id — replace and removal
   * are per-author. Checked in the pre-flight (403 before embedding) and again
   * inside the write transaction (entry store). Unset = unrestricted (Editor+).
   */
  requireOwnedBy?: string;
  /** Embedder override for tests; default embeds via the ks's own provider. */
  embed?: (inputs: string[], onProgress?: (done: number, total: number) => void) => Promise<number[][]>;
  /** Chunk-store override for tests; default is the pg store. */
  store?: IngestChunkStore;
  progress?: FeedProgress;
}

const DOC_CONCURRENCY = 3;

/**
 * The write-once conflict error : a source name already fed into the ks
 * cannot be fed again — identical content included — unless `replace: true`
 * forces a clean re-ingest. 400, message names the source and the remedy.
 */
export function sourceConflictError(source: string, count?: number): HttpError {
  const suffix = count !== undefined && count > 1 ? ` (+${count - 1} more)` : "";
  return new HttpError(
    400,
    `document already exists: source '${source}'${suffix} is already fed into this ks — ` +
      "source names are write-once; pass replace: true to override",
  );
}

/**
 * The ownership conflict for the Author role : an Author may only
 * re-ingest or remove the documents it created. 403, message names the source;
 * the same rule is re-checked inside the write transaction (entry store
 * requireOwnedBy) so a race can never clobber another user's rows.
 */
export function sourceOwnershipError(source: string, count?: number): HttpError {
  const suffix = count !== undefined && count > 1 ? ` (+${count - 1} more)` : "";
  return new HttpError(
    403,
    `document '${source}'${suffix} belongs to another user — the Author role can only replace or remove documents it created`,
  );
}

/** Source names (sorted) whose rows were not all created by actorId. */
function nonOwnedSources(owners: Map<string, Set<string | null>>, actorId: string): string[] {
  const out: string[] = [];
  for (const [source, set] of owners) {
    if (set.size === 0) continue;
    const mine = set.size === 1 && set.has(actorId);
    if (!mine) out.push(source);
  }
  return out.sort();
}

/**
 * Pre-flight of the write-once rule : with no `replace`, every doc source
 * that already has rows in the ks rejects the WHOLE feed before anything is
 * embedded or written (zip/crawl batches fail loudly naming the conflicts;
 * single-document feeds surface the same error). Runs after sanitizeDoc so
 * the compared names are the stored ones, and before the concurrent embed
 * phase. Every source is guarded (there is no append-only exception), replace
 * skips the check by design, and dryRun still guards: parsing is free, writes
 * are rejected.
 *
 * Accepted race (documented, same as ): two concurrent feeds of the
 * same brand-new name can both pass this check and double-insert; the
 * in-txn idempotency re-check covers only identical content. A cheap DB-side
 * fix would be a unique (source, chunk_index, content_hash) index — left out
 * to stay -parity on the table shape.
 */
async function assertSourcesFree(ks: KnowledgeSource, docs: LoadedDoc[], opts: FeedDocsOptions, store: IngestChunkStore): Promise<void> {
  if (opts.replace || store.sourcesExist === undefined) return;
  const wanted = [...new Set(docs.map((d) => d.source.trim()).filter((s) => s))];
  if (wanted.length === 0) return;
  const existing = await store.sourcesExist(ks, wanted);
  const conflicts = wanted.filter((s) => existing.has(s));
  if (conflicts.length > 0) {
    throw sourceConflictError(conflicts[0]!, conflicts.length);
  }
}

/**
 * Ownership pre-flight for the Author role, the replace-side twin of
 * assertSourcesFree: for non-dryRun, replace-only callers an existing source
 * whose rows were not all created by actorId rejects the WHOLE feed with 403
 * before anything is embedded. Only consulted when the caller is an Author
 * (handlers pass requireOwnedBy=actorId); the store re-checks inside the write
 * transaction (TOCTOU-safe). dryRun writes nothing, so it is never blocked here
 * — its output is free to produce and nothing it previews can be adopted.
 */
async function assertSourcesOwned(
  ks: KnowledgeSource,
  docs: LoadedDoc[],
  opts: FeedDocsOptions,
  store: IngestChunkStore,
): Promise<void> {
  const requireOwnedBy = opts.requireOwnedBy;
  if (requireOwnedBy === undefined || store.sourceOwners === undefined) return;
  if (opts.dryRun) return;
  const wanted = [...new Set(docs.map((d) => d.source.trim()).filter((s) => s))];
  if (wanted.length === 0) return;
  const conflicts = nonOwnedSources(await store.sourceOwners(ks, wanted), requireOwnedBy);
  if (conflicts.length > 0) throw sourceOwnershipError(conflicts[0]!, conflicts.length);
}

function docChars(docs: LoadedDoc[]): number {
  let n = 0;
  for (const d of docs) for (const c of d.chunks) n += c.content.length;
  return n;
}

/** Default embedder (v3): resolved from the config embeddingModels registry by the ks's stamped logical model name. */
export function ksEmbedder(ks: KnowledgeSource, batchSize: number): (inputs: string[], onProgress?: (done: number, total: number) => void) => Promise<number[][]> {
  const entry = resolveEmbeddingEntry(ks.embedding_model);
  const cfg = { provider: entry.provider, url: entry.url, apiKey: entry.apiKey || null };
  return (inputs, onProgress) =>
    embedBatch(cfg, providerModelName(entry), inputs, { expectedDim: ks.embedding_dim, batchSize, onProgress });
}

/**
 * Feed loaded documents into a ks: idempotent re-feed (unchanged chunks
 * skipped), `replace` clean re-ingest, `dryRun` parse+chunk only, 3 documents
 * in flight , embeddings batched (batchSize, default 32), dimension
 * mismatch fails loudly (embedBatch expectedDim), per-chunk created_at via
 * the DB default, audit columns from actorId.
 */
export async function feedDocs(
  ks: KnowledgeSource,
  docs: LoadedDoc[],
  opts: FeedDocsOptions,
): Promise<FeedSummary> {
  const progress = opts.progress;
  const batchSize = opts.batchSize ?? 32;
  const baseMeta = { ...(opts.metadata ?? {}) };
  const cliTags = opts.tags && opts.tags.length > 0 ? opts.tags : undefined;
  const embed = opts.embed ?? ksEmbedder(ks, batchSize);
  const store = opts.store ?? (await import("./entry-store.js")).dbChunkStore;
  // strip NULs here so every caller (files, scrape, crawl, manual text) is covered
  docs = docs.map(sanitizeDoc);
  // a stored title is never empty: file feeds carry no title for plain text
  // ('' from the extractor), so fall back to the first chunk's first heading/
  // line (≤ 80 chars), then to the source name.
  docs = docs.map((d) =>
    d.title.trim()
      ? d
      : { ...d, title: deriveTextTitle(d.chunks[0]?.content ?? "") || d.source },
  );
 // resume partition (skipExisting): documents whose source already has
  // rows leave the pipeline BEFORE the write-once guard — they keep their
  // stored chunks and are never re-embedded, only missing sources are fed
  // (replace wins when both are set). The callers' setTotals counted every
  // document, so a filtered feed re-announces the pending-only totals.
  let skippedExisting = 0;
  if (opts.skipExisting && !opts.replace && store.sourcesExist !== undefined && docs.length > 0) {
    const wanted = [...new Set(docs.map((d) => d.source.trim()).filter((s) => s))];
    const existing = await store.sourcesExist(ks, wanted);
    if (existing.size > 0) {
      const pending = docs.filter((d) => !existing.has(d.source.trim()));
      skippedExisting = docs.length - pending.length;
      if (skippedExisting > 0) {
        docs = pending;
        progress?.log(`resume: ${skippedExisting} document(s) already fed — skipped without re-embedding`);
        progress?.setTotals(docs.length, skippedExisting, docChars(docs));
      }
    }
  }
  // write-once guard before any embedding or write — a conflict rejects
  // the whole feed with 400 `document already exists` unless replace: true.
  // Runs against the effective store (opts.store or the pg one) so both real
  // feeds and store-injected calls are guarded. The ownership guard (,
  // Author role) follows for replace feeds. skipExisting already removed the
  // existing sources above, so the guard only sees genuinely new names.
  await assertSourcesFree(ks, docs, opts, store);
  await assertSourcesOwned(ks, docs, opts, store);

  let deletedForReplace = 0;
  let unchanged = 0;
  let inserted = 0;
  let insertedChars = 0;
  let wouldInsert = 0;
  let announcedEmbed = false;

  const processDoc = async (doc: LoadedDoc): Promise<void> => {
    const file = progress?.startFile(
      doc.source,
      doc.chunks.length,
      doc.chunks.reduce((n, c) => n + c.content.length, 0),
    );
    // read `existing` after deleting on replace; gresy reads it first
    // (it is only an optimization to avoid embedding unchanged chunks) and
    // defers all writes — including the replace-delete — to the store's
    // transaction. dryRun therefore touches nothing .
    const existing = await store.chunkHashes(ks, doc.source);
    const meta: Record<string, unknown> = { ...baseMeta, ...(doc.metadata ?? {}) };
    const docTags = Array.isArray(meta.tags) ? (meta.tags as string[]) : undefined;
    const merged = unionTags(cliTags, docTags);
    if (merged) meta.tags = merged;
    const todo: Chunk[] = [];
    for (const chunk of doc.chunks) {
      if (!opts.replace && existing.get(chunk.index) === contentHash(chunk.content)) {
        unchanged++;
        file?.handled(1, chunk.content.length);
        continue;
      }
      todo.push(chunk);
    }
    if (todo.length === 0) return;
    if (opts.dryRun) {
      wouldInsert += todo.length;
      for (const chunk of todo) file?.handled(1, chunk.content.length);
      return;
    }
    if (!announcedEmbed) {
      announcedEmbed = true;
      const entry = resolveEmbeddingEntry(ks.embedding_model);
      progress?.log(`Embedding with ${ks.embedding_model} (provider model '${providerModelName(entry)}') at ${entry.url} ...`);
    }
    const contents = todo.map((c) => c.content);
    const charLens = contents.map((c) => c.length);
    let reported = 0;
    const embeddings = await embed(contents, (done) => {
      const delta = done - reported;
      if (delta <= 0) return;
      let chars = 0;
      for (let i = reported; i < done; i++) chars += charLens[i]!;
      reported = done;
      file?.handled(delta, chars);
    });
    const rows: ChunkInsert[] = todo.map((chunk, i) => ({
      source: doc.source,
      title: doc.title,
      chunk_index: chunk.index,
      content: chunk.content,
      metadata: meta,
      embedding: embeddings[i]!,
    }));
    if (opts.replace) {
      const res = await store.replaceSource(ks, doc.source, rows, opts.actorId, { requireOwnedBy: opts.requireOwnedBy });
      inserted += res.inserted;
      deletedForReplace += res.deleted;
    } else {
      const res = await store.insertNew(ks, rows, opts.actorId);
      inserted += res.inserted;
      unchanged += res.unchanged; // raced inserts re-checked inside the txn
    }
    for (const n of charLens) insertedChars += n;
  };

  let cursor = 0;
  let firstError: unknown;
  const runWorker = async (): Promise<void> => {
    while (firstError === undefined) {
      const index = cursor++;
      if (index >= docs.length) return;
      const doc = docs[index]!;
      try {
        await processDoc(doc);
      } catch (err) {
        if (err instanceof Error) err.message = `failed to ingest '${doc.source}': ${err.message}`;
        firstError ??= err;
        return;
      }
    }
  };
  const workerCount = Math.min(DOC_CONCURRENCY, docs.length);
  await Promise.all(Array.from({ length: workerCount }, () => runWorker()));

  if (firstError !== undefined) {
    progress?.close();
    throw firstError;
  }
  progress?.finish();
  return {
    documents: docs.length,
    chunks: docs.reduce((n, d) => n + d.chunks.length, 0),
    inserted,
    unchanged,
    skipped: 0,
    ...(skippedExisting > 0 ? { skippedExisting } : {}),
    chars: insertedChars,
    deletedForReplace,
    dryRun: opts.dryRun ?? false,
    ...(opts.dryRun ? { wouldInsert } : {}),
    skippedFiles: [],
  };
}

// ---- manual text (feed/text) -----------------------------------------------

export interface FeedTextOptions extends Omit<FeedDocsOptions, "progress"> {
  /** Write-once source key (required): the idempotency handle for the text. */
  sourceName: string;
  title?: string;
  maxLen?: number;
  overlap?: number;
  progress?: FeedProgress;
}

/**
 * Manual text entry : a required `sourceName` (write-once like every other
 * feed — re-feeding it without `replace` answers 400 document already exists),
 * auto-title from the first heading/line (≤ 80 chars) when no title is given,
 * chunked as Markdown.
 */
export async function feedText(
  ks: KnowledgeSource,
  text: string,
  opts: FeedTextOptions,
): Promise<FeedSummary> {
  const source = opts.sourceName.trim();
  if (!source) throw badRequest("sourceName is required");
  if (source.length > MAX_SOURCE_LEN) throw badRequest(`sourceName exceeds ${MAX_SOURCE_LEN} chars`);
  const title = opts.title?.trim() || deriveTextTitle(text) || source;
  const chunks = chunkMarkdown(text, { maxLen: opts.maxLen ?? 1200, overlap: opts.overlap ?? 180 });
  const doc: LoadedDoc = { source, title, chunks };
  const progress = opts.progress;
  progress?.setTotals(1, 0, docChars([doc]));
  return feedDocs(ks, [doc], {
    replace: opts.replace,
    dryRun: opts.dryRun,
    batchSize: opts.batchSize,
    tags: opts.tags,
    metadata: opts.metadata,
    actorId: opts.actorId,
    // Author ownership gate — carried through like every other feed option
    requireOwnedBy: opts.requireOwnedBy,
    embed: opts.embed,
    store: opts.store,
    progress,
  });
}
