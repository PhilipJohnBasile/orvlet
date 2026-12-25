// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/create-document.test.ts
// CreateDocument (specs/document-skills.md): every format is written and re-read with Orvlet's own
// Office extractor; ZIP, PDF and LaTeX structure; refusals; the Markdown subset.
import assert from "node:assert/strict";
import { inflateRawSync } from "node:zlib";
import test from "node:test";
import { CreateDocumentInputSchema, createFileSystemError } from "@orvlet/contracts";
import { parseMarkdown } from "../src/documents/markdown.ts";
import { crc32 } from "../src/documents/zip.ts";
import { escapeLatex } from "../src/documents/latex.ts";
import { normalizeSheetNames } from "../src/documents/xlsx.ts";
import {
  buildDocument,
  createDocumentToolEntry,
  documentFormatForPath,
  formatCreateDocumentModelContent,
} from "../src/tool/handlers/create-document.ts";
import { extractOfficeDocumentText, listZipEntries } from "../src/tool/handlers/read-office.ts";
import type { ToolExecutionContext } from "../src/tool/types.ts";

const CREATED = "2026-09-26T12:00:00.000Z";
const MARKDOWN = [
  "# Quarterly report",
  "",
  "Revenue grew **12%** with *strong* demand for `widgets` & gadgets.",
  "",
  "- First point",
  "- Second point",
  "",
  "1. Step one",
  "2. Step two",
  "",
  "| Region | Sales |",
  "| --- | ---: |",
  "| North | 10 |",
  "| South | 20 |",
  "",
  "```",
  "const x = 1 < 2;",
  "```",
  "",
  "---",
  "",
  "## Appendix",
  "Done.",
].join("\n");

function build(input: Record<string, unknown>) {
  return buildDocument(CreateDocumentInputSchema.parse(input), CREATED);
}

/** Checks every entry's CRC against its data, and the central directory count. */
function assertValidZip(bytes: Uint8Array) {
  const entries = listZipEntries(bytes);
  assert.ok(entries.length > 3);
  for (const entry of entries as Array<Record<string, unknown>>) {
    assert.equal(typeof entry.name, "string");
  }
  const buffer = Buffer.from(bytes);
  let offset = 0;
  let checked = 0;
  while (buffer.readUInt32LE(offset) === 0x04034b50) {
    const method = buffer.readUInt16LE(offset + 8);
    const crc = buffer.readUInt32LE(offset + 14);
    const compressed = buffer.readUInt32LE(offset + 18);
    const size = buffer.readUInt32LE(offset + 22);
    const nameLength = buffer.readUInt16LE(offset + 26);
    const data = buffer.subarray(offset + 30 + nameLength, offset + 30 + nameLength + compressed);
    const raw = method === 8 ? inflateRawSync(data) : data;
    assert.equal(raw.length, size);
    assert.equal(crc32(raw), crc);
    offset += 30 + nameLength + compressed;
    checked += 1;
  }
  assert.equal(checked, entries.length);
}

test("the Markdown subset parses into blocks", () => {
  const blocks = parseMarkdown(MARKDOWN);
  assert.deepEqual(
    blocks.map((block) => block.type),
    ["heading", "paragraph", "list", "list", "table", "code", "pageBreak", "heading", "paragraph"],
  );
  const paragraph = blocks[1];
  assert.ok(paragraph?.type === "paragraph");
  assert.deepEqual(
    paragraph.runs.filter((run) => run.bold || run.italic || run.code).map((run) => run.text),
    ["12%", "strong", "widgets"],
  );
  const table = blocks[4];
  assert.ok(table?.type === "table");
  assert.equal(table.rows.length, 2);
});

