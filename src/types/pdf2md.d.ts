// Ambient types for @opendocsg/pdf2md. The package ships a d.ts that imports
// types from a pdfjs-dist path it does not depend on, and documents
// DocumentInitParameters support its 0.3.x implementation does not actually
// provide (it wraps its argument in `new Uint8Array(...)`). These ambient
// declarations take precedence and describe what the library really does.

declare module "@opendocsg/pdf2md" {
  export interface Pdf2mdTextItem {
    text?: string;
  }

  export interface Pdf2mdPage {
    /** 0-based page index */
    index: number;
    /** populated incrementally; empty until that page has been parsed */
    items: Pdf2mdTextItem[];
  }

  export interface Pdf2mdMetadata {
    info?: Record<string, unknown>;
  }

  export interface Pdf2mdCallbacks {
    metadataParsed?: (metadata: Pdf2mdMetadata) => void;
    documentParsed?: (doc: { numPages: number }, pages: Pdf2mdPage[]) => void;
    /** called after each page parse with the cumulative pages array */
    pageParsed?: (pages: Pdf2mdPage[]) => void;
    fontParsed?: (font: unknown) => void;
  }

  export default function pdf2md(
    data: Uint8Array | ArrayBuffer,
    callbacks?: Pdf2mdCallbacks,
  ): Promise<string>;
}
