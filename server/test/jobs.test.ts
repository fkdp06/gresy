import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { setConfig, validate } from "../src/config.js";
import { createFeedJob, getFeedJob, listFeedJobs, resetFeedJobs, runFeedJob, MAX_JOBS } from "../src/jobs.js";
import type { FeedProgress } from "../src/core/progress.js";

// Feed job registry unit tests : status transitions
// running/done/failed, progress + ETA from the character rate, per-item
// state, failOnSkip semantics, MAX_JOBS pruning, list ordering. Pure — no DB.

const ks = { ksId: "01900000-0000-7000-8000-000000000001", ksAlias: "job-ks" };
const actor = { id: "u1", username: "admin" };

beforeAll(() => resetFeedJobs());
afterAll(() => resetFeedJobs());

function noopProgress(): FeedProgress {
  return {
    status: () => {},
    log: () => {},
    startFile: () => ({ handled: () => {} }),
    setTotals: () => {},
    finish: () => {},
    close: () => {},
  };
}

describe("runFeedJob", () => {
  it("transitions running -> done with the summary attached", async () => {
    const job = createFeedJob({ kind: "text", ...ks, triggeredBy: actor });
    expect(job.status).toBe("running");
    expect(job.jobId).toMatch(/[0-9a-f-]{36}/);
    const out = await runFeedJob(job, async () => ({
      documents: 1, chunks: 3, inserted: 3, unchanged: 0, skipped: 0, skippedExisting: 0, chars: 30,
      deletedForReplace: 0, dryRun: false, skippedFiles: [],
    }));
    expect(out.status).toBe("done");
    expect(out.progress).toBe(100);
    expect(out.summary?.inserted).toBe(3);
    expect(out.startedAt).toBeTruthy();
    expect(out.finishedAt).toBeTruthy();
    expect(out.error).toBeNull();
  });

  it("a thrown work error ends the job failed with a safe message", async () => {
    const job = createFeedJob({ kind: "file", ...ks, triggeredBy: actor });
    const out = await runFeedJob(job, async () => {
      throw new Error("embedding dimension mismatch: ollama model 'm' returned 8-dim vectors but this knowledge source expects 4");
    });
    expect(out.status).toBe("failed");
    expect(out.error).toContain("dimension mismatch");
    expect(out.summary).toBeNull();
    expect(out.finishedAt).toBeTruthy();
  });

  it("failOnSkip fails the job when files were skipped", async () => {
    const job = createFeedJob({ kind: "file", ...ks, triggeredBy: actor });
    const out = await runFeedJob(
      job,
      async () => ({
        documents: 1, chunks: 1, inserted: 1, unchanged: 0, skipped: 0, skippedExisting: 0, chars: 5,
        deletedForReplace: 0, dryRun: false,
        skippedFiles: [{ path: "x.png", reason: "unsupported extension '.png'", severity: "filtered" as const }],
      }),
      { failOnSkip: true },
    );
    expect(out.status).toBe("failed");
    expect(out.error).toContain("failOnSkip");
    expect(out.error).toContain("1 file(s) skipped");
  });

  it("failOnSkip fails the job when nothing was ingested", async () => {
    const job = createFeedJob({ kind: "url", ...ks, triggeredBy: actor });
    const out = await runFeedJob(
      job,
      async () => ({
        documents: 0, chunks: 0, inserted: 0, unchanged: 0, skipped: 0, skippedExisting: 0, chars: 0,
        deletedForReplace: 0, dryRun: false, skippedFiles: [],
      }),
      { failOnSkip: true },
    );
    expect(out.status).toBe("failed");
    expect(out.error).toContain("nothing ingested");
  });

  it("failOnSkip passes when chunks were unchanged (idempotent re-feed)", async () => {
    const job = createFeedJob({ kind: "text", ...ks, triggeredBy: actor });
    const out = await runFeedJob(
      job,
      async () => ({
        documents: 1, chunks: 2, inserted: 0, unchanged: 2, skipped: 0, skippedExisting: 0, chars: 0,
        deletedForReplace: 0, dryRun: false, skippedFiles: [],
      }),
      { failOnSkip: true },
    );
    expect(out.status).toBe("done");
  });

  it("failOnSkip never fails a dryRun (dryRun touches nothing by design)", async () => {
    const job = createFeedJob({ kind: "text", ...ks, dryRun: true, triggeredBy: actor });
    const out = await runFeedJob(
      job,
      async () => ({
        documents: 1, chunks: 2, inserted: 0, unchanged: 0, skipped: 0, skippedExisting: 0, chars: 0,
        deletedForReplace: 0, dryRun: true, wouldInsert: 2, skippedFiles: [],
      }),
      { failOnSkip: true },
    );
    expect(out.status).toBe("done");
    expect(out.summary?.dryRun).toBe(true);
  });
});

