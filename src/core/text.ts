// Copied from gresmcp src/text.ts (PLAN.md §10) — tag union + text decoding,
// kept re-diffable against upstream.

export function unionTags(...lists: (string[] | undefined)[]): string[] | undefined {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const list of lists) {
    for (const tag of list ?? []) {
      const value = tag.trim();
      if (!value) continue;
      const key = value.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(value);
    }
  }
  return out.length > 0 ? out : undefined;
}

export function decodeTextBuffer(buf: Buffer): string {
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
    return buf.subarray(2).toString("utf16le");
  }
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    const copy = Buffer.from(buf.subarray(2, buf.length - ((buf.length - 2) % 2)));
    copy.swap16();
    return copy.toString("utf16le");
  }
  return buf.toString("utf8").replace(/^\uFEFF/, "");
}
