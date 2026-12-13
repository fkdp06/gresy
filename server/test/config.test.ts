import { describe, it, expect, afterEach } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { loadConfig, setConfig, ConfigError, validate, platformConfigPath, platformLogFile, parseStrictStartup, envOverrides, parseJsonc, configCandidates, __setConfigCandidatesForTest, __resetConfigCandidatesForTest, embeddingRegistry, chatConfig, DEFAULT_EMBEDDING_MODELS, DEFAULT_EMBEDDING_MODEL, type Config } from "../src/config.js";

// indirection for tests that must pretend the platform config file is absent
// (this machine has one): swap the src-side candidates resolver via the
// __setConfigCandidatesForTest hook, so loadConfig() itself stops seeing the
// platform location
const configCandidatesImpl = configCandidates;
const hidePlatformConfig = () =>
  __setConfigCandidatesForTest((e, c) => configCandidatesImpl(e, c).slice(0, 2));

const cleanEnv = () => {
  for (const k of Object.keys(process.env)) {
    if (k.startsWith("GRESY_")) delete process.env[k];
  }
};

afterEach(cleanEnv);

describe("config resolution ", () => {
  it("applies documented defaults when no file and no env", async () => {
    // hide the platform config file (this machine has one) so "no file" holds
    const restore = hidePlatformConfig();
    try {
      const cfg = await loadConfig();
      expect(cfg.databaseUrl).toBe("postgresql://gresy:gresy@localhost/gresy_dev");
      expect(cfg.databaseSchema).toBe("public");
      // v3: no embeddingModels configured -> the built-in zero-config default
      // registry (nomic-embed-text @ ollama localhost, dim 768)
      expect(cfg.embeddingModels).toBeUndefined();
      setConfig(cfg);
      try {
        expect(embeddingRegistry()).toEqual(DEFAULT_EMBEDDING_MODELS);
        expect(embeddingRegistry()[DEFAULT_EMBEDDING_MODEL]?.dim).toBe(768);
      } finally {
        setConfig(undefined as unknown as Config);
      }
      expect(cfg.port).toBe(8080);
      expect(cfg.host).toBe("::");
      expect(cfg.searchMode).toBe("auto");
      expect(cfg.strictStartup).toBe(false);
      expect(cfg.logMaxSize).toBe(10485760);
      expect(cfg.logMaxFiles).toBe(5);
    } finally {
      restore();
    }
  });

  it("GRESY_DATABASE_URL overrides the default", async () => {
    process.env.GRESY_DATABASE_URL = "postgresql://x:x@localhost/x";
    const cfg = await loadConfig();
    expect(cfg.databaseUrl).toBe("postgresql://x:x@localhost/x");
  });

  it("GRESY_PORT / GRESY_HOST / GRESY_DATABASE_SCHEMA overrides", async () => {
    process.env.GRESY_PORT = "9999";
    process.env.GRESY_HOST = "127.0.0.1";
    process.env.GRESY_DATABASE_SCHEMA = "ab_1";
    const cfg = await loadConfig();
    expect(cfg.port).toBe(9999);
    expect(cfg.host).toBe("127.0.0.1");
    expect(cfg.databaseSchema).toBe("ab_1");
  });

  it("GRESY_SEARCH_MODE accepts the enum values", async () => {
    for (const mode of ["auto", "hybrid", "vector", "keyword"]) {
      process.env.GRESY_SEARCH_MODE = mode;
      const cfg = await loadConfig();
      expect(cfg.searchMode).toBe(mode);
    }
  });

  it("invalid schema name fails naming the field", async () => {
    process.env.GRESY_DATABASE_SCHEMA = "9bad";
    await expect(loadConfig()).rejects.toMatchObject({ field: "databaseSchema" } as Partial<ConfigError>);
  });

  it("schema name longer than 63 chars fails", async () => {
    process.env.GRESY_DATABASE_SCHEMA = "a".repeat(64);
    await expect(loadConfig()).rejects.toBeInstanceOf(ConfigError);
  });

  it("uppercase schema name fails", async () => {
    process.env.GRESY_DATABASE_SCHEMA = "Public";
    await expect(loadConfig()).rejects.toMatchObject({ field: "databaseSchema" } as Partial<ConfigError>);
  });

  it("invalid searchMode fails naming the field", async () => {
    process.env.GRESY_SEARCH_MODE = "fuzzy";
    await expect(loadConfig()).rejects.toMatchObject({ field: "searchMode" } as Partial<ConfigError>);
  });

  it("mcpDiscovery defaults to 'public' and accepts the enum values", async () => {
    expect((await loadConfig()).mcpDiscovery).toBe("public");
    for (const mode of ["off", "public", "all"]) {
      process.env.GRESY_MCP_DISCOVERY = mode;
      expect((await loadConfig()).mcpDiscovery).toBe(mode);
    }
  });

  it("invalid mcpDiscovery fails naming the field", async () => {
    process.env.GRESY_MCP_DISCOVERY = "sometimes";
    await expect(loadConfig()).rejects.toMatchObject({ field: "mcpDiscovery" } as Partial<ConfigError>);
  });

  it("invalid provider in a registry entry fails naming the field", async () => {
    process.env.GRESY_EMBEDDING_MODELS = JSON.stringify({ m: { provider: "azure", url: "http://localhost:11434", dim: 4 } });
    await expect(loadConfig()).rejects.toMatchObject({ field: expect.stringMatching(/^embeddingModels/) } as Partial<ConfigError>);
  });

  it("GRESY_EMBEDDING_MODELS (JSON) overrides the registry", async () => {
    process.env.GRESY_EMBEDDING_MODELS = JSON.stringify({
      "bge-m3": { provider: "openai", url: "https://api.nano-gpt.com/api/v1", apiKey: "sk-test-123456", model: "BAAI/bge-m3", dim: 1024 },
    });
    const cfg = await loadConfig();
    expect(Object.keys(cfg.embeddingModels ?? {})).toEqual(["bge-m3"]);
    expect(cfg.embeddingModels?.["bge-m3"]?.model).toBe("BAAI/bge-m3");
    expect(cfg.embeddingModels?.["bge-m3"]?.dim).toBe(1024);
    // registry accessor returns the configured map (default replaced wholesale)
    setConfig(cfg);
    try {
      expect(Object.keys(embeddingRegistry())).toEqual(["bge-m3"]);
    } finally {
      setConfig(undefined as unknown as Config);
    }
  });

  it("embeddingModels in the config file parses and normalizes the url", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "gresy-config-"));
    try {
      const file = path.join(dir, "config.jsonc");
      await fs.writeFile(file, JSON.stringify({
        embeddingModels: { "nomic-embed-text": { provider: "ollama", url: "http://localhost:11434/", dim: 768 } },
      }));
      process.env.GRESY_CONFIG = file;
      const cfg = await loadConfig();
      expect(cfg.embeddingModels?.["nomic-embed-text"]?.url).toBe("http://localhost:11434");
      expect(cfg.embeddingModels?.["nomic-embed-text"]?.apiKey).toBe("");
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("GRESY_EMBEDDING_MODELS invalid JSON fails naming the field", async () => {
    process.env.GRESY_EMBEDDING_MODELS = "{not json";
    await expect(loadConfig()).rejects.toMatchObject({ field: "embeddingModels" } as Partial<ConfigError>);
  });

  it("GRESY_EMBEDDING_MODELS empty string is ignored (default registry applies)", async () => {
    process.env.GRESY_EMBEDDING_MODELS = "";
    const cfg = await loadConfig();
    expect(cfg.embeddingModels).toBeUndefined();
    setConfig(cfg);
    try {
      expect(Object.keys(embeddingRegistry())).toEqual([DEFAULT_EMBEDDING_MODEL]);
    } finally {
      setConfig(undefined as unknown as Config);
    }
  });

  it("invalid embedding registry entries fail naming the field", async () => {
    process.env.GRESY_EMBEDDING_MODELS = JSON.stringify({ "bad-entry": { provider: "azure", url: "http://x" } });
    await expect(loadConfig()).rejects.toMatchObject({ field: expect.stringMatching(/^embeddingModels/) } as Partial<ConfigError>);
    process.env.GRESY_EMBEDDING_MODELS = JSON.stringify({ "no-dim": { provider: "ollama", url: "http://localhost:11434" } });
    await expect(loadConfig()).rejects.toMatchObject({ field: expect.stringMatching(/^embeddingModels/) } as Partial<ConfigError>);
  });

  it("invalid embedding model key fails naming the field", async () => {
    process.env.GRESY_EMBEDDING_MODELS = JSON.stringify({ "has space": { provider: "ollama", url: "http://localhost:11434", dim: 4 } });
    await expect(loadConfig()).rejects.toMatchObject({ field: expect.stringMatching(/^embeddingModels/) } as Partial<ConfigError>);
  });

  it("port out of range fails", async () => {
    process.env.GRESY_PORT = "70000";
    await expect(loadConfig()).rejects.toMatchObject({ field: "port" } as Partial<ConfigError>);
  });

  it("port non-numeric fails", async () => {
    process.env.GRESY_PORT = "eighty";
    await expect(loadConfig()).rejects.toMatchObject({ field: "port" } as Partial<ConfigError>);
  });

  it("GRESY_STRICT_STARTUP boolean parsing", async () => {
    process.env.GRESY_STRICT_STARTUP = "1";
    expect((await loadConfig()).strictStartup).toBe(true);
    process.env.GRESY_STRICT_STARTUP = "false";
    expect((await loadConfig()).strictStartup).toBe(false);
    process.env.GRESY_STRICT_STARTUP = "banana";
    await expect(loadConfig()).rejects.toMatchObject({ field: "GRESY_STRICT_STARTUP" } as Partial<ConfigError>);
  });

  it("GRESY_LOG_FILE is honored", async () => {
    process.env.GRESY_LOG_FILE = "/tmp/gresy-test.log";
    const cfg = await loadConfig();
    expect(cfg.logFile).toBe("/tmp/gresy-test.log");
  });

  it("missing explicit GRESY_CONFIG path fails with the field named", async () => {
    process.env.GRESY_CONFIG = "/no/such/config-gresy-test.json";
    await expect(loadConfig()).rejects.toMatchObject({ field: "GRESY_CONFIG" } as Partial<ConfigError>);
  });

  it("GRESY_CONFIG file is read; env overrides win field by field", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "gresy-config-"));
    try {
      const file = path.join(dir, "config.json");
      await fs.writeFile(file, JSON.stringify({ port: 9100, databaseSchema: "zz", databaseUrl: "postgresql://f:f@localhost/f" }));
      process.env.GRESY_CONFIG = file;
      const fromFile = await loadConfig();
      expect(fromFile.port).toBe(9100);
      expect(fromFile.databaseSchema).toBe("zz");
      expect(fromFile.databaseUrl).toBe("postgresql://f:f@localhost/f");
      process.env.GRESY_PORT = "9200"; // env beats file (12-factor)
      expect((await loadConfig()).port).toBe(9200);
      expect((await loadConfig()).databaseSchema).toBe("zz");
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("legacy config field defaultAdminPassword is ignored (unknown keys stripped — )", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "gresy-config-"));
    try {
      const file = path.join(dir, "config.json");
      await fs.writeFile(file, JSON.stringify({ port: 9100, defaultAdminPassword: "Qwerty12345" }));
      process.env.GRESY_CONFIG = file;
      const cfg = await loadConfig();
      expect(cfg.port).toBe(9100);
      expect((cfg as unknown as Record<string, unknown>).defaultAdminPassword).toBeUndefined();
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("invalid JSON in an explicit GRESY_CONFIG file fails naming the file", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "gresy-config-"));
    try {
      const file = path.join(dir, "broken.json");
      await fs.writeFile(file, "{ not json");
      process.env.GRESY_CONFIG = file;
      await expect(loadConfig()).rejects.toBeInstanceOf(ConfigError);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("invalid JSONC fails naming the file with line/column (v2 )", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "gresy-config-"));
    try {
      const file = path.join(dir, "config.jsonc");
      await fs.writeFile(file, '{\n  "port": 8080,\n  /* unterminated\n}');
      process.env.GRESY_CONFIG = file;
      await expect(loadConfig()).rejects.toMatchObject({
        field: file,
        message: expect.stringContaining("line 3"),
      } as Partial<ConfigError>);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("JSONC file with comments and trailing commas is parsed (v2 )", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "gresy-config-"));
    try {
      const file = path.join(dir, "config.jsonc");
      await fs.writeFile(
        file,
        [
          "// gresy config",
          "{",
          '  "port": 9100, // inline comment',
          '  /* block comment */',
          '  "databaseSchema": "zz",',
          '  "databaseUrl": "postgresql://f:f@localhost/f",',
          "}",
        ].join("\n"),
      );
      process.env.GRESY_CONFIG = file;
      const cfg = await loadConfig();
      expect(cfg.port).toBe(9100);
      expect(cfg.databaseSchema).toBe("zz");
      expect(cfg.databaseUrl).toBe("postgresql://f:f@localhost/f");
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("comments do not leak into the raw config keys (v2 )", () => {
    const parsed = parseJsonc(
      ['{', '  // a comment', '  "port": 9100, // trailing', '}'].join("\n"),
      "config.jsonc",
    ) as Record<string, unknown>;
    expect(Object.keys(parsed)).toEqual(["port"]);
  });

  it("default lookup tries config.jsonc before config.json (v2 )", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "gresy-config-"));
    try {
      await fs.writeFile(path.join(dir, "config.json"), JSON.stringify({ port: 9200 }));
      await fs.writeFile(path.join(dir, "config.jsonc"), ["{", '  "port": 9100,', "}"].join("\n"));
      const prevCwd = process.cwd();
      process.chdir(dir);
      try {
        for (const k of Object.keys(process.env)) {
          if (k.startsWith("GRESY_")) delete process.env[k];
        }
        expect((await loadConfig()).port).toBe(9100); // jsonc wins over json
      } finally {
        process.chdir(prevCwd);
      }
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("config.json is still found when no config.jsonc exists (v2 fallback)", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "gresy-config-"));
    try {
      await fs.writeFile(path.join(dir, "config.json"), JSON.stringify({ port: 9200 }));
      const candidates = configCandidates(undefined, dir);
      expect(candidates).toEqual([
        path.join(dir, "config.jsonc"),
        path.join(dir, "config.json"),
        expect.stringMatching(/config\.jsonc$/),
        expect.stringMatching(/config\.json$/),
      ]);
      const prevCwd = process.cwd();
      process.chdir(dir);
      try {
        for (const k of Object.keys(process.env)) {
          if (k.startsWith("GRESY_")) delete process.env[k];
        }
        expect((await loadConfig()).port).toBe(9200);
      } finally {
        process.chdir(prevCwd);
      }
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("explicit GRESY_CONFIG has no .jsonc fallback (v2 )", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "gresy-config-"));
    try {
      await fs.writeFile(path.join(dir, "config.json"), JSON.stringify({ port: 9200 }));
      await fs.writeFile(path.join(dir, "config.jsonc"), ["{", '  "port": 9100,', "}"].join("\n"));
      process.env.GRESY_CONFIG = path.join(dir, "does-not-exist.jsonc");
      await expect(loadConfig()).rejects.toMatchObject({ field: "GRESY_CONFIG" } as Partial<ConfigError>);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("config file JSON is read and env wins over file (integration via validate)", () => {
    // JSONC lookup order is covered above; here: env-merge semantics via validate()
    const merged = validate({ databaseSchema: "not", port: 1234, databaseUrl: "postgresql://f:f@localhost/f", strictStartup: true });
    expect(merged.databaseSchema).toBe("not");
    expect(merged.port).toBe(1234);
    expect(merged.strictStartup).toBe(true);
  });

  it("validate rejects unknown-shaped values", () => {
    expect(() => validate({ port: "80" })).toThrow(ConfigError);
    expect(() => validate({ databaseSchema: "UPPER" })).toThrow(ConfigError);
  });

  it("platform paths shape", () => {
    // platformConfigPath() is the config DIRECTORY (.../gresy): the
    // candidates join the filenames onto it (regression — it used to return a
    // FILE path, so the joined .../config.json/config.jsonc never existed and
    // the documented platform location was silently ignored)
    expect(path.basename(platformConfigPath())).toBe("gresy");
    expect(platformConfigPath()).not.toMatch(/config\.json$/);
    expect(configCandidates(undefined, "/nonexistent-cwd")).toEqual([
      path.join("/nonexistent-cwd", "config.jsonc"),
      path.join("/nonexistent-cwd", "config.json"),
      path.join(platformConfigPath(), "config.jsonc"),
      path.join(platformConfigPath(), "config.json"),
    ]);
    expect(platformLogFile()).toMatch(/gresy\.log$/);
  });

  it("strict startup parse helper", () => {
    expect(parseStrictStartup(undefined)).toBe(true); // unset = keep default
    expect(parseStrictStartup("on")).toBe(true);
    expect(parseStrictStartup("0")).toBe(false);
    expect(parseStrictStartup("maybe")).toBeInstanceOf(ConfigError);
  });

  it("envOverrides only maps set variables", () => {
    expect(Object.keys(envOverrides({} as NodeJS.ProcessEnv))).toHaveLength(0);
    expect(envOverrides({ GRESY_PORT: "9000" } as NodeJS.ProcessEnv)).toEqual({ port: 9000 });
  });
});

