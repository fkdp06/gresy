// One-shot live /v1/system/check proof against the BUILT server (dist/main.js)
// on a fresh live prefix (gresl — the step-5 live prefix, wiped first), with a
// real Ollama:
//   1. healthy ollama ks -> all checks ok, probe=1 verifies dim=768
//   2. ks with unreachable provider -> its check fails loudly
//   3. drop the entry table -> schema fail -> POST /v1/system/init repairs
//      -> check clean
//   4. docs-json reflects the updated route (?model/?url/?probe)
//   5. teardown: 0 ks rows/tables, admin back to seeded state, no node
//      processes left
import { spawn } from "node:child_process";
import { readFileSync, rmSync } from "node:fs";
import { Client } from "pg";

const DB = "postgresql://gresy:gresy@localhost/gresy";
const PREFIX = "gresl";
const PORT = 18083;
const BASE = `http://127.0.0.1:${PORT}`;
const OLLAMA = "http://localhost:11434";
const OLLAMA_MODEL = "nomic-embed-text";
const LOG_FILE = "C:\\Users\\Admit\\AppData\\Local\\Temp\\opencode\\gresy-live-check.log";

function log(...args) {
  console.log("[livecheck]", ...args);
}

const results = [];
function record(name, ok, detail) {
  results.push({ name, ok, detail });
  log(`${ok ? "PASS" : "FAIL"} — ${name}: ${detail}`);
}

async function q(sql, params) {
  const c = new Client({ connectionString: DB });
  await c.connect();
  const r = await c.query(sql, params);
  await c.end();
  return r.rows;
}

async function api(method, url, { token } = {}) {
  const headers = {};
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await fetch(`${BASE}${url}`, { method, headers });
  let json = null;
  try {
    json = await res.json();
  } catch {}
  return { status: res.status, body: json };
}

// fresh live schema
await q(`DROP TABLE IF EXISTS ${PREFIX}_user_permissions CASCADE`);
await q(`DROP TABLE IF EXISTS ${PREFIX}_ks CASCADE`);
await q(`DROP TABLE IF EXISTS ${PREFIX}_users CASCADE`);
try {
  rmSync(LOG_FILE, { force: true });
} catch {}

const child = spawn("node", ["dist/main.js"], {
  env: {
    ...process.env,
    GRESY_DATABASE_URL: DB,
    GRESY_TABLE_PREFIX: PREFIX,
    GRESY_PORT: String(PORT),
    GRESY_HOST: "127.0.0.1",
    GRESY_JWT_SECRET: "live-check-secret",
    GRESY_LOG_FILE: LOG_FILE,
    GRESY_EMBEDDING_URL: OLLAMA,
    GRESY_EMBEDDING_MODEL: OLLAMA_MODEL,
  },
  stdio: ["ignore", "ignore", "ignore"],
});
let childExited = false;
child.on("exit", () => {
  childExited = true;
});

async function waitHealthy() {
  const deadline = Date.now() + 30000;
  for (;;) {
    if (childExited) throw new Error("server exited before becoming healthy");
    try {
      const r = await fetch(`${BASE}/health`);
      if (r.ok) return;
    } catch {}
    if (Date.now() > deadline) throw new Error("server did not become healthy");
    await new Promise((r) => setTimeout(r, 300));
  }
}

await waitHealthy();
log("server up on", BASE);

