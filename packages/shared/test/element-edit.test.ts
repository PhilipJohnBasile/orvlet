// Run with: pnpm exec tsx --test packages/shared/test/element-edit.test.ts
// Element edits (specs/element-feedback.md, "Applying edits"): each element kind is changed exactly
// as asked, everything else in the file is proven unchanged, and a changed file or an element that
// cannot be found without guessing is refused before anything would be written.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { crc32, deflateSync } from "node:zlib";
import { buildCellTarget, buildTextTarget, elementEditTargetFor, elementFeedbackIncludable, extractMarkupElements, resolveElementAnchor } from "../src/index.js";
import { applyElementEdits, ElementEditError } from "../src/element-edit.js";
import { decodePng } from "../src/element-edit-png.js";
import { buildElementSnapshot } from "../src/element-snapshot.js";
import { OfficeArchive } from "../src/office-text.js";
import { buildDocx, buildPng, buildPptx, buildXlsx, buildZip } from "../../../tests/fixtures/element-feedback-documents.row1490.js";

const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const refused = (pattern: RegExp) => (error: unknown) => error instanceof ElementEditError && pattern.test(error.message);

test("text: the quote at its offset is replaced; every other character is unchanged; checked by hash", () => {
  const text = "# Plan\n\nRevenue grew by 12 percent.\n\nCosts stayed flat.\n\nRevenue grew by 12 percent.\n";
  const bytes = new TextEncoder().encode(text);
  const second = text.lastIndexOf("12 percent");
  const result = applyElementEdits("/w/plan.md", "text", bytes, sha(bytes), [
    { type: "text", quote: "12 percent", start: second, new_text: "14 percent [source: research/notes.md]" },
  ]);
  const after = new TextDecoder().decode(result.bytes);
  assert.equal(after, `${text.slice(0, second)}14 percent [source: research/notes.md]${text.slice(second + 10)}`);
  // The first, identical sentence is untouched: a scoped edit, not a rewrite.
  assert.ok(after.startsWith("# Plan\n\nRevenue grew by 12 percent."));
  assert.equal(result.proof.unchangedCharacters, text.length - 10);
  assert.deepEqual(result.changes, [{ label: `Text at character ${second + 1}`, before: "12 percent", after: "14 percent [source: research/notes.md]" }]);
  assert.equal(result.previousSha256, sha(bytes));
  assert.equal(result.sha256, sha(result.bytes));

  // A concurrent change: another hash is refused.
  assert.throws(() => applyElementEdits("/w/plan.md", "text", bytes, "0".repeat(64), [{ type: "text", quote: "12 percent", start: second, new_text: "x" }]), refused(/changed since it was reviewed/u));
  // The quote is no longer at that offset.
  assert.throws(() => applyElementEdits("/w/plan.md", "text", bytes, sha(bytes), [{ type: "text", quote: "12 percent", start: 3, new_text: "x" }]), refused(/not at character 4/u));
  // Overlapping edits are refused.
  assert.throws(
    () =>
      applyElementEdits("/w/plan.md", "text", bytes, sha(bytes), [
        { type: "text", quote: "Costs stayed", start: text.indexOf("Costs"), new_text: "a" },
        { type: "text", quote: "stayed flat", start: text.indexOf("stayed"), new_text: "b" },
      ]),
    refused(/overlap/u),
  );
});

test("text: with the anchor's context the quote is located like the comment, and an unrelated copy is refused", () => {
  const original = "Status: TBD\nOwner: Alice\n\nStatus: TBD\nOwner: Bob\n";
  const target = buildTextTarget(original, original.indexOf("TBD"), original.indexOf("TBD") + 3);
  const edited = original.replace("Status: TBD\nOwner: Alice\n\n", "");
  const bytes = new TextEncoder().encode(edited);
  assert.throws(
    () => applyElementEdits("/w/s.md", "text", bytes, sha(bytes), [{ type: "text", ...target, new_text: "Done" }]),
    refused(/cannot be located without guessing/u),
  );
  // Inserting a paragraph above moves the quote; the anchor context finds it.
  const longer = `Intro.\n\n${original}`;
  const moved = new TextEncoder().encode(longer);
  const result = applyElementEdits("/w/s.md", "text", moved, sha(moved), [{ type: "text", ...target, new_text: "Done" }]);
  assert.equal(new TextDecoder().decode(result.bytes), longer.replace("Status: TBD\nOwner: Alice", "Status: Done\nOwner: Alice"));
});

