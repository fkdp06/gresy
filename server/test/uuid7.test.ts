import { describe, it, expect } from "vitest";
import { uuidv7 } from "../src/util/uuid7.js";

describe("uuidv7", () => {
  it("has version 7 and variant 10xx bits", () => {
    for (let i = 0; i < 100; i++) {
      const id = uuidv7();
      expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    }
  });

  it("embeds the current unix timestamp in ms", () => {
    const before = Date.now() - 5;
    const id = uuidv7();
    const after = Date.now() + 5;
    const ts = Number(BigInt("0x" + id.replace(/-/g, "").slice(0, 12)));
    expect(ts).toBeGreaterThanOrEqual(before);
    expect(ts).toBeLessThanOrEqual(after);
  });

  it("is monotonic across rapid successive calls", () => {
    const ids: string[] = [];
    for (let i = 0; i < 1000; i++) ids.push(uuidv7());
    for (let i = 1; i < ids.length; i++) {
      expect(ids[i]! >= ids[i - 1]!).toBe(true);
    }
  });

  it("produces unique ids", () => {
    const set = new Set<string>();
    for (let i = 0; i < 10000; i++) set.add(uuidv7());
    expect(set.size).toBe(10000);
  });
});

