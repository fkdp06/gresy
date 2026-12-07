import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { contentHash, type KnowledgeSource } from "../src/db.js";
import { setConfig, validate } from "../src/config.js";
import { feedDocs, feedText, loadFiles, type IngestChunkStore, type LoadedDoc } from "../src/core/ingest.js";

// Ingestion-pipeline unit tests (, test/ingest.test.ts
// parity): idempotency (unchanged (source, chunk_index, content_hash) chunks
// skipped), replace re-ingest, dryRun touches nothing, concurrency ≤ 3,
// progress reporting, manual-text auto-title, NUL sanitization. The chunk
// store is mocked in-memory — the pg store has its own DB tests.

// v3: every feed resolves the ks's stamped model against the config registry.
// The tests use the injected fake embedder, but the registry must still carry
// the "test-model" entry (resolveEmbeddingEntry throws otherwise).
setConfig(validate({
  databaseUrl: "postgresql://gresy:gresy@localhost/gresy_test",
  databaseSchema: "gresyf",
  embeddingModels: { "test-model": { provider: "ollama", url: "http://localhost:11434", dim: 4 } },
}));

vi.mock("../src/core/entry-store.js", () => ({
  dbChunkStore: {
    chunkHashes: vi.fn(async () => new Map<number, string>()),
    sourcesExist: vi.fn(async (_ks: KnowledgeSource, sources: string[]) => new Set<string>(sources)),
    insertNew: vi.fn(async (_ks: KnowledgeSource, rows: unknown[]) => ({ inserted: rows.length, unchanged: 0 })),
    replaceSource: vi.fn(async (_ks: KnowledgeSource, _source: string, rows: unknown[]) => ({ inserted: rows.length, deleted: 0 })),
  },
}));

import { dbChunkStore } from "../src/core/entry-store.js";

const ks: KnowledgeSource = {
  id: "01900000-0000-7000-8000-000000000042",
  alias: "ingest-ks",
  description: "",
  instructions: "",
  is_public: false,
  embedding_model: "test-model",
  embedding_dim: 4,
  created_by: null,
  updated_by: null,
  created_at: new Date(),
  updated_at: new Date(),
};

function doc(source: string, contents: string[]): LoadedDoc {
  return { source, title: source, chunks: contents.map((content, index) => ({ index, content })) };
}

const fakeEmbed = (inputs: string[], onProgress?: (done: number, total: number) => void) => {
  onProgress?.(inputs.length, inputs.length);
  return Promise.resolve(inputs.map((_, i) => [i + 1, 0, 0, 0]));
};

const mockSourcesExist = () => vi.mocked(dbChunkStore.sourcesExist!);

beforeEach(() => {
  vi.mocked(dbChunkStore.chunkHashes).mockImplementation(async () => new Map());
  // default: nothing exists yet — the write-once tests below override this
  mockSourcesExist().mockImplementation(async () => new Set<string>());
  vi.mocked(dbChunkStore.insertNew).mockImplementation(async (_ks, rows) => ({ inserted: rows.length, unchanged: 0 }));
  vi.mocked(dbChunkStore.replaceSource).mockImplementation(async (_ks, _source, rows) => ({ inserted: rows.length, deleted: 0 }));
});

afterEach(() => {
  vi.clearAllMocks();
});

function asStore(): IngestChunkStore {
  return dbChunkStore as unknown as IngestChunkStore;
}