test("docx: a quote split across runs is replaced inside its paragraph; other parts are copied byte for byte", () => {
  const body =
    '<w:p><w:r><w:t>Quarterly report</w:t></w:r></w:p>' +
    '<w:p><w:r><w:rPr><w:b/></w:rPr><w:t xml:space="preserve">The quarterly </w:t></w:r><w:r><w:t>revenue grew</w:t></w:r><w:r><w:t xml:space="preserve"> by 12 percent.</w:t></w:r></w:p>' +
    '<w:p><w:r><w:t>Costs stayed flat.</w:t></w:r></w:p>';
  const docx = buildZip({
    "[Content_Types].xml": '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>',
    "word/document.xml": `<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${body}</w:body></w:document>`,
    "word/styles.xml": '<?xml version="1.0"?><w:styles xmlns:w="x"/>',
  });
  const before = buildElementSnapshot("/w/r.docx", "docx", docx);
  const start = before.text!.indexOf("quarterly revenue");
  const result = applyElementEdits("/w/r.docx", "docx", docx, sha(docx), [{ type: "text", quote: "quarterly revenue", start, new_text: "annual income" }]);
  const after = buildElementSnapshot("/w/r.docx", "docx", result.bytes);
  assert.equal(after.text, before.text!.replace("quarterly revenue", "annual income"));
  assert.deepEqual(result.proof.editedParts, ["word/document.xml"]);
  assert.equal(result.proof.unchangedParts, 2);
  // The bold run keeps its formatting.
  const xml = new OfficeArchive(result.bytes).read("word/document.xml")!;
  assert.match(xml, /<w:rPr><w:b\/><\/w:rPr><w:t xml:space="preserve">The annual income<\/w:t>/u);
  // A quote over a paragraph break is refused.
  assert.throws(
    () => applyElementEdits("/w/r.docx", "docx", docx, sha(docx), [{ type: "text", quote: "report\n\nThe", start: before.text!.indexOf("report"), new_text: "x" }]),
    refused(/one paragraph/u),
  );
});

test("xlsx: only the named cell changes; every other cell of every sheet and every other part is identical", () => {
  const xlsx = buildXlsx([
    { name: "Budget", rows: [["Item", "Q1", "Q2"], ["Rent", 100, 110], ["Travel", 40, 55]] },
    { name: "Notes", rows: [["Owner", "Pat"]] },
  ]);
  const result = applyElementEdits("/w/b.xlsx", "xlsx", xlsx, sha(xlsx), [
    { type: "cell", sheet: "Budget", cell: "C3", value: "55", new_value: "60" },
    { type: "cell", sheet: "Budget", cell: "A3", value: "Travel", new_value: "Travel & meals" },
  ]);
  const after = buildElementSnapshot("/w/b.xlsx", "xlsx", result.bytes);
  assert.equal(after.sheets![0]!.cells.C3, "60");
  assert.equal(after.sheets![0]!.cells.A3, "Travel & meals");
  assert.equal(after.sheets![1]!.cells.B1, "Pat");
  assert.equal(result.proof.unchangedElements, 9 - 2 + 2);
  assert.deepEqual(result.proof.editedParts, ["xl/worksheets/sheet1.xml"]);
  // The shared strings and the other sheet are copied byte for byte.
  assert.ok(result.proof.unchangedParts! >= 5);
  // The expected current value guards against a concurrent edit of that cell.
  assert.throws(() => applyElementEdits("/w/b.xlsx", "xlsx", xlsx, sha(xlsx), [{ type: "cell", sheet: "Budget", cell: "C3", value: "54", new_value: "1" }]), refused(/now holds "55"/u));
  assert.throws(() => applyElementEdits("/w/b.xlsx", "xlsx", xlsx, sha(xlsx), [{ type: "cell", sheet: "Gone", cell: "C3", new_value: "1" }]), refused(/not in the workbook/u));
});

