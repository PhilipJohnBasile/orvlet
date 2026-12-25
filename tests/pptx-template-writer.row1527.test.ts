// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Run with: pnpm exec tsx --test tests/pptx-template-writer.row1527.test.ts
// specs/document-reading.md ("Template-preserving revisions", row 1527): new slides from each master's
// layouts, figure and chart updates with provenance, byte-identical template parts, font disclosure,
// slide removal, refusals, atomic output, external-change detection and cancellation, on the synthetic
// multi-master reference tests/fixtures/pptx/multi-master-reference.row1527.pptx.
import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { crc32, deflateSync } from "node:zlib";
import { runDeckCommand } from "../apps/orvlet-cli/packages/cli/src/deck-command.ts";
import { OfficeArchive } from "../packages/shared/src/office-archive.ts";
import { inspectPptxTemplate } from "../packages/shared/src/pptx-template-inspection.ts";
import { fontFileFamilies, nameTableFamilies, revisePptxFile } from "../packages/shared/src/pptx-template-node.ts";
import { formulaCells, imageInfo, PptxRevisionError, revisePptxTemplate, type PptxRevisionRequest } from "../packages/shared/src/pptx-template-writer.ts";

const FIXTURE = new URL("./fixtures/pptx/multi-master-reference.row1527.pptx", import.meta.url);

function png(width: number, height: number, rgb: [number, number, number]): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const typed = Buffer.concat([Buffer.from(type), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(typed));
    return Buffer.concat([length, typed, crc]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 2;
  const rows = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y += 1) for (let x = 0; x < width; x += 1) rows.set(rgb, y * (width * 3 + 1) + 1 + x * 3);
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", header), chunk("IDAT", deflateSync(rows)), chunk("IEND", Buffer.alloc(0))]);
}

const REQUEST: PptxRevisionRequest = {
  newSlides: [
    {
      master: "Accent Master",
      layout: "Accent Title",
      fills: [{ type: "ctrTitle", paragraphs: ["Accent section"] }, { index: "1", paragraphs: ["Built from the second master"] }],
      notes: ["New notes"],
    },
    {
      master: "Office Theme",
      layout: "Picture with Caption",
      fills: [{ type: "title", paragraphs: ["Picture slide"] }, { index: "2", paragraphs: ["Caption"] }],
      picture: { placeholder: { type: "pic" }, image: { bytes: png(80, 40, [20, 120, 200]), description: "Blue bar" }, source: "synthetic generator" },
    },
  ],
  figureUpdates: [{ slide: 3, shapeName: "Revenue figure", image: { bytes: png(40, 40, [30, 160, 60]), description: "Green square" }, source: "ledger export 2026-10-01" }],
  chartUpdates: [
    {
      slide: 3,
      shapeName: "Revenue chart",
      categories: ["Q1", "Q2", "Q3", "Q4"],
      series: [{ name: "Revenue", values: [11, 13, 15, 18] }, { name: "Cost", values: [8, 9, 9.5, 10] }],
      source: "ledger export 2026-10-01",
    },
  ],
  textUpdates: [{ slide: 2, shapeName: "Title 1", paragraphs: ["Highlights (revised)"] }],
};

async function reference(): Promise<Buffer> {
  return readFile(FIXTURE);
}