describe("write-once guard ( feed guard)", () => {
  it("rejects a feed whose source already exists (400, nothing embedded/written)", async () => {
    mockSourcesExist().mockResolvedValue(new Set(["a.md"]));
    await expect(feedDocs(ks, [doc("a.md", ["aaa"])], { actorId: "u1", embed: fakeEmbed, store: asStore() })).rejects.toMatchObject({
      statusCode: 400,
      message: expect.stringContaining("document already exists: source 'a.md'"),
    });
    expect(dbChunkStore.insertNew).not.toHaveBeenCalled();
    expect(dbChunkStore.replaceSource).not.toHaveBeenCalled();
  });

  it("identical content is no exception — the name is write-once", async () => {
    mockSourcesExist().mockResolvedValue(new Set(["a.md"]));
    vi.mocked(dbChunkStore.chunkHashes).mockResolvedValue(new Map([[0, contentHash("aaa")]]));
    await expect(feedDocs(ks, [doc("a.md", ["aaa"])], { actorId: "u1", embed: fakeEmbed, store: asStore() })).rejects.toMatchObject({
      statusCode: 400,
    });
    expect(dbChunkStore.insertNew).not.toHaveBeenCalled();
  });

  it("replace bypasses the guard", async () => {
    mockSourcesExist().mockResolvedValue(new Set(["a.md"]));
    const summary = await feedDocs(ks, [doc("a.md", ["aaa"])], { actorId: "u1", replace: true, embed: fakeEmbed, store: asStore() });
    expect(summary.inserted).toBe(1);
    expect(dbChunkStore.replaceSource).toHaveBeenCalled();
  });

  it("every source is guarded — there is no append-only exception", async () => {
    mockSourcesExist().mockImplementation(async (_ks, sources) => new Set(sources)); // everything "exists"
    await expect(feedDocs(ks, [doc("manual", ["aaa"])], { actorId: "u1", embed: fakeEmbed, store: asStore() })).rejects.toMatchObject({
      statusCode: 400,
      message: expect.stringContaining("'manual'"),
    });
  });

  it("lists the first conflict and the total count", async () => {
    mockSourcesExist().mockResolvedValue(new Set(["a.md", "c.md"]));
    await expect(
      feedDocs(ks, [doc("a.md", ["aaa"]), doc("b.md", ["bbb"]), doc("c.md", ["ccc"])], { actorId: "u1", embed: fakeEmbed, store: asStore() }),
    ).rejects.toMatchObject({ statusCode: 400, message: expect.stringContaining("'a.md' (+1 more)") });
  });

  it("dryRun on an existing source is also rejected (writes are refused, parsing is free)", async () => {
    mockSourcesExist().mockResolvedValue(new Set(["a.md"]));
    await expect(feedDocs(ks, [doc("a.md", ["aaa"])], { actorId: "u1", dryRun: true, embed: fakeEmbed, store: asStore() })).rejects.toMatchObject({
      statusCode: 400,
    });
  });

  it("store without sourcesExist (in-memory test store) skips the guard", async () => {
    const bare = { chunkHashes: async () => new Map<number, string>(), insertNew: async (_ks: unknown, rows: unknown[]) => ({ inserted: rows.length, unchanged: 0 }) } as unknown as IngestChunkStore;
    const summary = await feedDocs(ks, [doc("a.md", ["aaa"])], { actorId: "u1", embed: fakeEmbed, store: bare });
    expect(summary.inserted).toBe(1);
  });
});

describe("skipExisting ( resume: a failed feed re-runs and continues where it stopped)", () => {
  it("skips whole documents that already exist — only missing sources embedded", async () => {
    mockSourcesExist().mockResolvedValue(new Set(["a.md"]));
    const summary = await feedDocs(
      ks,
      [doc("a.md", ["aaa"]), doc("b.md", ["bbb"])],
      { actorId: "u1", skipExisting: true, embed: fakeEmbed, store: asStore() },
    );
    expect(summary.skippedExisting).toBe(1);
    expect(summary.documents).toBe(1);
    expect(summary.chunks).toBe(1);
    expect(summary.inserted).toBe(1);
    const rows = vi.mocked(dbChunkStore.insertNew).mock.calls[0]![1] as { source: string }[];
    expect(rows[0]!.source).toBe("b.md");
  });

  it("raises no write-once conflict — existing sources are skipped, not errors", async () => {
    mockSourcesExist().mockImplementation(async (_ks, sources) => new Set(sources)); // everything exists
    const summary = await feedDocs(ks, [doc("a.md", ["aaa"])], { actorId: "u1", skipExisting: true, embed: fakeEmbed, store: asStore() });
    expect(summary.inserted).toBe(0);
    expect(summary.documents).toBe(0);
    expect(summary.skippedExisting).toBe(1);
    expect(dbChunkStore.insertNew).not.toHaveBeenCalled();
  });

  it("replace wins when both are set (skipExisting ignored)", async () => {
    mockSourcesExist().mockImplementation(async (_ks, sources) => new Set(sources));
    const summary = await feedDocs(ks, [doc("a.md", ["aaa"])], { actorId: "u1", replace: true, skipExisting: true, embed: fakeEmbed, store: asStore() });
    expect(summary.skippedExisting).toBeUndefined();
    expect(summary.documents).toBe(1);
    expect(summary.inserted).toBe(1);
    expect(dbChunkStore.replaceSource).toHaveBeenCalled();
  });

  it("dryRun counts only the pending (not skipped) chunks", async () => {
    mockSourcesExist().mockResolvedValue(new Set(["a.md"]));
    const summary = await feedDocs(
      ks,
      [doc("a.md", ["aaa"]), doc("b.md", ["bbb", "ccc"])],
      { actorId: "u1", dryRun: true, skipExisting: true, embed: fakeEmbed, store: asStore() },
    );
    expect(summary.skippedExisting).toBe(1);
    expect(summary.wouldInsert).toBe(2);
  });
});

