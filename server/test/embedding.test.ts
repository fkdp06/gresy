import { describe, it, expect, afterAll } from "vitest";
import {
  DEFAULT_BATCH_SIZE,
  DEFAULT_EMBED_TIMEOUT_MS,
  EmbeddingError,
  embed,
  embedBatch,
  isNetworkLevelFailure,
  listModels,
  modelMatches,
  probeProvider,
  type EmbedderConfig,
} from "../src/core/embedding.js";
import { startMockHttp, closedPort, type MockServer } from "./helpers/mock-http.js";
// Embedding provider unit tests (, steps 3 & 6): both provider
// implementations against local mock HTTP servers — response normalization,
// batching, LOUD dimension mismatches, and the network-vs-loud failure
// taxonomy (network-level = auto keyword fallback eligible later, step 5).
// Pure tests: no DB, no Ollama needed.

const mocks: MockServer[] = [];
afterAll(async () => {
  await Promise.all(mocks.map((m) => m.close().catch(() => {})));
});

async function track(respond: Parameters<typeof startMockHttp>[0]): Promise<MockServer> {
  const m = await startMockHttp(respond);
  mocks.push(m);
  return m;
}

function ollamaCfg(url: string): EmbedderConfig {
  return { provider: "ollama", url };
}

function openaiCfg(url: string, apiKey = "sk-test-1234567890"): EmbedderConfig {
  return { provider: "openai", url, apiKey };
}

function mockEmbed(dim = 3): (req: { body: unknown }, res: import("node:http").ServerResponse) => void {
  return (_req, res) => {
    const input = ((_req as { body?: { input?: unknown } }).body?.input ?? []) as unknown[];
    const rows = (Array.isArray(input) ? input : [input]).map((_, i) => Array.from({ length: dim }, (_, d) => i + 1 + d / 10));
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ embeddings: rows }));
  };
}

/** OpenAI-shaped embed response: { data: [{ index, embedding }] } ordered by input. */
function openaiMockEmbed(dim = 3): (req: { body: unknown }, res: import("node:http").ServerResponse) => void {
  return (req, res) => {
    const input = ((req as { body?: { input?: unknown } }).body?.input ?? []) as unknown[];
    const rows = (Array.isArray(input) ? input : [input]).map((_, i) => ({
      index: i,
      embedding: Array.from({ length: dim }, (_, d) => i + 1 + d / 10),
      object: "embedding",
    }));
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ data: rows, model: "m", usage: { prompt_tokens: 1, total_tokens: 1 } }));
  };
}

function expectLoud(err: unknown, kind: EmbeddingError["kind"], fragment?: string): EmbeddingError {
  expect(err).toBeInstanceOf(EmbeddingError);
  const e = err as EmbeddingError;
  expect(e.kind).toBe(kind);
  expect(isNetworkLevelFailure(e)).toBe(kind === "network");
  if (fragment) expect(e.message).toContain(fragment);
  return e;
}

// ---- ollama ------------------------------------------------------------------

