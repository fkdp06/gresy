import { defineConfig } from "tsup";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

// Single version source: the ROOT package.json (what `npm version` bumps and
// the installer stamps into archives). Injected as a compile-time define — the
// installed payload has no package.json next to server/dist/, so the version
// must live in the bundle itself. src/version.ts falls back to reading the
// root package.json when the define is absent (tsx dev, vitest).
const rootPkg = JSON.parse(readFileSync(fileURLToPath(new URL("../package.json", import.meta.url)), "utf8")) as { version: string };

export default defineConfig({
  define: {
    __APP_VERSION__: JSON.stringify(rootPkg.version),
  },
  entry: {
    main: "src/main.ts",
  },
  // (a probe entry is bundled ad hoc via `npx tsup --format esm src/probe.ts` when needed)
  format: ["esm"],
  target: "node20",
  platform: "node",
  sourcemap: true,
  clean: true,
  splitting: false,
  // pino + transports must stay external: pino-pretty/pino-roll are CJS and
  // dynamically require node builtins (tty etc.) at runtime, which breaks
  // inside the ESM bundle; they resolve from node_modules at run time.
  external: ["pino", "pino-pretty", "pino-roll", "sonic-boom"],
});