describe("feedDocs", () => {
  it("embeds and inserts per document via the store", async () => {
    const docs = [doc("a.md", ["aaa", "bbb"]), doc("b.md", ["ccc"])];
    const summary = await feedDocs(ks, docs, { actorId: "u1", embed: fakeEmbed, store: asStore() });
    expect(summary.inserted).toBe(3);
    expect(summary.unchanged).toBe(0);
    expect(summary.chars).toBe(9);
    expect(summary.documents).toBe(2);
    expect(summary.chunks).toBe(3);
    expect(vi.mocked(dbChunkStore.insertNew)).toHaveBeenCalledTimes(2);
    const allRows = vi.mocked(dbChunkStore.insertNew).mock.calls.flatMap((c) => c[1] as unknown[]);
    expect(allRows.filter((r) => (r as { source: string }).source === "a.md")).toHaveLength(2);
    expect(allRows.filter((r) => (r as { source: string }).source === "b.md")).toHaveLength(1);
  });

  it("skips unchanged chunks by content hash (idempotent re-feed)", async () => {
    vi.mocked(dbChunkStore.chunkHashes).mockResolvedValue(new Map([[0, contentHash("aaa")]]));
    const summary = await feedDocs(ks, [doc("a.md", ["aaa", "bbb"])], { actorId: "u1", embed: fakeEmbed, store: asStore() });
    expect(summary.unchanged).toBe(1);
    expect(summary.inserted).toBe(1);
    expect(summary.chars).toBe(3);
    // only the changed chunk is embedded
    const rows = vi.mocked(dbChunkStore.insertNew).mock.calls[0]![1] as { content: string }[];
    expect(rows.map((r) => r.content)).toEqual(["bbb"]);
  });

  it("replace re-ingests: delete + insert in one store call", async () => {
    vi.mocked(dbChunkStore.replaceSource).mockResolvedValue({ inserted: 1, deleted: 5 });
    const summary = await feedDocs(ks, [doc("a.md", ["aaa"])], { actorId: "u1", replace: true, embed: fakeEmbed, store: asStore() });
    expect(summary.deletedForReplace).toBe(5);
    expect(summary.inserted).toBe(1);
    expect(vi.mocked(dbChunkStore.replaceSource)).toHaveBeenCalledWith(ks, "a.md", expect.anything(), "u1", { requireOwnedBy: undefined });
    expect(vi.mocked(dbChunkStore.insertNew)).not.toHaveBeenCalled();
  });

  it("dryRun embeds nothing and writes nothing", async () => {
    const summary = await feedDocs(ks, [doc("a.md", ["aaa"])], { actorId: "u1", dryRun: true, embed: fakeEmbed, store: asStore() });
    expect(summary.dryRun).toBe(true);
    expect(summary.wouldInsert).toBe(1);
    expect(summary.inserted).toBe(0);
    expect(vi.mocked(dbChunkStore.insertNew)).not.toHaveBeenCalled();
    expect(vi.mocked(dbChunkStore.replaceSource)).not.toHaveBeenCalled();
  });

  it("strips NUL bytes from chunks, titles and metadata before storing", async () => {
    const docs: LoadedDoc[] = [{
      source: "nul.md",
      title: "T\u0000itle",
      chunks: [{ index: 0, content: "bo\u0000dy" }],
      metadata: { tags: ["a\u0000b"], note: "s\u0000" },
    }];
    await feedDocs(ks, docs, { actorId: "u1", embed: fakeEmbed, store: asStore() });
    const rows = vi.mocked(dbChunkStore.insertNew).mock.calls[0]![1] as { content: string; title: string; metadata: Record<string, unknown> }[];
    expect(rows[0]!.content).toBe("body");
    expect(rows[0]!.title).toBe("Title");
    expect(rows[0]!.metadata.tags).toEqual(["ab"]);
    expect(rows[0]!.metadata.note).toBe("s");
  });

  it("merges feed tags with document tags, case-insensitive", async () => {
    await feedDocs(ks, [{ ...doc("a.md", ["aaa"]), metadata: { tags: ["Beta"] } }], {
      actorId: "u1", tags: ["alpha", "beta"], embed: fakeEmbed, store: asStore(),
    });
    const rows = vi.mocked(dbChunkStore.insertNew).mock.calls[0]![1] as unknown as { metadata: { tags: string[] } }[];
    // first spelling wins: feed tags come first, so the doc's 'Beta' dedupes to the feed's 'beta'
    expect(rows[0]!.metadata.tags).toEqual(["alpha", "beta"]);
  });

  it("runs at most 3 documents concurrently", async () => {
    let inFlight = 0;
    let peak = 0;
    const slowEmbed = async (inputs: string[]): Promise<number[][]> => {
      inFlight++;
      peak = Math.max(peak, inFlight);
      await new Promise((r) => setTimeout(r, 20));
      inFlight--;
      return inputs.map((_, i) => [i + 1, 0, 0, 0]);
    };
    const docs = Array.from({ length: 9 }, (_, i) => doc(`d${i}.md`, [`chunk-${i}`]));
    await feedDocs(ks, docs, { actorId: "u1", embed: slowEmbed, store: asStore() });
    expect(peak).toBeLessThanOrEqual(3);
    expect(peak).toBeGreaterThan(1);
  });

  it("surfaces a failing document with its source named, others may have completed", async () => {
    const boom = async (inputs: string[]): Promise<number[][]> => {
      if (inputs[0] === "bad") throw new Error("dimension mismatch: got 8-dim but expects 4");
      return inputs.map((_, i) => [i + 1, 0, 0, 0]);
    };
    const docs = [doc("good.md", ["fine"]), doc("bad.md", ["bad"])];
    await expect(feedDocs(ks, docs, { actorId: "u1", embed: boom, store: asStore() })).rejects.toThrow(
      /failed to ingest 'bad\.md'.*dimension mismatch/,
    );
  });

  it("counts in-txn re-check losers as unchanged", async () => {
    vi.mocked(dbChunkStore.insertNew).mockResolvedValue({ inserted: 0, unchanged: 1 });
    const summary = await feedDocs(ks, [doc("a.md", ["aaa"])], { actorId: "u1", embed: fakeEmbed, store: asStore() });
    expect(summary.inserted).toBe(0);
    expect(summary.unchanged).toBe(1);
  });
});

