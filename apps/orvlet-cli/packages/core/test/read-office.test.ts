// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/read-office.test.ts
// Read for Office documents (specs/document-reading.md): Word paragraphs, headings, lists and
// tables; Excel sheets with shared and inline strings and caps; PowerPoint slides in order with
// notes; ZIP limits and damaged files; offset/limit; the CSV notice; and that an Office read never
// enters the read-file state.
import assert from "node:assert/strict";
import test from "node:test";
import { deflateRawSync } from "node:zlib";
import {
  OFFICE_SHEET_MAX_ROWS,
  OFFICE_ZIP_MAX_PART_BYTES,
  delimitedTextNotice,
  extractOfficeDocumentText,
  officeDocumentKind,
  officeTextToReadOutput,
} from "../src/tool/handlers/read-office.ts";
import { readToolEntry } from "../src/tool/handlers/read.ts";

/** A minimal ZIP writer (deflate or stored), enough for Office fixtures. */
function zip(files: Record<string, string | Uint8Array>, options: { store?: boolean } = {}): Uint8Array {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const [name, content] of Object.entries(files)) {
    const raw = typeof content === "string" ? Buffer.from(content, "utf8") : Buffer.from(content);
    const data = options.store ? raw : deflateRawSync(raw);
    const nameBytes = Buffer.from(name, "utf8");
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(options.store ? 0 : 8, 8);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(options.store ? 0 : 8, 10);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, nameBytes, data);
    centrals.push(central, nameBytes);
    offset += local.length + nameBytes.length + data.length;
  }
  const centralBuffer = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(files).length, 8);
  end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(centralBuffer.length, 12);
  end.writeUInt32LE(offset, 16);
  return new Uint8Array(Buffer.concat([...locals, centralBuffer, end]));
}

const W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"';

function docx(body: string): Uint8Array {
  return zip({
    "[Content_Types].xml": "<Types/>",
    "word/document.xml": `<?xml version="1.0"?><w:document ${W}><w:body>${body}</w:body></w:document>`,
  });
}

const paragraph = (text: string, style?: string, list = false) =>
  `<w:p><w:pPr>${style ? `<w:pStyle w:val="${style}"/>` : ""}${list ? "<w:numPr><w:ilvl w:val=\"0\"/></w:numPr>" : ""}</w:pPr><w:r><w:t xml:space="preserve">${text}</w:t></w:r></w:p>`;

test("docx: headings, paragraphs, lists, tables, entities and deleted text", () => {
  const body = [
    paragraph("Quarterly report", "Title"),
    paragraph("Revenue", "Heading2"),
    paragraph("Sales grew by 12% &amp; costs fell."),
    paragraph("First point", undefined, true),
    paragraph("Second point", "ListParagraph"),
    '<w:p><w:r><w:t>Kept</w:t></w:r><w:del><w:r><w:delText>removed</w:delText></w:r></w:del><w:r><w:tab/><w:t>text</w:t></w:r></w:p>',
    "<w:tbl><w:tr><w:tc>" + paragraph("Region") + "</w:tc><w:tc>" + paragraph("Total") + "</w:tc></w:tr>",
    "<w:tr><w:tc>" + paragraph("North | East") + "</w:tc><w:tc>" + paragraph("42") + "</w:tc></w:tr></w:tbl>",
    "<w:p/>",
  ].join("");
  const text = extractOfficeDocumentText(docx(body), "docx");
  assert.equal(
    text,
    [
      "# Quarterly report",
      "## Revenue",
      "Sales grew by 12% & costs fell.",
      "- First point",
      "- Second point",
      "Kept\ttext",
      "| Region | Total |\n| --- | --- |\n| North \\| East | 42 |",
    ].join("\n\n"),
  );
});