test("docx: written and re-read with headings, lists and the table", () => {
  const built = build({ file_path: "/w/report.docx", title: "Report", content: MARKDOWN });
  assertValidZip(built.bytes);
  const text = extractOfficeDocumentText(built.bytes, "docx");
  assert.match(text, /# Quarterly report/);
  assert.match(text, /Revenue grew 12% with strong demand for widgets & gadgets\./);
  assert.match(text, /Second point/);
  assert.match(text, /\| North \| 10 \|/);
  assert.match(text, /const x = 1 < 2;/);
  assert.match(text, /## Appendix/);
});

test("pptx: slides in order with notes and a table", () => {
  const built = build({
    file_path: "/w/deck.pptx",
    title: "Deck",
    slides: [
      { title: "Welcome", bullets: ["One", "Two **bold**"], notes: "Say hello" },
      { title: "Numbers", body: "Intro line", table: { header: ["A", "B"], rows: [["1", "2"]] } },
    ],
  });
  assertValidZip(built.bytes);
  assert.equal(built.slides, 2);
  const text = extractOfficeDocumentText(built.bytes, "pptx");
  const first = text.indexOf("Welcome");
  const second = text.indexOf("Numbers");
  assert.ok(first >= 0 && second > first, text);
  assert.match(text, /Two bold/);
  assert.match(text, /Notes: Say hello/);
  assert.match(text, /Intro line/);
});

test("xlsx: sheets, numbers, booleans and formulas", () => {
  const built = build({
    file_path: "/w/data.xlsx",
    sheets: [
      { name: "Sales", rows: [["Region", "Q1", "Total"], ["North", 10, "=SUM(B2:B2)"], ["Paid", true, null]] },
      { name: "Sales", rows: [["x"]] },
    ],
  });
  assertValidZip(built.bytes);
  const text = extractOfficeDocumentText(built.bytes, "xlsx");
  assert.match(text, /## Sheet: Sales/);
  assert.match(text, /## Sheet: Sales \(2\)/);
  assert.match(text, /North/);
  assert.match(text, /10/);
  const sheetXml = inflateSheet(built.bytes, "xl/worksheets/sheet1.xml");
  assert.match(sheetXml, /<f>SUM\(B2:B2\)<\/f>/);
  assert.match(sheetXml, /state="frozen"/);
  assert.deepEqual(normalizeSheetNames(["a/b", "", "x".repeat(40)]), ["a b", "Sheet2", "x".repeat(31)]);
});

function inflateSheet(bytes: Uint8Array, name: string): string {
  const buffer = Buffer.from(bytes);
  let offset = 0;
  while (buffer.readUInt32LE(offset) === 0x04034b50) {
    const method = buffer.readUInt16LE(offset + 8);
    const compressed = buffer.readUInt32LE(offset + 18);
    const nameLength = buffer.readUInt16LE(offset + 26);
    const entryName = buffer.subarray(offset + 30, offset + 30 + nameLength).toString("utf8");
    const data = buffer.subarray(offset + 30 + nameLength, offset + 30 + nameLength + compressed);
    if (entryName === name) return (method === 8 ? inflateRawSync(data) : data).toString("utf8");
    offset += 30 + nameLength + compressed;
  }
  throw new Error(`missing ${name}`);
}

test("pdf: valid structure, page break, xref offsets and WinAnsi replacement count", () => {
  const built = build({ file_path: "/w/r.pdf", title: "Report", content: `${MARKDOWN}\n\nSnowman ☃ and café.` });
  const text = built.bytes.toString("latin1");
  assert.ok(text.startsWith("%PDF-1.4"));
  assert.ok(text.trimEnd().endsWith("%%EOF"));
  assert.equal(built.pages, 2);
  assert.equal(built.replacedCharacters, 1);
  assert.match(text, /\/Count 2/);
  const startxref = Number(/startxref\n(\d+)/.exec(text)?.[1]);
  assert.ok(text.slice(startxref).startsWith("xref"));
  // Every xref offset points at "<n> 0 obj".
  const entries = [...text.slice(startxref).matchAll(/^(\d{10}) 00000 n $/gm)].map((match) => Number(match[1]));
  entries.forEach((offset, index) => assert.ok(text.slice(offset).startsWith(`${index + 1} 0 obj`)));
  // The body text is present as hex in a content stream ("Revenue" in hex).
  assert.ok(text.includes(Buffer.from("Revenue", "latin1").toString("hex")));
});

test("tex: complete document with escaped special characters", () => {
  const built = build({ file_path: "/w/r.tex", title: "R&D 100%", content: MARKDOWN });
  const tex = built.bytes.toString("utf8");
  assert.match(tex, /\\documentclass\[11pt\]\{article\}/);
  assert.match(tex, /\\title\{R\\&D 100\\%\}/);
  assert.match(tex, /\\section\*\{Quarterly report\}/);
  assert.match(tex, /\\textbf\{12\\%\}/);
  assert.match(tex, /\\begin\{tabular\}\{ll\}/);
  assert.match(tex, /\\begin\{lstlisting\}\nconst x = 1 < 2;\n\\end\{lstlisting\}/);
  assert.match(tex, /\\newpage/);
  assert.match(tex, /\\end\{document\}/);
  assert.equal(escapeLatex("a_b{c}~^\\"), "a\\_b\\{c\\}\\textasciitilde{}\\textasciicircum{}\\textbackslash{}");
});

test("refusals: unknown extension, missing content and existing files", async () => {
  assert.equal(documentFormatForPath("/w/a.DOCX"), "docx");
  assert.equal(documentFormatForPath("/w/a.doc"), null);
  assert.throws(() => build({ file_path: "/w/a.odt", content: "x" }), /\.docx, \.pptx/);
  assert.throws(() => build({ file_path: "/w/a.pdf" }), /needs `content`/);
  assert.throws(() => build({ file_path: "/w/a.pptx", content: "x" }), /needs `slides`/);

  const writes: Array<{ path: string; encoding?: string; content: string }> = [];
  const context = (exists: boolean) =>
    ({
      toolCallId: "call_1",
      abortSignal: new AbortController().signal,
      workingDirectory: "/w",
      workspaceRoot: "/w",
      fileSystemPort: {
        stat: async () => {
          if (exists) return { path: "/w/a.docx", kind: "file", sizeBytes: 1 };
          throw createFileSystemError({ code: "not_found", message: "missing" });
        },
        writeTextFile: async (request: { path: string; encoding?: string; content: string }) => {
          writes.push(request);
          return { path: request.path, bytesWritten: 1 };
        },
      },
    }) as unknown as ToolExecutionContext;
  await assert.rejects(
    createDocumentToolEntry.handler({ file_path: "a.docx", content: "# Hi" }, context(true)),
    /already exists/,
  );
  assert.equal(writes.length, 0);
  const output = await createDocumentToolEntry.handler({ file_path: "a.docx", content: "# Hi", overwrite: true }, context(true));
  assert.equal(writes.length, 1);
  assert.equal(writes[0]?.path, "/w/a.docx");
  assert.equal(writes[0]?.encoding, "base64");
  assert.ok(Buffer.from(writes[0]!.content, "base64").subarray(0, 2).equals(Buffer.from("PK")));
  assert.match(String(formatCreateDocumentModelContent(output)), /Replaced DOCX document \/w\/a\.docx/);
  assert.equal(createDocumentToolEntry.permission.permission, "edit");
  assert.equal(createDocumentToolEntry.metadata.needsApproval, true);
});