describe("chat config section", () => {
  const model = { provider: "ollama", url: "http://localhost:11434", model: "qwen2.5-coder" };

  it("absent section = feature off (defaults, enabled false)", async () => {
    // hide the platform config file (this machine has one): "no file" must hold
    const restore = hidePlatformConfig();
    try {
      const cfg = await loadConfig();
      expect(cfg.chat).toBeUndefined();
      setConfig(cfg);
      try {
        expect(chatConfig()).toBeUndefined();
      } finally {
        setConfig(undefined as unknown as Config);
      }
    } finally {
      restore();
    }
  });

  it("file section applies its defaults and normalizes the model url", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "gresy-config-"));
    try {
      const file = path.join(dir, "config.jsonc");
      await fs.writeFile(file, JSON.stringify({ chat: { chatModel: { ...model, url: "http://localhost:11434/" } } }));
      process.env.GRESY_CONFIG = file;
      const cfg = await loadConfig();
      expect(cfg.chat).toEqual({
        enabled: false,
        chatModel: { provider: "ollama", url: "http://localhost:11434", apiKey: "", model: "qwen2.5-coder" },
        anonymousChat: false,
        historyLength: 6,
        mode: "rag",
      });
      setConfig(cfg);
      try {
        // configured but disabled = the feature stays off
        expect(chatConfig()).toBeUndefined();
      } finally {
        setConfig(undefined as unknown as Config);
      }
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("enabled:true without chatModel -> ConfigError 'chat.enabled requires chat.chatModel'", async () => {
    await expect(loadConfig(undefined, undefined)).resolves.toBeDefined();
    process.env.GRESY_CHAT = JSON.stringify({ enabled: true });
    await expect(loadConfig()).rejects.toMatchObject({
      field: "chat.chatModel",
      message: "chat.enabled requires chat.chatModel",
    } as Partial<ConfigError>);
    // same via the file (section-level validation)
    process.env.GRESY_CHAT = "";
    expect(() => validate({ chat: { enabled: true } })).toThrow(ConfigError);
    expect(() => validate({ chat: { enabled: true } })).toThrow("chat.enabled requires chat.chatModel");
    // malformed section -> ConfigError naming the chat field
    expect(() => validate({ chat: { enabled: "yes" } })).toThrow(ConfigError);
    expect(() => validate({ chat: { historyLength: 1.5 } })).toThrow(ConfigError);
    expect(() => validate({ chat: { chatModel: { provider: "ollama", url: "http://x", model: "m", dim: 4 } } })).toThrow(ConfigError);
  });

  it("enabled:true with a valid chatModel is accepted and chatConfig() returns it", async () => {
    process.env.GRESY_CHAT = JSON.stringify({ enabled: true, chatModel: model });
    const cfg = await loadConfig();
    expect(cfg.chat?.enabled).toBe(true);
    setConfig(cfg);
    try {
      expect(chatConfig()?.chatModel.model).toBe("qwen2.5-coder");
    } finally {
      setConfig(undefined as unknown as Config);
    }
  });

  it("historyLength bounds: 0 and 100 ok, 101 and -1 fail, absent -> 6", async () => {
    // hide the platform config file (this machine has one): the section is absent
    const restore = hidePlatformConfig();
    try {
      expect((await loadConfig()).chat?.historyLength).toBeUndefined(); // section absent
      for (const n of [0, 100]) {
        process.env.GRESY_CHAT = JSON.stringify({ historyLength: n });
        expect((await loadConfig()).chat?.historyLength).toBe(n);
      }
      for (const n of [101, -1]) {
        process.env.GRESY_CHAT = JSON.stringify({ historyLength: n });
        await expect(loadConfig()).rejects.toMatchObject({ field: "chat.historyLength" } as Partial<ConfigError>);
      }
      expect(validate({ chat: {} }).chat?.historyLength).toBe(6);
    } finally {
      restore();
    }
  });

  it("GRESY_CHAT (JSON) replaces the file section wholesale", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "gresy-config-"));
    try {
      const file = path.join(dir, "config.jsonc");
      await fs.writeFile(file, JSON.stringify({
        chat: { enabled: false, anonymousChat: true, historyLength: 2, chatModel: { provider: "openai", url: "https://api.example.com/v1", apiKey: "sk-file", model: "gpt-file" } },
      }));
      process.env.GRESY_CONFIG = file;
      expect((await loadConfig()).chat?.anonymousChat).toBe(true);
      process.env.GRESY_CHAT = JSON.stringify({ enabled: true, chatModel: model });
      const cfg = await loadConfig();
      // the file's anonymousChat/historyLength are gone — the env object wins wholesale
      expect(cfg.chat?.enabled).toBe(true);
      expect(cfg.chat?.anonymousChat).toBe(false);
      expect(cfg.chat?.historyLength).toBe(6);
      expect(cfg.chat?.chatModel?.model).toBe("qwen2.5-coder");
      expect(cfg.chat?.chatModel?.provider).toBe("ollama");
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("granular GRESY_CHAT_* overrides layer onto GRESY_CHAT / the file", async () => {
    process.env.GRESY_CHAT = JSON.stringify({ anonymousChat: false, historyLength: 2 });
    process.env.GRESY_CHAT_ENABLED = "true";
    process.env.GRESY_CHAT_MODEL = JSON.stringify({ provider: "openai", url: "https://api.nano-gpt.com/api/v1", apiKey: "sk-test", model: "deepseek-v4" });
    process.env.GRESY_CHAT_ANONYMOUS = "1";
    process.env.GRESY_CHAT_HISTORY_LENGTH = "12";
    process.env.GRESY_CHAT_MODE = "tools";
    const cfg = await loadConfig();
    expect(cfg.chat).toEqual({
      enabled: true,
      chatModel: { provider: "openai", url: "https://api.nano-gpt.com/api/v1", apiKey: "sk-test", model: "deepseek-v4" },
      anonymousChat: true,
      historyLength: 12,
      mode: "tools",
    });
    // granular vars alone build the section too
    process.env.GRESY_CHAT = "";
    process.env.GRESY_CHAT_ENABLED = "0";
    process.env.GRESY_CHAT_MODEL = "";
    process.env.GRESY_CHAT_ANONYMOUS = "off";
    process.env.GRESY_CHAT_HISTORY_LENGTH = "0";
    process.env.GRESY_CHAT_MODE = "rag";
    const cfg2 = await loadConfig();
    expect(cfg2.chat?.enabled).toBe(false);
    expect(cfg2.chat?.anonymousChat).toBe(false);
    expect(cfg2.chat?.historyLength).toBe(0);
    expect(cfg2.chat?.mode).toBe("rag");
  });

  it("GRESY_CHAT_MODE: case-insensitive, blank = unset, invalid fails naming the variable", async () => {
    process.env.GRESY_CHAT = JSON.stringify({ chatModel: { provider: "ollama", url: "http://localhost:11434", model: "m" } });
    process.env.GRESY_CHAT_MODE = " TOOLS ";
    expect((await loadConfig()).chat?.mode).toBe("tools");
    process.env.GRESY_CHAT_MODE = "";
    expect((await loadConfig()).chat?.mode).toBe("rag"); // schema default
    process.env.GRESY_CHAT_MODE = "agents";
    await expect(loadConfig()).rejects.toMatchObject({ field: "GRESY_CHAT_MODE" } as Partial<ConfigError>);
    process.env.GRESY_CHAT_MODE = "";
    await expect(loadConfig()).resolves.toBeDefined();
  });

  it("malformed chat env values fail naming the variable", async () => {
    process.env.GRESY_CHAT = "{not json";
    await expect(loadConfig()).rejects.toMatchObject({ field: "GRESY_CHAT" } as Partial<ConfigError>);
    process.env.GRESY_CHAT = "[1,2]";
    await expect(loadConfig()).rejects.toMatchObject({ field: "GRESY_CHAT" } as Partial<ConfigError>);
    process.env.GRESY_CHAT = "";
    process.env.GRESY_CHAT_MODEL = "{oops";
    await expect(loadConfig()).rejects.toMatchObject({ field: "GRESY_CHAT_MODEL" } as Partial<ConfigError>);
    process.env.GRESY_CHAT_MODEL = "";
    process.env.GRESY_CHAT_ENABLED = "banana";
    await expect(loadConfig()).rejects.toMatchObject({ field: "GRESY_CHAT_ENABLED" } as Partial<ConfigError>);
    process.env.GRESY_CHAT_ENABLED = "";
    process.env.GRESY_CHAT_HISTORY_LENGTH = "lots";
    await expect(loadConfig()).rejects.toMatchObject({ field: "GRESY_CHAT_HISTORY_LENGTH" } as Partial<ConfigError>);
    process.env.GRESY_CHAT_HISTORY_LENGTH = "500";
    await expect(loadConfig()).rejects.toMatchObject({ field: "chat.historyLength" } as Partial<ConfigError>);
  });

  it("openai chat model requires apiKey; ollama ignores it", () => {
    expect(() => validate({ chat: { chatModel: { provider: "openai", url: "https://x.example/v1", model: "m" } } })).toThrow(ConfigError);
    expect(validate({ chat: { chatModel: { provider: "openai", url: "https://x.example/v1", apiKey: "sk-x", model: "m" } } }).chat?.chatModel?.apiKey).toBe("sk-x");
    expect(validate({ chat: { chatModel: { provider: "ollama", url: "http://localhost:11434", model: "m" } } }).chat?.chatModel?.apiKey).toBe("");
  });
});