describe("job progress adapter", () => {
  it("tracks per-item state, progress % and ETA from handled chunks", async () => {
    const job = createFeedJob({ kind: "file", ...ks, triggeredBy: actor });
    await runFeedJob(job, async (progress) => {
      progress.setTotals(2, 0, 1000);
      const a = progress.startFile("a.md", 2, 600);
      a.handled(1, 300);
      expect(job.progress).toBeGreaterThan(0);
      expect(job.items[0]).toMatchObject({ source: "a.md", state: "running", chunks: 1 });
      a.handled(1, 300);
      expect(job.items[0]!.state).toBe("done");
      const b = progress.startFile("b.md", 1, 400);
      b.handled(1, 400);
      progress.finish();
      return {
        documents: 2, chunks: 3, inserted: 3, unchanged: 0, skipped: 0, skippedExisting: 0, chars: 1000,
        deletedForReplace: 0, dryRun: false, skippedFiles: [],
      };
    });
    expect(job.items).toHaveLength(2);
    expect(job.items.every((i) => i.state === "done")).toBe(true);
    expect(job.progress).toBe(100);
  });

  it("setTotals with zero chars keeps progress document-based", async () => {
    const job = createFeedJob({ kind: "url", ...ks, triggeredBy: actor });
    await runFeedJob(job, async (progress) => {
      progress.setTotals(4, 0, 0);
      expect(job.progress).toBe(0);
      progress.finish();
      return {
        documents: 0, chunks: 0, inserted: 0, unchanged: 0, skipped: 0, skippedExisting: 0, chars: 0,
        deletedForReplace: 0, dryRun: false, skippedFiles: [],
      };
    });
    expect(job.progress).toBe(100);
  });

  it("a failed run marks unfinished items failed — completed ones stay done", async () => {
    const job = createFeedJob({ kind: "file", ...ks, triggeredBy: actor });
    await runFeedJob(job, async (progress) => {
      progress.setTotals(3, 0, 1200);
      const a = progress.startFile("a.md", 2, 400);
      a.handled(2, 400); // completed before the failure
      progress.startFile("b.md", 1, 400);
      progress.startFile("c.md", 1, 400);
      progress.close(); // ingest closes the progress right before rethrowing
      throw new Error("failed to ingest 'b.md': cannot reach embedding provider");
    });
    expect(job.status).toBe("failed");
    expect(job.items).toHaveLength(3);
    expect(job.items.find((i) => i.source === "a.md")?.state).toBe("done");
    expect(job.items.filter((i) => i.state === "failed").map((i) => i.source)).toEqual(["b.md", "c.md"]);
  });
});

describe("registry", () => {
  it("getFeedJob finds by id; listFeedJobs sorts newest first", async () => {
    resetFeedJobs();
    const a = createFeedJob({ kind: "text", ...ks, triggeredBy: actor });
    await new Promise((r) => setTimeout(r, 5));
    const b = createFeedJob({ kind: "file", ...ks, triggeredBy: actor });
    expect(getFeedJob(a.jobId)?.jobId).toBe(a.jobId);
    expect(getFeedJob("nope")).toBeUndefined();
    expect(listFeedJobs().map((j) => j.jobId)).toEqual([b.jobId, a.jobId]);
  });

  it("prunes finished jobs beyond MAX_JOBS", async () => {
    resetFeedJobs();
    for (let i = 0; i < MAX_JOBS + 5; i++) {
      const job = createFeedJob({ kind: "text", ...ks, triggeredBy: actor });
      await runFeedJob(job, async () => ({
        documents: 0, chunks: 0, inserted: 0, unchanged: 0, skipped: 0, skippedExisting: 0, chars: 0,
        deletedForReplace: 0, dryRun: false, skippedFiles: [],
      }));
    }
    expect(listFeedJobs().length).toBeLessThanOrEqual(MAX_JOBS);
  });
});
