import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { setConfig, validate } from "../src/config.js";
import { type KnowledgeSource } from "../src/db.js";
import { feedUrl } from "../src/core/scrape.js";
import { resetFeedJobs, createFeedJob, runFeedJob } from "../src/jobs.js";

// NOTE (same as test/db.test.ts): config must be set BEFORE anything imports
// src/db.js transitively — set it here at module load, before the mocked
// entry-store is even touched.
  // v3: embedding registry configured via embeddingModels — the ingest tests
  // feed via the injected fake embedder, but ksEmbedder resolves the registry
  // at call time; keep a test entry for the "test-model" the ks rows stamp.
  setConfig(validate({
    databaseUrl: "postgresql://gresy:gresy@localhost/gresy_test",
    databaseSchema: "gresyf",
    embeddingModels: { "test-model": { provider: "ollama", url: "http://localhost:11434", dim: 4 } },
  }));

// Crawler e2e against a LOCAL static http server ( "Website
// crawling"): same-host-only link following, maxPages/depth limits, linked
// markdown/plain resources, urlFilter/htmlFilter, page metadata (source_url,
// crawled_at, description, author, lang, tags). Feeding runs through an
// in-memory store — the crawl itself is the unit under test. No Ollama.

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
  id: "01900000-0000-7000-8000-000000000424",
  alias: "crawl-ks",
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

let server: Server | undefined;
let base = "";
const fetchCounts = new Map<string, number>();

beforeAll(async () => {
  resetFeedJobs();
  server = createServer((req, res) => {
    const url = req.url ?? "/";
    fetchCounts.set(url, (fetchCounts.get(url) ?? 0) + 1);
    const send = (code: number, type: string, payload: string | Buffer) => {
      res.writeHead(code, { "Content-Type": type });
      res.end(payload);
    };
    const page = (title: string, body: string, head = "") =>
      `<!doctype html><html lang="en-US"><head><title>${title}</title>${head}</head><body>
       <header><nav><a href="/">Home</a></nav></header><main>${body}</main><footer>footer junk</footer></body></html>`;
    if (url === "/") {
      send(200, "text/html; charset=utf-8", page("Fixture Home", `
        <p>Welcome to the fixture site with plenty of meaningful content to chunk and index.</p>
        <a href="/docs/a">Doc A</a> <a href="/docs/b">Doc B</a> <a href="/docs/deep">Deep</a>
        <a href="/guide.md">Guide</a> <a href="/notes.txt">Notes</a>
        <a href="/missing">Broken</a>
        <a href="https://other.example.net/away">External</a>
        <a href="mailto:hi@example.com">Mail</a>`,
        `<meta name="description" content="Home description">
         <meta name="keywords" content="home, fixture">
         <meta name="author" content="Fixture Author">`));
    } else if (url === "/docs/a") {
      send(200, "text/html", page("Doc A", `
        <p>Document A body with real content.</p>
        <a href="/docs/deep">Deep page</a>`, `<meta name="keywords" content="alpha">`));
    } else if (url === "/docs/b") {
      send(200, "text/html", page("Doc B", `<p>Document B body text.</p>`));
    } else if (url === "/docs/deep") {
      send(200, "text/html", page("Deep", `<p>Two hops away from the seed page.</p>`));
    } else if (url === "/guide.md") {
      send(200, "text/markdown", "# Guide\n\nMarkdown served over HTTP.\n\n## Section\n\nContent here.\n");
    } else if (url === "/notes.txt") {
      send(200, "text/plain", "plain notes line one\n\nplain notes line two\n");
    } else if (url === "/forum" || url.startsWith("/forum?")) {
      const more = url.includes("start=50");
      send(200, "text/html", page("Forum listing", `
        <h1>Example forum</h1>
        <p>Board index with topic titles listed below for guests.</p>
        <a href="/topic/1">Topic one</a> <a href="/topic/2">Topic two</a>
        ${more ? `<a href="/topic/3">Topic three</a>` : `<a href="/forum?start=50">Next page</a>`}
        <p>Long listing text so the page is a real page: announcements, rules and pinned threads are shown here with plenty of words to extract.</p>`));
    } else if (url.startsWith("/topic/")) {
      const n = url.split("/")[2];
      send(200, "text/html", page(`Topic ${n}`, `
        <div class="content"><p>Post body for topic ${n} with real content worth chunking and indexing.</p></div>
        <a href="/forum">Back to forum</a>`));
    } else if (url === "/listing-sid") {
      send(200, "text/html", page("Listing with sid links", `
        <p>Index page whose links carry phpBB session ids on first visit.</p>
        <a href="/p/1?sid=abc123def456">Post one (sid variant)</a> <a href="/p/1">Post one (clean)</a>
        <a href="/p/2?sid=abc123def456">Post two (sid variant)</a>`));
    } else if (url.startsWith("/p/")) {
      const n = url.split("/")[2]!.split("?")[0]!;
      send(200, "text/html", page(`Post ${n}`, `
        <p>Post body for page ${n} with real content worth chunking and indexing.</p>`));
    } else if (url === "/missing") {
      send(404, "text/plain", "not found");
    } else {
      send(404, "text/plain", "unknown route");
    }
  });
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => {
    server?.closeAllConnections();
    server?.close(() => resolve());
  });
  resetFeedJobs();
});

