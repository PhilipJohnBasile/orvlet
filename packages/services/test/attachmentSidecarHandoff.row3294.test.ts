// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Row 3294: CPU tests for automatic attachment-to-CLI .txt sidecar handoff across all 9 document formats.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { strToU8, zipSync } from "./zipFixtureHelper.js";
import {
  ATTACHMENT_SIDECAR_HANDOFF_HEADER,
  DOCUMENT_SIDECAR_EXTENSIONS,
  appendAttachmentSidecarHandoff,
  extractDocumentToSidecar,
  isSupportedDocumentSidecarPath,
  prepareAttachmentSidecarHandoff,
} from "../src/document-extraction/index.js";

const p = "<p>visible</p>";
const rel = (id: string, target: string, type = "part") =>
  `<Relationships><Relationship Id="${id}" Target="${target}" Type="${type}"/></Relationships>`;

const NINE_FORMAT_FIXTURES: Record<string, Record<string, string> | string> = {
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

function serializeFixture(fixture: Record<string, string> | string): Uint8Array | string {
  return typeof fixture === "string"
    ? fixture
    : zipSync(
        Object.fromEntries(
          Object.entries(fixture).map(([key, value]) => [key, strToU8(value)]),
        ),
      );
}

function sha256(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

test("row3294: prepares .txt sidecars and CLI handoff lines for all 9 supported document formats without mutating originals", async (t) => {
  assert.equal(DOCUMENT_SIDECAR_EXTENSIONS.length, 9);
  const dir = await mkdtemp(join(tmpdir(), "orvlet-sidecar-handoff-9fmt-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const attachments: Array<{ kind: string; filename: string; localPath?: string; ref?: string; fileName?: string }> = [];
  const originalHashes = new Map<string, string>();

  for (const [index, [ext, fixture]] of Object.entries(NINE_FORMAT_FIXTURES).entries()) {
    const fileName = `sample-${index}.${ext}`;
    const filePath = join(dir, fileName);
    await writeFile(filePath, serializeFixture(fixture));
    originalHashes.set(filePath, sha256(await readFile(filePath)));
    // Exercise both OrvletPromptAttachment (`localPath` + `filename`) and V4 AttachmentRef (`ref` + `fileName`).
    if (index % 2 === 0) {
      attachments.push({ kind: "file", filename: fileName, localPath: filePath });
    } else {
      attachments.push({ kind: "file", filename: "", fileName, ref: filePath });
    }
  }

  // Non-document attachments and non-local URIs must be ignored untouched.
  const plainPath = join(dir, "notes.txt");
  await writeFile(plainPath, "plain text\n", "utf8");
  attachments.push(
    { kind: "file", filename: "notes.txt", localPath: plainPath },
    { kind: "image", filename: "shot.png", localPath: "data:image/png;base64,AAAA" },
    { kind: "file", filename: "remote.docx", ref: "https://example.invalid/remote.docx" },
    { kind: "file", filename: "artifact.docx", ref: "orvlet-artifact://abc/artifact.docx" },
  );

  const result = await prepareAttachmentSidecarHandoff(attachments, {
    promptContent: "Summarize all attached documents.",
  });

  assert.equal(result.descriptors.length, 9);
  assert.equal(result.extracted.length, 9);
  assert.equal(result.failed.length, 0);
  assert.equal(result.handoffLines.length, 9);
  assert.ok(result.handoffBlock.startsWith(ATTACHMENT_SIDECAR_HANDOFF_HEADER));
  assert.ok(result.promptContent.startsWith("Summarize all attached documents.\n\n"));
  assert.ok(result.promptContent.includes(result.handoffBlock));

  // Idempotent append never duplicates the handoff block.
  assert.equal(
    appendAttachmentSidecarHandoff(result.promptContent, result.handoffBlock),
    result.promptContent,
  );

  for (const descriptor of result.extracted) {
    assert.equal(descriptor.sidecarPath, `${descriptor.originalPath}.txt`);
    const text = await readFile(descriptor.sidecarPath, "utf8");
    assert.match(text, /visible/);
    assert.doesNotMatch(text, /secret/);
    if (descriptor.extension === ".xlsx") assert.match(text, /123/);
    if (descriptor.extension === ".ipynb") assert.match(text, /output/);
    assert.ok(result.handoffBlock.includes(descriptor.sidecarPath));
    // Original file bytes must be completely unchanged.
    assert.equal(sha256(await readFile(descriptor.originalPath)), originalHashes.get(descriptor.originalPath));
  }

  // Plain text attachment produced no sidecar.
  const dirEntries = await readdir(dir);
  assert.equal(dirEntries.includes("notes.txt.txt"), false);
});

test("row3294: graceful fallback on corrupt input, pre-existing sidecar, missing file, and deadline timeout without mutating originals", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-sidecar-handoff-fallback-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const validPath = join(dir, "good.rtf");
  await writeFile(validPath, "{\\rtf1 visible good}", "utf8");
  const validHash = sha256(await readFile(validPath));

  const corruptPath = join(dir, "corrupt.docx");
  await writeFile(corruptPath, "not-a-valid-zip-archive", "utf8");
  const corruptHash = sha256(await readFile(corruptPath));

  const existingOriginal = join(dir, "keep-existing.rtf");
  const existingSidecar = `${existingOriginal}.txt`;
  await writeFile(existingOriginal, "{\\rtf1 new content}", "utf8");
  await writeFile(existingSidecar, "pre-existing user sidecar\n", "utf8");
  const existingHash = sha256(await readFile(existingOriginal));

  const missingPath = join(dir, "missing.odt");

  const result = await prepareAttachmentSidecarHandoff(
    [
      { filename: "good.rtf", localPath: validPath },
      // Duplicate of good.rtf in the same message reuses the published sidecar cleanly.
      { filename: "good.rtf", localPath: validPath },
      { filename: "corrupt.docx", localPath: corruptPath },
      { filename: "keep-existing.rtf", localPath: existingOriginal },
      { filename: "missing.odt", localPath: missingPath },
    ],
    { promptContent: "Check these files." },
  );

  assert.equal(result.extracted.length, 2);
  assert.equal(result.failed.length, 3);
  assert.equal(result.extracted[0]?.sidecarPath, `${validPath}.txt`);
  assert.equal(result.extracted[1]?.sidecarPath, `${validPath}.txt`);
  assert.ok(result.failed.every((entry) => entry.reason.length > 0));

  // Pre-existing sidecar and every original file remain completely untouched.
  assert.equal(await readFile(existingSidecar, "utf8"), "pre-existing user sidecar\n");
  assert.equal(sha256(await readFile(validPath)), validHash);
  assert.equal(sha256(await readFile(corruptPath)), corruptHash);
  assert.equal(sha256(await readFile(existingOriginal)), existingHash);

  // Tight 1ms timeout produces a clean fallback descriptor without throwing.
  const slowPath = join(dir, "timeout.ipynb");
  await writeFile(slowPath, NINE_FORMAT_FIXTURES.ipynb as string, "utf8");
  const timedOut = await prepareAttachmentSidecarHandoff(
    [{ filename: "timeout.ipynb", localPath: slowPath }],
    { timeoutMs: 1, promptContent: "Inspect notebook" },
  );
  assert.equal(timedOut.extracted.length, 0);
  assert.equal(timedOut.failed.length, 1);
  assert.equal(timedOut.promptContent, "Inspect notebook");
  assert.equal(timedOut.handoffBlock, "");
});

test("row3294: resolves relative paths against workspacePath and exposes extractDocumentToSidecar alias", async (t) => {
  assert.equal(isSupportedDocumentSidecarPath("/tmp/doc.DOCX"), true);
  assert.equal(isSupportedDocumentSidecarPath("/tmp/image.png"), false);
  assert.equal(isSupportedDocumentSidecarPath("data:application/octet-stream;base64,AA=="), false);

  const dir = await mkdtemp(join(tmpdir(), "orvlet-sidecar-handoff-rel-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const relFile = "brief.rtf";
  const absFile = join(dir, relFile);
  await writeFile(absFile, "{\\rtf1 relative visible}", "utf8");

  const result = await prepareAttachmentSidecarHandoff(
    [{ filename: relFile, localPath: relFile }],
    { workspacePath: dir, promptContent: "" },
  );
  assert.equal(result.extracted.length, 1);
  assert.equal(result.extracted[0]?.sidecarPath, `${absFile}.txt`);
  assert.match(await readFile(`${absFile}.txt`, "utf8"), /relative visible/);
  assert.equal(result.promptContent, result.handoffBlock);

  // Verify extractDocumentToSidecar alias directly on a fresh file.
  const directPath = join(dir, "direct.ipynb");
  await writeFile(directPath, NINE_FORMAT_FIXTURES.ipynb as string, "utf8");
  const directSidecar = await extractDocumentToSidecar(directPath);
  assert.equal(directSidecar, `${directPath}.txt`);
  assert.match(await readFile(directSidecar, "utf8"), /visible/);
});
