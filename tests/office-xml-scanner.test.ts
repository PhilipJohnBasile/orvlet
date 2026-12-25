// Run with: pnpm exec tsx --test tests/office-xml-scanner.test.ts
// The Office XML scanner (specs/document-reading.md) is linear: unclosed tags that made the former
// regular expression quadratic (a 775-byte .docx took 51 s in the independent review) finish in
// bounded time, and well-formed parts tokenize as before.
import assert from "node:assert/strict";
import { test } from "node:test";
import { crc32, deflateRawSync } from "node:zlib";
import { xmlTokens } from "../packages/shared/src/office-archive.ts";
import { extractOfficeDocumentText } from "../packages/shared/src/office-text.ts";

function docx(documentXml: string): Buffer {
  const raw = Buffer.from(documentXml);
  const data = deflateRawSync(raw);
  const name = Buffer.from("word/document.xml");
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4);
  local.writeUInt16LE(8, 8);
  local.writeUInt32LE(crc32(raw), 14);
  local.writeUInt32LE(data.length, 18);
  local.writeUInt32LE(raw.length, 22);
  local.writeUInt16LE(name.length, 26);
  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE(20, 4);
  central.writeUInt16LE(20, 6);
  central.writeUInt16LE(8, 10);
  central.writeUInt32LE(crc32(raw), 16);
  central.writeUInt32LE(data.length, 20);
  central.writeUInt32LE(raw.length, 24);
  central.writeUInt16LE(name.length, 28);
  const directory = Buffer.concat([central, name]);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(1, 8);
  end.writeUInt16LE(1, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(30 + name.length + data.length, 16);
  return Buffer.concat([local, name, data, directory, end]);
}

test("200,000 unclosed <w:t tags extract in linear time", () => {
  const bytes = docx("<w:t".repeat(200_000));
  const started = performance.now();
  const text = extractOfficeDocumentText(bytes, "docx");
  const ms = performance.now() - started;
  assert.equal(text, "");
  assert.ok(ms < 2_000, `${ms} ms`);
});

test("tokens match the former regular expression on well-formed and odd markup", () => {
  const xml =
    '<?xml version="1.0"?><w:document a="1"><w:body><w:p><w:r><w:t xml:space="preserve"> Hello </w:t></w:r><w:br/>' +
    "<!-- note --><w:t>a &amp; b</w:t><x <y>tail</w:body></w:document>";
  const former = [...xml.matchAll(/<(\/?)([A-Za-z_][\w.:-]*)([^>]*?)(\/?)>([^<]*)/gu)].map((match) => ({
    closing: match[1] === "/",
    name: match[2]!,
    attributes: match[3] ?? "",
    selfClosing: match[4] === "/",
    text: match[5] ?? "",
  }));
  assert.deepEqual([...xmlTokens(xml)], former);
  const text = extractOfficeDocumentText(
    docx('<w:document><w:body><w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Title</w:t></w:r></w:p><w:p><w:r><w:t>Body text</w:t></w:r></w:p></w:body></w:document>'),
    "docx",
  );
  assert.equal(text, "# Title\n\nBody text");
});
