import vue from "@vitejs/plugin-vue";
import { fileURLToPath, URL } from "node:url";
import { readFileSync } from "node:fs";
import UnoCSS from "unocss/vite";
import { defineConfig } from "vite";

// App version from the ROOT package.json (the release version — `npm version`
// bumps only that one), injected as a compile-time constant (the footer prints
// it next to the copyright).
const rootPkg = JSON.parse(readFileSync(fileURLToPath(new URL("../package.json", import.meta.url)), "utf8")) as { version: string };

// gresy SPA. UnoCSS before vue per the UnoCSS Vue guide.
// Dev proxies the server's surfaces to a local gresy so the SPA talks to the
// same-origin API — no CORS anywhere. Target: GRESY_UI_API_URL when set
// (e.g. a remote gresy instance), else
// http://localhost:GRESY_PORT (default 8080). Explicit 127.0.0.1 avoids the
// Windows IPv6-localhost pitfall: gresy binds 127.0.0.1, and a bare
// `localhost` tries ::1 first (Node autoSelectFamily), which refuses.
const apiUrl = process.env.GRESY_UI_API_URL ?? `http://127.0.0.1:${process.env.GRESY_PORT ?? "8080"}`;
const target = /^https?:\/\//.test(apiUrl) ? apiUrl : `http://${apiUrl}`;

export default defineConfig({
  define: {
    __APP_VERSION__: JSON.stringify(rootPkg.version),
  },
  plugins: [UnoCSS(), vue()],
  resolve: {
    alias: {
      "@": fileURLToPath(new URL("./src", import.meta.url)),
    },
  },
  server: {
    proxy: {
      "/v1": target,
      "/docs": target,
      "/docs-json": target,
      "/health": target,
      "/mcp": target,
    },
  },
});
