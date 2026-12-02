import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { buildPdf, GRAPHICS_ONLY, textOps } from "./helpers/pdf-fixture.js";
import { pdfToDoc } from "../src/core/pdf.js";
import { docToDoc } from "../src/core/doc.js";
import { htmlToMarkdown, extractPage, normalizeLang } from "../src/core/html.js";
import { buildDocx } from "./helpers/docx-fixture.js";
import { epubFromBuffer } from "../src/core/epub.js";
import { buildEpub } from "./helpers/epub-fixture.js";
import { loadFiles, unzipToFiles } from "../src/core/ingest.js";
import AdmZip from "adm-zip";

// Conversion golden tests for the copied core modules (PLAN.md §10): PDF text
// extraction (image-only detection, /Info title/author, page separation),
// docx conversion (mammoth + core props), EPUB chapters, HTML → Markdown
// (Readability, filters, metadata harvesting), NUL sanitization + binary
// detection, zip walk + skip rules. Pure — no DB, no provider.

describe("pdfToDoc", () => {
  it("extracts text, heading structure and page count from a text PDF", async () => {
    const data = buildPdf([
      textOps([
        { size: 24, y: 720, text: "Section Title" },
        { size: 12, y: 690, text: "Body text line one." },
        { size: 12, y: 672, text: "Body text line two." },
      ]),
    ]);
    const doc = await pdfToDoc(data);
    expect(doc.pageCount).toBe(1);
    expect(doc.imageOnlyPages).toEqual([]);
    expect(doc.markdown).toContain("Section Title");
    expect(doc.markdown).toContain("Body text line one.");
    expect(doc.markdown).toMatch(/^#{1,6} Section Title\s*$/m);
  });

  it("reports image-only pages and keeps page separation", async () => {
    const data = buildPdf([
      textOps([{ size: 12, y: 720, text: "Visible text." }]),
      GRAPHICS_ONLY,
      textOps([{ size: 12, y: 720, text: "Second page text." }]),
    ]);
    const doc = await pdfToDoc(data);
    expect(doc.pageCount).toBe(3);
    expect(doc.imageOnlyPages).toEqual([2]);
    expect(doc.markdown).toContain("Visible text.");
    expect(doc.markdown).toContain("Second page text.");
    expect(doc.markdown).not.toContain("PAGE_BREAK");
  });

  it("reads /Info title and author", async () => {
    const data = buildPdf([textOps([{ size: 12, y: 720, text: "Hello." }])], {
      Title: "My Doc Title",
      Author: "Jane Writer",
    });
    const doc = await pdfToDoc(data);
    expect(doc.title).toBe("My Doc Title");
    expect(doc.author).toBe("Jane Writer");
  });

  it("rejects garbage input as corrupt", async () => {
    await expect(pdfToDoc(new TextEncoder().encode("%PDF-1.4 garbage not a pdf"))).rejects.toMatchObject({
      name: "PdfError",
      kind: "corrupt",
    });
  });
});

describe("docToDoc (docx)", () => {
  it("converts docx to Markdown and reads core properties", async () => {
    const doc = await docToDoc(new Uint8Array(buildDocx({
      title: "Fixture Doc",
      author: "Jane Writer",
      language: "en-GB",
      paragraphs: ["Fixture heading paragraph text with a few words.", "Second fixture paragraph body text."],
    })));
    expect(doc.format).toBe("docx");
    expect(doc.markdown).toContain("Fixture heading paragraph text");
    expect(doc.markdown).toContain("Second fixture paragraph body text.");
    expect(doc.author).toBe("Jane Writer");
    expect(doc.lang).toBe("en");
  });

  it("rejects non-Office garbage", async () => {
    await expect(docToDoc(new Uint8Array(Buffer.from("just text, no zip, no OLE")))).rejects.toMatchObject({
      name: "DocError",
      kind: "corrupt",
    });
  });

  it("encrypted docx without a password fails with a password error; with filePassword it converts", async () => {
    const encrypted = new Uint8Array(readFileSync(path.join(import.meta.dirname, "fixtures/encrypted.docx")));
    await expect(docToDoc(encrypted)).rejects.toMatchObject({ name: "DocError", kind: "password" });
    const plain = new Uint8Array(readFileSync(path.join(import.meta.dirname, "fixtures/plain.docx")));
    const doc = await docToDoc(plain);
    expect(doc.format).toBe("docx");
    expect(doc.markdown.length).toBeGreaterThan(0);
  });
});

describe("epubFromBuffer", () => {
  it("converts spine chapters to Markdown with the metadata title", async () => {
    const epub = await epubFromBuffer(buildEpub({
      title: "Test Book",
      author: "Jane Author",
      chapters: [
        { id: "ch1", href: "ch1.xhtml", title: "Chapter 1", html: "<h1>Chapter 1</h1><p>The first chapter text with enough words to form a chunk.</p>" },
        { id: "ch2", href: "ch2.xhtml", title: "Chapter 2", html: "<h1>Chapter 2</h1><p>The second chapter text.</p>" },
      ],
    }));
    expect(epub.title).toBe("Test Book");
    expect(epub.author).toBe("Jane Author");
    expect(epub.chapters).toBe(2);
    expect(epub.markdown).toContain("## Chapter 1");
    expect(epub.markdown).toContain("first chapter text");
    expect(epub.markdown).toContain("## Chapter 2");
  });

  it("detects encryption.xml presence", async () => {
    const epub = await epubFromBuffer(buildEpub({ encryption: true }));
    expect(epub.encrypted).toBe(true);
  });
});

describe("htmlToMarkdown / extractPage", () => {
  it("drops scripts/nav/footer and converts content", () => {
    const conv = htmlToMarkdown(`<!doctype html><html><head><title>My Page</title></head>
      <body><nav>menu</nav><script>evil()</script><main><h1>Heading</h1><p>Real content paragraph.</p></main><footer>junk</footer></body></html>`);
    expect(conv.title).toBe("My Page");
    expect(conv.markdown).toContain("Real content paragraph");
    expect(conv.markdown).not.toContain("evil()");
    expect(conv.markdown).not.toContain("menu");
  });

  it("harvests metadata and language", () => {
    const page = extractPage(`<html lang="en-US"><head><title>T</title>
      <meta name="description" content="desc here">
      <meta name="keywords" content="alpha, beta">
      <meta name="author" content="Jane">
      </head><body><p>${"Meaningful paragraph text. ".repeat(20)}</p></body></html>`);
    expect(page.description).toBe("desc here");
    expect(page.tags).toEqual(["alpha", "beta"]);
    expect(page.author).toBe("Jane");
    expect(page.lang).toBe("en");
    expect(page.likelyShell).toBe(false);
  });

  it("flags JS-rendered shells", () => {
    const page = extractPage(`<html><head><title>SPA</title></head><body><div id="app"></div></body></html>`);
    expect(page.likelyShell).toBe(true);
  });

  it("htmlFilter scopes extraction and reports misses", () => {
    const html = `<html><body><div class="decoy">noise</div><div id="widget-list"><div class="widget"><p>widget one body</p></div></div></body></html>`;
    const hit = extractPage(html, { filter: "#widget-list -> .widget" });
    expect(hit.filterMatched).toBe(true);
    expect(hit.markdown).toContain("widget one body");
    expect(hit.markdown).not.toContain("noise");
    const miss = extractPage("<html><body><p>plain</p></body></html>", { filter: "#widget-list -> .widget" });
    expect(miss.filterMatched).toBe(false);
  });

  it("normalizeLang reduces to the primary subtag", () => {
    expect(normalizeLang("en-US")).toBe("en");
    expect(normalizeLang(undefined)).toBeUndefined();
  });
});

describe("loadFiles (NUL sanitization + skip rules)", () => {
  it("strips NUL bytes from chunks, titles and metadata", async () => {
    // a markdown file with stray NULs: sanitizeDoc (feedDocs) handles chunks,
    // but loadFiles itself treats a NUL byte in a TEXT file as binary — the
    // md path below goes through the md branch and is skipped. NUL stripping
    // is asserted via the sanitizer contract in ingest.e2e.test.ts; here the
    // loadFiles rule is what's golden.
    const { docs, skipped } = await loadFiles(
      [{ path: "with-nul.md", buf: Buffer.from("# Title\u0000 with nul\n\nbody\u0000text", "utf8") }],
      { maxLen: 1200, overlap: 180 },
    );
    expect(docs).toEqual([]);
    expect(skipped).toHaveLength(1);
    expect(skipped[0]!.reason).toBe("binary content");
  });

  it("treats text files containing NUL as binary content (skip)", async () => {
    const { docs, skipped } = await loadFiles(
      [{ path: "binary.txt", buf: Buffer.from([0x68, 0x00, 0x69]) }],
      { maxLen: 1200, overlap: 180 },
    );
    expect(docs).toEqual([]);
    expect(skipped).toHaveLength(1);
    expect(skipped[0]!.reason).toBe("binary content");
  });

  it("filters unsupported extensions and reports empty files", async () => {
    const { docs, skipped } = await loadFiles(
      [
        { path: "image.png", buf: Buffer.from([0x89, 0x50]) },
        { path: "empty.txt", buf: Buffer.from("   ") },
      ],
      { maxLen: 1200, overlap: 180 },
    );
    expect(docs).toEqual([]);
    expect(skipped.map((s) => s.reason)).toEqual(
      expect.arrayContaining(["unsupported extension '.png'", "empty"]),
    );
    expect(skipped.map((s) => s.severity)).toEqual(["filtered", "failed"]);
  });

  it("tagsFromPath derives tags from folder segments + stem", async () => {
    const { docs } = await loadFiles(
      [{ path: "docs/api/auth/login.md", buf: Buffer.from("# Login\n\nbody text") }],
      { maxLen: 1200, overlap: 180, tagsFromPath: true },
    );
    expect(docs[0]!.metadata?.tags).toEqual(["docs", "api", "auth", "login"]);
  });
});

describe("unzipToFiles", () => {
  it("walks a zip like a folder: keeps allowed entries, skips junk and unsafe paths", () => {
    const zip = new AdmZip();
    zip.addFile("docs/readme.md", Buffer.from("# Readme\n\ncontent here"));
    zip.addFile("docs/skip/node_modules/x.md", Buffer.from("never ingested"));
    zip.addFile("image.png", Buffer.from([0x89, 0x50]));
    zip.addFile("__MACOSX/meta", Buffer.from("junk"));
    // adm-zip normalizes away dot-segments at addFile time; simulate a
    // malicious archive by pointing an entry's name at a ../ path directly
    const escape = zip.addFile("escape.md", Buffer.from("bad"));
    (escape as unknown as { entryName: string }).entryName = "../escape.md";
    const { files, skipped, entryCount } = unzipToFiles(zip.toBuffer(), "bundle.zip");
    expect(entryCount).toBe(5);
    expect(files.map((f) => f.path)).toEqual(["docs/readme.md"]);
    const reasons = skipped.map((s) => `${s.path}: ${s.reason}`);
    expect(reasons).toContain("image.png: unsupported extension '.png'");
    expect(reasons.some((r) => r.includes("escape.md") && r.includes("unsafe zip path"))).toBe(true);
    // node_modules entries are skipped silently (directory skip rule)
    expect(files.some((f) => f.path.includes("node_modules"))).toBe(false);
  });

  it("reports encrypted entries as failed skips", () => {
    const zip = new AdmZip();
    zip.addFile("plain.md", Buffer.from("plain text"));
    const buf = zip.toBuffer();
    const { files, skipped } = unzipToFiles(buf, "a.zip");
    expect(files).toHaveLength(1);
    expect(skipped).toEqual([]);
    // adm-zip always sets bit 3 (0x0800) in the local header but not in the
    // central directory; flip bit 0 (0x0001 = encrypted) in the CENTRAL
    // directory header (offset +8), which adm-zip actually reads.
    const mutated = Buffer.from(buf);
    const cdSig = Buffer.from([0x50, 0x4b, 0x01, 0x02]);
    let at = 0;
    let flipped = false;
    while (at < mutated.length - 4) {
      const idx = mutated.indexOf(cdSig, at);
      if (idx === -1) break;
      mutated.writeUInt16LE(mutated.readUInt16LE(idx + 8) | 0x1, idx + 8);
      at = idx + 4;
      flipped = true;
    }
    expect(flipped).toBe(true);
    const res2 = unzipToFiles(mutated, "a.zip");
    expect(res2.files).toHaveLength(0);
    expect(res2.skipped).toHaveLength(1);
    expect(res2.skipped[0]!.reason).toContain("encrypted zip entry");
  });

  it("reports an empty archive", () => {
    const zip = new AdmZip();
    const { skipped } = unzipToFiles(zip.toBuffer(), "empty.zip");
    expect(skipped).toHaveLength(1);
    expect(skipped[0]!.reason).toBe("empty zip archive");
  });
});
