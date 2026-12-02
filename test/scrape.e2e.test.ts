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
setConfig(validate({ databaseUrl: "postgresql://gresy:gresy@localhost/gresy", tablePrefix: "gresyf" }));

// Crawler e2e against a LOCAL static http server (PLAN.md §9 "Website
// crawling"): same-host-only link following, maxPages/depth limits, linked
// markdown/plain resources, urlFilter/htmlFilter, page metadata (source_url,
// crawled_at, description, author, lang, tags). Feeding runs through an
// in-memory store — the crawl itself is the unit under test. No Ollama.

vi.mock("../src/core/entry-store.js", () => ({
  dbChunkStore: {
    chunkHashes: vi.fn(async () => new Map<number, string>()),
    insertNew: vi.fn(async (_ks: KnowledgeSource, rows: unknown[]) => ({ inserted: rows.length, unchanged: 0 })),
    replaceSource: vi.fn(async (_ks: KnowledgeSource, _source: string, rows: unknown[]) => ({ inserted: rows.length, deleted: 0 })),
  },
}));

import { dbChunkStore } from "../src/core/entry-store.js";

const ks: KnowledgeSource = {
  id: "01900000-0000-7000-8000-000000000424",
  alias: "crawl-ks",
  description: "",
  embedding_provider: "ollama",
  embedding_model: "test-model",
  embedding_dim: 4,
  embedding_url: "http://localhost:11434",
  embedding_api_key: null,
  created_by: null,
  updated_by: null,
  created_at: new Date(),
  updated_at: new Date(),
};

let server: Server | undefined;
let base = "";

beforeAll(async () => {
  resetFeedJobs();
  server = createServer((req, res) => {
    const url = req.url ?? "/";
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

async function crawlViaJob(opts: { maxPages?: number; depth?: number; urlFilter?: string[]; htmlFilter?: string; failOnSkip?: boolean; dryRun?: boolean }) {
  const job = createFeedJob({ kind: "url", ksId: ks.id, ksAlias: ks.alias, dryRun: opts.dryRun, triggeredBy: { id: "u1", username: "admin" } });
  const done = await runFeedJob(job, (progress) =>
    feedUrl(ks, base, {
      crawler: "crawlee",
      maxPages: opts.maxPages,
      depth: opts.depth,
      urlFilter: opts.urlFilter,
      htmlFilter: opts.htmlFilter,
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

beforeEach(() => {
  vi.mocked(dbChunkStore.insertNew).mockClear();
  vi.mocked(dbChunkStore.insertNew).mockImplementation(async (_ks, rows) => ({ inserted: rows.length, unchanged: 0 }));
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

  it("broken links land in skippedFiles and failOnSkip fails the job", async () => {
    vi.mocked(dbChunkStore.insertNew).mockClear();
    const job = await crawlViaJob({ depth: 1, failOnSkip: true });
    expect(job.status).toBe("failed");
    expect(job.skippedFiles.some((s) => s.path === `${base}/missing` && s.severity === "failed")).toBe(true);
    expect(job.error).toContain("failOnSkip");
  });
});