function xlsx(sheets: Array<{ name: string; xml: string }>, shared: string[]): Uint8Array {
  const files: Record<string, string> = {
    "xl/workbook.xml": `<workbook><sheets>${sheets
      .map((sheet, index) => `<sheet name="${sheet.name}" sheetId="${index + 1}" r:id="rId${index + 1}"/>`)
      .join("")}</sheets></workbook>`,
    "xl/_rels/workbook.xml.rels": `<Relationships>${sheets
      .map((_, index) => `<Relationship Id="rId${index + 1}" Target="worksheets/sheet${index + 1}.xml" Type="x/worksheet"/>`)
      .join("")}</Relationships>`,
    "xl/sharedStrings.xml": `<sst>${shared.map((value) => `<si><t>${value}</t></si>`).join("")}<si><r><t>Rich </t></r><r><t>text</t></r></si></sst>`,
  };
  sheets.forEach((sheet, index) => {
    files[`xl/worksheets/sheet${index + 1}.xml`] = `<worksheet><sheetData>${sheet.xml}</sheetData></worksheet>`;
  });
  return zip(files);
}

test("xlsx: sheets as tables with shared, inline, boolean and cached formula values", () => {
  const sheet1 = [
    '<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c><c r="C1" t="s"><v>2</v></c></row>',
    '<row r="2"><c r="A2" t="s"><v>3</v></c><c r="B2"><v>10.5</v></c><c r="C2" t="b"><v>1</v></c></row>',
    '<row r="3"><c r="A3" t="inlineStr"><is><t>Inline</t></is></c><c r="C3"><f>SUM(B1:B2)</f><v>21</v></c></row>',
    '<row r="5"><c r="A5" t="s"><v>4</v></c></row>',
  ].join("");
  const text = extractOfficeDocumentText(
    xlsx(
      [
        { name: "Budget", xml: sheet1 },
        { name: "Empty", xml: "" },
      ],
      ["Item", "Cost", "Paid", "Rent"],
    ),
    "xlsx",
  );
  assert.equal(
    text,
    [
      "## Sheet: Budget",
      "",
      "| Item | Cost | Paid |",
      "| --- | --- | --- |",
      "| Rent | 10.5 | TRUE |",
      "| Inline |  | 21 |",
      "|  |  |  |",
      "| Rich text |  |  |",
      "",
      "## Sheet: Empty",
      "",
      "(empty)",
    ].join("\n"),
  );
});

test("xlsx: rows beyond the cap are counted, not rendered", () => {
  const rows = Array.from(
    { length: OFFICE_SHEET_MAX_ROWS + 3 },
    (_, index) => `<row r="${index + 1}"><c r="A${index + 1}"><v>${index}</v></c></row>`,
  ).join("");
  const text = extractOfficeDocumentText(xlsx([{ name: "Big", xml: rows }], []), "xlsx");
  assert.match(text, /\(3 more rows not shown\)/u);
  assert.ok(!text.includes(`| ${OFFICE_SHEET_MAX_ROWS + 1} |`));
});

test("pptx: slides in presentation order with notes, slide numbers left out", () => {
  const slide = (text: string) =>
    `<p:sld><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>${text}</a:t></a:r></a:p><a:p><a:fld type="slidenum"><a:t>7</a:t></a:fld></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>`;
  const bytes = zip({
    "ppt/presentation.xml": '<p:presentation><p:sldIdLst><p:sldId id="257" r:id="rId3"/><p:sldId id="256" r:id="rId2"/></p:sldIdLst></p:presentation>',
    "ppt/_rels/presentation.xml.rels":
      '<Relationships><Relationship Id="rId2" Target="slides/slide1.xml"/><Relationship Id="rId3" Target="slides/slide2.xml"/></Relationships>',
    "ppt/slides/slide1.xml": slide("Second in order"),
    "ppt/slides/slide2.xml": slide("Opening slide"),
    "ppt/slides/_rels/slide2.xml.rels":
      '<Relationships><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/notesSlide" Target="../notesSlides/notesSlide1.xml"/></Relationships>',
    "ppt/notesSlides/notesSlide1.xml": "<p:notes><a:p><a:r><a:t>Say hello</a:t></a:r></a:p><a:p><a:r><a:t>2</a:t></a:r></a:p></p:notes>",
  });
  assert.equal(
    extractOfficeDocumentText(bytes, "pptx"),
    "## Slide 1\n\nOpening slide\n\nNotes: Say hello\n\n## Slide 2\n\nSecond in order",
  );
});

