#!/usr/bin/env node
/**
 * build-installer.mjs — build the gresy deployable archives.
 *
 * Produces (in dist-installer/):
 *   gresy-<version>-windows-x64.zip
 *   gresy-<version>-linux-x64.tar.gz
 *   SHA256SUMS
 *
 * Archive payload (single top-level folder "gresy-<version>/"):
 *   server/dist/main.js (+.map)   tsup bundle
 *   server/node_modules/          prod deps (installed at build time; bcrypt
 *                                 ships prebuilds for every platform, so one
 *                                 tree runs on both Windows and Linux)
 *   ui-dist/                      built web UI (from ui/dist)
 *   VERSION                       root package.json version
 *   config.example.jsonc          seed for fresh installs
 *   installer/install.ps1         Windows installer/updater/uninstaller
 *   installer/install.sh          Linux installer/updater/uninstaller
 *   installer/bin/WinSW-x64.exe   service wrapper for Windows
 *
 * Usage:
 *   npm run installer
 *   node installer/build-installer.mjs [--skip-build] [--crawler none]
 *
 * --crawler (default: none) would ship a browser engine in the archive; the
 * engine choice belongs to install time on the target machine, so CI builds
 * must keep the default.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import AdmZip from "adm-zip";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const serverDir = path.join(repoRoot, "server");
const uiDir = path.join(repoRoot, "ui");
const distInstaller = path.join(repoRoot, "dist-installer");
const version = JSON.parse(readFileSync(path.join(repoRoot, "package.json"), "utf8")).version;
const topName = `gresy-${version}`;
const staging = path.join(distInstaller, topName);

// ---- args -------------------------------------------------------------------

const args = process.argv.slice(2);
const SKIP_BUILD = args.includes("--skip-build");
if (SKIP_BUILD) args.splice(args.indexOf("--skip-build"), 1);
function flagValue(name) {
  const i = args.indexOf(name);
  if (i === -1 || i + 1 >= args.length) return undefined;
  const v = args[i + 1];
  args.splice(i, 2);
  return v;
}
const TARGET = (flagValue("--target") ?? "all").toLowerCase();
const CRAWLER = (flagValue("--crawler") ?? "none").toLowerCase();
if (args.length > 0) {
  console.error(`unknown arguments: ${args.join(" ")}`);
  process.exit(1);
}
if (!["none", "playwright", "puppeteer"].includes(CRAWLER)) {
  console.error("--crawler must be none|playwright|puppeteer");
  process.exit(1);
}
if (!["all", "windows", "linux"].includes(TARGET)) {
  console.error("--target must be all|windows|linux");
  process.exit(1);
}

// ---- helpers ----------------------------------------------------------------

/** Run a command; abort the build on non-zero exit.
 *  npm's RFC allow-scripts policy rejects a CLI/env-layer allow-scripts value
 *  in project-scoped installs (EALLOWSCRIPTS). `npm run installer` exports the
 *  user's .npmrc allow-scripts as npm_config_allow_scripts into this process's
 *  environment, which would poison the staged npm install — strip those env
 *  keys so the staging install only sees the staged package.json policy. */
function run(cmd, cmdArgs, opts = {}) {
  console.log(`  $ ${cmd} ${cmdArgs.join(" ")}`);
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^npm_config_(allow_scripts|dangerously_allow_all_scripts|strict_allow_scripts)/i.test(key)) delete env[key];
  }
  const res = spawnSync(cmd, cmdArgs, { stdio: "inherit", shell: process.platform === "win32", env, ...opts });
  if (res.status !== 0) {
    console.error(`FAILED (exit ${res.status})`);
    process.exit(1);
  }
}

function treeSize(dir) {
  let total = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name);
    total += entry.isDirectory() ? treeSize(p) : statSync(p).size;
  }
  return total;
}

/** bsdtar ships with Windows 10+ (C:\Windows\System32\tar.exe) — prefer it so
 *  the .zip works even when Git Bash's GNU tar shadows `tar` on PATH. */
function tarCommand() {
  const bsdtar = process.platform === "win32" ? path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe") : null;
  if (bsdtar && existsSync(bsdtar)) return bsdtar;
  return "tar";
}

function createArchive(type, outName, stagingDir, outDir) {
  const out = path.join(outDir, outName);
  rmSync(out, { force: true });
  if (type === "zip") {
    // zip via adm-zip (pure JS, already a server dependency): bsdtar -a works
    // locally but failed silently on the CI Windows runner (exit 1, no output,
    // most likely a spawn-level failure) — removing the external-tool class
    // of failure entirely.
    const zip = new AdmZip();
    zip.addLocalFolder(stagingDir, "");
    zip.writeZip(out);
  } else {
    const tar = tarCommand();
    const cmdArgs = ["-czf", out, "-C", stagingDir, "."];
    console.log(`  $ ${tar} ${cmdArgs.map((a) => (a.includes(" ") ? `"${a}"` : a)).join(" ")}`);
    const res = spawnSync(tar, cmdArgs, { stdio: "inherit", cwd: outDir });
    if (res.error) {
      console.error(`FAILED to spawn tar (${tar}): ${res.error.message}`);
      process.exit(1);
    }
    if (res.status !== 0) {
      console.error(`FAILED: tar exit ${res.status} (see tar stderr above)`);
      process.exit(1);
    }
  }
  console.log(`     ${(statSync(out).size / 1024 / 1024).toFixed(1)} MB`);
}

