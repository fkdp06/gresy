// Copied from src/scrape.ts — website crawling with
// crawlee (same-host only, sitemap modes, urlFilter/htmlFilter globs and CSS
// selector scoping, linked md/pdf/docx/doc/epub resources). Adapted: the CLI
// progress-bar class became the FeedProgress interface (src/core/progress.ts,
// implemented by src/jobs.ts), the temp storage dir is gresy-scoped, and db
// types come from the gresy db module. Progress callbacks update job state.

import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import {
  CheerioCrawler,
  PlaywrightCrawler,
  PuppeteerCrawler,
  Request as CrawleeRequest,
  type RequestOptions,
  RequestQueue,
  RobotsTxtFile,
  Sitemap,
  constructGlobObjectsFromGlobs,
  log,
} from "crawlee";
import { GotScrapingHttpClient } from "@crawlee/got-scraping-client";
import { chunkMarkdown, chunkPlain, mdTitle } from "./chunk.js";
import { docToDoc } from "./doc.js";
import { epubFromBuffer } from "./epub.js";
import { extractPage, type ExtractedPage } from "./html.js";
import { feedDocs, NO_SKIPPED_EXISTING, type FeedSummary, type LoadedDoc, type SkippedFile } from "./ingest.js";
import { pdfToDoc } from "./pdf.js";
import { unionTags } from "./text.js";
import { NullFeedProgress } from "./progress.js";
import type { FeedProgress } from "./progress.js";
import type { KnowledgeSource } from "../db.js";

export type CrawlerKind = "auto" | "crawlee" | "playwright" | "puppeteer";

export const CRAWLER_KINDS: CrawlerKind[] = ["auto", "crawlee", "playwright", "puppeteer"];

export type SitemapMode =
  | { kind: "auto" }
  | { kind: "sitemap-only" }
  | { kind: "robots-only" }
  | { kind: "html-only" }
  | { kind: "selector"; selector: string };

export function parseSitemapOption(value: string): SitemapMode {
  const trimmed = value.trim();
  if (!trimmed) {
    throw new Error("invalid --sitemap '': use auto, sitemap-only, robots-only, html-only or a CSS selector");
  }
  const key = trimmed.toLowerCase();
  if (key === "auto") return { kind: "auto" };
  if (key === "sitemap-only") return { kind: "sitemap-only" };
  if (key === "robots-only") return { kind: "robots-only" };
  if (key === "html-only") return { kind: "html-only" };
  return { kind: "selector", selector: trimmed };
}

const BINARY_LINK_RE =
  /\.(css|js|mjs|cjs|map|png|jpe?g|gif|svg|webp|avif|ico|bmp|tiff?|woff2?|ttf|otf|eot|zip|gz|tgz|tar|rar|7z|bz2|xz|zst|mp3|mp4|m4a|webm|mov|avi|wmv|flv|xlsx?|pptx?|odt|ods|odp|rtf|dmg|exe|msi|apk|iso|bin|wasm|deb|rpm)(\?.*)?$/i;