describe("ollama provider", () => {
  it("POSTs {model, input} to /api/embed and normalizes {embeddings}", async () => {
    const m = await track((req, res) => {
      expect(req.url).toBe("/api/embed");
      expect(req.body).toEqual({ model: "nomic-embed-text", input: ["a", "b"] });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ embeddings: [[1, 2, 3], [4, 5, 6]] }));
    });
    const out = await embed(ollamaCfg(m.url), "nomic-embed-text", ["a", "b"]);
    expect(out).toEqual([[1, 2, 3], [4, 5, 6]]);
  });

  it("falls back to legacy /api/embeddings when /api/embed answers 404 (one prompt per call)", async () => {
    const m = await track((req, res) => {
      if (req.url === "/api/embed") {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "not found" }));
        return;
      }
      expect(req.url).toBe("/api/embeddings");
      const prompt = (req.body as { prompt?: string }).prompt ?? "";
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ embedding: [prompt.length, 2, 3] }));
    });
    const out = await embed(ollamaCfg(m.url), "m", ["abc", "de"]);
    expect(out).toEqual([[3, 2, 3], [2, 2, 3]]);
    expect(m.requests.filter((r) => r.url === "/api/embeddings")).toHaveLength(2);
  });

  it("HTTP 500 fails loudly (not network-level, status + body in message)", async () => {
    const m = await track((_req, res) => {
      res.writeHead(500, { "content-type": "text/plain" });
      res.end("boom on purpose");
    });
    await expect(embed(ollamaCfg(m.url), "m", ["a"])).rejects.toThrow(
      expect.objectContaining({ kind: "http", status: 500 }),
    );
    await expect(embed(ollamaCfg(m.url), "m", ["a"])).rejects.toThrow(/boom on purpose/);
    await expect(embed(ollamaCfg(m.url), "m", ["a"]).catch((e) => isNetworkLevelFailure(e))).resolves.toBe(false);
  });

  it("Ollama {error} payloads (200) fail loudly", async () => {
    const m = await track((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "model \"nope\" not found, try pulling it first" }));
    });
    await expect(embed(ollamaCfg(m.url), "nope", ["a"])).rejects.toThrow(
      expect.objectContaining({ kind: "response" }),
    );
  });

  it("unexpected response shapes fail loudly", async () => {
    const m = await track((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ nope: true }));
    });
    await expect(embed(ollamaCfg(m.url), "m", ["a"])).rejects.toThrow(/unexpected response shape/);
  });

  it("connection refused is a network-level failure", async () => {
    const port = await closedPort();
    const err = await embed(ollamaCfg(`http://127.0.0.1:${port}`), "m", ["a"]).catch((e) => e);
    expectLoud(err, "network", "cannot reach embedding provider for model 'm'");
  });

  it("timeout is a network-level failure (10 s default, overridable)", async () => {
    let defaultTimeoutChecked = false;
    const m = await track((_req, res) => {
      void res; // never responds — the client aborts
      defaultTimeoutChecked = true;
    });
    void defaultTimeoutChecked;
    const t0 = Date.now();
    const err = await embed(ollamaCfg(m.url), "m", ["a"], { timeoutMs: 250 }).catch((e) => e);
    expectLoud(err, "network");
    expect(Date.now() - t0).toBeLessThan(5000);
    expect(DEFAULT_EMBED_TIMEOUT_MS).toBe(10_000);
  });
});

// ---- batching ----------------------------------------------------------------

describe("embedBatch", () => {
  it("splits by batchSize (default 32), preserves order, reports progress", async () => {
    // the mock derives each vector from the input STRING content, so order
    // across batches is verifiable
    const m = await track((req, res) => {
      const input = ((req as { body?: { input?: unknown } }).body?.input ?? []) as string[];
      const rows = input.map((text) => {
        const n = Number(text.split("-")[1]);
        return [n, n / 2, n / 4];
      });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ embeddings: rows }));
    });
    const inputs = Array.from({ length: 5 }, (_, i) => `input-${i}`);
    const progress: [number, number][] = [];
    const out = await embedBatch(ollamaCfg(m.url), "m", inputs, { batchSize: 2, onProgress: (d, t) => progress.push([d, t]) });
    // order preserved: row i embeds input i
    expect(out).toHaveLength(5);
    expect(out[0]![0]).toBe(0);
    expect(out[4]![0]).toBe(4);
    expect(out[4]![1]).toBe(2);
    expect(progress).toEqual([[2, 5], [4, 5], [5, 5]]);
    expect(DEFAULT_BATCH_SIZE).toBe(32);
    const sizes = m.requests.map((r) => ((r.body as { input?: unknown[] }).input ?? []).length);
    expect(sizes).toEqual([2, 2, 1]);
  });

  it("an expected per-ks dim mismatches LOUDLY", async () => {
    const m = await track(mockEmbed(8));
    const err = await embedBatch(ollamaCfg(m.url), "m", ["a"], { expectedDim: 4 }).catch((e) => e);
    expectLoud(err, "dim", "dimension mismatch");
  });

  it("an expected dim passes when it matches", async () => {
    const m = await track(mockEmbed(4));
    const out = await embedBatch(ollamaCfg(m.url), "m", ["a", "b"], { expectedDim: 4, batchSize: 1 });
    expect(out).toHaveLength(2);
    expect(out.every((v) => v.length === 4)).toBe(true);
  });

  it("batches must not silently drift to another dimension", async () => {
    let call = 0;
    const m = await track((_req, res) => {
      call += 1;
      const dim = call === 1 ? 3 : 5;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ embeddings: [[1, 2, 3, 0, dim === 5 ? 4 : 0].slice(0, dim)] }));
    });
    const err = await embedBatch(ollamaCfg(m.url), "m", ["a", "b"], { batchSize: 1 }).catch((e) => e);
    expectLoud(err, "dim", "dimension mismatch");
  });

  it("empty input embeds to nothing without a provider call", async () => {
    const m = await track(() => {
      throw new Error("must not be called");
    });
    expect(await embedBatch(ollamaCfg(m.url), "m", [])).toEqual([]);
    expect(m.requests).toHaveLength(0);
  });
});

