// Copied from gresmcp src/epub.ts (PLAN.md §10) — EPUB → Markdown chapter
// conversion (epub2); kept re-diffable against upstream.

import { promises as fs } from "node:fs";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { EPub } from "epub2";
import { htmlToMarkdown, normalizeLang } from "./html.js";

export class EpubError extends Error {
  constructor(
    message: string,
    public readonly kind: "drm" | "corrupt",
  ) {
    super(message);
    this.name = "EpubError";
  }
}

export interface EpubDoc {
  markdown: string;
  title?: string;
  author?: string;
  language?: string;
  /** number of spine chapters that contributed text */
  chapters: number;
  /** META-INF/encryption.xml present (DRM or font obfuscation) */
  encrypted?: boolean;
}

const REWRITE_ROOT_RE = /^\/(?:links|images)\//i;
const ENCRYPTION_ENTRY = "meta-inf/encryption.xml";

function toEpubError(err: unknown): EpubError {
  if (err instanceof EpubError) return err;
  const message = err instanceof Error ? err.message : String(err);
  return new EpubError(`cannot parse EPUB: ${message.slice(0, 200)}`, "corrupt");
}

function hasEncryptionEntry(names: string[] | undefined): boolean {
  return (names ?? []).some((n) => n.toLowerCase() === ENCRYPTION_ENTRY);
}

function normalizeHref(href: string): string {
  const raw = href.split("#")[0]!.trim();
  if (!raw) return "";
  let decoded = raw;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    // malformed percent-encoding — use raw
  }
  return path.posix.normalize(decoded).toLowerCase();
}

// epub2 rewrites manifest-referenced image/link URLs to useless /images/ and /links/ roots
function cleanChapterHtml(html: string): string {
  return html
    .replace(/<img\b[^>]*>/gi, "")
    .replace(/<a\b([^>]*)>([\s\S]*?)<\/a>/gi, (m, attrs: string, inner: string) => {
      const href = /\shref\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(attrs);
      const url = (href?.[1] ?? href?.[2] ?? "").trim();
      return REWRITE_ROOT_RE.test(url) ? inner : m;
    });
}

// map spine items to chapter titles from the (NCX) table of contents
function tocTitleMap(epub: EPub): Map<string, string> {
  const titles = new Map<string, string>();
  for (const entry of epub.toc ?? []) {
    const title = entry?.title?.trim();
    if (!title) continue;
    if (entry.id && epub.manifest[entry.id]) {
      const idKey = `id:${entry.id}`;
      if (!titles.has(idKey)) titles.set(idKey, title);
      continue;
    }
    if (entry.href) {
      const hrefKey = normalizeHref(entry.href);
      if (hrefKey && !titles.has(hrefKey)) titles.set(hrefKey, title);
    }
  }
  return titles;
}

export interface EpubOptions {
  /** raw chapter counts (no percentage) after each spine item is fetched and converted */
  onProgress?: (chaptersDone: number, totalChapters: number) => void;
}

export async function epubToDoc(filePath: string, opts: EpubOptions = {}): Promise<EpubDoc> {
  let epub: EPub;
  try {
    epub = await EPub.createAsync(filePath);
  } catch (err) {
    throw toEpubError(err);
  }

  const encrypted = hasEncryptionEntry(epub.zip?.names);
  const titles = tocTitleMap(epub);
  const total = (epub.flow ?? []).filter((it) => !!it?.id).length;
  let done = 0;

  const parts: string[] = [];
  for (const item of epub.flow ?? []) {
    const id = item?.id;
    if (!id) continue;
    done++;
    try {
      let html: string;
      try {
        html = await epub.getChapterAsync(id);
      } catch {
        continue; // non-XHTML spine item, unreadable or encrypted content
      }
      const { markdown } = htmlToMarkdown(cleanChapterHtml(html));
      if (!markdown.trim()) continue;
      const heading =
        titles.get(`id:${id}`) ?? (item.href ? titles.get(normalizeHref(item.href)) : undefined);
      parts.push(heading ? `## ${heading}\n\n${markdown}` : markdown);
    } finally {
      opts.onProgress?.(Math.min(done, total), total);
    }
  }

  const markdown = parts.join("\n\n").replace(/\n{3,}/g, "\n\n").trim();
  if (!markdown) {
    throw new EpubError(
      encrypted
        ? "DRM-protected EPUB (encryption.xml; no readable text)"
        : "no extractable text from EPUB",
      encrypted ? "drm" : "corrupt",
    );
  }
  return {
    markdown,
    title: epub.metadata?.title?.trim() || undefined,
    author: epub.metadata?.creator?.trim() || undefined,
    language: normalizeLang(epub.metadata?.language),
    chapters: parts.length,
    ...(encrypted ? { encrypted: true } : {}),
  };
}

export async function epubFromBuffer(data: Uint8Array, opts: EpubOptions = {}): Promise<EpubDoc> {
  const dir = mkdtempSync(path.join(tmpdir(), "gresy-epub-"));
  try {
    const file = path.join(dir, "book.epub");
    await fs.writeFile(file, data);
    return await epubToDoc(file, opts);
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}
