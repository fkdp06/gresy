// One-shot /docs-json check against a booted server (the e2e suite also
// asserts these paths, but the live proof should show the BUILT artifact).
// Covers the feed surface (step 4) AND the step-5 search/reading/MCP surface.
import { spawn } from "node:child_process";

const child = spawn("node", ["dist/main.js"], {
  env: {
    ...process.env,
    GRESY_DATABASE_URL: "postgresql://gresy:gresy@localhost/gresy",
    GRESY_TABLE_PREFIX: "gres",
    GRESY_PORT: "18081",
    GRESY_HOST: "127.0.0.1",
    GRESY_JWT_SECRET: "docsjson-check",
    GRESY_LOG_FILE: "C:/Users/Admit/AppData/Local/Temp/opencode/gresy-docsjson.log",
  },
  stdio: ["ignore", "ignore", "ignore"],
});

const deadline = Date.now() + 20000;
let doc = null;
for (;;) {
  try {
    const r = await fetch("http://127.0.0.1:18081/docs-json");
    if (r.ok) {
      doc = await r.json();
      break;
    }
  } catch {}
  if (Date.now() > deadline) break;
  await new Promise((r) => setTimeout(r, 300));
}
child.kill();

const wanted = [
  "/v1/ks/{alias}/feed/text",
  "/v1/ks/{alias}/feed/file",
  "/v1/ks/{alias}/feed/url",
  "/v1/feeds/{jobId}",
  "/v1/feeds",
  // step 5
  "/v1/search",
  "/v1/ks/{alias}/entries",
  "/v1/ks/{alias}/entries/{id}",
  "/v1/ks/{alias}/sources",
  "/v1/ks/{alias}/tags",
  "/v1/ks/{alias}/prune",
  "/mcp",
];
const missing = wanted.filter((p) => !doc?.paths?.[p]);
console.log(`[docs-json] step-4+5 paths present: ${wanted.length - missing.length}/${wanted.length}`, missing.length ? `MISSING: ${missing.join(", ")}` : "");
console.log(`[docs-json] /v1/search POST body props: ${Object.keys(doc?.paths?.["/v1/search"]?.post?.requestBody?.content?.["application/json"]?.schema?.properties ?? {}).join(", ")}`);
console.log(`[docs-json] feed/text bearerAuth: ${JSON.stringify(doc?.paths?.["/v1/ks/{alias}/feed/text"]?.post?.security)}`);
process.exit(missing.length === 0 ? 0 : 1);
