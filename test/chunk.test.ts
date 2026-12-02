import { describe, expect, it } from "vitest";
import { chunkMarkdown, chunkPlain, deriveTextTitle, mdTitle } from "../src/core/chunk.js";
import { decodeTextBuffer, unionTags } from "../src/core/text.js";

// Golden unit tests for the copied core modules (PLAN.md §10): chunk sizes
// and overlap behavior, heading-context stitching, title derivation, tag
// union, BOM decoding. Pure — no DB, no provider.

describe("chunkMarkdown", () => {
  it("packs short blocks into one chunk and numbers chunks from 0", () => {
    const chunks = chunkMarkdown("one two three\n\nfour five six");
    expect(chunks).toHaveLength(1);
    expect(chunks[0]!.index).toBe(0);
    expect(chunks[0]!.content).toContain("one two three");
    expect(chunks[0]!.content).toContain("four five six");
  });

  it("splits long text into <= maxLen*1.25 chunks with overlap carrying over", () => {
    const paragraph = "word ".repeat(300); // 1500 chars
    const chunks = chunkMarkdown(paragraph, { maxLen: 200, overlap: 40 });
    expect(chunks.length).toBeGreaterThan(1);
    // hardSplit cuts at sentence/space boundaries, so a chunk may exceed
    // maxLen by up to one trailing word + the heading-context stitch; assert
    // the sane bound instead of an exact ceiling
    for (const c of chunks) expect(c.content.length).toBeLessThanOrEqual(250);
    // overlap: the tail of chunk n appears at the start of chunk n+1
    const tail = chunks[0]!.content.slice(-25);
    expect(chunks[1]!.content.startsWith(tail.slice(0, 10))).toBe(true);
    expect(chunks.map((c) => c.index)).toEqual(chunks.map((_, i) => i));
  });

  it("carries heading context into continuation chunks", () => {
    const md = "# Guide\n\n" + "sentence one. ".repeat(200);
    const chunks = chunkMarkdown(md, { maxLen: 200, overlap: 40 });
    expect(chunks.length).toBeGreaterThan(1);
    for (const c of chunks.slice(1)) expect(c.content.startsWith("Guide\n")).toBe(true);
    expect(chunks[0]!.content).toContain("# Guide");
  });

  it("normalizes CRLF and 3+ newlines", () => {
    const chunks = chunkMarkdown("a\r\n\r\r\nb");
    expect(chunks).toHaveLength(1);
    expect(chunks[0]!.content).toBe("a\n\nb");
  });

  it("returns nothing for whitespace-only text", () => {
    expect(chunkMarkdown("  \n\n  ")).toEqual([]);
  });
});

describe("chunkPlain", () => {
  it("chunks without heading parsing", () => {
    const chunks = chunkPlain("a\n\n# not a heading here just text\n\nb", { maxLen: 30, overlap: 5 });
    expect(chunks.length).toBeGreaterThanOrEqual(1);
    expect(chunks[0]!.content).toContain("a");
  });
});

describe("titles", () => {
  it("mdTitle reads the first h1", () => {
    expect(mdTitle("# Real Title\n\ntext")).toBe("Real Title");
    expect(mdTitle("no heading")).toBeUndefined();
  });

  it("deriveTextTitle uses the first heading or line, <= 80 chars, with ellipsis", () => {
    expect(deriveTextTitle("## Section\n\nbody")).toBe("Section");
    expect(deriveTextTitle("plain first line\nsecond")).toBe("plain first line");
    const long = "x".repeat(100);
    const t = deriveTextTitle(long)!;
    expect(t.length).toBeLessThanOrEqual(80);
    expect(t.endsWith("…")).toBe(true);
  });
});

describe("text helpers", () => {
  it("unionTags merges case-insensitively preserving first spelling", () => {
    expect(unionTags(["Alpha", "beta"], ["BETA", "gamma", "  "])).toEqual(["Alpha", "beta", "gamma"]);
    expect(unionTags([], [])).toBeUndefined();
  });

  it("decodeTextBuffer handles UTF-16LE BOM, UTF-16BE BOM and UTF-8 BOM", () => {
    expect(decodeTextBuffer(Buffer.from([0xff, 0xfe, ...Buffer.from("hi", "utf16le")]))).toBe("hi");
    const be = Buffer.from([0xfe, 0xff, 0x00, 0x68, 0x00, 0x69]);
    expect(decodeTextBuffer(be)).toBe("hi");
    expect(decodeTextBuffer(Buffer.from("\uFEFFhello"))).toBe("hello");
  });
});
