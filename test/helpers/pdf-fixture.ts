export interface TextOp {
  size: number;
  y: number;
  text: string;
}

export function textOps(ops: TextOp[]): string {
  return ops.map((op) => `BT /F1 ${op.size} Tf 72 ${op.y} Td (${op.text}) Tj ET`).join("\n");
}

export const GRAPHICS_ONLY = "0 0 1 RG 4 w 72 72 m 500 500 l S";

export function buildPdf(pageContents: string[], info?: { Title: string; Author?: string }): Uint8Array {
  const encoder = new TextEncoder();
  const chunks: Uint8Array[] = [];
  let offset = 0;
  const offsets: number[] = [];
  const push = (part: string) => {
    const bytes = encoder.encode(part);
    chunks.push(bytes);
    offset += bytes.length;
  };

  push("%PDF-1.4\n");
  const fontObjNum = 3 + pageContents.length * 2;
  const pageObjNums = pageContents.map((_, i) => 3 + i * 2);

  offsets[1] = offset;
  push("1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n");
  const kids = pageObjNums.map((n) => `${n} 0 R`).join(" ");
  offsets[2] = offset;
  push(`2 0 obj\n<< /Type /Pages /Kids [${kids}] /Count ${pageContents.length} >>\nendobj\n`);
  pageContents.forEach((content, i) => {
    const pageNum = pageObjNums[i]!;
    const contentNum = pageNum + 1;
    offsets[pageNum] = offset;
    push(
      `${pageNum} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] ` +
        `/Resources << /Font << /F1 ${fontObjNum} 0 R >> >> /Contents ${contentNum} 0 R >>\nendobj\n`,
    );
    offsets[contentNum] = offset;
    push(
      `${contentNum} 0 obj\n<< /Length ${encoder.encode(content).length} >>\nstream\n${content}\nendstream\nendobj\n`,
    );
  });
  offsets[fontObjNum] = offset;
  push(`${fontObjNum} 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n`);

  let infoObjNum: number | undefined;
  if (info) {
    infoObjNum = fontObjNum + 1;
    offsets[infoObjNum] = offset;
    const author = info.Author ? ` /Author (${info.Author})` : "";
    push(`${infoObjNum} 0 obj\n<< /Title (${info.Title})${author} >>\nendobj\n`);
  }

  const xrefStart = offset;
  const size = (infoObjNum ?? fontObjNum) + 1;
  let xref = `xref\n0 ${size}\n0000000000 65535 f \n`;
  for (let i = 1; i < size; i++) {
    xref += `${String(offsets[i]).padStart(10, "0")} 00000 n \n`;
  }
  push(xref);
  const infoRef = infoObjNum ? ` /Info ${infoObjNum} 0 R` : "";
  push(`trailer\n<< /Size ${size} /Root 1 0 R${infoRef} >>\nstartxref\n${xrefStart}\n%%EOF\n`);

  const total = chunks.reduce((n, c) => n + c.length, 0);
  const out = new Uint8Array(total);
  let pos = 0;
  for (const chunk of chunks) {
    out.set(chunk, pos);
    pos += chunk.length;
  }
  return out;
}