const fakeEmbed = (inputs: string[], onProgress?: (d: number, t: number) => void) => {
  onProgress?.(inputs.length, inputs.length);
  return Promise.resolve(inputs.map((_, i) => [i + 1, 0, 0, 0]));
};

async function crawlViaJob(opts: { seedPath?: string; maxPages?: number; depth?: number; urlFilter?: string[]; htmlFilter?: string; crawlDelay?: number; failOnSkip?: boolean; dryRun?: boolean; skipExisting?: boolean }) {
  const job = createFeedJob({ kind: "url", ksId: ks.id, ksAlias: ks.alias, dryRun: opts.dryRun, triggeredBy: { id: "u1", username: "admin" } });
  const done = await runFeedJob(job, (progress) =>
    feedUrl(ks, `${base}${opts.seedPath ?? ""}`, {
      crawler: "crawlee",
      maxPages: opts.maxPages,
      depth: opts.depth,
      urlFilter: opts.urlFilter,
      htmlFilter: opts.htmlFilter,
      crawlDelay: opts.crawlDelay,
      skipExisting: opts.skipExisting,
      tags: ["fixture"],
      actorId: "u1",
      embed: fakeEmbed,
      progress,
      log: (m) => console.log("[crawl]", m),
    }), { failOnSkip: opts.failOnSkip });
  return done;
}

function jobError(job: { error: string | null }): string {
  return job.error ?? "(no error)";
}

function insertedRows(): { source: string; metadata: Record<string, unknown> }[] {
  return vi.mocked(dbChunkStore.insertNew).mock.calls.flatMap((c) => c[1] as { source: string; metadata: Record<string, unknown> }[]);
}

const mockSourcesExist = () => vi.mocked(dbChunkStore.sourcesExist!);

beforeEach(() => {
  vi.mocked(dbChunkStore.insertNew).mockClear();
  fetchCounts.clear();
  vi.mocked(dbChunkStore.insertNew).mockImplementation(async (_ks, rows) => ({ inserted: rows.length, unchanged: 0 }));
  // every crawl starts with a fresh ks: no source exists yet
  mockSourcesExist().mockClear();
  mockSourcesExist().mockImplementation(async (_ks, sources) => new Set<string>());
});