test("xlsx: a feedback item's cell edit target is refused when its anchor is stale or ambiguous", () => {
  const rows = [["Item", "Q1", "Q2"], ["Rent", 100, 110], ["Travel", 40, 55]];
  const original = buildXlsx([{ name: "Budget", rows }]);
  const snapshot = buildElementSnapshot("/w/b.xlsx", "xlsx", original);
  const target = buildCellTarget(snapshot.sheets![0]!, "C3");
  const edit = { ...(elementEditTargetFor(target) as Record<string, unknown>), new_value: "60" } as never;
  // Unchanged workbook: the edit applies.
  assert.equal(buildElementSnapshot("/w/b.xlsx", "xlsx", applyElementEdits("/w/b.xlsx", "xlsx", original, sha(original), [edit]).bytes).sheets![0]!.cells.C3, "60");

  // A second "Travel" row added after the comment: the value at C3 still matches, but the row label is ambiguous.
  const duplicated = buildXlsx([{ name: "Budget", rows: [...rows, ["Travel", 1, 2]] }]);
  assert.throws(() => applyElementEdits("/w/b.xlsx", "xlsx", duplicated, sha(duplicated), [edit]), refused(/cannot be edited without guessing \(More than one row is labelled "Travel"/u));

  // Duplicate labels at the comment: anchored by position; another row now at C3 (same value) is refused.
  const dupRows = [["Item", "Q1", "Q2"], ["Travel", 40, 55], ["Food", 70, 55], ["Travel", 45, 55]];
  const dupFile = buildXlsx([{ name: "Budget", rows: dupRows }]);
  const positional = buildCellTarget(buildElementSnapshot("/w/b.xlsx", "xlsx", dupFile).sheets![0]!, "C2");
  const positionalEdit = { ...(elementEditTargetFor(positional) as Record<string, unknown>), new_value: "60" } as never;
  const shifted = buildXlsx([{ name: "Budget", rows: [dupRows[0]!, dupRows[2]!, dupRows[3]!] }]);
  assert.throws(() => applyElementEdits("/w/b.xlsx", "xlsx", shifted, sha(shifted), [positionalEdit]), refused(/row at Budget!C2 changed/u));
  assert.equal(buildElementSnapshot("/w/b.xlsx", "xlsx", applyElementEdits("/w/b.xlsx", "xlsx", dupFile, sha(dupFile), [positionalEdit]).bytes).sheets![0]!.cells.C2, "60");
});

test("xlsx: a truncated sheet never stores keys, so a duplicate label past the row limit cannot move a comment", () => {
  const rows: Array<Array<string | number>> = [["Item", "Q1", "Q2"], ["Rent", 100, 110], ["Travel", 40, 55]];
  for (let index = rows.length; index < 5_000; index += 1) rows.push([`Row ${index + 1}`, index, index]);
  rows.push(["Travel", 999, 55]); // Row 5001, past the snapshot's 5,000-row limit.
  const original = buildXlsx([{ name: "Budget", rows }]);
  const sheet = buildElementSnapshot("/w/b.xlsx", "xlsx", original).sheets![0]!;
  assert.equal(sheet.truncated, true);
  assert.equal(sheet.cells.A5001, undefined);
  const target = buildCellTarget(sheet, "C3");
  assert.equal(target.rowKey, undefined);
  assert.equal(target.columnKey, undefined);
  const anchor = { path: "/w/b.xlsx", documentKind: "xlsx" as const, documentSha256: sha(original), target };

  // The commented row is deleted: the other Travel row is now row 5000, inside the limit.
  const deleted = buildXlsx([{ name: "Budget", rows: [rows[0]!, rows[1]!, ...rows.slice(3)] }]);
  const deletedSnapshot = buildElementSnapshot("/w/b.xlsx", "xlsx", deleted);
  assert.equal(deletedSnapshot.sheets![0]!.truncated, undefined);
  assert.equal(deletedSnapshot.sheets![0]!.cells.A5000, "Travel");
  const resolution = resolveElementAnchor(anchor, deletedSnapshot);
  assert.equal(resolution.state, "stale");
  assert.notEqual(resolution.location?.type === "cell" && resolution.location.cell, "C5000");
  const edit = { ...(elementEditTargetFor(target) as Record<string, unknown>), new_value: "60" } as never;
  assert.equal(elementFeedbackIncludable(resolution.state), false);
  // The original target is refused (the value at C3 changed); nothing would follow to C5000.
  assert.throws(() => applyElementEdits("/w/b.xlsx", "xlsx", deleted, sha(deleted), [edit]), refused(/Budget!C3/u));

  // A keyed comment made on a small sheet turns stale once the sheet grows past the limit.
  const small = buildXlsx([{ name: "Budget", rows: rows.slice(0, 3) }]);
  const keyed = buildCellTarget(buildElementSnapshot("/w/b.xlsx", "xlsx", small).sheets![0]!, "C3");
  assert.equal(keyed.rowKey, "Travel");
  const grown = resolveElementAnchor({ ...anchor, target: keyed }, buildElementSnapshot("/w/b.xlsx", "xlsx", original));
  assert.equal(grown.state, "stale");
  assert.match(grown.detail, /too large to read in full/u);
});

test("pptx: one shape's text by slide id and object id; other objects, slides and parts unchanged", () => {
  const pptx = buildPptx([
    { slideId: 256, objects: [{ id: 2, name: "Title 1", text: "Welcome" }] },
    { slideId: 257, objects: [{ id: 2, name: "Title 2", text: "Results" }, { id: 3, name: "Body", text: "Up 12%" }, { id: 4, name: "Picture 3", picture: true }] },
  ]);
  const result = applyElementEdits("/w/d.pptx", "pptx", pptx, sha(pptx), [{ type: "slideObject", slide_id: "257", object_id: "3", text: "Up 12%", new_text: "Up 14%\nSource: notes" }]);
  const after = buildElementSnapshot("/w/d.pptx", "pptx", result.bytes);
  assert.equal(after.slides![1]!.objects.find((object) => object.id === "3")!.text, "Up 14%\nSource: notes");
  assert.equal(after.slides![1]!.objects.find((object) => object.id === "2")!.text, "Results");
  assert.equal(after.slides![0]!.objects[0]!.text, "Welcome");
  assert.equal(result.proof.unchangedElements, 3);
  assert.deepEqual(result.proof.editedParts, ["ppt/slides/slide257.xml"]);
  assert.throws(() => applyElementEdits("/w/d.pptx", "pptx", pptx, sha(pptx), [{ type: "slideObject", slide_id: "257", object_id: "4", new_text: "x" }]), refused(/Only the text of shapes/u));
  assert.throws(() => applyElementEdits("/w/d.pptx", "pptx", pptx, sha(pptx), [{ type: "slideObject", slide_id: "999", object_id: "2", new_text: "x" }]), refused(/not in the presentation/u));
});

test("markup: an HTML/SVG element's text by id; other elements and all other characters unchanged", () => {
  const html =
    '<!doctype html><html><head><style>#title{color:red}</style><script>var x = "<p id=fake>";</script></head><body>' +
    '<main id="page"><h1 id="headline">Quarterly results</h1><p id="summary">Revenue grew by <b>12</b> percent.</p><p id="note">Draft</p></main></body></html>';
  const elements = extractMarkupElements(html);
  assert.deepEqual(elements.map((element) => element.id), ["page", "headline", "summary", "note"]);
  const bytes = new TextEncoder().encode(html);
  const result = applyElementEdits("/w/a.html", "markup", bytes, sha(bytes), [{ type: "markupElement", element_id: "headline", text: "Quarterly results", new_text: "Q3 results & outlook" }]);
  const after = new TextDecoder().decode(result.bytes);
  assert.equal(after, html.replace(">Quarterly results<", ">Q3 results &amp; outlook<"));
  assert.equal(result.proof.unchangedElements, 2);
  assert.equal(extractMarkupElements(after).find((element) => element.id === "headline")!.text, "Q3 results & outlook");
  // An element with child elements cannot be replaced as a whole.
  assert.throws(() => applyElementEdits("/w/a.html", "markup", bytes, sha(bytes), [{ type: "markupElement", element_id: "summary", new_text: "x" }]), refused(/contains other elements/u));
  assert.throws(() => applyElementEdits("/w/a.html", "markup", bytes, sha(bytes), [{ type: "markupElement", element_id: "fake", new_text: "x" }]), refused(/not in the file/u));

  const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 50"><rect id="box" width="10" height="10"/><text id="label" x="5" y="20">Old label</text></svg>';
  const svgBytes = new TextEncoder().encode(svg);
  const svgResult = applyElementEdits("/w/c.svg", "markup", svgBytes, sha(svgBytes), [{ type: "markupElement", element_id: "label", new_text: "New label" }]);
  assert.equal(new TextDecoder().decode(svgResult.bytes), svg.replace("Old label", "New label"));
});

function filteredPng(width: number, height: number): Buffer {
  // RGBA rows with filters 0–4 so the decoder handles every filter.
  const stride = width * 4;
  const pixels = Buffer.alloc(stride * height);
  for (let index = 0; index < pixels.length; index += 1) pixels[index] = (index * 37 + (index >> 3)) & 0xff;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y += 1) {
    const filter = y % 5;
    raw[y * (stride + 1)] = filter;
    for (let x = 0; x < stride; x += 1) {
      const value = pixels[y * stride + x]!;
      const left = x >= 4 ? pixels[y * stride + x - 4]! : 0;
      const up = y > 0 ? pixels[(y - 1) * stride + x]! : 0;
      const upLeft = y > 0 && x >= 4 ? pixels[(y - 1) * stride + x - 4]! : 0;
      const p = left + up - upLeft;
      const paeth = Math.abs(p - left) <= Math.abs(p - up) && Math.abs(p - left) <= Math.abs(p - upLeft) ? left : Math.abs(p - up) <= Math.abs(p - upLeft) ? up : upLeft;
      const predicted = [0, left, up, (left + up) >> 1, paeth][filter]!;
      raw[y * (stride + 1) + 1 + x] = (value - predicted) & 0xff;
    }
  }
  const chunk = (type: string, data: Buffer) => {
    const out = Buffer.alloc(12 + data.length);
    out.writeUInt32BE(data.length, 0);
    out.write(type, 4, "latin1");
    data.copy(out, 8);
    out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
    return out;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 6;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", header), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}

test("image region: the region is filled; every pixel outside it is identical; another image's hash is refused", () => {
  const png = buildPng(40, 20, (x) => (x < 20 ? [20, 60, 200] : [250, 250, 250]));
  const result = applyElementEdits("/w/i.png", "image", png, sha(png), [{ type: "imageRegion", x: 0.25, y: 0.5, w: 0.25, h: 0.5, fill: "#000000" }]);
  const after = decodePng(result.bytes);
  const before = decodePng(png);
  const at = (x: number, y: number, image = after) => Array.from(image.pixels.subarray((y * 40 + x) * 3, (y * 40 + x) * 3 + 3));
  assert.deepEqual(at(10, 10), [0, 0, 0]);
  assert.deepEqual(at(19, 19), [0, 0, 0]);
  assert.deepEqual(at(9, 10), at(9, 10, before));
  assert.deepEqual(at(10, 9), at(10, 9, before));
  assert.equal(result.proof.unchangedPixels, 40 * 20 - 10 * 10);
  // The comment's region on another image with the same coordinates: that image's hash differs.
  const other = buildPng(40, 20, () => [200, 30, 30]);
  assert.throws(() => applyElementEdits("/w/other.png", "image", other, sha(png), [{ type: "imageRegion", x: 0.25, y: 0.5, w: 0.25, h: 0.5, fill: "#000000" }]), refused(/changed since it was reviewed/u));

  // Every PNG row filter decodes; RGBA keeps alpha.
  const filtered = filteredPng(7, 10);
  const decoded = decodePng(filtered);
  for (let index = 0; index < decoded.pixels.length; index += 1) assert.equal(decoded.pixels[index], (index * 37 + (index >> 3)) & 0xff);
  const filled = applyElementEdits("/w/f.png", "image", filtered, sha(filtered), [{ type: "imageRegion", x: 0, y: 0, w: 0.2, h: 0.2, fill: "#11223344" }]);
  assert.deepEqual(Array.from(decodePng(filled.bytes).pixels.subarray(0, 4)), [0x11, 0x22, 0x33, 0x44]);
});

test("edits of the wrong type for the file and unsupported files are refused", () => {
  const docx = buildDocx(["Hello"]);
  assert.throws(() => applyElementEdits("/w/r.docx", "docx", docx, sha(docx), [{ type: "cell", sheet: "S", cell: "A1", new_value: "1" }]), refused(/takes "text" edits/u));
  const wav = new Uint8Array(44);
  assert.throws(() => applyElementEdits("/w/a.wav", "media", wav, sha(wav), [{ type: "text", quote: "a", start: 0, new_text: "b" }]), refused(/support Markdown/u));
  // The resolver and the edit agree on an unchanged anchor.
  const text = "One two three";
  const target = buildTextTarget(text, 4, 7);
  assert.equal(resolveElementAnchor({ path: "/w/t.md", documentKind: "text", documentSha256: "a".repeat(64), target }, { path: "/w/t.md", kind: "text", sha256: "a".repeat(64), text }).state, "current");
});
