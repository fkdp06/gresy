import AdmZip from "adm-zip";

export interface EpubChapterSpec {
  id?: string;
  href?: string;
  title?: string;
  /** inner <body> html */
  html?: string;
}

export interface EpubFixtureOptions {
  title?: string;
  author?: string;
  language?: string;
  chapters?: EpubChapterSpec[];
  /** adds META-INF/encryption.xml (only its presence is sniffed) */
  encryption?: boolean;
  /** omit the required "mimetype" entry */
  skipMimetype?: boolean;
  /** adds a cover image to manifest + spine (non-XHTML spine item) */
  imageSpineItem?: boolean;
  /** omit the NCX table of contents entirely (EPUB3 nav-only style) */
  noNcx?: boolean;
}

const DEFAULT_CHAPTERS: EpubChapterSpec[] = [
  {
    id: "ch1",
    href: "ch1.xhtml",
    title: "Chapter 1",
    html: "<h1>Chapter 1</h1><p>The first chapter text with enough words to form a chunk.</p>",
  },
  {
    id: "ch2",
    href: "ch2.xhtml",
    title: "Chapter 2",
    html: "<h1>Chapter 2</h1><p>The second chapter text with enough words to form a chunk.</p>",
  },
];

function opfXml(chapters: Required<Pick<EpubChapterSpec, "id" | "href">>[], hasImage: boolean, meta: { title: string; author: string; language: string }, noNcx: boolean): string {
  const items = chapters
    .map((c) => `<item id="${c.id}" href="${c.href}" media-type="application/xhtml+xml"/>`)
    .concat(hasImage ? ['<item id="cover-img" href="cover.png" media-type="image/png"/>'] : [])
    .concat(noNcx ? [] : ['<item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>'])
    .join("\n    ");
  const refs = chapters
    .map((c) => `<itemref idref="${c.id}"/>`)
    .concat(hasImage ? ['<itemref idref="cover-img"/>'] : [])
    .join("\n    ");
  const spineToc = noNcx ? "" : ' toc="ncx"';
  return `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="2.0" unique-identifier="BookId">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:title>${meta.title}</dc:title>
    <dc:creator>${meta.author}</dc:creator>
    <dc:language>${meta.language}</dc:language>
  </metadata>
  <manifest>
    ${items}
  </manifest>
  <spine${spineToc}>
    ${refs}
  </spine>
</package>`;
}

function ncxXml(chapters: { id: string; href: string; title: string }[], title: string): string {
  const points = chapters
    .map((c, i) => `<navPoint id="np${i + 1}" playOrder="${i + 1}"><navLabel><text>${c.title}</text></navLabel><content src="${c.href}"/></navPoint>`)
    .join("\n    ");
  return `<?xml version="1.0" encoding="UTF-8"?>
<ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1">
  <head><meta name="dtb:uid" content="urn:uuid:gres-test"/></head>
  <docTitle><text>${title}</text></docTitle>
  <navMap>
    ${points}
  </navMap>
</ncx>`;
}

export function buildEpub(opts: EpubFixtureOptions = {}): Buffer {
  const title = opts.title ?? "Test Book";
  const author = opts.author ?? "Jane Author";
  const language = opts.language ?? "en";
  const chapters = (opts.chapters ?? DEFAULT_CHAPTERS).map((c, i) => ({
    id: c.id ?? `ch${i + 1}`,
    href: c.href ?? `ch${i + 1}.xhtml`,
    title: c.title ?? `Chapter ${i + 1}`,
    html: c.html ?? "",
  }));
  const zip = new AdmZip();
  if (!opts.skipMimetype) {
    zip.addFile("mimetype", Buffer.from("application/epub+zip"));
  }
  zip.addFile(
    "META-INF/container.xml",
    Buffer.from(`<?xml version="1.0"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>`),
  );
  zip.addFile("OEBPS/content.opf", Buffer.from(opfXml(chapters, opts.imageSpineItem ?? false, { title, author, language }, opts.noNcx ?? false)));
  if (!opts.noNcx) {
    zip.addFile("OEBPS/toc.ncx", Buffer.from(ncxXml(chapters, title)));
  }
  for (const c of chapters) {
    zip.addFile(
      `OEBPS/${c.href}`,
      Buffer.from(`<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml"><head><title>${c.title}</title></head><body>${c.html}</body></html>`),
    );
  }
  if (opts.imageSpineItem) {
    zip.addFile("OEBPS/cover.png", Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02, 0x03]));
  }
  if (opts.encryption) {
    zip.addFile(
      "META-INF/encryption.xml",
      Buffer.from(`<?xml version="1.0"?>
<encryption xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <EncryptedData><CipherData><CipherReference URI="OEBPS/ch1.xhtml"/></CipherData></EncryptedData>
</encryption>`),
    );
  }
  return zip.toBuffer();
}
