import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { zipSync, strToU8 } from "./zipFixtureHelper.js";
import { extractDocumentSidecar } from "../src/document-extraction/index.js";

const p = "<p>visible</p>";
const rel = (id: string, target: string, type = "part") =>
  `<Relationships><Relationship Id="${id}" Target="${target}" Type="${type}"/></Relationships>`;
const fixtures: Record<string, Record<string, string> | string> = {
  docx: {
    "[Content_Types].xml":
      '<Types><Override PartName="/custom/body.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
    "custom/body.xml":
      "<w:document><w:txbxContent><w:p><w:r><w:t>visible</w:t></w:r><w:r><w:rPr><w:webHidden/></w:rPr><w:t>secret</w:t></w:r></w:p></w:txbxContent></w:document>",
  },
  xlsx: {
    "xl/workbook.xml":
      '<workbook><sheet name="visible" r:id="s"/><sheet name="secret" state="veryHidden"/></workbook>',
    "xl/_rels/workbook.xml.rels": rel("s", "sheet.xml"),
    "xl/sheet.xml":
      '<sheet><col hidden="1" min="3" max="3"/><row r="2" hidden="1"><c><v>secret</v></c></row><row r="1"><c r="A1"><v>123</v></c><c r="B1"><v>secret</v></c><c r="C1"><v>secret</v></c></row><mergeCell ref="A1:B1"/></sheet>',
  },
  pptx: {
    "ppt/presentation.xml":
      '<presentation><sldIdLst><sldId r:id="s"/><sldId r:id="h"/></sldIdLst></presentation>',
    "ppt/_rels/presentation.xml.rels": rel("s", "s.xml").replace(
      "</Relationships>",
      '<Relationship Id="h" Target="hidden.xml"/></Relationships>',
    ),
    "ppt/hidden.xml": '<sld show="0"><p><r><t>secret</t></r></p></sld>',
    "ppt/s.xml": "<sld><p><r><t>slide</t></r></p></sld>",
    "ppt/_rels/s.xml.rels": rel("n", "notes.xml", "a/notesSlide"),
    "ppt/notes.xml": "<notes><p><r><t>visible</t></r></p></notes>",
  },
  odt: { "content.xml": `<text>${p}<p display="none">secret</p></text>` },
  ods: { "content.xml": `<table><table-row><table-cell>${p}</table-cell></table-row></table>` },
  odp: { "content.xml": `<page><notes>${p}</notes></page>` },
  epub: {
    "META-INF/container.xml": '<container><rootfile full-path="book.opf"/></container>',
    "book.opf":
      '<package><manifest><item id="s" href="my%20page.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="s"/></spine></package>',
    "my page.xhtml": `<html><body>${p}<p hidden="">secret</p></body></html>`,
  },
  rtf: "{\\rtf1 visible{\\v secret}}",
  ipynb: JSON.stringify({
    cells: [
      { cell_type: "markdown", source: "visible" },
      { cell_type: "code", source: "a", outputs: [{ output_type: "stream", text: "output" }] },
    ],
  }),
};
for (const [extension, fixture] of Object.entries(fixtures))
  test(extension, async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "extraction-test-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const input = join(dir, "attachment." + extension);
    await writeFile(
      input,
      typeof fixture === "string"
        ? fixture
        : zipSync(
            Object.fromEntries(
              Object.entries(fixture).map(([key, value]) => [key, strToU8(value)]),
            ),
          ),
    );
    const sidecar = await extractDocumentSidecar(input);
    const content = await readFile(sidecar, "utf8");
    assert.match(content, /visible/);
    assert.doesNotMatch(content, /secret/);
    if (extension === "xlsx") assert.match(content, /123/);
    if (extension === "ipynb") assert.match(content, /output/);
    await assert.rejects(extractDocumentSidecar(input, 1));
    assert.equal(await readFile(sidecar, "utf8"), content);
    assert.equal((await readdir(dir)).length, 2);
  });

test("rejects archive expansion, XML depth, DTDs and oversized input before publication", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "extraction-limits-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const input = join(dir, "sample.odt");
  for (const xml of [
    "<p>" + "x".repeat(512_000) + "</p>",
    "<t>".repeat(150) + "body" + "</t>".repeat(150),
    '<!DOCTYPE p [<!ENTITY text "body">]><p>&text;</p>',
  ]) {
    await writeFile(input, zipSync({ "content.xml": strToU8(xml) }));
    await assert.rejects(extractDocumentSidecar(input));
    assert.deepEqual(await readdir(dir), ["sample.odt"]);
  }
  await writeFile(input, Buffer.alloc(16 * 1024 * 1024 + 1));
  await assert.rejects(extractDocumentSidecar(input));
});
