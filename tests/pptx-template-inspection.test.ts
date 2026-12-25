// Run with: pnpm exec tsx --test tests/pptx-template-inspection.test.ts
// specs/document-reading.md ("PowerPoint masters, read-only inspection"): masters, layouts, themes,
// placeholders, fonts, notes, media, external targets and unsupported parts of a synthetic .pptx.
import assert from "node:assert/strict";
import { test } from "node:test";
import { crc32, deflateRawSync } from "node:zlib";
import { OfficeArchive, OfficeDocumentError } from "../packages/shared/src/office-archive.ts";
import { inspectPptxTemplate, resolvePackagePath } from "../packages/shared/src/pptx-template-inspection.ts";

function zip(parts: Record<string, string>): Uint8Array {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const [name, content] of Object.entries(parts)) {
    const raw = Buffer.from(content);
    const data = deflateRawSync(raw);
    const nameBytes = Buffer.from(name);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(crc32(raw), 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(8, 10);
    central.writeUInt32LE(crc32(raw), 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, nameBytes, data);
    centrals.push(central, nameBytes);
    offset += 30 + nameBytes.length + data.length;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(parts).length, 8);
  end.writeUInt16LE(Object.keys(parts).length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

const REL_HEAD = '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">';
const REL_TAIL = "</Relationships>";
const LAYOUT_TITLE = `<?xml version="1.0"?><p:sldLayout xmlns:p="p" type="title"><p:cSld name="Title Slide"><p:spTree><p:sp><p:nvSpPr><p:cNvPr id="2" name="Title"/><p:cNvSpPr/><p:nvPr><p:ph type="ctrTitle"/></p:nvPr></p:nvSpPr></p:sp><p:sp><p:nvSpPr><p:cNvPr id="3" name="Sub"/><p:cNvSpPr/><p:nvPr><p:ph type="subTitle" idx="1"/></p:nvPr></p:nvSpPr></p:sp></p:spTree></p:cSld></p:sldLayout>`;
const LAYOUT_BODY = `<?xml version="1.0"?><p:sldLayout xmlns:p="p" type="obj"><p:cSld name="Title and Content"><p:spTree><p:sp><p:nvSpPr><p:cNvPr id="2" name="Body"/><p:cNvSpPr/><p:nvPr><p:ph idx="1"/></p:nvPr></p:nvSpPr></p:sp></p:spTree></p:cSld></p:sldLayout>`;
const MASTER = `<?xml version="1.0"?><p:sldMaster xmlns:p="p" xmlns:a="a"><p:cSld name="Brand Master"><p:bg/><a:latin typeface="Aptos Display"/><a:latin typeface="+mn-lt"/></p:cSld></p:sldMaster>`;
const THEME = `<?xml version="1.0"?><a:theme xmlns:a="a" name="Brand Theme"><a:fontScheme name="x"><a:majorFont><a:latin typeface="Georgia"/></a:majorFont><a:minorFont><a:latin typeface="Aptos"/></a:minorFont></a:fontScheme></a:theme>`;

function reference(extra: Record<string, string> = {}): Uint8Array {
  return zip({
    "ppt/presentation.xml": `<?xml version="1.0"?><p:presentation xmlns:p="p" xmlns:r="r"><p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rId1"/></p:sldMasterIdLst><p:sldIdLst><p:sldId id="256" r:id="rId2"/><p:sldId id="257" r:id="rId3"/></p:sldIdLst><p:sldSz cx="12192000" cy="6858000"/></p:presentation>`,
    "ppt/_rels/presentation.xml.rels": `${REL_HEAD}<Relationship Id="rId1" Type="http://x/slideMaster" Target="slideMasters/slideMaster1.xml"/><Relationship Id="rId2" Type="http://x/slide" Target="slides/slide1.xml"/><Relationship Id="rId3" Type="http://x/slide" Target="slides/slide2.xml"/>${REL_TAIL}`,
    "ppt/slideMasters/slideMaster1.xml": MASTER,
    "ppt/slideMasters/_rels/slideMaster1.xml.rels": `${REL_HEAD}<Relationship Id="rId1" Type="http://x/slideLayout" Target="../slideLayouts/slideLayout1.xml"/><Relationship Id="rId2" Type="http://x/slideLayout" Target="../slideLayouts/slideLayout2.xml"/><Relationship Id="rId3" Type="http://x/theme" Target="../theme/theme1.xml"/>${REL_TAIL}`,
    "ppt/slideLayouts/slideLayout1.xml": LAYOUT_TITLE,
    "ppt/slideLayouts/slideLayout2.xml": LAYOUT_BODY,
    "ppt/theme/theme1.xml": THEME,
    "ppt/slides/slide1.xml": "<p:sld/>",
    "ppt/slides/slide2.xml": "<p:sld/>",
    "ppt/notesSlides/notesSlide1.xml": "<p:notes/>",
    "ppt/media/image1.png": "PNG",
    ...extra,
  });
}

test("resolvePackagePath resolves relative and absolute relationship targets", () => {
  assert.equal(resolvePackagePath("ppt/slideMasters/slideMaster1.xml", "../theme/theme1.xml"), "ppt/theme/theme1.xml");
  assert.equal(resolvePackagePath("ppt/presentation.xml", "slides/slide1.xml"), "ppt/slides/slide1.xml");
  assert.equal(resolvePackagePath("ppt/presentation.xml", "/docProps/app.xml"), "docProps/app.xml");
});

test("inspects masters, layouts, placeholders, themes and fonts", () => {
  const inspection = inspectPptxTemplate(new OfficeArchive(reference()));
  assert.equal(inspection.slideWidthEmu, 12192000);
  assert.equal(inspection.slideHeightEmu, 6858000);
  assert.equal(inspection.slideCount, 2);
  assert.equal(inspection.notesSlideCount, 1);
  assert.deepEqual(inspection.mediaParts, ["ppt/media/image1.png"]);
  assert.equal(inspection.masters.length, 1);
  const master = inspection.masters[0]!;
  assert.equal(master.name, "Brand Master");
  assert.deepEqual(
    master.layouts.map((layout) => [layout.name, layout.type]),
    [
      ["Title Slide", "title"],
      ["Title and Content", "obj"],
    ],
  );
  assert.deepEqual(master.layouts[0]!.placeholders, [
    { type: "ctrTitle", index: null },
    { type: "subTitle", index: "1" },
  ]);
  assert.deepEqual(master.layouts[1]!.placeholders, [{ type: "obj", index: "1" }]);
  assert.equal(master.theme?.name, "Brand Theme");
  assert.equal(master.theme?.majorFont, "Georgia");
  assert.equal(master.theme?.minorFont, "Aptos");
  assert.deepEqual(inspection.typefaces, ["Aptos Display", "Georgia", "Aptos"]);
  assert.deepEqual(inspection.unsupported, []);
});

test("reports embedded objects and external targets without fetching them", () => {
  const inspection = inspectPptxTemplate(
    new OfficeArchive(
      reference({
        "ppt/embeddings/Microsoft_Excel_Worksheet.xlsx": "xlsx",
        "ppt/slides/_rels/slide1.xml.rels": `${REL_HEAD}<Relationship Id="rId9" Type="http://x/oleObject" Target="https://example.invalid/linked.xlsx" TargetMode="External"/>${REL_TAIL}`,
      }),
    ),
  );
  assert.deepEqual(inspection.embeddedParts, ["ppt/embeddings/Microsoft_Excel_Worksheet.xlsx"]);
  assert.deepEqual(inspection.externalTargets, [
    { part: "ppt/slides/_rels/slide1.xml.rels", target: "https://example.invalid/linked.xlsx" },
  ]);
  const reasons = inspection.unsupported.map((entry) => entry.reason);
  assert.ok(reasons.includes("embedded objects are not rendered or edited by this release"));
  assert.ok(reasons.includes("external link is reported, never fetched"));
});

test("a package without a presentation part is refused", () => {
  assert.throws(
    () => inspectPptxTemplate(new OfficeArchive(zip({ "word/document.xml": "<w:document/>" }))),
    OfficeDocumentError,
  );
});
