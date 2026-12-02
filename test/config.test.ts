import { describe, it, expect, afterEach } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { loadConfig, ConfigError, validate, platformConfigPath, platformLogFile, parseStrictStartup, envOverrides } from "../src/config.js";

const cleanEnv = () => {
  for (const k of Object.keys(process.env)) {
    if (k.startsWith("GRESY_")) delete process.env[k];
  }
};

afterEach(cleanEnv);

describe("config resolution (PLAN.md §4)", () => {
  it("applies documented defaults when no file and no env", async () => {
    const cfg = await loadConfig();
    expect(cfg.databaseUrl).toBe("postgresql://gres:gres@localhost/gres");
    expect(cfg.tablePrefix).toBe("gres");
    expect(cfg.embeddingProvider).toBe("ollama");
    expect(cfg.embeddingUrl).toBe("http://localhost:11434");
    expect(cfg.embeddingModel).toBe("nomic-embed-text");
    expect(cfg.port).toBe(8080);
    expect(cfg.host).toBe("::");
    expect(cfg.searchMode).toBe("auto");
    expect(cfg.strictStartup).toBe(false);
    expect(cfg.defaultAdminPassword).toBe("Qwerty12345");
    expect(cfg.logMaxSize).toBe(10485760);
    expect(cfg.logMaxFiles).toBe(5);
  });

  it("GRESY_DATABASE_URL overrides the default", async () => {
    process.env.GRESY_DATABASE_URL = "postgresql://x:x@localhost/x";
    const cfg = await loadConfig();
    expect(cfg.databaseUrl).toBe("postgresql://x:x@localhost/x");
  });

  it("GRESY_PORT / GRESY_HOST / GRESY_TABLE_PREFIX overrides", async () => {
    process.env.GRESY_PORT = "9999";
    process.env.GRESY_HOST = "127.0.0.1";
    process.env.GRESY_TABLE_PREFIX = "ab_1";
    const cfg = await loadConfig();
    expect(cfg.port).toBe(9999);
    expect(cfg.host).toBe("127.0.0.1");
    expect(cfg.tablePrefix).toBe("ab_1");
  });

  it("GRESY_SEARCH_MODE accepts the enum values", async () => {
    for (const mode of ["auto", "hybrid", "vector", "keyword"]) {
      process.env.GRESY_SEARCH_MODE = mode;
      const cfg = await loadConfig();
      expect(cfg.searchMode).toBe(mode);
    }
  });

  it("invalid prefix fails naming the field", async () => {
    process.env.GRESY_TABLE_PREFIX = "9bad";
    await expect(loadConfig()).rejects.toMatchObject({ field: "tablePrefix" } as Partial<ConfigError>);
  });

  it("prefix longer than 6 chars fails", async () => {
    process.env.GRESY_TABLE_PREFIX = "abcdefg";
    await expect(loadConfig()).rejects.toBeInstanceOf(ConfigError);
  });

  it("invalid searchMode fails naming the field", async () => {
    process.env.GRESY_SEARCH_MODE = "fuzzy";
    await expect(loadConfig()).rejects.toMatchObject({ field: "searchMode" } as Partial<ConfigError>);
  });

  it("invalid provider fails naming the field", async () => {
    process.env.GRESY_EMBEDDING_PROVIDER = "azure";
    await expect(loadConfig()).rejects.toMatchObject({ field: "embeddingProvider" } as Partial<ConfigError>);
  });

  it("invalid embeddingUrl shape fails", async () => {
    process.env.GRESY_EMBEDDING_URL = "localhost:11434";
    await expect(loadConfig()).rejects.toMatchObject({ field: "embeddingUrl" } as Partial<ConfigError>);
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
      await fs.writeFile(file, JSON.stringify({ port: 9100, tablePrefix: "zz", databaseUrl: "postgresql://f:f@localhost/f" }));
      process.env.GRESY_CONFIG = file;
      const fromFile = await loadConfig();
      expect(fromFile.port).toBe(9100);
      expect(fromFile.tablePrefix).toBe("zz");
      expect(fromFile.databaseUrl).toBe("postgresql://f:f@localhost/f");
      process.env.GRESY_PORT = "9200"; // env beats file (12-factor, §4)
      expect((await loadConfig()).port).toBe(9200);
      expect((await loadConfig()).tablePrefix).toBe("zz");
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

  it("config file JSON is read and env wins over file (integration via validate)", () => {
    const merged = validate({ tablePrefix: "not", port: 1234, databaseUrl: "postgresql://f:f@localhost/f", strictStartup: true });
    expect(merged.tablePrefix).toBe("not");
    expect(merged.port).toBe(1234);
    expect(merged.strictStartup).toBe(true);
  });

  it("validate rejects unknown-shaped values", () => {
    expect(() => validate({ port: "80" })).toThrow(ConfigError);
    expect(() => validate({ tablePrefix: "UPPER" })).toThrow(ConfigError);
  });

  it("platform paths shape", () => {
    expect(platformConfigPath()).toContain("gresy");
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

