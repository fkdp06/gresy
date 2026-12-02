// Copied from gresmcp src/pdf.ts (PLAN.md §10) — PDF → Markdown via pdf2md
// with unpdf for encrypted/image-only handling; kept re-diffable against
// upstream.

import pdf2md from "@opendocsg/pdf2md";
import { extractText, getMeta } from "unpdf";

const PAGE_BREAK_MARK = "<!-- PAGE_BREAK -->";

export class PdfError extends Error {
  constructor(
    message: string,
    public readonly kind: "password" | "corrupt",
  ) {
    super(message);
    this.name = "PdfError";
  }
}

export interface PdfDoc {
  markdown: string;
  title?: string;
  /** /Info Author, when present (no language metadata is exposed by pdf.js) */
  author?: string;
  pageCount: number;
  /** 1-based page numbers with no extractable text (likely scanned images) */
  imageOnlyPages: number[];
}

export interface PdfOptions {
  password?: string;
  /** raw page counts (no percentage) after each page parse; totals come from the document proxy */
  onProgress?: (pagesDone: number, totalPages: number) => void;
}

interface UnpdfExtract {
  totalPages: number;
  text: string[];
}

function isPasswordException(err: unknown): boolean {
  return err instanceof Error && err.name === "PasswordException";
}

function toPdfError(err: unknown): PdfError {
  if (err instanceof PdfError) return err;
  if (isPasswordException(err)) {
    return new PdfError("wrong password for encrypted PDF", "password");
  }
  const message = err instanceof Error ? err.message : String(err);
  return new PdfError(`cannot parse PDF: ${message.slice(0, 200)}`, "corrupt");
}

function titleFromInfo(info: unknown): string | undefined {
  const raw = (info as { Title?: unknown } | undefined)?.Title;
  const value = typeof raw === "string" ? raw.trim() : "";
  return value || undefined;
}

function authorFromInfo(info: unknown): string | undefined {
  const raw = (info as { Author?: unknown } | undefined)?.Author;
  const value = typeof raw === "string" ? raw.trim() : "";
  return value || undefined;
}

function imageOnlyFromPages(pages: { index: number; items: { text?: string }[] }[]): number[] {
  const out: number[] = [];
  for (const page of pages) {
    const hasText = page.items.some((it) => String(it.text ?? "").trim().length > 0);
    if (!hasText) out.push(page.index + 1);
  }
  return out;
}

async function extractEncrypted(data: Uint8Array, password: string): Promise<PdfDoc> {
  try {
    const extractOpts = { mergePages: false, password } as Parameters<typeof extractText>[1];
    const metaOpts = { password } as Parameters<typeof getMeta>[1];
    const [result, meta] = await Promise.all([
      extractText(data, extractOpts) as Promise<UnpdfExtract>,
      getMeta(data, metaOpts).catch(() => undefined),
    ]);
    const pages: string[] = result.text;
    const imageOnlyPages: number[] = [];
    pages.forEach((text, i) => {
      if (!text.trim()) imageOnlyPages.push(i + 1);
    });
    const markdown = pages.map((p) => p.trim()).filter(Boolean).join("\n\n").trim();
    return {
      markdown,
      title: titleFromInfo(meta?.info),
      author: authorFromInfo(meta?.info),
      pageCount: result.totalPages,
      imageOnlyPages,
    };
  } catch (err) {
    throw toPdfError(err);
  }
}

export async function pdfToDoc(data: Uint8Array, opts: PdfOptions = {}): Promise<PdfDoc> {
  let title: string | undefined;
  let author: string | undefined;
  let pages: { index: number; items: { text?: string }[] }[] = [];
  let markdown: string;
  let totalPages = 0;
  let pagesDone = 0;
  try {
    markdown = await pdf2md(data, {
      metadataParsed: (meta) => {
        title = titleFromInfo(meta.info);
        author = authorFromInfo(meta.info);
      },
      documentParsed: (doc) => {
        totalPages = doc.numPages;
      },
      pageParsed: (parsed) => {
        pages = parsed;
        if (opts.onProgress && totalPages > 0) {
          pagesDone++;
          opts.onProgress(Math.min(pagesDone, totalPages), totalPages);
        }
      },
    });
  } catch (err) {
    if (isPasswordException(err)) {
      if (opts.password) {
        return extractEncrypted(data, opts.password);
      }
      // gresy: the CLI flag became the REST `filePassword` option (PLAN.md §10)
      throw new PdfError("password-protected PDF (provide filePassword)", "password");
    }
    throw toPdfError(err);
  }
  markdown = markdown
    .split(PAGE_BREAK_MARK)
    .map((part) => part.replace(/\s+$/, ""))
    .join("\n\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return {
    markdown,
    title,
    author,
    pageCount: pages.length,
    imageOnlyPages: imageOnlyFromPages(pages),
  };
}
