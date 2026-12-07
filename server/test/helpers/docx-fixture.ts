import AdmZip from "adm-zip";

export interface DocxFixtureOptions {
  title?: string;
  author?: string;
  language?: string;
  /** paragraphs of body text */
  paragraphs?: string[];
  /** omit docProps/core.xml entirely */
  skipCore?: boolean;
}

const CONTENT_TYPES = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
  <Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>
</Types>`;

const ROOT_RELS = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>
</Relationships>`;

function documentXml(paragraphs: string[]): string {
  const body = paragraphs
    .map((text) => `<w:p><w:r><w:t>${text}</w:t></w:r></w:p>`)
    .join("\n    ");
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    ${body}
  </w:body>
</w:document>`;
}

function coreXml(meta: { title: string; author: string; language: string }): string {
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/">
  <dc:title>${meta.title}</dc:title>
  <dc:creator>${meta.author}</dc:creator>
  <dc:language>${meta.language}</dc:language>
</cp:coreProperties>`;
}

export function buildDocx(opts: DocxFixtureOptions = {}): Buffer {
  const paragraphs = opts.paragraphs ?? [
    "Fixture heading paragraph text with a few words.",
    "Second fixture paragraph body text.",
  ];
  const zip = new AdmZip();
  zip.addFile("[Content_Types].xml", Buffer.from(CONTENT_TYPES));
  zip.addFile("_rels/.rels", Buffer.from(ROOT_RELS));
  zip.addFile("word/document.xml", Buffer.from(documentXml(paragraphs)));
  if (!opts.skipCore) {
    zip.addFile(
      "docProps/core.xml",
      Buffer.from(coreXml({
        title: opts.title ?? "Fixture Doc",
        author: opts.author ?? "Jane Writer",
        language: opts.language ?? "en-GB",
      })),
    );
  }
  return zip.toBuffer();
}