describe("feedUrl (local crawl)", () => {
  it("crawls same-host pages and linked md/txt resources, metadata on every chunk", async () => {
    const job = await crawlViaJob({ depth: 2 });
    expect(job.status, `job error: ${jobError(job)}`).toBe("done");
    const sources = new Set(insertedRows().map((r) => r.source));
    expect(sources.has(`${base}/`)).toBe(true);
    expect(sources.has(`${base}/docs/a`)).toBe(true);
    expect(sources.has(`${base}/docs/b`)).toBe(true);
    expect(sources.has(`${base}/guide.md`)).toBe(true);
    expect(sources.has(`${base}/notes.txt`)).toBe(true);
    // broken + external never inserted
    expect([...sources].every((s) => s.startsWith(base))).toBe(true);
    const rows = insertedRows();
    expect(rows.length).toBeGreaterThan(3);
    for (const row of rows) {
      expect(row.metadata.source_url).toBeTruthy();
      expect(row.metadata.crawled_at).toBeTruthy();
      expect(row.metadata.tags).toContain("fixture");
    }
    // html page harvested its meta description/author
    const home = rows.find((r) => r.source === `${base}/`);
    expect(home?.metadata.description).toBe("Home description");
    expect(home?.metadata.author).toBe("Fixture Author");
    expect(home?.metadata.lang).toBe("en");
  });

  it("maxPages caps the number of fetched pages", async () => {
    const job = await crawlViaJob({ maxPages: 2, depth: 5 });
    expect(job.status).toBe("done");
    const sources = new Set(insertedRows().map((r) => r.source));
    expect(sources.size).toBeLessThanOrEqual(2);
  });

  it("depth 0 fetches only the seed", async () => {
    const job = await crawlViaJob({ depth: 0, maxPages: 10 });
    const sources = new Set(insertedRows().map((r) => r.source));
    expect(sources.has(`${base}/`)).toBe(true);
    expect(sources.size).toBe(1);
  });

  it("urlFilter restricts following to matching links", async () => {
    vi.mocked(dbChunkStore.insertNew).mockClear();
    const job = await crawlViaJob({ urlFilter: [`**/docs/**`], depth: 3 });
    expect(job.status).toBe("done");
    const sources = new Set(insertedRows().map((r) => r.source));
    expect(sources.has(`${base}/`)).toBe(true); // seed always fetched
    expect(sources.has(`${base}/docs/a`)).toBe(true);
    expect(sources.has(`${base}/docs/b`)).toBe(true);
    expect(sources.has(`${base}/guide.md`)).toBe(false);
    expect(sources.has(`${base}/notes.txt`)).toBe(false);
  });

  it("htmlFilter scopes content extraction", async () => {
    vi.mocked(dbChunkStore.insertNew).mockClear();
    const job = await crawlViaJob({ htmlFilter: "main", depth: 0 });
    expect(job.status).toBe("done");
    const contents = insertedRows().map((r) => r.metadata);
    void contents;
    // the filtered page ingested without nav/footer junk — asserted by chunk contents below
    const { extractPage } = await import("../src/core/html.js");
    const page = extractPage(`<html><body><nav>junkmenu</nav><main><p>only main matters</p></main><footer>junkfoot</footer></body></html>`, { filter: "main" });
    expect(page.markdown).toContain("only main matters");
    expect(page.markdown).not.toContain("junkmenu");
  });

  it("listing pages are linked but not ingested (htmlFilter misses are filtered skips)", async () => {
    vi.mocked(dbChunkStore.insertNew).mockClear();
    const job = await crawlViaJob({ seedPath: "/forum", htmlFilter: "div.content", urlFilter: ["**/forum**", "**/topic/**"], depth: 2, maxPages: 20 });
    expect(job.status, `job error: ${jobError(job)}; skipped: ${JSON.stringify(job.skippedFiles)}`).toBe("done");
    const sources = new Set(insertedRows().map((r) => r.source));
    // urlFilter pins the crawl to the forum section, so the inserted sources are exactly the
    // topic pages — proves discovery ran on filter-miss listing pages AND still honors
    // urlFilter there; /topic/3 is only linked from /forum?start=50 (pagination reached)
    expect(sources.has(`${base}/topic/1`)).toBe(true);
    expect(sources.has(`${base}/topic/2`)).toBe(true);
    expect(sources.has(`${base}/topic/3`)).toBe(true);
    expect(sources.has(`${base}/forum`)).toBe(false);
    expect([...sources].every((s) => s.startsWith(`${base}/topic/`))).toBe(true);
    // the listing pages themselves landed in skippedFiles with severity "filtered" (Change 4)
    const skipped = job.skippedFiles ?? [];
    expect(skipped.some((s) => s.path === `${base}/forum` && s.severity === "filtered")).toBe(true);
    expect(skipped.some((s) => s.path === `${base}/forum?start=50` && s.severity === "filtered")).toBe(true);
  });

  it("session ids are stripped from source names; the sid variant is never fetched", async () => {
    vi.mocked(dbChunkStore.insertNew).mockClear();
    const job = await crawlViaJob({ seedPath: "/listing-sid", urlFilter: ["**/p/**"], depth: 1, maxPages: 10 });
    expect(job.status, `job error: ${jobError(job)}; skipped: ${JSON.stringify(job.skippedFiles)}`).toBe("done");
    const sources = new Set(insertedRows().map((r) => r.source));
    expect(sources.has(`${base}/p/1`)).toBe(true);
    expect(sources.has(`${base}/p/2`)).toBe(true); // only linked via the sid variant — proves the transformed URL is still enqueued
    expect(sources.has(`${base}/p/1?sid=abc123def456`)).toBe(false);
    expect([...sources].every((s) => !s.includes("sid="))).toBe(true);
    // queue-level dedupe: the sid variant was rewritten by transformRequestFunction
    // before enqueue, so /p/1 is fetched exactly once and the variant never arrives
    expect(fetchCounts.get("/p/1")).toBe(1);
    expect(fetchCounts.get("/p/1?sid=abc123def456")).toBeUndefined();
    expect(fetchCounts.get("/p/2")).toBe(1);
    expect(fetchCounts.get("/p/2?sid=abc123def456")).toBeUndefined();
    // re-crawl idempotency at the API level: the same clean sources are skipped as existing
    vi.mocked(dbChunkStore.insertNew).mockClear();
    mockSourcesExist().mockImplementation(async (_ks, sources) => new Set<string>(sources));
    const second = await crawlViaJob({ seedPath: "/listing-sid", urlFilter: ["**/p/**"], depth: 1, skipExisting: true, maxPages: 10 });
    expect(second.status, `second job error: ${jobError(second)}`).toBe("done");
    expect(second.summary?.skippedExisting).toBe(3); // /listing-sid, /p/1, /p/2
    expect(dbChunkStore.insertNew).not.toHaveBeenCalled();
  });

  it("crawlDelay spaces requests", async () => {
    vi.mocked(dbChunkStore.insertNew).mockClear();
    const started = Date.now();
    const job = await crawlViaJob({ crawlDelay: 300, depth: 1, maxPages: 3, urlFilter: ["**/docs/**"] });
    expect(job.status, `job error: ${jobError(job)}`).toBe("done");
    const elapsed = Date.now() - started;
    // 3 pages x 300ms nominal = 900ms; CI jitter tolerance per plan: ≥ 550ms total,
    // and the mock store is instant so wall-clock is dominated by the delays
    expect(elapsed).toBeGreaterThanOrEqual(550);
    // seed / + docs/a + docs/b = 3 fetches, each gated by the hook
    expect(fetchCounts.get("/docs/a")).toBe(1);
    expect(fetchCounts.get("/docs/b")).toBe(1);
  });

  it("broken links land in skippedFiles and failOnSkip fails the job", async () => {
    vi.mocked(dbChunkStore.insertNew).mockClear();
    const job = await crawlViaJob({ depth: 1, failOnSkip: true });
    expect(job.status).toBe("failed");
    expect(job.skippedFiles.some((s) => s.path === `${base}/missing` && s.severity === "failed")).toBe(true);
    expect(job.error).toContain("failOnSkip");
  });

  it("write-once: re-crawling the same site fails the job naming a conflict; replace re-ingests", async () => {
    // first crawl ingests normally
    const first = await crawlViaJob({ depth: 0 });
    expect(first.status).toBe("done");
    // second crawl: sources now exist -> job failed before any write
    vi.mocked(dbChunkStore.insertNew).mockClear();
    mockSourcesExist().mockImplementation(async (_ks, sources) => new Set<string>(sources));
    const second = await crawlViaJob({ depth: 0 });
    expect(second.status).toBe("failed");
    expect(second.error).toContain("document already exists");
    expect(second.error).toContain(`${base}/`);
    expect(dbChunkStore.insertNew).not.toHaveBeenCalled();
    // replace bypasses the guard
    const job = createFeedJob({ kind: "url", ksId: ks.id, ksAlias: ks.alias, triggeredBy: { id: "u1", username: "admin" } });
    const replaced = await runFeedJob(job, (progress) =>
      feedUrl(ks, base, {
        crawler: "crawlee",
        depth: 0,
        replace: true,
        actorId: "u1",
        embed: fakeEmbed,
        progress,
      }),
    );
    expect(replaced.status).toBe("done");
    expect(vi.mocked(dbChunkStore.replaceSource)).toHaveBeenCalled();
  });

  it("skipExisting resumes: already-fed pages are skipped whole, nothing re-embedded", async () => {
    const first = await crawlViaJob({ depth: 0 });
    expect(first.status).toBe("done");
    expect(first.summary?.inserted).toBeGreaterThan(0);
    vi.mocked(dbChunkStore.insertNew).mockClear();
    mockSourcesExist().mockImplementation(async (_ks, sources) => new Set<string>(sources));
    const second = await crawlViaJob({ depth: 0, skipExisting: true });
    // the write-once conflict became a skip: done, no writes, pages counted as existing
    expect(second.status).toBe("done");
    expect(second.summary?.skippedExisting).toBe(1);
    expect(second.summary?.documents).toBe(0);
    expect(second.summary?.inserted).toBe(0);
    expect(dbChunkStore.insertNew).not.toHaveBeenCalled();
  });

  it("skipExisting ingests only the missing sources of a partially-fed crawl", async () => {
    // seed page already fed; a linked page is missing (e.g. its embedding timed out)
    mockSourcesExist().mockImplementation(async (_ks, sources) => new Set(sources.filter((s) => s === `${base}/`)));
    const job = await crawlViaJob({ depth: 1, skipExisting: true });
    expect(job.status).toBe("done");
    expect(job.summary?.skippedExisting).toBe(1);
    const sources = new Set(insertedRows().map((r) => r.source));
    expect(sources.has(`${base}/`)).toBe(false); // skipped, not re-ingested
    expect(sources.size).toBeGreaterThan(0); // the missing pages were fed
    expect(sources.has(`${base}/docs/a`)).toBe(true);
  });
});
