// A single sample set for native and external agent document handoffs.
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { makeZip } from "./ui-live-t3-common.mjs";

const rel = (id, target, type = "part") => `<Relationships><Relationship Id="${id}" Target="${target}" Type="${type}"/></Relationships>`;
const p = "<p>visible</p>";
const ZIPPED = {
  docx: { "[Content_Types].xml": '<Types><Override PartName="/custom/body.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>', "custom/body.xml": "<w:document><w:txbxContent><w:p><w:r><w:t>visible</w:t></w:r><w:r><w:rPr><w:webHidden/></w:rPr><w:t>secret</w:t></w:r></w:p></w:txbxContent></w:document>" },
  xlsx: { "xl/workbook.xml": '<workbook><sheet name="visible" r:id="s"/><sheet name="secret" state="veryHidden"/></workbook>', "xl/_rels/workbook.xml.rels": rel("s", "sheet.xml"), "xl/sheet.xml": '<sheet><col hidden="1" min="3" max="3"/><row r="2" hidden="1"><c><v>secret</v></c></row><row r="1"><c r="A1"><v>123</v></c><c r="B1"><v>secret</v></c><c r="C1"><v>secret</v></c></row><mergeCell ref="A1:B1"/></sheet>' },
  pptx: { "ppt/presentation.xml": '<presentation><sldIdLst><sldId r:id="s"/><sldId r:id="h"/></sldIdLst></presentation>', "ppt/_rels/presentation.xml.rels": rel("s", "s.xml").replace("</Relationships>", '<Relationship Id="h" Target="hidden.xml"/></Relationships>'), "ppt/hidden.xml": '<sld show="0"><p><r><t>secret</t></r></p></sld>', "ppt/s.xml": "<sld><p><r><t>slide</t></r></p></sld>", "ppt/_rels/s.xml.rels": rel("n", "notes.xml", "a/notesSlide"), "ppt/notes.xml": "<notes><p><r><t>Speaker notes sentinel</t></r></p></notes>" },
  odt: { "content.xml": `<text>${p}<p display="none">secret</p></text>` },
  ods: { "content.xml": `<table><table-row><table-cell>${p}</table-cell></table-row></table>` },
  odp: { "content.xml": `<page><notes>${p}</notes></page>` },
  epub: { "META-INF/container.xml": '<container><rootfile full-path="book.opf"/></container>', "book.opf": '<package><manifest><item id="s" href="my%20page.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="s"/></spine></package>', "my page.xhtml": `<html><body>${p}<p hidden="">secret</p></body></html>` },
};
export const PLAIN = { rtf: "{\\rtf1 visible{\\v secret}}", ipynb: JSON.stringify({ cells: [{ cell_type: "markdown", source: "visible" }, { cell_type: "code", source: "a", outputs: [{ output_type: "stream", text: "output" }] }] }) };
export const sha = async (path) => createHash("sha256").update(await readFile(path)).digest("hex");

export const exts = [...Object.keys(ZIPPED), ...Object.keys(PLAIN)];

export async function prepareDocumentSamples(fixture) {
  const dir = join(fixture.home, "documents");
  await mkdir(dir, { recursive: true });
  for (const [ext, entries] of Object.entries(ZIPPED)) await makeZip(join(dir, `sample.${ext}`), join(fixture.home, "doc-scratch", ext), entries, ext === "epub" ? { mimetype: "application/epub+zip" } : {});
  for (const [ext, text] of Object.entries(PLAIN)) await writeFile(join(dir, `sample.${ext}`), text);
}

// Electron uses Main's file dialog, while the browser fallback uses an HTML file input.
export async function attachDocuments(app, page, files) {
  await app.evaluate(({ dialog }, paths) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: paths });
  }, files);
  await page.getByRole("button", { name: "Add context" }).filter({ visible: true }).first().click({ timeout: 30_000 });
  await page.getByTestId("chat-attachment-menu-item").click({ timeout: 15_000 });
  await page.getByText(basename(files[0]), { exact: false }).last().waitFor({ state: "visible", timeout: 10_000 });
}
