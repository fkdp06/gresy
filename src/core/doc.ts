// Copied from gresmcp src/doc.ts (PLAN.md §10) — Word docx/doc conversion with
// magic-byte sniffing and office-crypto decryption; kept re-diffable against
// upstream.

import AdmZip from "adm-zip";
import { htmlToMarkdown, normalizeLang } from "./html.js";
import mammoth from "mammoth";
import {
  DecryptionError,
  Doc97File,
  FileFormatError,
  InvalidKeyError,
  OfficeFile,
  OleFileIO,
  isEncrypted,
} from "office-crypto";
import WordExtractor from "word-extractor";

export class DocError extends Error {
  constructor(
    message: string,
    public readonly kind: "password" | "corrupt",
  ) {
    super(message);
    this.name = "DocError";
  }
}

export interface OfficeDoc {
  markdown: string;
  title?: string;
  /** docx only: docProps/core.xml dc:creator (legacy .doc is not parsed for properties) */
  author?: string;
  /** docx only: docProps/core.xml dc:language, reduced to its primary subtag */
  lang?: string;
  format: "docx" | "doc";
  /** true when the file was encrypted and a password was used to decrypt it */
  encrypted?: boolean;
}

export interface DocOptions {
  password?: string;
}

const OLE_MAGIC = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1] as const;

