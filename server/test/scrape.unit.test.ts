import { describe, it, expect } from "vitest";
import { normalizeSourceUrl } from "../src/core/scrape.js";

describe("normalizeSourceUrl", () => {
  it("strips phpBB sid and PHP session parameters (case-insensitive)", () => {
    expect(normalizeSourceUrl("https://example.com/viewtopic.php?t=10277&sid=abc123def456")).toBe("https://example.com/viewtopic.php?t=10277");
    expect(normalizeSourceUrl("https://example.com/p/1?PHPSESSID=abc123")).toBe("https://example.com/p/1");
    expect(normalizeSourceUrl("https://example.com/p/1?SID=xyz")).toBe("https://example.com/p/1");
    expect(normalizeSourceUrl("https://example.com/p/1?session_id=abc&session=abc2")).toBe("https://example.com/p/1");
  });

  it("preserves non-session query args verbatim", () => {
    expect(normalizeSourceUrl("https://example.com/viewforum.php?f=2&start=50")).toBe("https://example.com/viewforum.php?f=2&start=50");
    expect(normalizeSourceUrl("https://example.com/viewtopic.php?t=7&sid=abc&style=3")).toBe("https://example.com/viewtopic.php?t=7&style=3");
  });

  it("strips the #fragment", () => {
    expect(normalizeSourceUrl("https://example.com/page#section")).toBe("https://example.com/page");
    expect(normalizeSourceUrl("https://example.com/page?sid=abc#section")).toBe("https://example.com/page");
  });

  it("returns non-URLs unchanged", () => {
    expect(normalizeSourceUrl("not a url")).toBe("not a url");
    expect(normalizeSourceUrl("")).toBe("");
  });
});