test("damaged files and ZIP bombs are refused with a message", () => {
  assert.throws(() => extractOfficeDocumentText(new Uint8Array([1, 2, 3]), "docx"), /not a valid Office document/u);
  assert.throws(() => extractOfficeDocumentText(zip({ "a.txt": "x" }), "docx"), /no word\/document.xml/u);
  const bomb = zip({ "word/document.xml": "a".repeat(OFFICE_ZIP_MAX_PART_BYTES + 10) });
  assert.throws(() => extractOfficeDocumentText(bomb, "docx"), /larger than|size limit/u);
  const stored = zip({ "word/document.xml": `<w:document ${W}><w:body>${paragraph("Stored")}</w:body></w:document>` }, { store: true });
  assert.equal(extractOfficeDocumentText(stored, "docx"), "Stored");
});

test("offset/limit select extracted lines and the notice says it is not the file", () => {
  const text = Array.from({ length: 10 }, (_, index) => `line ${index + 1}`).join("\n");
  const output = officeTextToReadOutput({ filePath: "/w/report.docx", kind: "docx", text, sizeBytes: 100, offset: 3, limit: 2 });
  assert.equal(output.content, "line 3\nline 4");
  assert.equal(output.startLine, 3);
  assert.equal(output.totalLines, 10);
  assert.match(output.partialViewNotice ?? "", /Text extracted from report\.docx \(Word document\)/u);
  assert.match(output.partialViewNotice ?? "", /Edit and Write cannot change this file/u);
  assert.match(output.partialViewNotice ?? "", /Showing lines 3-4 of 10\. Use Read with offset 5/u);
  assert.equal(officeDocumentKind("/w/a.XLSX"), "xlsx");
  assert.equal(officeDocumentKind("/w/a.doc"), null);
});

test("CSV and TSV reads name rows and columns", () => {
  assert.equal(
    delimitedTextNotice({ filePath: "/w/a.csv", content: 'name,"city, state",age\nAda,"London, UK",36', startLine: 1, totalLines: 2 }),
    "CSV file: 1 data rows below the header, 3 columns: name, city, state, age.",
  );
  assert.equal(delimitedTextNotice({ filePath: "/w/a.tsv", content: "a\tb", startLine: 1, totalLines: 1 })?.startsWith("TSV file: 0 data rows"), true);
  assert.equal(delimitedTextNotice({ filePath: "/w/a.csv", content: "x", startLine: 5, totalLines: 9 }), null);
  assert.equal(delimitedTextNotice({ filePath: "/w/a.txt", content: "x", startLine: 1, totalLines: 1 }), null);
});

test("Read returns extracted text and never records it as the file's content", async () => {
  const bytes = docx(paragraph("Hello from Word"));
  const readFileState = new Map();
  const context = {
    toolCallId: "call-1",
    workingDirectory: "/w",
    workspaceRoot: "/w",
    readFileState,
    fileSystemPort: {
      async readBinaryFile() {
        return { path: "/w/a.docx", content: bytes, bytesRead: bytes.length, sizeBytes: bytes.length };
      },
    },
  } as never;
  const output = (await readToolEntry.handler({ file_path: "/w/a.docx" }, context)) as { type: string; content: string };
  assert.equal(output.type, "text");
  assert.equal(output.content, "Hello from Word");
  assert.equal(readFileState.size, 0);
  const modelText = String(readToolEntry.formatModelContent!(output as never));
  assert.match(modelText, /<system-reminder>Text extracted from a\.docx/u);
  assert.match(modelText, /1\tHello from Word/u);
  await assert.rejects(
    Promise.resolve().then(() => readToolEntry.handler({ file_path: "/w/old.doc" }, context)),
    /Save the file as \.docx/u,
  );
});