// ---- main -------------------------------------------------------------------

console.log(`gresy installer build — v${version} (crawler: ${CRAWLER})`);
rmSync(staging, { recursive: true, force: true });
mkdirSync(distInstaller, { recursive: true });
mkdirSync(path.join(staging, "server", "dist"), { recursive: true });
mkdirSync(path.join(staging, "installer", "bin"), { recursive: true });

// 1. workspaces build
if (!SKIP_BUILD) {
  console.log("[1/4] building workspaces (server + ui)");
  run("npm", ["run", "build"], { cwd: repoRoot });
  run("npm", ["run", "build:ui"], { cwd: repoRoot });
} else {
  console.log("[1/4] skipping builds (--skip-build)");
}
if (!existsSync(path.join(serverDir, "dist", "main.js"))) {
  console.error("server/dist/main.js missing — run without --skip-build first");
  process.exit(1);
}
if (!existsSync(path.join(uiDir, "dist", "index.html"))) {
  console.error("ui/dist/index.html missing — run without --skip-build first");
  process.exit(1);
}

// 2. staging payload
console.log("[2/4] staging payload");
copyFileSync(path.join(serverDir, "dist", "main.js"), path.join(staging, "server", "dist", "main.js"));
copyFileSync(path.join(serverDir, "dist", "main.js.map"), path.join(staging, "server", "dist", "main.js.map"));

// prod node_modules — --ignore-scripts: the build machine never executes
// lifecycle scripts; bcrypt resolves its platform prebuild at runtime.
// allowScripts is merged from the root package.json (npm's allow-scripts
// plugin rejects project-scoped installs that carry lifecycle-script deps
// without it).
cpSync(path.join(serverDir, "package.json"), path.join(staging, "server", "package.json"));
const stagedPkg = JSON.parse(readFileSync(path.join(staging, "server", "package.json"), "utf8"));
const rootPkg = JSON.parse(readFileSync(path.join(repoRoot, "package.json"), "utf8"));
if (rootPkg.allowScripts) stagedPkg.allowScripts = rootPkg.allowScripts;
writeFileSync(path.join(staging, "server", "package.json"), JSON.stringify(stagedPkg, null, 2));
run("npm", ["install", "--omit=dev", "--no-audit", "--no-fund", "--ignore-scripts"], { cwd: path.join(staging, "server") });

cpSync(path.join(uiDir, "dist"), path.join(staging, "ui-dist"), { recursive: true });
writeFileSync(path.join(staging, "VERSION"), `${version}\n`);
copyFileSync(path.join(repoRoot, "config.example.jsonc"), path.join(staging, "config.example.jsonc"));
copyFileSync(path.join(repoRoot, "installer", "windows", "install.ps1"), path.join(staging, "installer", "install.ps1"));
copyFileSync(path.join(repoRoot, "installer", "linux", "install.sh"), path.join(staging, "installer", "install.sh"));
chmodSync(path.join(staging, "installer", "install.sh"), 0o755);
const winsw = path.join(repoRoot, "installer", "bin", "WinSW-x64.exe");
if (TARGET === "all" || TARGET === "windows") {
  if (!existsSync(winsw)) {
    console.error(`missing ${winsw} — run: node installer/fetch-winsw.mjs`);
    process.exit(1);
  }
  copyFileSync(winsw, path.join(staging, "installer", "bin", "WinSW-x64.exe"));
}

// 3. archives — contents land at the archive ROOT (installers expect to be run
//    from inside the extracted folder; no extra nesting level)
console.log("[3/4] creating archives");
console.log(`      payload: ${(treeSize(staging) / 1024 / 1024).toFixed(1)} MB`);
if (TARGET === "all" || TARGET === "windows") {
  createArchive("zip", `${topName}-windows-x64.zip`, staging, distInstaller);
}
if (TARGET === "all" || TARGET === "linux") {
  createArchive("tgz", `${topName}-linux-x64.tar.gz`, staging, distInstaller);
}

// 4. checksums
console.log("[4/4] SHA256SUMS");
const lines = readdirSync(distInstaller)
  .filter((f) => f.startsWith(topName) && (f.endsWith(".zip") || f.endsWith(".tar.gz")))
  .sort()
  .map((file) => `${createHash("sha256").update(readFileSync(path.join(distInstaller, file))).digest("hex")}  ${file}`);
writeFileSync(path.join(distInstaller, "SHA256SUMS"), lines.join("\n") + "\n");

console.log(`\nDone. Artifacts in ${distInstaller}`);
for (const line of lines) console.log(`  ${line.slice(0, 16)}…  ${line.split("  ")[1]}`);