try {
  const login = await fetch(`${BASE}/v1/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username: "admin", password: "Qwerty12345" }),
  });
  const loginBody = await login.json().catch(() => null);
  if (login.status !== 200 || !loginBody?.token) throw new Error(`admin login failed: ${login.status}`);
  const token = loginBody.token;

  // create a healthy ollama ks
  const created = await fetch(`${BASE}/v1/ks`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ alias: "demo", model: OLLAMA_MODEL, description: "check-suite live ks" }),
  });
  record("create healthy ollama ks", created.status === 201, `status=${created.status}`);

  // create an unreachable-provider ks (dim given -> probe skipped)
  const dead = await fetch(`${BASE}/v1/ks`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ alias: "deadks", provider: "ollama", model: OLLAMA_MODEL, dim: 768, url: "http://127.0.0.1:9" }),
  });
  record("create unreachable-provider ks", dead.status === 201, `status=${dead.status}`);

  // ---- 1. healthy check (no probe) --------------------------------------------
  let check = await api("GET", "/v1/system/check", { token });
  let resultsArr = check.body?.results ?? [];
  const byId = (id) => resultsArr.find((r) => r.id === id);
  record(
    "check answers 200 with per-check results",
    check.status === 200,
    `status=${check.status} checks=${resultsArr.length} ids=${resultsArr.map((r) => r.id).join(",")}`,
  );
  record(
    "healthy suite: node/postgres/pgvector/schema/provider/model ok; docs ok; deadks fails loudly",
    ["node", "postgres", "pgvector", "schema", "provider", "model"].every((id) => byId(id)?.status === "ok") &&
      byId("model:demo")?.status === "ok" &&
      byId("model:deadks")?.status === "fail" &&
      String(byId("model:deadks").detail).includes("cannot reach"),
    `schema=${byId("schema").detail} demo=${byId("model:demo").status} deadks=${byId("model:deadks").status} (${String(byId("model:deadks").detail).slice(0, 90)})`,
  );

  // ---- 2. probe=1 verifies the dimension ----------------------------------------
  check = await api("GET", "/v1/system/check?probe=1", { token });
  resultsArr = check.body?.results ?? [];
  const probeDemo = byId("model:demo");
  record(
    "probe=1: demo check embeds a test string and reports dim=768 (ok)",
    check.status === 200 && probeDemo?.status === "ok" && String(probeDemo.detail).includes("dim=768"),
    `status=${probeDemo?.status} detail=${String(probeDemo?.detail ?? "")}`,
  );
  const probeModel = byId("model");
  record(
    "probe=1: default model verified dim=768",
    probeModel?.status === "ok" && String(probeModel.detail).includes("dim=768"),
    `detail=${String(probeModel?.detail ?? "")}`,
  );

  // ---- 3. drop the entry table -> schema fail -> init repairs --------------------
  await q(`DROP TABLE "${PREFIX}_ks_demo"`);
  check = await api("GET", "/v1/system/check", { token });
  resultsArr = check.body?.results ?? [];
  const schemaBroken = byId("schema");
  record(
    "dropped entry table -> schema check fails with the gap named",
    schemaBroken?.status === "fail" && String(schemaBroken.detail).includes("entry table missing for: demo"),
    `status=${schemaBroken?.status} detail=${String(schemaBroken?.detail ?? "")}`,
  );

  const init = await fetch(`${BASE}/v1/system/init`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({}),
  });
  const initBody = await init.json().catch(() => null);
  record(
    "POST /v1/system/init repairs the missing table",
    init.status === 200 && initBody?.repaired?.includes("demo"),
    `status=${init.status} repaired=${JSON.stringify(initBody?.repaired)}`,
  );

  check = await api("GET", "/v1/system/check", { token });
  resultsArr = check.body?.results ?? [];
  const schemaFixed = byId("schema");
  record(
    "check clean after repair (schema ok, 2 knowledge source(s))",
    schemaFixed?.status === "ok" && String(schemaFixed.detail).includes("2 knowledge source(s)"),
    `status=${schemaFixed?.status} detail=${String(schemaFixed?.detail ?? "")}`,
  );

  // ---- 4. docs-json reflects the updated route -----------------------------------
  const doc = await (await fetch(`${BASE}/docs-json`)).json();
  const op = doc.paths?.["/v1/system/check"]?.get;
  const paramNames = (op?.parameters ?? []).map((p) => p.name).sort();
  record(
    "docs-json: /v1/system/check GET with ?model/?url/?probe, no 'step 9' note",
    Boolean(op) && ["model", "probe", "url"].every((p) => paramNames.includes(p)) && !String(op.description ?? "").includes("step 9"),
    `params=${paramNames.join(",")} descSnippet=${String(op?.description ?? "").slice(0, 80)}`,
  );

  // ---- 5. teardown ---------------------------------------------------------------
  for (const alias of ["demo", "deadks"]) {
    await fetch(`${BASE}/v1/ks/${alias}/delete`, { method: "POST", headers: { authorization: `Bearer ${token}` } });
  }
  await q(`DELETE FROM ${PREFIX}_user_permissions`);
  await q(`DELETE FROM ${PREFIX}_users WHERE username <> 'admin'`);
  await q(`UPDATE ${PREFIX}_users SET password_hash = NULL, api_key_hash = NULL, full_name = '', updated_by = NULL, updated_at = now() WHERE username = 'admin'`);

  const ksRows = (await q(`SELECT count(*)::int AS n FROM ${PREFIX}_ks`))[0].n;
  const ksTables = (await q(`SELECT count(*)::int AS n FROM pg_tables WHERE schemaname='public' AND tablename LIKE '${PREFIX}\\_ks\\_%'`))[0].n;
  const adminState = (await q(`SELECT password_hash IS NULL AND api_key_hash IS NULL AS seeded FROM ${PREFIX}_users WHERE username = 'admin'`))[0];
  record(
    "teardown pristine: 0 ks rows, 0 entry tables, admin seeded",
    ksRows === 0 && ksTables === 0 && adminState?.seeded === true,
    `ksRows=${ksRows} ksTables=${ksTables} adminSeeded=${adminState?.seeded}`,
  );

  // key-leak sweep (no keys were used, but the suite must not leak any)
  let logText = "";
  try {
    logText = readFileSync(LOG_FILE, "utf8");
  } catch {}
  record("no secrets in the log file", !/sk-[A-Za-z0-9]{16,}/.test(logText), `scanned ${logText.length} log bytes`);
} finally {
  child.kill();
  await new Promise((r) => setTimeout(r, 500));
  if (!childExited) child.kill("SIGKILL");
}

console.log("\n==== LIVE CHECK-SUITE PROOF SUMMARY ====");
for (const r of results) console.log(`${r.ok ? "PASS" : "FAIL"} ${r.name}: ${r.detail}`);
const failed = results.filter((r) => !r.ok);
console.log(failed.length === 0 ? "ALL LIVE CHECK-SUITE PROOFS PASSED" : `${failed.length} FAILED`);
process.exit(failed.length === 0 ? 0 : 1);
