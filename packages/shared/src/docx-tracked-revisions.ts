// Local tracked-revision DOCX writer (specs/docx-tracked-revisions-row1480.md). Pure: validated
// paragraphs of keep/insert/delete segments in, deterministic .docx bytes out. No I/O, no clock.
import { z } from "zod";

export const TRACKED_DOCX_MAX_PARAGRAPHS = 2000;
export const TRACKED_DOCX_MAX_SEGMENTS_PER_PARAGRAPH = 200;
export const TRACKED_DOCX_MAX_TEXT_CHARS = 100_000;

const cleanText = z
  .string()
  .max(TRACKED_DOCX_MAX_TEXT_CHARS)
  // oxlint-disable-next-line eslint(no-control-regex) -- document text is refused for control characters on purpose.
  .refine((value) => !/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/u.test(value), {
    message: "control characters other than tab and newline are not allowed",
  });

export const trackedSegmentSchema = z
  .object({
    kind: z.enum(["keep", "insert", "delete"]),
    text: cleanText.min(1),
    /** A formatting fix on kept text: the new bold state, recorded as w:rPrChange. */
    boldFix: z.boolean().optional(),
  })
  .strict()
  .superRefine((value, context) => {
    if (value.boldFix !== undefined && value.kind !== "keep") {
      context.addIssue({ code: "custom", path: ["boldFix"], message: "a formatting fix applies to kept text only" });
    }
  });
export type TrackedSegment = z.infer<typeof trackedSegmentSchema>;

export const trackedParagraphSchema = z
  .object({
    segments: z.array(trackedSegmentSchema).min(1).max(TRACKED_DOCX_MAX_SEGMENTS_PER_PARAGRAPH),
    comment: cleanText.min(1).max(2000).optional(),
  })
  .strict();
export type TrackedParagraph = z.infer<typeof trackedParagraphSchema>;

export const trackedRevisionInputSchema = z
  .object({
    author: z.string().trim().min(1).max(100),
    /** ISO 8601 timestamp written to every w:ins/w:del/w:rPrChange/w:comment. */
    date: z.string().datetime({ offset: true }),
    paragraphs: z.array(trackedParagraphSchema).min(1).max(TRACKED_DOCX_MAX_PARAGRAPHS),
  })
  .strict();
export type TrackedRevisionInput = z.infer<typeof trackedRevisionInputSchema>;

/** Accept-all reading: kept and inserted text, one string per paragraph. */
export function acceptAllText(paragraphs: readonly TrackedParagraph[]): string[] {
  return paragraphs.map((p) => p.segments.filter((s) => s.kind !== "delete").map((s) => s.text).join(""));
}

/** Reject-all reading: kept and deleted text (the source), one string per paragraph. */
export function rejectAllText(paragraphs: readonly TrackedParagraph[]): string[] {
  return paragraphs.map((p) => p.segments.filter((s) => s.kind !== "insert").map((s) => s.text).join(""));
}

function escapeXml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

function textRuns(text: string, deleted: boolean): string {
  // Tabs and newlines become w:tab / w:br so no literal control text reaches the XML.
  const tag = deleted ? "w:delText" : "w:t";
  return text
    .split(/(\t|\n)/u)
    .map((part) => {
      if (part === "\t") return "<w:tab/>";
      if (part === "\n") return "<w:br/>";
      if (part === "") return "";
      return `<${tag} xml:space="preserve">${escapeXml(part)}</${tag}>`;
    })
    .join("");
}

function segmentXml(segment: TrackedSegment, id: number, author: string, date: string): string {
  const who = `w:id="${id}" w:author="${escapeXml(author)}" w:date="${escapeXml(date)}"`;
  if (segment.kind === "insert") return `<w:ins ${who}><w:r>${textRuns(segment.text, false)}</w:r></w:ins>`;
  if (segment.kind === "delete") return `<w:del ${who}><w:r>${textRuns(segment.text, true)}</w:r></w:del>`;
  if (segment.boldFix === undefined) return `<w:r>${textRuns(segment.text, false)}</w:r>`;
  const newPr = segment.boldFix ? "<w:b/>" : "<w:b w:val=\"false\"/>";
  const oldPr = segment.boldFix ? "<w:b w:val=\"false\"/>" : "<w:b/>";
  return `<w:r><w:rPr>${newPr}<w:rPrChange ${who}><w:rPr>${oldPr}</w:rPr></w:rPrChange></w:rPr>${textRuns(segment.text, false)}</w:r>`;
}

const W_NS = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
const R_NS = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";

