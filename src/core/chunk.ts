// Copied from gresmcp src/chunk.ts (PLAN.md §10) — pure Markdown/plain-text
// chunking, kept re-diffable against upstream.

export interface Chunk {
  index: number;
  content: string;
}

export interface ChunkOptions {
  maxLen?: number;
  overlap?: number;
}

const HEADING_RE = /^(#{1,6})\s+(.+)$/;

function splitBlocks(text: string): string[] {
  return text
    .split(/\n{2,}/)
    .map((b) => b.trim())
    .filter((b) => b.length > 0);
}

function cutPoint(slice: string): number {
  const nl = slice.lastIndexOf("\n");
  if (nl > slice.length * 0.5) return nl + 1;
  const dot = slice.lastIndexOf(". ");
  if (dot > slice.length * 0.5) return dot + 1;
  const sp = slice.lastIndexOf(" ");
  if (sp > slice.length * 0.5) return sp + 1;
  return slice.length;
}

function hardSplit(block: string, maxLen: number, overlap: number): string[] {
  const parts: string[] = [];
  let pos = 0;
  while (pos < block.length) {
    const end = Math.min(pos + maxLen, block.length);
    let slice = block.slice(pos, end);
    if (end < block.length) {
      const cut = cutPoint(slice);
      slice = slice.slice(0, cut);
    }
    parts.push(slice.trim());
    if (end >= block.length) break;
    const advanced = Math.max(slice.length - overlap, 1);
    pos += advanced;
  }
  return parts.filter((p) => p.length > 0);
}

function packBlocks(blocks: string[], maxLen: number, overlap: number): string[] {
  const pieces: string[] = [];
  let current = "";
  for (const block of blocks) {
    const expanded =
      block.length > maxLen ? hardSplit(block, maxLen, overlap) : [block];
    for (const part of expanded) {
      if (!current) {
        current = part;
      } else if (current.length + 2 + part.length <= maxLen) {
        current += "\n\n" + part;
      } else {
        pieces.push(current);
        const tail =
          overlap > 0 && current.length > overlap
            ? current.slice(current.length - overlap).replace(/^\S+\s+/, "")
            : "";
        current = tail ? tail + "\n\n" + part : part;
      }
    }
  }
  if (current) pieces.push(current);
  return pieces;
}

export function chunkMarkdown(text: string, opts: ChunkOptions = {}): Chunk[] {
  const maxLen = opts.maxLen ?? 1200;
  const overlap = Math.min(opts.overlap ?? 180, Math.floor(maxLen / 4));
  const norm = text.replace(/\r\n?/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  if (!norm) return [];

  const lines = norm.split("\n");
  const sections: { path: string[]; body: string[] }[] = [{ path: [], body: [] }];
  for (const line of lines) {
    const m = HEADING_RE.exec(line);
    if (m) {
      const level = m[1]!.length;
      const path = sections[sections.length - 1]!.path;
      const parent = path.slice(0, level - 1);
      sections.push({ path: [...parent, m[2]!.trim()], body: [line] });
    } else {
      sections[sections.length - 1]!.body.push(line);
    }
  }

  const pieces: string[] = [];
  for (const s of sections) {
    const body = s.body.join("\n").trim();
    if (!body) continue;
    const context = s.path.length > 0 ? s.path.join(" > ") + "\n" : "";
    const packed = packBlocks(splitBlocks(body), maxLen, overlap);
    packed.forEach((piece, i) => {
      pieces.push(i === 0 || !context ? piece : context + piece);
    });
  }
  return pieces.map((content, index) => ({ index, content }));
}

export function chunkPlain(text: string, opts: ChunkOptions = {}): Chunk[] {
  const maxLen = opts.maxLen ?? 1200;
  const overlap = Math.min(opts.overlap ?? 180, Math.floor(maxLen / 4));
  const norm = text.replace(/\r\n?/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  if (!norm) return [];
  const pieces = packBlocks(splitBlocks(norm), maxLen, overlap);
  return pieces.map((content, index) => ({ index, content }));
}

export function mdTitle(text: string): string | undefined {
  const m = /^#\s+(.+)\s*$/m.exec(text);
  return m ? m[1]!.trim() : undefined;
}

export function deriveTextTitle(text: string, maxLen = 80): string | undefined {
  for (const line of text.split(/\r\n?|\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const heading = /^#{1,6}\s+(.+)$/.exec(trimmed);
    const raw = heading ? heading[1]! : trimmed;
    const collapsed = raw.replace(/\s+/g, " ").trim();
    if (!collapsed) continue;
    if (collapsed.length <= maxLen) return collapsed;
    const cut = collapsed.lastIndexOf(" ", maxLen - 1);
    const slice = cut > 0 ? collapsed.slice(0, cut) : collapsed.slice(0, maxLen - 1);
    return `${slice.trimEnd()}…`;
  }
  return undefined;
}