describe("feedText", () => {
  it("requires a sourceName", async () => {
    await expect(
      feedText(ks, "# H\n\nbody", { sourceName: "  ", actorId: "u1", embed: fakeEmbed, store: asStore() }),
    ).rejects.toMatchObject({ statusCode: 400 });
    expect(vi.mocked(dbChunkStore.insertNew)).not.toHaveBeenCalled();
  });

  it("uses the given sourceName and auto-titles from the first heading", async () => {
    await feedText(ks, "# My Heading\n\nbody text", { sourceName: "notes", actorId: "u1", embed: fakeEmbed, store: asStore() });
    const rows = vi.mocked(dbChunkStore.insertNew).mock.calls[0]![1] as { source: string; title: string }[];
    expect(rows[0]!.source).toBe("notes");
    expect(rows[0]!.title).toBe("My Heading");
  });

  it("re-feed without replace is rejected by the write-once guard", async () => {
    mockSourcesExist().mockResolvedValue(new Set(["notes"]));
    await expect(feedText(ks, "# H\n\nbody", { actorId: "u1", sourceName: "notes", embed: fakeEmbed, store: asStore() })).rejects.toMatchObject({
      statusCode: 400,
    });
  });

  it("falls back to the first line for the title", async () => {
    await feedText(ks, "plain first line is the title\nsecond line", { sourceName: "notes", actorId: "u1", embed: fakeEmbed, store: asStore() });
    const rows = vi.mocked(dbChunkStore.insertNew).mock.calls[0]![1] as { title: string }[];
    expect(rows[0]!.title).toBe("plain first line is the title");
  });

  it("inserts nothing for whitespace-only text", async () => {
    const summary = await feedText(ks, "   \n\n   ", { sourceName: "notes", actorId: "u1", embed: fakeEmbed, store: asStore() });
    expect(summary.inserted).toBe(0);
    expect(vi.mocked(dbChunkStore.insertNew)).not.toHaveBeenCalled();
  });

  it("honors sourceName and explicit title", async () => {
    await feedText(ks, "# H\n\nbody", { actorId: "u1", sourceName: "notes", title: "Explicit", embed: fakeEmbed, store: asStore() });
    const rows = vi.mocked(dbChunkStore.insertNew).mock.calls[0]![1] as { source: string; title: string }[];
    expect(rows[0]!.source).toBe("notes");
    expect(rows[0]!.title).toBe("Explicit");
  });

  it("honors chunkSize/overlap options", async () => {
    const { chunkMarkdown } = await import("../src/core/chunk.js");
    const text = "word ".repeat(400);
    await feedText(ks, text, { sourceName: "notes", actorId: "u1", maxLen: 150, overlap: 30, embed: fakeEmbed, store: asStore() });
    const rows = vi.mocked(dbChunkStore.insertNew).mock.calls[0]![1] as { content: string }[];
    // reference: same chunk options through chunkMarkdown directly
    const manual = chunkMarkdown(text, { maxLen: 150, overlap: 30 });
    expect(rows).toHaveLength(manual.length);
    expect(rows.length).toBeGreaterThan(5);
  });
});