// ---- openai-compatible ---------------------------------------------------------

describe("openai provider", () => {
  it("POSTs {model, input} to /embeddings with Authorization: Bearer", async () => {
    const m = await track((req, res) => {
      expect(req.url).toBe("/embeddings");
      expect(req.headers.authorization).toBe("Bearer sk-test-1234567890");
      expect(req.body).toEqual({ model: "text-embedding-3-small", input: ["a"] });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: [{ index: 0, embedding: [0.1, 0.2, 0.3] }], model: "text-embedding-3-small", usage: { prompt_tokens: 1, total_tokens: 1 } }));
    });
    const out = await embed(openaiCfg(m.url), "text-embedding-3-small", ["a"]);
    expect(out).toEqual([[0.1, 0.2, 0.3]]);
  });

  it("sorts {data} rows back by index", async () => {
    const m = await track((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        data: [
          { index: 2, embedding: [3, 3, 3] },
          { index: 0, embedding: [1, 1, 1] },
          { index: 1, embedding: [2, 2, 2] },
        ],
      }));
    });
    const out = await embed(openaiCfg(m.url), "m", ["a", "b", "c"]);
    expect(out).toEqual([[1, 1, 1], [2, 2, 2], [3, 3, 3]]);
  });

  it("missing API key fails loudly before any request", async () => {
    const m = await track(() => {
      throw new Error("must not be reached without a key");
    });
    const err = await embed(openaiCfg(m.url, ""), "m", ["a"]).catch((e) => e);
    expectLoud(err, "config", "missing API key");
    expect(m.requests).toHaveLength(0);
  });

  it("HTTP 401 fails loudly; the key never appears in the error", async () => {
    const key = "sk-secret-abcdef123456";
    const m = await track((_req, res) => {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: `invalid key ${key}` } }));
    });
    const err = await embed(openaiCfg(m.url, key), "m", ["a"]).catch((e) => e) as EmbeddingError;
    expectLoud(err, "http", "401");
    expect(err.message).not.toContain(key);
    expect(err.message).toContain("[redacted]");
  });

  it("openai-style {error} payloads with a 200 status fail loudly", async () => {
    const m = await track((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "model not enabled for this key" } }));
    });
    await expect(embed(openaiCfg(m.url), "m", ["a"])).rejects.toThrow(
      expect.objectContaining({ kind: "response" }),
    );
  });

  it("connection refused is a network-level failure", async () => {
    const port = await closedPort();
    const err = await embed(openaiCfg(`http://127.0.0.1:${port}`), "m", ["a"]).catch((e) => e);
    expectLoud(err, "network");
  });

  it("EVERY HTTP 4xx is a LOUD error, never network-level (zero_data_retention is one instance)", async () => {
    // nano-gpt's ZDR rejection is a 400 {code: "zero_data_retention", ...} —
    // it must classify as loud 'http', never degrade or fall back (lead rule:
    // all 4xx provider responses are loud; only true network failures are
    // fallback-eligible).
    const cases: [number, unknown][] = [
      [400, { code: "zero_data_retention", param: "model", message: "This model is not compatible with your Zero Data Retention settings." }],
      [401, { error: { message: "invalid_api_key" } }],
      [403, { error: { message: "forbidden" } }],
      [404, { error: { message: "no such route" } }],
      [409, { error: { message: "conflict" } }],
      [422, { error: { message: "unprocessable" } }],
      [429, { error: { message: "rate limited" } }],
    ];
    for (const [status, payload] of cases) {
      const m = await track((_req, res) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(payload));
      });
      const err = await embed(openaiCfg(m.url), "BAAI/bge-m3", ["a"]).catch((e) => e);
      expectLoud(err, "http", String(status));
      expect(isNetworkLevelFailure(err)).toBe(false);
      const errOllama = await embed(ollamaCfg(m.url), "m", ["a"]).catch((e) => e);
      expectLoud(errOllama, "http", String(status));
      expect(isNetworkLevelFailure(errOllama)).toBe(false);
    }
  });
});

// ---- model list + probe ---------------------------------------------------------

