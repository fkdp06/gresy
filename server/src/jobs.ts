import { uuidv7 } from "./util/uuid7.js";
import type { FileProgressHandle, FeedProgress } from "./core/progress.js";
import { NO_SKIPPED_EXISTING, type FeedSummary, type SkippedFile } from "./core/ingest.js";

// In-memory feed job registry (; src/progress.ts
// adapted per — the CLI progress-bar class became job state). One Fastify
// instance = one registry: jobs live in memory only, are never persisted, and
// old finished jobs are pruned beyond MAX_JOBS. The registry itself stays
// pg-free and logging-free; the routes hand in their logger when starting a
// job. Progress reporting implements the same surface the copied core
// modules (ingest/scrape) already drive (src/core/progress.ts): per-item
// state, progress %, ETA from the character rate.

export type FeedJobKind = "text" | "file" | "url";
export type FeedJobStatus = "running" | "done" | "failed";
export type FeedJobItemState = "running" | "done" | "failed";

export interface FeedJobItem {
  /** doc source (file path / page URL / feed source name) */
  source: string;
  state: FeedJobItemState;
  chunks: number;
  chars: number;
}

export type FeedJobSummary = Omit<FeedSummary, "skippedExisting"> & { skippedExisting: number };

export interface FeedJob {
  jobId: string;
  kind: FeedJobKind;
  ksId: string;
  ksAlias: string;
  status: FeedJobStatus;
  /** 0..100 — character-rate based when totals are known, else document-count based. */
  progress: number;
  etaSeconds: number | null;
  message: string;
  items: FeedJobItem[];
  summary: FeedJobSummary | null;
  skippedFiles: SkippedFile[];
  error: string | null;
  dryRun: boolean;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  triggeredBy: { id: string; username: string };
}

/** Keep the most recent finished jobs; running jobs are never pruned. */
export const MAX_JOBS = 200;

const registry = new Map<string, FeedJob>();

function prune(): void {
  const finished = [...registry.values()]
    .filter((j) => j.status !== "running")
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  let excess = finished.length + [...registry.values()].filter((j) => j.status === "running").length - MAX_JOBS;
  for (const job of finished) {
    if (excess <= 0) break;
    registry.delete(job.jobId);
    excess--;
  }
}

export function createFeedJob(input: {
  kind: FeedJobKind;
  ksId: string;
  ksAlias: string;
  dryRun?: boolean;
  triggeredBy: { id: string; username: string };
}): FeedJob {
  const job: FeedJob = {
    jobId: uuidv7(),
    kind: input.kind,
    ksId: input.ksId,
    ksAlias: input.ksAlias,
    status: "running",
    progress: 0,
    etaSeconds: null,
    message: "queued",
    items: [],
    summary: null,
    skippedFiles: [],
    error: null,
    dryRun: input.dryRun ?? false,
    createdAt: new Date().toISOString(),
    startedAt: null,
    finishedAt: null,
    triggeredBy: input.triggeredBy,
  };
  registry.set(job.jobId, job);
  prune();
  return job;
}

export function getFeedJob(jobId: string): FeedJob | undefined {
  return registry.get(jobId);
}

