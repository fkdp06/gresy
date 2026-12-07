#!/usr/bin/env node
/**
 * fetch-winsw.mjs — download and pin WinSW-x64.exe into installer/bin/.
 *
 * Downloads WinSW v2 (x64) from GitHub releases, verifies its SHA256 against
 * the pinned hash in installer/winsw-pin.json, and writes installer/bin/WinSW-x64.exe.
 * Run once per machine that builds the installer (CI does it automatically).
 *
 * Usage: node installer/fetch-winsw.mjs
 */
import { createHash } from "node:crypto";
import { createWriteStream, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const dir = path.dirname(fileURLToPath(import.meta.url));
const pinPath = path.join(dir, "winsw-pin.json");
const outPath = path.join(dir, "bin", "WinSW-x64.exe");

const pin = JSON.parse(readFileSync(pinPath, "utf8"));
const url = `https://github.com/winsw/winsw/releases/download/v${pin.version}/WinSW-x64.exe`;

if (!existsSync(path.dirname(outPath))) mkdirSync(path.dirname(outPath), { recursive: true });

console.log(`downloading WinSW v${pin.version} ...`);
const res = await fetch(url, { signal: AbortSignal.timeout(60_000) });
if (!res.ok || !res.body) {
  console.error(`download failed: HTTP ${res.status} from ${url}`);
  process.exit(1);
}
const buf = Buffer.from(await res.arrayBuffer());
const sha = createHash("sha256").update(buf).digest("hex");
if (sha !== pin.sha256) {
  console.error(`SHA256 mismatch:\n  expected ${pin.sha256}\n  actual   ${sha}`);
  console.error("refusing to write an unverified binary. If WinSW released a new build,");
  console.error("update installer/winsw-pin.json deliberately (download once, verify, commit).");
  process.exit(1);
}
writeFileSync(outPath, buf);
console.log(`ok: ${outPath} (${(buf.length / 1024 / 1024).toFixed(1)} MB, sha256 verified)`);
