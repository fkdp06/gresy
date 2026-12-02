import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    environment: "node",
    testTimeout: 30000,
    hookTimeout: 30000,
    // stream logs straight through instead of buffering per test — keeps
    // diagnostics visible when a hook hangs (see NOTE in test/db.test.ts)
    disableConsoleIntercept: true,
  },
});