function documentXml(input: TrackedRevisionInput): string {
  let changeId = 0;
  let commentId = 0;
  const body = input.paragraphs
    .map((paragraph) => {
      const runs = paragraph.segments.map((s) => segmentXml(s, changeId++, input.author, input.date)).join("");
      if (paragraph.comment === undefined) return `<w:p>${runs}</w:p>`;
      const id = commentId++;
      return `<w:p><w:commentRangeStart w:id="${id}"/>${runs}<w:commentRangeEnd w:id="${id}"/><w:r><w:commentReference w:id="${id}"/></w:r></w:p>`;
    })
    .join("");
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<w:document xmlns:w="${W_NS}" xmlns:r="${R_NS}"><w:body>${body}<w:sectPr><w:pgSz w:w="12240" w:h="15840"/></w:sectPr></w:body></w:document>`;
}

function commentsXml(input: TrackedRevisionInput): string | undefined {
  const comments = input.paragraphs.filter((p) => p.comment !== undefined);
  if (comments.length === 0) return undefined;
  const entries = comments
    .map(
      (p, id) =>
        `<w:comment w:id="${id}" w:author="${escapeXml(input.author)}" w:date="${escapeXml(input.date)}"><w:p><w:r>${textRuns(p.comment as string, false)}</w:r></w:p></w:comment>`,
    )
    .join("");
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<w:comments xmlns:w="${W_NS}">${entries}</w:comments>`;
}

// Minimal stored-ZIP writer (deterministic: fixed 1980-01-01 entry timestamps, no extras).
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(data: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of data) crc = (CRC_TABLE[(crc ^ byte) & 0xff] as number) ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function zipStore(entries: readonly (readonly [string, string])[]): Uint8Array {
  const encoder = new TextEncoder();
  const chunks: Uint8Array[] = [];
  const central: Uint8Array[] = [];
  let offset = 0;
  for (const [name, text] of entries) {
    const nameBytes = encoder.encode(name);
    const data = encoder.encode(text);
    const crc = crc32(data);
    const local = new DataView(new ArrayBuffer(30));
    local.setUint32(0, 0x04034b50, true);
    local.setUint16(4, 20, true);
    local.setUint16(8, 0, true); // stored
    local.setUint32(14, crc, true);
    local.setUint32(18, data.length, true);
    local.setUint32(22, data.length, true);
    local.setUint16(26, nameBytes.length, true);
    chunks.push(new Uint8Array(local.buffer), nameBytes, data);
    const dir = new DataView(new ArrayBuffer(46));
    dir.setUint32(0, 0x02014b50, true);
    dir.setUint16(4, 20, true);
    dir.setUint16(6, 20, true);
    dir.setUint32(16, crc, true);
    dir.setUint32(20, data.length, true);
    dir.setUint32(24, data.length, true);
    dir.setUint16(28, nameBytes.length, true);
    dir.setUint32(42, offset, true);
    central.push(new Uint8Array(dir.buffer), nameBytes);
    offset += 30 + nameBytes.length + data.length;
  }
  const centralSize = central.reduce((sum, c) => sum + c.length, 0);
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true);
  end.setUint16(8, entries.length, true);
  end.setUint16(10, entries.length, true);
  end.setUint32(12, centralSize, true);
  end.setUint32(16, offset, true);
  const all = [...chunks, ...central, new Uint8Array(end.buffer)];
  const out = new Uint8Array(all.reduce((sum, c) => sum + c.length, 0));
  let at = 0;
  for (const chunk of all) {
    out.set(chunk, at);
    at += chunk.length;
  }
  return out;
}

/** Build the .docx bytes. Throws (ZodError) on invalid input; produces nothing partial. */
export function buildTrackedRevisionDocx(rawInput: TrackedRevisionInput): Uint8Array {
  const input = trackedRevisionInputSchema.parse(rawInput);
  const comments = commentsXml(input);
  const contentTypes =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
    `<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>` +
    `<Default Extension="xml" ContentType="application/xml"/>` +
    `<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>` +
    `<Override PartName="/word/settings.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.settings+xml"/>` +
    (comments
      ? `<Override PartName="/word/comments.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.comments+xml"/>`
      : "") +
    `</Types>`;
  const relsType = "http://schemas.openxmlformats.org/package/2006/relationships";
  const entries: [string, string][] = [
    ["[Content_Types].xml", contentTypes],
    [
      "_rels/.rels",
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Relationships xmlns="${relsType}"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>`,
    ],
    ["word/document.xml", documentXml(input)],
    [
      "word/_rels/document.xml.rels",
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Relationships xmlns="${relsType}">` +
        `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/settings" Target="settings.xml"/>` +
        (comments
          ? `<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/comments" Target="comments.xml"/>`
          : "") +
        `</Relationships>`,
    ],
    [
      "word/settings.xml",
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<w:settings xmlns:w="${W_NS}"><w:trackRevisions/></w:settings>`,
    ],
  ];
  if (comments) entries.push(["word/comments.xml", comments]);
  return zipStore(entries);
}
