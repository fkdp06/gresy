import { defineConfig } from "tsup";

export default defineConfig({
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


