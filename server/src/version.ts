// App version — single source of truth is the ROOT package.json ("version",
// what `npm version` bumps and the installer stamps into the archives).
//
// Two ways it arrives:
// - built bundle (tsup): the `__APP_VERSION__` define is injected at build
//   time from the root package.json (tsup.config.ts) — no fs read at runtime.
// - from source (tsx dev, vitest): the define is absent, so the root
//   package.json is read once at import (two levels up from server/src/).
// `typeof` keeps the undeclared-identifier case safe at runtime; esbuild
// rewrites both the reference and the typeof check when the define exists.

declare const __APP_VERSION__: string | undefined;

import { readFileSync } from "node:fs";

function readRootVersion(): string {
  try {
    // new URL relative to this module survives tsx (src/) and vitest, and
    // never depends on process.cwd(); from a dist bundle it resolves to the
    // repo root the same way (dist/ is one level deeper, hence ../..).
    const url = new URL("../../package.json", import.meta.url);
    const pkg = JSON.parse(readFileSync(url, "utf8")) as { version?: string };
    if (typeof pkg.version === "string" && pkg.version.length > 0) return pkg.version;
  } catch {
    // unreadable root package.json — fall through to the last-known version
  }
  return "0.2.0";
}

/** Server identity (package.json version) — reused by the MCP server info. */
export const APP_VERSION: string = typeof __APP_VERSION__ === "string" ? __APP_VERSION__ : readRootVersion();