describe("title bounds", () => {
  it("clips an over-long title to the column bound", async () => {
    const loaded = await loadFiles([{ path: "a.txt", buf: Buffer.from("plain body text") }], { maxLen: 1200, overlap: 180 });
    await feedDocs(ks, [{ ...loaded.docs[0]!, title: "t".repeat(400) }], { actorId: "u1", embed: fakeEmbed, store: asStore() });
    const rows = vi.mocked(dbChunkStore.insertNew).mock.calls[0]![1] as { title: string }[];
    expect(rows[0]!.title).toHaveLength(255);
  });

  it("backfills an empty title from the first chunk (plain-text file feeds carry none)", async () => {
    const loaded = await loadFiles([{ path: "a.txt", buf: Buffer.from("first line of the file\nsecond line") }], { maxLen: 1200, overlap: 180 });
    await feedDocs(ks, [{ ...loaded.docs[0]!, title: "" }], { actorId: "u1", embed: fakeEmbed, store: asStore() });
    const rows = vi.mocked(dbChunkStore.insertNew).mock.calls[0]![1] as { title: string }[];
    expect(rows[0]!.title).toBe("first line of the file");
  });
});

describe("loadFiles + feedDocs wiring", () => {
  it("feeds converted files end to end through the mocked store", async () => {
    const loaded = await loadFiles(
      [{ path: "guide.md", buf: Buffer.from("# Guide\n\n## Intro\n\nSome intro text.\n\n## Details\n\nMore details here.") }],
      { maxLen: 1200, overlap: 180 },
    );
    expect(loaded.skipped).toEqual([]);
    const summary = await feedDocs(ks, loaded.docs, { actorId: "u1", embed: fakeEmbed, store: asStore() });
    expect(summary.inserted).toBe(loaded.docs[0]!.chunks.length);
    const rows = vi.mocked(dbChunkStore.insertNew).mock.calls[0]![1] as { title: string }[];
    expect(rows.every((r) => r.title === "Guide")).toBe(true);
  });
});