const PDF_URL_RE = /\.pdf(\?|#|$)/i;

const DOC_URL_RE = /\.docx?(\?|#|$)/i;

const EPUB_URL_RE = /\.epub(\?|#|$)/i;

interface CrawlOptions {
  crawler: CrawlerKind;
  maxPages: number;
  depth: number;
  maxLen: number;
  overlap: number;
  tags?: string[];
  urlFilter?: string[];
  htmlFilter?: string;
  filePassword?: string;
  log: (msg: string) => void;
  sitemap?: SitemapMode;
  /** Politeness throttle: minimum gap between crawl HTTP requests in ms (default 0 = off). */
  crawlDelay?: number;
  progress?: FeedProgress;
  /** The feeding user (audit columns, gresy ) — handed to feedDocs. */
  actorId: string;
}

interface RunOptions extends CrawlOptions {
  followLinks: boolean;
  linkSelector?: string;
  selectorStats: { hits: number; misses: number };
  filterStats: { hits: number; misses: number };
}

export interface CrawlResult {
  docs: LoadedDoc[];
  skipped: SkippedFile[];
}

interface PageDeps {
  maxLen: number;
  overlap: number;
  cliTags?: string[];
  urlFilter?: string[];
  htmlFilter?: string;
  filePassword?: string;
  followLinks?: boolean;
  linkSelector?: string;
  selectorStats: { hits: number; misses: number };
  filterStats: { hits: number; misses: number };
  progress?: FeedProgress;
  /** The feeding user (audit columns, gresy ) — handed to feedDocs. */
  actorId: string;
}

process.env.CRAWLEE_STORAGE_DIR ??= mkdtempSync(path.join(tmpdir(), "gresy-crawl-"));

async function freshQueue(): Promise<RequestQueue> {
  return RequestQueue.open(`gresy-${randomUUID()}`);
}

function normalizeSeedUrl(seed: string): string {
  let url: URL;
  try {
    url = new URL(seed.trim());
  } catch {
    throw new Error(`invalid URL '${seed}'`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error(`unsupported URL protocol '${url.protocol.replace(":", "")}' (use http or https)`);
  }
  url.hash = "";
  return normalizeSourceUrl(url.toString());
}

const SESSION_PARAMS = new Set(["sid", "phpsessid", "session_id", "session"]);

/** Normalize a crawled URL into the idempotent source key: drop #hash and
 * session parameters (phpBB sid, PHP session ids) so a re-crawl of the same
 * page maps to the same write-once source name. Everything else (query args
 * like f= / t= / start=, paths) is preserved verbatim. */
export function normalizeSourceUrl(url: string): string {
  try {
    const u = new URL(url);
    u.hash = "";
    for (const p of [...u.searchParams.keys()]) {
      if (SESSION_PARAMS.has(p.toLowerCase())) u.searchParams.delete(p);
    }
    return u.toString();
  } catch {
    return url;
  }
}

function responseStatus(response: unknown): number | undefined {
  if (!response || typeof response !== "object") return undefined;
  const res = response as { status?: unknown; statusCode?: unknown };
  if (typeof res.status === "number") return res.status;
  if (typeof res.status === "function") {
    const value = (res.status as () => unknown)();
    return typeof value === "number" ? value : undefined;
  }
  if (typeof res.statusCode === "number") return res.statusCode;
  return undefined;
}

function toText(body: string | Buffer): string {
  return typeof body === "string" ? body : body.toString("utf-8");
}

function titleFor(url: string, fallback?: string): string {
  const trimmed = fallback?.trim();
  if (trimmed) return trimmed;
  try {
    const segment = new URL(url).pathname.split("/").filter(Boolean).pop();
    const name = segment ? decodeURIComponent(segment) : "";
    return name || url;
  } catch {
    return url;
  }
}

function buildDoc(
  url: string,
  kind: "html" | "md" | "plain",
  text: string,
  page: ExtractedPage | undefined,
  deps: PageDeps,
): LoadedDoc | undefined {
  const chunkOpts = { maxLen: deps.maxLen, overlap: deps.overlap };
  const chunks = kind === "plain" ? chunkPlain(text, chunkOpts) : chunkMarkdown(text, chunkOpts);
  if (chunks.length === 0) return undefined;
  const title = kind === "html"
    ? titleFor(url, page?.title)
    : kind === "md"
      ? mdTitle(text) ?? titleFor(url)
      : titleFor(url);
  const metadata: Record<string, unknown> = { source_url: url, crawled_at: new Date().toISOString() };
  if (page?.description) metadata.description = page.description;
  if (page?.author) metadata.author = page.author;
  if (page?.lang) metadata.lang = page.lang;
  const tags = unionTags(page?.tags, deps.cliTags);
  if (tags) metadata.tags = tags;
  return { source: normalizeSourceUrl(url), title, chunks, metadata };
}

function dedupeDocs(docs: LoadedDoc[]): LoadedDoc[] {
  const bySource = new Map<string, LoadedDoc>();
  for (const doc of docs) {
    if (!bySource.has(doc.source)) bySource.set(doc.source, doc);
  }
  return [...bySource.values()];
}

interface PdfBuildResult {
  doc?: LoadedDoc;
  reason?: string;
}

async function buildPdfDoc(url: string, data: Uint8Array, deps: PageDeps): Promise<PdfBuildResult> {
  try {
    deps.progress?.status(`converting ${url}…`, url);
    const pdf = await pdfToDoc(data, {
      password: deps.filePassword,
      onProgress: (done, total) => deps.progress?.status(`converting ${url} (${done}/${total} pages)`, url),
    });
    if (!pdf.markdown.trim()) {
      const reason =
        pdf.pageCount > 0 && pdf.imageOnlyPages.length === pdf.pageCount
          ? "image-only PDF (no text layer; likely scanned)"
          : "no extractable text from PDF";
      return { reason };
    }
    const chunks = chunkMarkdown(pdf.markdown, { maxLen: deps.maxLen, overlap: deps.overlap });
    if (chunks.length === 0) return { reason: "no chunks produced" };
    const metadata: Record<string, unknown> = { source_url: url, crawled_at: new Date().toISOString() };
    if (pdf.pageCount > 0) metadata.pdf_pages = pdf.pageCount;
    if (pdf.imageOnlyPages.length > 0) metadata.pdf_image_only_pages = pdf.imageOnlyPages.length;
    if (pdf.author) metadata.author = pdf.author;
    const tags = unionTags(undefined, deps.cliTags);
    if (tags) metadata.tags = tags;
    return { doc: { source: url, title: pdf.title?.trim() || titleFor(url), chunks, metadata } };
  } catch (err) {
    return { reason: err instanceof Error ? err.message : "PDF parse failed" };
  }
}

interface EpubBuildResult {
  doc?: LoadedDoc;
  reason?: string;
}

async function buildEpubDoc(url: string, data: Uint8Array, deps: PageDeps): Promise<EpubBuildResult> {
  try {
    deps.progress?.status(`converting ${url}…`, url);
    const epub = await epubFromBuffer(data, {
      onProgress: (done, total) => deps.progress?.status(`converting ${url} (chapter ${done}/${total})`, url),
    });
    if (!epub.markdown.trim()) {
      return {
        reason: epub.encrypted
          ? "DRM-protected EPUB (encryption.xml; no readable text)"
          : "no extractable text from EPUB",
      };
    }
    const chunks = chunkMarkdown(epub.markdown, { maxLen: deps.maxLen, overlap: deps.overlap });
    if (chunks.length === 0) return { reason: "no chunks produced" };
    const metadata: Record<string, unknown> = {
      source_url: url,
      crawled_at: new Date().toISOString(),
      epub_chapters: epub.chapters,
    };
    if (epub.author) metadata.author = epub.author;
    if (epub.language) metadata.lang = epub.language;
    if (epub.encrypted) metadata.epub_encrypted = true;
    const tags = unionTags(undefined, deps.cliTags);
    if (tags) metadata.tags = tags;
    return { doc: { source: url, title: epub.title?.trim() || titleFor(url), chunks, metadata } };
  } catch (err) {
    return { reason: err instanceof Error ? err.message : "EPUB parse failed" };
  }
}

function shortReason(err: Error): string {
  const message = (err?.message ?? String(err)).replace(/\s+/g, " ").trim();
  const contentType = /served Content-Type ([^,\s]+),/.exec(message);
  if (contentType) return `unsupported content-type '${contentType[1]}'`;
  return message.slice(0, 200);
}

interface WordBuildResult {
  doc?: LoadedDoc;
  reason?: string;
}

async function buildDocDoc(url: string, data: Uint8Array, deps: PageDeps): Promise<WordBuildResult> {
  try {
    deps.progress?.status(`converting ${url}…`, url);
    const word = await docToDoc(data, { password: deps.filePassword });
    if (!word.markdown.trim()) {
      return { reason: "no extractable text from Word document" };
    }
    const chunkOpts = { maxLen: deps.maxLen, overlap: deps.overlap };
    const chunks = word.format === "docx"
      ? chunkMarkdown(word.markdown, chunkOpts)
      : chunkPlain(word.markdown, chunkOpts);
    if (chunks.length === 0) return { reason: "no chunks produced" };
    const metadata: Record<string, unknown> = {
      source_url: url,
      crawled_at: new Date().toISOString(),
      doc_format: word.format,
    };
    if (word.encrypted) metadata.doc_encrypted = true;
    if (word.author) metadata.author = word.author;
    if (word.lang) metadata.lang = word.lang;
    const tags = unionTags(undefined, deps.cliTags);
    if (tags) metadata.tags = tags;
    return { doc: { source: url, title: word.title?.trim() || titleFor(url), chunks, metadata } };
  } catch (err) {
    return { reason: err instanceof Error ? err.message : "Word document parse failed" };
  }
}

interface CrawlSink {
  docs: LoadedDoc[];
  skipped: SkippedFile[];
  shellUrls?: string[];
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

async function crawlWithCheerio(
  queue: RequestQueue,
  seedUrls: string[],
  opts: RunOptions,
  sink: CrawlSink,
): Promise<void> {
  const crawler = new CheerioCrawler({
    requestQueue: queue,
    // v4 default client is impit; keep got-scraping's browser-like TLS/HTTP2
    // fingerprinting so the crawl behavior matches pre-v4 gresy
    httpClient: new GotScrapingHttpClient(),
    maxConcurrency: opts.crawlDelay ? 1 : undefined,
    preNavigationHooks: opts.crawlDelay
      ? [async () => { await sleep(opts.crawlDelay!); }]
      : [],
    maxRequestsPerCrawl: Math.max(1, opts.maxPages),
    maxCrawlDepth: Math.max(0, opts.depth),
    additionalMimeTypes: ["text/plain", "text/markdown", "application/pdf", "application/msword", "application/vnd.openxmlformats-officedocument.wordprocessingml.document", "application/epub+zip", "application/zip", "application/octet-stream"],
    async requestHandler(ctx) {
      const { request, response, contentType, body, $ } = ctx;
      const url = request.loadedUrl ?? request.url;
      const status = responseStatus(response);
      if (status === undefined || status < 200 || status >= 300) {
        sink.skipped.push({ path: url, severity: "failed", reason: status === undefined ? "no HTTP response" : `HTTP ${status}` });
        return;
      }
      const type = contentType?.type ?? "";
      if (type === "text/html" || type === "application/xhtml+xml") {
        const html = typeof body === "string" ? body : toText(body as Buffer);
        const page = extractPage(html, { filter: opts.htmlFilter });
        if (page.likelyShell) {
          sink.shellUrls?.push(url);
          sink.skipped.push({ path: url, severity: "failed", reason: "likely JS-rendered shell" });
          return;
        }
        // discover links even from pages the htmlFilter will reject (e.g. forum listing pages)
        if (opts.followLinks !== false) {
          const selector = opts.linkSelector;
          if (selector) {
            if ($(selector).length > 0) {
              opts.selectorStats.hits += 1;
              await ctx.enqueueLinks({
                selector,
                strategy: "same-hostname",
                exclude: [BINARY_LINK_RE],
                include: opts.urlFilter,
                transformRequestFunction: (req) => {
                  const normalized = normalizeSourceUrl(req.url);
                  return { ...req, url: normalized, uniqueKey: normalized };
                },
              });
            } else {
              opts.selectorStats.misses += 1;
            }
          } else {
            await ctx.enqueueLinks({
              strategy: "same-hostname",
              exclude: [BINARY_LINK_RE],
              include: opts.urlFilter,
              transformRequestFunction: (req) => {
                const normalized = normalizeSourceUrl(req.url);
                return { ...req, url: normalized, uniqueKey: normalized };
              },
            });
          }
        }
        if (opts.htmlFilter) {
          if (page.filterMatched) {
            opts.filterStats.hits += 1;
          } else {
            opts.filterStats.misses += 1;
            sink.skipped.push({ path: url, severity: "filtered", reason: `html filter '${opts.htmlFilter}' matched nothing` });
            return;
          }
        }
        if (!page.markdown.trim()) {
          sink.skipped.push({ path: url, severity: "failed", reason: "empty" });
          return;
        }
        const doc = buildDoc(url, "html", page.markdown, page, sinkDeps(opts));
        if (!doc) {
          sink.skipped.push({ path: url, severity: "failed", reason: "no chunks produced" });
          return;
        }
        sink.docs.push(doc);
      } else if (type === "text/markdown") {
        const doc = buildDoc(url, "md", toText(body as Buffer), undefined, sinkDeps(opts));
        if (!doc) {
          sink.skipped.push({ path: url, severity: "failed", reason: "no chunks produced" });
          return;
        }
        sink.docs.push(doc);
      } else if (type === "text/plain") {
        const doc = buildDoc(url, "plain", toText(body as Buffer), undefined, sinkDeps(opts));
        if (!doc) {
          sink.skipped.push({ path: url, severity: "failed", reason: "no chunks produced" });
          return;
        }
        sink.docs.push(doc);
      } else if (type === "application/pdf") {
        const data = typeof body === "string"
          ? new TextEncoder().encode(body)
          : new Uint8Array(body as Buffer);
        const { doc, reason } = await buildPdfDoc(url, data, sinkDeps(opts));
        if (reason || !doc) {
          sink.skipped.push({ path: url, severity: "failed", reason: reason ?? "PDF produced no document" });
          return;
        }
        sink.docs.push(doc);
      } else if (type === "application/msword" || type === "application/vnd.openxmlformats-officedocument.wordprocessingml.document") {
        const data = typeof body === "string"
          ? new TextEncoder().encode(body)
          : new Uint8Array(body as Buffer);
        const { doc, reason } = await buildDocDoc(url, data, sinkDeps(opts));
        if (reason || !doc) {
          sink.skipped.push({ path: url, severity: "failed", reason: reason ?? "Word document produced no document" });
          return;
        }
        sink.docs.push(doc);
      } else if (type === "application/epub+zip" || type === "application/zip") {
        const data = typeof body === "string"
          ? new TextEncoder().encode(body)
          : new Uint8Array(body as Buffer);
        const { doc, reason } = await buildEpubDoc(url, data, sinkDeps(opts));
        if (reason || !doc) {
          sink.skipped.push({ path: url, severity: "failed", reason: reason ?? "EPUB produced no document" });
          return;
        }
        sink.docs.push(doc);
      } else if (type === "application/octet-stream") {
        // servers often mislabel doc/docx as octet-stream; docToDoc sniffs the real format.
        // .epub URLs get the epub parser instead (also commonly mislabeled)
        const data = typeof body === "string"
          ? new TextEncoder().encode(body)
          : new Uint8Array(body as Buffer);
        if (EPUB_URL_RE.test(url)) {
          const { doc, reason } = await buildEpubDoc(url, data, sinkDeps(opts));
          if (reason || !doc) {
            sink.skipped.push({ path: url, severity: "failed", reason: reason ?? "EPUB produced no document" });
            return;
          }
          sink.docs.push(doc);
          return;
        }
        const { doc, reason } = await buildDocDoc(url, data, sinkDeps(opts));
        if (reason || !doc) {
          sink.skipped.push({ path: url, severity: "failed", reason: reason ?? "Word document produced no document" });
          return;
        }
        sink.docs.push(doc);
      } else {
        sink.skipped.push({ path: url, severity: "failed", reason: `unsupported content-type '${type}'` });
      }
    },
    async failedRequestHandler(ctx, error) {
      const url = ctx.request.loadedUrl ?? ctx.request.url;
      sink.skipped.push({ path: url, severity: "failed", reason: shortReason(error) });
    },
  });

  try {
    await crawler.run(seedUrls);
  } finally {
    await crawler.teardown().catch(() => {});
  }
}

function sinkDeps(opts: RunOptions): PageDeps {
  return {
    maxLen: opts.maxLen,
    overlap: opts.overlap,
    cliTags: opts.tags,
    urlFilter: opts.urlFilter,
    htmlFilter: opts.htmlFilter,
    filePassword: opts.filePassword,
    followLinks: opts.followLinks,
    linkSelector: opts.linkSelector,
    selectorStats: opts.selectorStats,
    filterStats: opts.filterStats,
    progress: opts.progress,
    actorId: opts.actorId,
  };
}

async function importOptional(name: string): Promise<Record<string, unknown> | undefined> {
  try {
    return (await import(name)) as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

async function requireBrowserEngine(kind: "playwright" | "puppeteer"): Promise<void> {
  const moduleName = kind === "playwright" ? "playwright" : "puppeteer";
  const mod = await importOptional(moduleName);
  if (!mod) {
    const install = kind === "playwright"
      ? "npm i -g playwright && npx playwright install chromium"
      : "npm i -g puppeteer";
    throw new Error(`--crawler ${kind} requires ${moduleName}, which is not installed (install it with: ${install})`);
  }
}

interface BrowserHandlerDeps extends PageDeps {
  sink: CrawlSink;
}

async function handleBrowserPdf(url: string, deps: BrowserHandlerDeps): Promise<void> {
  try {
    const res = await fetch(url, { redirect: "follow" });
    if (!res.ok) {
      deps.sink.skipped.push({ path: url, severity: "failed", reason: `HTTP ${res.status}` });
      return;
    }
    const data = new Uint8Array(await res.arrayBuffer());
    const { doc, reason } = await buildPdfDoc(url, data, deps);
    if (reason || !doc) {
      deps.sink.skipped.push({ path: url, severity: "failed", reason: reason ?? "PDF produced no document" });
      return;
    }
    deps.sink.docs.push(doc);
  } catch (err) {
    deps.sink.skipped.push({ path: url, severity: "failed", reason: err instanceof Error ? err.message : "PDF fetch failed" });
  }
}

async function handleBrowserDoc(url: string, deps: BrowserHandlerDeps): Promise<void> {
  try {
    const res = await fetch(url, { redirect: "follow" });
    if (!res.ok) {
      deps.sink.skipped.push({ path: url, severity: "failed", reason: `HTTP ${res.status}` });
      return;
    }
    const data = new Uint8Array(await res.arrayBuffer());
    const { doc, reason } = await buildDocDoc(url, data, deps);
    if (reason || !doc) {
      deps.sink.skipped.push({ path: url, severity: "failed", reason: reason ?? "Word document produced no document" });
      return;
    }
    deps.sink.docs.push(doc);
  } catch (err) {
    deps.sink.skipped.push({ path: url, severity: "failed", reason: err instanceof Error ? err.message : "Word document fetch failed" });
  }
}

async function handleBrowserEpub(url: string, deps: BrowserHandlerDeps): Promise<void> {
  try {
    const res = await fetch(url, { redirect: "follow" });
    if (!res.ok) {
      deps.sink.skipped.push({ path: url, severity: "failed", reason: `HTTP ${res.status}` });
      return;
    }
    const data = new Uint8Array(await res.arrayBuffer());
    const { doc, reason } = await buildEpubDoc(url, data, deps);
    if (reason || !doc) {
      deps.sink.skipped.push({ path: url, severity: "failed", reason: reason ?? "EPUB produced no document" });
      return;
    }
    deps.sink.docs.push(doc);
  } catch (err) {
    deps.sink.skipped.push({ path: url, severity: "failed", reason: err instanceof Error ? err.message : "EPUB fetch failed" });
  }
}

async function handleBrowserPage(ctx: any, deps: BrowserHandlerDeps): Promise<void> {
  const request = ctx.request as { url: string; loadedUrl?: string };
  const url = request.loadedUrl ?? request.url;
  if (PDF_URL_RE.test(url)) {
    await handleBrowserPdf(url, deps);
    return;
  }
  if (DOC_URL_RE.test(url)) {
    await handleBrowserDoc(url, deps);
    return;
  }
  if (EPUB_URL_RE.test(url)) {
    await handleBrowserEpub(url, deps);
    return;
  }
  const status = responseStatus(ctx.response);
  if (status === undefined || status < 200 || status >= 300) {
    deps.sink.skipped.push({ path: url, severity: "failed", reason: status === undefined ? "no HTTP response" : `HTTP ${status}` });
    return;
  }
  const html = await (ctx.page as { content(): Promise<string> }).content();
  const page = extractPage(html, { filter: deps.htmlFilter });
  // discover links even from pages the htmlFilter will reject (e.g. forum listing pages)
  if (deps.followLinks !== false) {
    const selector = deps.linkSelector;
    if (selector) {
      const elements = await (ctx.page as { $$(selector: string): Promise<unknown[]> }).$$(selector);
      if (elements.length > 0) {
        deps.selectorStats.hits += 1;
        await ctx.enqueueLinks({
          selector,
          strategy: "same-hostname",
          exclude: [BINARY_LINK_RE],
          include: deps.urlFilter,
          transformRequestFunction: (req: RequestOptions) => {
            const normalized = normalizeSourceUrl(req.url);
            return { ...req, url: normalized, uniqueKey: normalized };
          },
        });
      } else {
        deps.selectorStats.misses += 1;
      }
    } else {
      await ctx.enqueueLinks({
        strategy: "same-hostname",
        exclude: [BINARY_LINK_RE],
        include: deps.urlFilter,
        transformRequestFunction: (req: RequestOptions) => {
          const normalized = normalizeSourceUrl(req.url);
          return { ...req, url: normalized, uniqueKey: normalized };
        },
      });
    }
  }
  if (deps.htmlFilter) {
    if (page.filterMatched) {
      deps.filterStats.hits += 1;
    } else {
      deps.filterStats.misses += 1;
      deps.sink.skipped.push({ path: url, severity: "filtered", reason: `html filter '${deps.htmlFilter}' matched nothing` });
      return;
    }
  }
  if (!page.markdown.trim()) {
    deps.sink.skipped.push({ path: url, severity: "failed", reason: "empty after render" });
    return;
  }
  const doc = buildDoc(url, "html", page.markdown, page, deps);
  if (!doc) {
    deps.sink.skipped.push({ path: url, severity: "failed", reason: "no chunks produced" });
    return;
  }
  deps.sink.docs.push(doc);
}

async function crawlWithBrowser(
  kind: "playwright" | "puppeteer",
  queue: RequestQueue,
  seedUrls: string[],
  opts: RunOptions,
  sink: CrawlSink,
): Promise<void> {
  const crawler = kind === "playwright"
    ? new PlaywrightCrawler({
        requestQueue: queue,
        maxRequestsPerCrawl: Math.max(1, opts.maxPages),
        maxCrawlDepth: Math.max(0, opts.depth),
        preNavigationHooks: [
          async () => {
            await sleep(opts.crawlDelay ?? 0);
          },
          (ctx: { gotoOptions: { waitUntil?: string; timeout?: number } }) => {
            ctx.gotoOptions.waitUntil = "networkidle";
            ctx.gotoOptions.timeout = 30_000;
          },
        ],
        requestHandler: (ctx: any) => handleBrowserPage(ctx, { ...sinkDeps(opts), sink }),
        failedRequestHandler: (ctx: any, error: Error) => {
          const request = ctx.request as { url: string; loadedUrl?: string };
          sink.skipped.push({ path: request.loadedUrl ?? request.url, severity: "failed", reason: shortReason(error) });
        },
      } as never)
    : new PuppeteerCrawler({
        requestQueue: queue,
        maxRequestsPerCrawl: Math.max(1, opts.maxPages),
        maxCrawlDepth: Math.max(0, opts.depth),
        preNavigationHooks: [
          async () => {
            await sleep(opts.crawlDelay ?? 0);
          },
          (ctx: { gotoOptions: { waitUntil?: string; timeout?: number } }) => {
            ctx.gotoOptions.waitUntil = "networkidle2";
            ctx.gotoOptions.timeout = 30_000;
          },
        ],
        requestHandler: (ctx: any) => handleBrowserPage(ctx, { ...sinkDeps(opts), sink }),
        failedRequestHandler: (ctx: any, error: Error) => {
          const request = ctx.request as { url: string; loadedUrl?: string };
          sink.skipped.push({ path: request.loadedUrl ?? request.url, severity: "failed", reason: shortReason(error) });
        },
      } as never);

  try {
    await crawler.run(seedUrls);
  } finally {
    await crawler.teardown().catch(() => {});
  }
}

function normalizeSitemapUrls(urls: string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of urls) {
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      continue;
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") continue;
    url.hash = "";
    const key = url.toString();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(key);
  }
  return out;
}

function applyUrlFilter(urls: string[], globs: string[] | undefined): string[] {
  if (!globs || globs.length === 0) return urls;
  const requestOptions = urls.map((url) => ({ url }));
  const patterns = constructGlobObjectsFromGlobs(globs);
  return filterRequestsByGlobs(requestOptions, patterns).map((r) => r.url);
}

// crawlee 4 removed filterRequestsByPatterns (it operated on Request objects);
// filterRequestOptionsByPatterns is the options-level replacement, but it also
// applies an enqueue strategy which gresy's standalone URL filter must not do.
// This wrapper keeps the old behavior: include-glob match only, no strategy.
function filterRequestsByGlobs<T extends { url: string }>(
  options: T[],
  patterns: { match(url: string): boolean }[],
): T[] {
  return options.filter((opts) => patterns.some(({ match }) => match(opts.url)));
}

async function loadSitemap(urls: string[]): Promise<string[]> {
  try {
    const sitemap = await Sitemap.load(urls, undefined, { reportNetworkErrors: false });
    return normalizeSitemapUrls(sitemap.urls);
  } catch {
    return [];
  }
}

async function loadRobotsSitemapUrls(seedUrl: string): Promise<string[] | undefined> {
  try {
    const robots = await RobotsTxtFile.find(seedUrl);
    const referenced = robots.getSitemaps();
    if (referenced.length > 0) {
      const fromRobots = await loadSitemap(referenced);
      if (fromRobots.length > 0) return fromRobots;
    }
  } catch {
    // robots.txt unreachable or malformed — treated as no sitemap
  }
  return undefined;
}

async function discoverSitemapUrls(seedUrl: string): Promise<string[] | undefined> {
  const origin = new URL(seedUrl).origin;
  const fromSitemapXml = await loadSitemap([`${origin}/sitemap.xml`]);
  if (fromSitemapXml.length > 0) return fromSitemapXml;
  return loadRobotsSitemapUrls(seedUrl);
}

async function runCrawl(kind: CrawlerKind, seedUrls: string[], opts: RunOptions): Promise<CrawlResult> {
  if (kind === "playwright" || kind === "puppeteer") {
    await requireBrowserEngine(kind);
    const sink: CrawlSink = { docs: [], skipped: [] };
    const queue = await freshQueue();
    await crawlWithBrowser(kind, queue, seedUrls, opts, sink);
    return { docs: dedupeDocs(sink.docs), skipped: sink.skipped };
  }

  const shellUrls: string[] = [];
  const sink: CrawlSink = { docs: [], skipped: [], shellUrls };
  const staticQueue = await freshQueue();
  await crawlWithCheerio(staticQueue, seedUrls, opts, sink);
  if (kind !== "auto" || shellUrls.length === 0) {
    return { docs: dedupeDocs(sink.docs), skipped: sink.skipped };
  }

  opts.log(
    `${shellUrls.length} page(s) look JS-rendered; retrying with playwright (install: npm i -g playwright && npx playwright install chromium) ...`,
  );
  const mod = await importOptional("playwright");
  if (!mod) {
    return { docs: dedupeDocs(sink.docs), skipped: sink.skipped };
  }
  const browserSink: CrawlSink = { docs: [], skipped: [] };
  const browserQueue = await freshQueue();
  await crawlWithBrowser("playwright", browserQueue, shellUrls, opts, browserSink);
  return {
    docs: dedupeDocs([...sink.docs, ...browserSink.docs]),
    skipped: [...sink.skipped, ...browserSink.skipped],
  };
}

export async function crawlWebsite(seed: string, opts: CrawlOptions): Promise<CrawlResult> {
  const seedUrl = normalizeSeedUrl(seed);
  const kind = opts.crawler;
  const mode: SitemapMode = opts.sitemap ?? { kind: "auto" };
  const selectorStats = { hits: 0, misses: 0 };
  const filterStats = { hits: 0, misses: 0 };
  if (opts.crawlDelay) {
    opts.log(`crawl delay: ${opts.crawlDelay}ms`);
  }
  const warnHtmlFilterMisses = () => {
    if (opts.htmlFilter && filterStats.hits === 0 && filterStats.misses > 0) {
      opts.log(
        `warning: --html-filter '${opts.htmlFilter}' matched nothing`
        + " (JS-rendered sites may need --crawler playwright)",
      );
    }
  };

  if (mode.kind === "auto" || mode.kind === "sitemap-only" || mode.kind === "robots-only") {
    const sitemapUrls = mode.kind === "robots-only"
      ? await loadRobotsSitemapUrls(seedUrl)
      : await discoverSitemapUrls(seedUrl);
    if (sitemapUrls) {
      const filtered = applyUrlFilter(sitemapUrls, opts.urlFilter);
      const detail = filtered.length < sitemapUrls.length
        ? `${filtered.length} matching --url-filter`
        : `${filtered.length} URL(s)`;
      opts.log(`sitemap: ${sitemapUrls.length} URL(s) discovered, ${detail} to crawl`);
      const result = await runCrawl(kind, filtered, { ...opts, followLinks: false, selectorStats, filterStats });
      warnHtmlFilterMisses();
      return result;
    }
    if (mode.kind === "sitemap-only") {
      opts.log(`warning: no sitemap.xml and no sitemaps in robots.txt found for ${seedUrl}; nothing to ingest`);
      return { docs: [], skipped: [] };
    }
    if (mode.kind === "robots-only") {
      opts.log(`warning: no sitemaps in robots.txt found for ${seedUrl}; nothing to ingest`);
      return { docs: [], skipped: [] };
    }
    opts.log("no sitemap found; falling back to HTML link crawling");
  }

  const result = await runCrawl(kind, [seedUrl], {
    ...opts,
    followLinks: true,
    linkSelector: mode.kind === "selector" ? mode.selector : undefined,
    selectorStats,
    filterStats,
  });
  if (mode.kind === "selector" && selectorStats.hits === 0 && selectorStats.misses > 0) {
    opts.log(
      `warning: --sitemap selector '${mode.selector}' matched no links`
      + " (JS-rendered sites may need --crawler playwright, or use a sitemap mode)",
    );
  }
  warnHtmlFilterMisses();
  return result;
}

export interface FeedUrlOptions {
  crawler?: CrawlerKind;
  sitemap?: SitemapMode;
  maxPages?: number;
  depth?: number;
  urlFilter?: string[];
  htmlFilter?: string;
  filePassword?: string;
  /** Minimum gap between crawl HTTP requests in milliseconds (0/unset = off). */
  crawlDelay?: number;
  replace?: boolean;
  /** Resume : skip documents whose source already has rows (see FeedDocsOptions). */
  skipExisting?: boolean;
  dryRun?: boolean;
  batchSize?: number;
  maxLen?: number;
  overlap?: number;
  tags?: string[];
  metadata?: Record<string, unknown>;
  /** The feeding user (audit columns — gresy ). */
  actorId: string;
  /** Author-role ownership gate — handed to feedDocs, see FeedDocsOptions. */
  requireOwnedBy?: string;
  /** Embedder override for tests; default embeds via the ks's own provider. */
  embed?: (inputs: string[], onProgress?: (done: number, total: number) => void) => Promise<number[][]>;
  /** Chunk-store override for tests; default is the pg store. */
  store?: import("./ingest.js").IngestChunkStore;
  log?: (msg: string) => void;
  progress?: FeedProgress;
}

export async function feedUrl(
  ks: KnowledgeSource,
  url: string,
  opts: FeedUrlOptions,
): Promise<FeedSummary> {
  const log = opts.log ?? (() => {}); // server default: silent (routes pass a job-backed logger)
  const kind: CrawlerKind = opts.crawler ?? "auto";
  if (!CRAWLER_KINDS.includes(kind)) {
    throw new Error(`unknown crawler '${kind}' (use auto, crawlee, playwright or puppeteer)`);
  }
  const maxPages = opts.maxPages && opts.maxPages > 0 ? Math.floor(opts.maxPages) : 999;
  const depth = typeof opts.depth === "number" && Number.isFinite(opts.depth) && opts.depth >= 0
    ? Math.floor(opts.depth)
    : 5;
  const maxLen = opts.maxLen ?? 1200;
  const overlap = opts.overlap ?? 180;

  // created before crawling so binary conversion can report status; totals arrive once docs are known
  const progress = opts.progress ?? new NullFeedProgress();
  const { docs, skipped } = await crawlWebsite(url, {
    crawler: kind,
    maxPages,
    depth,
    maxLen,
    overlap,
    tags: opts.tags,
    urlFilter: opts.urlFilter,
    htmlFilter: opts.htmlFilter,
    filePassword: opts.filePassword,
    crawlDelay: opts.crawlDelay,
    sitemap: opts.sitemap,
    log,
    progress,
    actorId: opts.actorId,
  });
  for (const s of skipped) {
    progress.log(`skipped ${s.path}: ${s.reason}`);
  }
  const totalChars = docs.reduce((n, d) => n + d.chunks.reduce((m, c) => m + c.content.length, 0), 0);
  progress.setTotals(docs.length, skipped.length, totalChars);
  const summary = await feedDocs(ks, docs, {
    replace: opts.replace,
    skipExisting: opts.skipExisting,
    dryRun: opts.dryRun,
    batchSize: opts.batchSize,
    actorId: opts.actorId,
    requireOwnedBy: opts.requireOwnedBy,
    tags: opts.tags,
    metadata: opts.metadata,
    embed: opts.embed,
    store: opts.store,
    progress,
  });
  return {
    ...summary,
    skipped: [...summary.skippedFiles, ...skipped].length,
    skippedExisting: summary.skippedExisting ?? NO_SKIPPED_EXISTING,
    skippedFiles: [...summary.skippedFiles, ...skipped],
  };
}

try {
  if (typeof log?.setLevel === "function" && log.LEVELS) {
    log.setLevel(log.LEVELS.ERROR);
  }
} catch {
}