function decodeXmlEntities(value: string): string {
  return value
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

function xmlTagText(xml: string, tag: string): string | undefined {
  const match = new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)<\\/${tag}>`, "i").exec(xml);
  const value = decodeXmlEntities(match?.[1] ?? "").trim();
  return value || undefined;
}

interface DocxCoreProps {
  author?: string;
  lang?: string;
}

const AUTHOR_URL_RE = /^(?:https?:\/\/|www\.)/i;

/** docProps/core.xml inside the docx zip: dc:creator + dc:language */
function docxCoreProps(data: Uint8Array): DocxCoreProps {
  try {
    const zip = new AdmZip(Buffer.from(data));
    const entry = zip.getEntry("docProps/core.xml");
    if (!entry) return {};
    const xml = zip.readAsText(entry);
    const author = xmlTagText(xml, "dc:creator");
    return {
      author: author && !AUTHOR_URL_RE.test(author) ? author : undefined,
      lang: normalizeLang(xmlTagText(xml, "dc:language")),
    };
  } catch {
    return {};
  }
}

function hasMagic(data: Uint8Array, magic: readonly number[]): boolean {
  if (data.length < magic.length) return false;
  return magic.every((byte, i) => data[i] === byte);
}

function isOle(data: Uint8Array): boolean {
  return hasMagic(data, OLE_MAGIC);
}

function isZip(data: Uint8Array): boolean {
  return data.length >= 4 && data[0] === 0x50 && data[1] === 0x4b && data[2] === 0x03 && data[3] === 0x04;
}

function toDocError(err: unknown, prefix: string): DocError {
  if (err instanceof DocError) return err;
  if (err instanceof InvalidKeyError) {
    return new DocError("wrong password for encrypted Word document", "password");
  }
  const message = err instanceof Error ? err.message : String(err);
  return new DocError(`${prefix}: ${message.slice(0, 200)}`, "corrupt");
}

function requirePassword(): DocError {
  // gresy: the CLI flag became the REST `filePassword` option (PLAN.md §10)
  return new DocError("password-protected Word document (provide filePassword)", "password");
}

function oleHasStream(data: Uint8Array, name: string): boolean {
  try {
    return new OleFileIO(data).exists(name);
  } catch {
    return false;
  }
}

function decryptOoxml(data: Uint8Array, password?: string): Uint8Array {
  try {
    if (!password) throw requirePassword();
    const file = OfficeFile(data);
    file.loadKey({ password, verifyPassword: true });
    return file.decrypt();
  } catch (err) {
    throw toDocError(err, "cannot decrypt Word document");
  }
}

function decryptDoc97(data: Uint8Array, password?: string): Uint8Array {
  try {
    if (!password) throw requirePassword();
    const file = new Doc97File(new OleFileIO(data));
    file.loadKey({ password });
    return file.decrypt();
  } catch (err) {
    throw toDocError(err, "cannot decrypt Word document");
  }
}

async function docxToMarkdown(data: Uint8Array, encrypted: boolean): Promise<OfficeDoc> {
  let html: string;
  try {
    const result = await mammoth.convertToHtml({ buffer: Buffer.from(data) });
    html = result.value;
  } catch (err) {
    throw toDocError(err, "cannot parse docx");
  }
  html = html
    .replace(/<img\b[^>]*>/gi, "")
    // unwrap <p> inside table cells so turndown's GFM table rule can fire
    .replace(/<t([dh])\b([^>]*)>([\s\S]*?)<\/t\1>/gi, (_m, letter: string, attrs: string, inner: string) =>
      `<t${letter}${attrs}>${inner.replace(/<\/?p(?:\s[^>]*)?>/gi, "").replace(/<br(?:\s[^>]*)?>/gi, " ")}</t${letter}>`,
    )
    // mammoth emits plain <td> rows; promote the first row to <th> so GFM tables convert to pipes
    .replace(/<table\b[^>]*>([\s\S]*?)<\/table>/gi, (m, inner: string) =>
      m.replace(/(<tr\b[^>]*>)([\s\S]*?)(<\/tr>)/i, (row, open: string, cells: string) =>
        open + cells.replace(/<td\b/gi, "<th").replace(/<\/td>/gi, "</th>") + "</tr>",
      ),
    );
  const { markdown, title } = htmlToMarkdown(html);
  const core = docxCoreProps(data);
  return {
    markdown: markdown.replace(/\n{3,}/g, "\n\n").trim(),
    title: title || undefined,
    author: core.author,
    lang: core.lang,
    format: "docx",
    ...(encrypted ? { encrypted: true } : {}),
  };
}

async function docToText(data: Uint8Array, encrypted: boolean): Promise<OfficeDoc> {
  try {
    const doc = await new WordExtractor().extract(Buffer.from(data));
    const normalize = (s: string) =>
      s.replace(/\r\n?/g, "\n").replace(/\f/g, "\n\n").replace(/\n{3,}/g, "\n\n").trim();
    // body plus content Word can hide outside it (textboxes, footnotes, endnotes)
    const parts = [doc.getBody(), doc.getTextboxes(), doc.getFootnotes(), doc.getEndnotes()]
      .map(normalize)
      .filter(Boolean);
    return { markdown: parts.join("\n\n"), format: "doc", ...(encrypted ? { encrypted: true } : {}) };
  } catch (err) {
    throw toDocError(err, "cannot parse doc");
  }
}

export async function docToDoc(data: Uint8Array, opts: DocOptions = {}): Promise<OfficeDoc> {
  if (isZip(data)) return docxToMarkdown(data, false);
  if (isOle(data)) {
    if (oleHasStream(data, "EncryptionInfo")) {
      if (oleHasStream(data, "Workbook") || oleHasStream(data, "PowerPoint Document")) {
        throw new DocError("not a Word document (encrypted Excel/PowerPoint package)", "corrupt");
      }
      const plain = decryptOoxml(data, opts.password);
      return isZip(plain) ? docxToMarkdown(plain, true) : docToText(plain, true);
    }
    if (oleHasStream(data, "WordDocument") || oleHasStream(data, "wordDocument")) {
      if (isEncrypted(data)) {
        const plain = decryptDoc97(data, opts.password);
        return docToText(plain, true);
      }
      return docToText(data, false);
    }
    throw new DocError("not a Word document (unsupported OLE compound file)", "corrupt");
  }
  throw new DocError("not a Word document (missing docx/doc signature)", "corrupt");
}
