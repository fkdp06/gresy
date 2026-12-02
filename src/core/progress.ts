// Adapted from gresmcp src/progress.ts (PLAN.md §10): the CLI progress-bar
// class is dropped — its reporting SURFACE is kept as an interface here and
// implemented by the in-memory feed job registry (src/jobs.ts), so the copied
// core modules (ingest, scrape) stay job-agnostic and re-diffable.

export interface FileProgressHandle {
  handled(chunks: number, chars: number): void;
}

const NOOP_HANDLE: FileProgressHandle = { handled: () => {} };

/** No-op reporter: used when a feed runs without job tracking (tests, dry-run helpers). */
export class NullFeedProgress implements FeedProgress {
  status(): void {}
  log(): void {}
  startFile(): FileProgressHandle {
    return NOOP_HANDLE;
  }
  setTotals(): void {}
  finish(): void {}
  close(): void {}
}

/**
 * gresmcp's FeedProgress shape (status/log/startFile/setTotals/finish/close),
 * which src/core/ingest.ts and src/core/scrape.ts drive. src/jobs.ts
 * implements it over an in-memory job record (progress %, ETA, per-item
 * state — PLAN.md §7/§12).
 */
export interface FeedProgress {
  /** Transient status for phases without slot-style progress (file conversion). */
  status(message: string, subject?: string): void;
  /** One-off log lines (skip reasons, crawl notices). */
  log(message: string): void;
  /** Register a document: totals known, handled() reports per-chunk progress. */
  startFile(source: string, totalChunks: number, totalChars: number): FileProgressHandle;
  /** Fill in the denominators once they are known (conversion runs before loading finishes). */
  setTotals(documents: number, rejected: number, totalChars: number): void;
  finish(): void;
  close(): void;
}