/** Recent jobs, newest first. */
export function listFeedJobs(): FeedJob[] {
  return [...registry.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

/** Test isolation helper (registry is process-wide). */
export function resetFeedJobs(): void {
  registry.clear();
}

// ---- job progress adapter (the FeedProgress implementation) -------------------

const DONE = "done";
const FAILED = "failed";

/**
 * Drives one job's progress fields while the copied core modules call the
 * FeedProgress surface: per-item slots, character-rate ETA (eta
 * logic: ≥1 s of handled chunks before it becomes non-null), progress %.
 */
class JobProgress implements FeedProgress {
  constructor(private readonly job: FeedJob) {}

  private totalDocs = 0;
  private totalChars = 0;
  private charsDone = 0;
  private docsDone = 0;
  private firstHandledAt: number | undefined;
  private slots = new Map<string, { item: FeedJobItem; totalChunks: number; doneChunks: number }>();

  status(message: string): void {
    if (this.job.status !== "running") return;
    this.job.message = message;
  }

  log(message: string): void {
    if (this.job.status !== "running") return;
    this.job.message = message;
  }

  startFile(source: string, totalChunks: number, totalChars: number): FileProgressHandle {
    const item: FeedJobItem = { source, state: "running", chunks: 0, chars: 0 };
    this.job.items.push(item);
    const slot = { item, totalChunks, doneChunks: 0 };
    this.slots.set(source, slot);
    return {
      handled: (chunks, chars) => {
        if (this.job.status !== "running" || chunks <= 0) return;
        this.firstHandledAt ??= Date.now();
        slot.doneChunks += chunks;
        slot.doneChunks = Math.min(slot.doneChunks, totalChunks);
        item.chunks = slot.doneChunks;
        item.chars += chars;
        this.charsDone += chars;
        if (slot.doneChunks >= totalChunks && totalChunks > 0) {
          this.docsDone++;
          item.state = DONE;
          this.slots.delete(source);
        }
        this.job.progress = this.computeProgress();
        this.job.etaSeconds = this.computeEta();
      },
    };
  }

  setTotals(documents: number, rejected: number, totalChars: number): void {
    void rejected;
    if (this.job.status !== "running") return;
    this.totalDocs = documents;
    this.totalChars = totalChars;
    this.job.progress = this.computeProgress();
  }

  finish(): void {
    for (const { item } of this.slots.values()) item.state = DONE;
    this.slots.clear();
    this.job.progress = 100;
    this.job.etaSeconds = null;
    if (!this.job.message) this.job.message = "finished";
  }

  close(): void {
    // Failure path (ingest closes the progress right before rethrowing):
    // whatever is still open never completed — mark it failed so a failed
    // job's document list doesn't freeze at "running" (finish() removed every
    // completed slot, so the success path's trailing close() is a no-op).
    for (const { item } of this.slots.values()) item.state = FAILED;
    this.slots.clear();
  }

  private computeProgress(): number {
    if (this.job.status !== "running") return this.job.progress;
    if (this.totalChars > 0) return clampPercent((this.charsDone / this.totalChars) * 100);
    if (this.totalDocs > 0) return clampPercent((this.docsDone / this.totalDocs) * 100);
    return this.job.progress;
  }

  /** ETA from the cumulative character rate (empty until ≥1 s of embedding). */
  private computeEta(): number | null {
    if (this.job.status !== "running") return null;
    if (this.totalChars <= 0 || this.charsDone <= 0 || this.firstHandledAt === undefined) return null;
    const elapsedMs = Date.now() - this.firstHandledAt;
    if (elapsedMs < 1000) return null;
    const remaining = this.totalChars - this.charsDone;
    if (remaining <= 0) return null;
    const seconds = Math.round((remaining * elapsedMs) / (this.charsDone * 1000));
    return Math.max(1, seconds);
  }
}

function clampPercent(v: number): number {
  return Math.max(0, Math.min(99, Math.round(v)));
}

// ---- job runner -----------------------------------------------------------------

export interface RunJobLogger {
  error(obj: Record<string, unknown>, msg: string): void;
  info(obj: Record<string, unknown>, msg: string): void;
}

export interface RunFeedJobOptions {
  /**  failOnSkip: end FAILED when anything was skipped or nothing was ingested.
   *  The tally counts every skippedFiles entry regardless of severity —
   *  "filtered" (unsupported extension, html-filter miss) fails too, by design. */
  failOnSkip?: boolean;
  /** Request-scoped pino child; jobs outlive requests, so the id travels with the record. */
  log?: RunJobLogger;
}

/**
 * Run a feed job to completion: startedAt → running → done|failed, summary
 * attached on success, safe error message on failure (no file content, no
 * keys — embedding errors are scrubbed in src/core/embedding.ts). Never
 * rejects: callers may fire-and-forget async jobs.
 */
export async function runFeedJob(
  job: FeedJob,
  work: (progress: FeedProgress) => Promise<FeedSummary>,
  opts: RunFeedJobOptions = {},
): Promise<FeedJob> {
  const progress = new JobProgress(job);
  job.startedAt = new Date().toISOString();
  job.message = "running";
  try {
    const summary = await work(progress);
    // job summaries always carry skippedExisting (0 when no resume partition ran)
    const withSkips: FeedJobSummary = {
      ...summary,
      skippedExisting: summary.skippedExisting ?? NO_SKIPPED_EXISTING,
      skipped: summary.skippedFiles.length,
    };
    job.summary = withSkips;
    job.skippedFiles = summary.skippedFiles;
    if (opts.failOnSkip) {
      const nothingIngested = summary.inserted === 0 && summary.unchanged === 0 && !summary.dryRun;
      if (withSkips.skipped > 0 || nothingIngested) {
        throw new Error(
          `failOnSkip: ${withSkips.skipped} file(s) skipped` +
            (nothingIngested ? ", nothing ingested" : ""),
        );
      }
    }
    job.status = DONE;
    job.progress = 100;
    job.etaSeconds = null;
    job.message = "done";
    opts.log?.info({ jobId: job.jobId, kind: job.kind, ks: job.ksAlias }, "feed job done");
  } catch (err) {
    job.status = FAILED;
    job.error = err instanceof Error ? err.message : String(err);
    job.message = "failed";
    job.etaSeconds = null;
    opts.log?.error({ jobId: job.jobId, kind: job.kind, ks: job.ksAlias, err }, "feed job failed");
  } finally {
    job.finishedAt = new Date().toISOString();
    progress.close();
  }
  return job;
}