describe("listModels", () => {
  it("reads ollama /api/tags names", async () => {
    const m = await track((_req, res) => {
      expect(req_url(_req)).toBe("/api/tags");
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ models: [{ name: "nomic-embed-text:latest" }, { name: "bge-m3" }] }));
    });
    expect(await listModels(ollamaCfg(m.url))).toEqual(["nomic-embed-text:latest", "bge-m3"]);
  });

  it("reads openai /models ids with the bearer key", async () => {
    const m = await track((req, res) => {
      expect(req.headers.authorization).toBe("Bearer sk-test-1234567890");
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: "text-embedding-3-small" }, { id: "gpt-4o" }] }));
    });
    expect(await listModels(openaiCfg(m.url))).toEqual(["text-embedding-3-small", "gpt-4o"]);
  });
});

function req_url(req: { url: string | undefined }): string | undefined {
  return req.url;
}

describe("probeProvider (ks create + /v1/system/check)", () => {
  it("ollama: tags + one embed call -> { ok, dim }", async () => {
    const m = await track((req, res) => {
      if (req.url === "/api/tags") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ models: [{ name: "nomic-embed-text:latest" }] }));
        return;
      }
      mockEmbed(768)(req, res);
    });
    const probe = await probeProvider(ollamaCfg(m.url), "nomic-embed-text");
    expect(probe.ok).toBe(true);
    if (probe.ok) {
      expect(probe.dim).toBe(768);
      expect(probe.modelAvailable).toBe(true);
    }
  });

  it("model missing from the provider list fails with an explicit message", async () => {
    const m = await track((req, res) => {
      if (req.url === "/api/tags") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ models: [{ name: "bge-m3" }] }));
        return;
      }
      mockEmbed(3)(req, res);
    });
    const probe = await probeProvider(ollamaCfg(m.url), "no-such-model");
    expect(probe.ok).toBe(false);
    if (!probe.ok) {
      expect(probe.kind).toBe("model");
      expect(probe.error).toContain("no-such-model");
      expect(probe.error).toContain("bge-m3");
    }
  });

  it("unreachable provider -> kind network (eligible for auto keyword fallback)", async () => {
    const port = await closedPort();
    const probe = await probeProvider(ollamaCfg(`http://127.0.0.1:${port}`), "m");
    expect(probe.ok).toBe(false);
    if (!probe.ok) expect(probe.kind).toBe("network");
  });

  it("openai probe: /models + /embeddings", async () => {
    const m = await track((req, res) => {
      if (req.url === "/models") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: [{ id: "text-embedding-3-small" }] }));
        return;
      }
      openaiMockEmbed(1536)(req, res);
    });
    const probe = await probeProvider(openaiCfg(m.url), "text-embedding-3-small");
    expect(probe.ok).toBe(true);
    if (probe.ok) expect(probe.dim).toBe(1536);
  });

  it("openai probe: a model absent from /models is validated by the embed call itself (nano-gpt case)", async () => {
    const m = await track((req, res) => {
      if (req.url === "/models") {
        // /models lists only text-generation models — no embedding models
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: [{ id: "particle-ai/particle-1" }] }));
        return;
      }
      openaiMockEmbed(1536)(req, res);
    });
    const probe = await probeProvider(openaiCfg(m.url), "text-embedding-3-small");
    expect(probe.ok).toBe(true);
    if (probe.ok) {
      expect(probe.dim).toBe(1536);
      expect(probe.modelAvailable).toBe(false); // advisory field only
    }
  });

  it("probe failure carries the provider's HTTP error", async () => {
    const m = await track((req, res) => {
      if (req.url === "/models") {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "bad key" } }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: [] }));
    });
    const probe = await probeProvider(openaiCfg(m.url), "m");
    expect(probe.ok).toBe(false);
    if (!probe.ok) {
      expect(probe.kind).toBe("http");
      expect(probe.status).toBe(401);
    }
  });
});

describe("modelMatches (shared with the boot check)", () => {
  it("matches exact tags and the :latest default", () => {
    expect(modelMatches("nomic-embed-text", "nomic-embed-text")).toBe(true);
    expect(modelMatches("nomic-embed-text:latest", "nomic-embed-text")).toBe(true);
    expect(modelMatches("nomic-embed-text", "nomic-embed-text:latest")).toBe(false);
    expect(modelMatches("bge-m3", "nomic-embed-text")).toBe(false);
  });
});