test("a revision adds slides from both masters and keeps every template part byte for byte", async () => {
  const source = await reference();
  const before = inspectPptxTemplate(new OfficeArchive(source));
  assert.equal(before.masters.length, 2);
  const { bytes, report } = revisePptxTemplate(source, REQUEST, { availableFonts: ["Georgia", "Calibri"] });
  const archive = new OfficeArchive(bytes);
  const after = inspectPptxTemplate(archive);
  assert.equal(after.slideCount, 5);
  assert.deepEqual(after.masters.map((master) => master.layouts.map((layout) => layout.name)), before.masters.map((master) => master.layouts.map((layout) => layout.name)));
  assert.deepEqual(report.addedSlides.map((slide) => [slide.position, slide.master, slide.layout]), [[4, "Accent Master", "Accent Title"], [5, "Office Theme", "Picture with Caption"]]);

  const sourceArchive = new OfficeArchive(source);
  for (const name of sourceArchive.names().filter((part) => /^ppt\/(slideMasters|slideLayouts|theme|notesMasters)\//u.test(part))) {
    assert.deepEqual(archive.readBytes(name), sourceArchive.readBytes(name), name);
  }
  assert.ok(report.changedParts.every((part) => !/^ppt\/(slideMasters|slideLayouts|theme)\//u.test(part)));
  assert.ok(report.unchangedParts >= 45);

  const accent = archive.read("ppt/slides/slide4.xml") ?? "";
  assert.match(accent, /<p:ph type="ctrTitle"\/>/u);
  assert.match(accent, /<p:spPr\/>/u, "text placeholders inherit geometry from the layout");
  assert.match(archive.read("ppt/slides/_rels/slide4.xml.rels") ?? "", /slideLayout12\.xml/u);
  assert.match(archive.read("ppt/slideLayouts/_rels/slideLayout12.xml.rels") ?? "", /slideMaster2\.xml/u);
  assert.match(archive.read("ppt/notesSlides/notesSlide3.xml") ?? "", /New notes/u);
  assert.match(archive.read("[Content_Types].xml") ?? "", /PartName="\/ppt\/slides\/slide5\.xml"/u);

  assert.deepEqual(report.fonts.missing, ["Orvlet Missing Sans"]);
  assert.ok(report.fonts.used.includes("Georgia"));
  assert.ok(report.warnings.some((warning) => warning.includes("Orvlet Missing Sans")));
  assert.ok(report.warnings.some((warning) => warning.includes("https://example.invalid/never-fetched")));
  assert.ok(!report.unsupported.some((item) => item.part.endsWith(".xlsx")), "the chart workbook is maintained, not unsupported");
});

test("figure and chart updates record provenance and update the cache and the embedded workbook", async () => {
  const { bytes, report } = revisePptxTemplate(await reference(), REQUEST);
  const archive = new OfficeArchive(bytes);
  assert.deepEqual(report.provenance.map((item) => item.kind), ["figure", "chart"]);
  const slide = archive.read("ppt/slides/slide3.xml") ?? "";
  assert.match(slide, /descr="Green square \(source: ledger export 2026-10-01\)"/u);
  const notes = archive.read("ppt/notesSlides/notesSlide2.xml") ?? "";
  assert.match(notes, /Chart source: synthetic ledger/u, "existing notes are kept");
  assert.match(notes, /Chart &quot;Revenue chart&quot; source: ledger export 2026-10-01|Chart "Revenue chart" source: ledger export 2026-10-01/u);
  const chart = archive.read("ppt/charts/chart1.xml") ?? "";
  assert.match(chart, /<c:v>18<\/c:v>/u);
  assert.doesNotMatch(chart, /<c:v>16\.0<\/c:v>/u);
  const workbook = new OfficeArchive(archive.readBytes("ppt/embeddings/Microsoft_Excel_Sheet1.xlsx")!);
  const sheet = workbook.read("xl/worksheets/sheet1.xml") ?? "";
  assert.match(sheet, /<c r="B5"[^>]*><v>18<\/v><\/c>/u);
  assert.match(sheet, /<c r="C4"[^>]*><v>9\.5<\/v><\/c>/u);
  // The old figure's media part is no longer referenced and is removed; the new one is added.
  assert.ok(report.addedParts.some((part) => part.startsWith("ppt/media/")));
});

test("removing reference slides drops only the parts nothing else uses", async () => {
  const { bytes, report } = revisePptxTemplate(await reference(), { newSlides: REQUEST.newSlides!.slice(0, 1), removeSlides: [1, 3] });
  const archive = new OfficeArchive(bytes);
  const inspection = inspectPptxTemplate(archive);
  assert.equal(inspection.slideCount, 2);
  assert.ok(report.removedParts.includes("ppt/charts/chart1.xml"));
  assert.ok(report.removedParts.includes("ppt/embeddings/Microsoft_Excel_Sheet1.xlsx"));
  assert.ok(report.removedParts.includes("ppt/media/image1.png"));
  assert.ok(!archive.has("ppt/slides/slide3.xml"));
  assert.ok(archive.has("ppt/slides/slide2.xml"));
  assert.doesNotMatch(archive.read("[Content_Types].xml") ?? "", /chart1\.xml/u);
  assert.equal(inspection.masters.length, 2, "masters stay even when no slide uses them");
});

test("requests that cannot be applied faithfully are refused before anything is produced", async () => {
  const source = await reference();
  const refuse = (request: PptxRevisionRequest, pattern: RegExp) => assert.throws(() => revisePptxTemplate(source, request), (error: unknown) => error instanceof PptxRevisionError && pattern.test(error.message));
  refuse({ newSlides: [{ master: "Missing", layout: "x", fills: [] }] }, /no master named "Missing".*"Office Theme", "Accent Master"/u);
  refuse({ newSlides: [{ master: "Accent Master", layout: "Comparison", fills: [] }] }, /no layout named "Comparison"/u);
  refuse({ newSlides: [{ master: "Accent Master", layout: "Accent Title", fills: [{ index: "7", paragraphs: ["x"] }] }] }, /no free placeholder with index 7/u);
  refuse({ chartUpdates: [{ ...REQUEST.chartUpdates![0]!, series: [{ name: "Only", values: [1, 2, 3, 4] }] }] }, /2 series where the update has 1/u);
  refuse({ chartUpdates: [{ ...REQUEST.chartUpdates![0]!, categories: ["A", "B"] }] }, /4 points where the update has 2/u);
  refuse({ figureUpdates: [{ ...REQUEST.figureUpdates![0]!, source: " " }] }, /needs a source/u);
  refuse({ figureUpdates: [{ ...REQUEST.figureUpdates![0]!, shapeName: "Nope" }] }, /No p:pic named "Nope"/u);
  refuse({ figureUpdates: [{ ...REQUEST.figureUpdates![0]!, image: { bytes: Buffer.from("GIF89a....."), description: "x" } }] }, /Only PNG and JPEG/u);
  refuse({ removeSlides: [9] }, /no slide 9/u);
  refuse({ removeSlides: [3], figureUpdates: REQUEST.figureUpdates! }, /both updated and removed/u);
});

test("helpers: chart references, image sizes and font name tables", () => {
  assert.deepEqual(formulaCells("Sheet1!$B$2:$B$5"), { sheet: "Sheet1", cells: ["B2", "B3", "B4", "B5"] });
  assert.deepEqual(formulaCells("'My ''data'''!$A$1:$C$1"), { sheet: "My 'data'", cells: ["A1", "B1", "C1"] });
  assert.equal(formulaCells("Sheet1!$A$1:$B$2"), null);
  assert.deepEqual(imageInfo(png(7, 3, [0, 0, 0])), { extension: "png", contentType: "image/png", width: 7, height: 3 });
  const name = "Test Family";
  const encoded = Buffer.from([...name].flatMap((char) => [0, char.charCodeAt(0)]));
  const table = Buffer.alloc(6 + 12);
  table.writeUInt16BE(0, 0);
  table.writeUInt16BE(1, 2);
  table.writeUInt16BE(18, 4);
  table.writeUInt16BE(3, 6);
  table.writeUInt16BE(1, 8);
  table.writeUInt16BE(0x409, 10);
  table.writeUInt16BE(1, 12);
  table.writeUInt16BE(encoded.length, 14);
  table.writeUInt16BE(0, 16);
  assert.deepEqual(nameTableFamilies(Buffer.concat([table, encoded])), ["Test Family"]);
});

test("font files are read from their name table", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "orvlet-fonts-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const name = Buffer.from([..."Synthetic Sans"].flatMap((char) => [0, char.charCodeAt(0)]));
  const nameTable = Buffer.alloc(18);
  nameTable.writeUInt16BE(1, 2);
  nameTable.writeUInt16BE(18, 4);
  nameTable.writeUInt16BE(3, 6);
  nameTable.writeUInt16BE(1, 8);
  nameTable.writeUInt16BE(1, 12);
  nameTable.writeUInt16BE(name.length, 14);
  const header = Buffer.alloc(12 + 16);
  header.writeUInt32BE(0x00010000, 0);
  header.writeUInt16BE(1, 4);
  header.write("name", 12, "latin1");
  header.writeUInt32BE(28, 20);
  header.writeUInt32BE(nameTable.length + name.length, 24);
  const path = join(directory, "synthetic.ttf");
  await writeFile(path, Buffer.concat([header, nameTable, name]));
  assert.deepEqual(await fontFileFamilies(path), ["Synthetic Sans"]);
});

test("file revisions are atomic, never overwrite the reference and detect changes and cancellation", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "orvlet-deck-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const source = join(directory, "reference.pptx");
  const original = await reference();
  await writeFile(source, original);
  const output = join(directory, "revision.pptx");

  await assert.rejects(revisePptxFile({ source, output: source, request: REQUEST }), /never overwritten/u);
  await assert.rejects(revisePptxFile({ source, output: join(directory, "revision.pdf"), request: REQUEST }), /keep the reference's \.pptx extension/u);

  const controller = new AbortController();
  controller.abort();
  await assert.rejects(revisePptxFile({ source, output, request: REQUEST, signal: controller.signal }), /cancelled/u);
  const late = new AbortController();
  await assert.rejects(revisePptxFile({ source, output, request: REQUEST, signal: late.signal, onPrepared: () => late.abort() }), /cancelled/u);

  await assert.rejects(
    revisePptxFile({
      source,
      output,
      request: REQUEST,
      onPrepared: async () => {
        await writeFile(source, Buffer.concat([original, Buffer.from("x")]));
        await utimes(source, new Date(), new Date(Date.now() + 5000));
      },
    }),
    /reference changed while the revision was being prepared/u,
  );
  assert.deepEqual(await readdir(directory), ["reference.pptx"], "no output and no temporary file after a refusal");
  await writeFile(source, original);

  const result = await revisePptxFile({ source, output, request: REQUEST, availableFonts: [] });
  assert.equal(result.report.slideCount, 5);
  assert.deepEqual(await readFile(source), original, "the reference is unchanged");
  assert.equal(inspectPptxTemplate(new OfficeArchive(await readFile(output))).slideCount, 5);
  await assert.rejects(revisePptxFile({ source, output, request: REQUEST }), /already exists/u);
  await revisePptxFile({ source, output, request: { removeSlides: [1] }, overwrite: true });
  assert.equal(inspectPptxTemplate(new OfficeArchive(await readFile(output))).slideCount, 2);
  assert.deepEqual((await readdir(directory)).sort(), ["reference.pptx", "revision.pptx"]);
});

test("orvlet deck inspect and revise work from a plan file", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "orvlet-deck-cli-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await writeFile(join(directory, "reference.pptx"), await reference());
  await writeFile(join(directory, "figure.png"), png(40, 40, [30, 160, 60]));
  await writeFile(
    join(directory, "plan.json"),
    JSON.stringify({
      newSlides: [{ master: "Accent Master", layout: "Accent Content", fills: [{ type: "title", paragraphs: ["Plan slide"] }, { index: "1", paragraphs: ["One", "Two"] }], notes: ["From the plan"] }],
      figureUpdates: [{ slide: 3, shapeName: "Revenue figure", image: { path: "figure.png", description: "Green square" }, source: "plan test" }],
      chartUpdates: [{ slide: 3, shapeName: "Revenue chart", categories: ["Q1", "Q2", "Q3", "Q4"], series: [{ name: "Revenue", values: [1, 2, 3, 4] }, { name: "Cost", values: [1, 1, 1, 1] }], source: "plan test" }],
    }),
  );
  const run = async (argv: string[]) => {
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    let out = "";
    let err = "";
    stdout.on("data", (chunk) => (out += chunk));
    stderr.on("data", (chunk) => (err += chunk));
    const code = await runDeckCommand({ argv, stdout, stderr, env: {}, cwd: directory });
    return { code, out, err };
  };
  const inspect = await run(["inspect", "reference.pptx"]);
  assert.equal(inspect.code, 0, inspect.err);
  assert.match(inspect.out, /Master "Accent Master" theme "Accent Theme" \(headings Georgia, body Orvlet Missing Sans\)/u);
  assert.match(inspect.out, /Layout "Accent Content": title, obj#1/u);
  const revise = await run(["revise", "reference.pptx", "--plan", "plan.json", "--out", "revision.pptx", "--json"]);
  assert.equal(revise.code, 0, revise.err);
  const result = JSON.parse(revise.out) as { report: { slideCount: number; fonts: { checked: boolean; missing: string[] } } };
  assert.equal(result.report.slideCount, 4);
  assert.equal(result.report.fonts.checked, true);
  assert.ok(result.report.fonts.missing.includes("Orvlet Missing Sans"));
  const refused = await run(["revise", "reference.pptx", "--plan", "plan.json", "--out", "revision.pptx"]);
  assert.equal(refused.code, 2);
  assert.match(refused.err, /already exists/u);
});
