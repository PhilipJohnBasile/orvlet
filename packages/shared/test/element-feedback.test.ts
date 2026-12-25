// Run with: pnpm exec tsx --test packages/shared/test/element-feedback.test.ts
// Element feedback resolution rules (specs/element-feedback.md, "Resolving an anchor").
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  buildCellTarget,
  buildImageRegionTarget,
  buildMarkupElementTarget,
  buildSlideObjectTarget,
  buildTimeRangeTarget,
  extractMarkupElements,
  formatMediaTime,
  mediaDurationMs,
  buildTextTarget,
  describeElementFeedbackItem,
  elementFeedbackIncludable,
  elementDocumentKindForPath,
  elementTargetLabel,
  resolveElementAnchor,
  reviewCommentAnchorSchema,
  type ElementAnchorLike,
  type ElementSnapshot,
} from "../src/index.js";

const SHA_A = "a".repeat(64);
const SHA_B = "b".repeat(64);
const SHA_C = "c".repeat(64);

function textSnapshot(text: string, sha = SHA_B): ElementSnapshot {
  return { path: "/w/notes.md", kind: "text", sha256: sha, text };
}

function anchor(kind: ElementAnchorLike["documentKind"], target: ElementAnchorLike["target"]): ElementAnchorLike {
  return { path: "/w/file", documentKind: kind, documentSha256: SHA_A, target };
}

const BASE = "Intro paragraph about the plan.\n\nThe quarterly revenue grew by 12 percent in the north region.\n\nClosing remarks follow here.";

test("text: current, moved with context, one side only is stale, stale ambiguous, rewritten, deleted", () => {
  const start = BASE.indexOf("quarterly revenue");
  const target = buildTextTarget(BASE, start, start + "quarterly revenue".length);
  const a = anchor("text", target);
  assert.equal(resolveElementAnchor(a, textSnapshot(BASE, SHA_A)).state, "current");

  const inserted = `New first paragraph.\n\n${BASE}`;
  const moved = resolveElementAnchor(a, textSnapshot(inserted));
  assert.equal(moved.state, "moved");
  assert.equal(moved.location?.type === "text" && moved.location.start, inserted.indexOf("quarterly revenue"));

  // The words right before the quote changed, the words after are the same: it could be another
  // copy, so the comment asks for review (with the location for a reviewed re-anchor).
  const oneSide = BASE.replace("The quarterly", "Our quarterly");
  const oneSideResult = resolveElementAnchor(a, textSnapshot(oneSide));
  assert.equal(oneSideResult.state, "stale");
  assert.equal(oneSideResult.location?.type === "text" && oneSideResult.location.start, oneSide.indexOf("quarterly revenue"));

  // A paragraph inserted right before the quote's paragraph: the context within the paragraph holds.
  const paragraphBefore = BASE.replace("\n\nThe quarterly", "\n\nA new paragraph.\n\nThe quarterly");
  assert.equal(resolveElementAnchor(a, textSnapshot(paragraphBefore)).state, "moved");

  // Two copies with the same surrounding text: ambiguous, never guessed.
  const twice = `New intro.\n\n${BASE}\n\n${BASE}`;
  const ambiguous = resolveElementAnchor(a, textSnapshot(twice));
  assert.equal(ambiguous.state, "stale");
  assert.equal(ambiguous.location, undefined);

  // The quote was rewritten; its surrounding text remains.
  const rewritten = BASE.replace("quarterly revenue", "annual income");
  const stale = resolveElementAnchor(a, textSnapshot(rewritten));
  assert.equal(stale.state, "stale");
  assert.equal(stale.location?.type === "text" && stale.location.quote, "annual income");

  // The whole paragraph is gone.
  const removed = BASE.replace("The quarterly revenue grew by 12 percent in the north region.\n\n", "");
  assert.equal(resolveElementAnchor(a, textSnapshot(removed)).state, "deleted");

  // A short common word elsewhere with unrelated context is not where the comment moves.
  const word = buildTextTarget(BASE, BASE.indexOf("north"), BASE.indexOf("north") + 5);
  const unrelated = "Completely different text that mentions north once, with other words around it.";
  const result = resolveElementAnchor(anchor("text", word), textSnapshot(unrelated));
  assert.equal(result.state, "stale");
});

test("text: deleting the commented block never moves the comment to an identical quote elsewhere", () => {
  // Verifier probe (row 1490): the comment is on Alice's "TBD"; Alice's block is deleted.
  const original = "Status: TBD\nOwner: Alice\n\nStatus: TBD\nOwner: Bob\n";
  const target = buildTextTarget(original, original.indexOf("TBD"), original.indexOf("TBD") + 3);
  const deleted = original.replace("Status: TBD\nOwner: Alice\n\n", "");
  const result = resolveElementAnchor(anchor("text", target), textSnapshot(deleted));
  assert.notEqual(result.state, "moved");
  assert.equal(result.state, "stale");
  assert.equal(elementFeedbackIncludable(result.state), false);
  assert.equal(target.occurrences, 2);

  // The same in the middle of a document.
  const middle = "Intro text here.\n\nItem: Pending\nNote: about Alice and her plan\n\nItem: Pending\nNote: about Bob\n\nEnd.";
  const pending = buildTextTarget(middle, middle.indexOf("Pending"), middle.indexOf("Pending") + 7);
  const withoutAlice = middle.replace("Item: Pending\nNote: about Alice and her plan\n\n", "");
  assert.equal(resolveElementAnchor(anchor("text", pending), textSnapshot(withoutAlice)).state, "stale");

  // A unique quote whose block was replaced by a new, unrelated block with the same short text.
  const single = "Status: TBD\nOwner: Alice\n";
  const only = buildTextTarget(single, single.indexOf("TBD"), single.indexOf("TBD") + 3);
  assert.equal(only.occurrences, 1);
  const replaced = "Status: TBD\nOwner: Bob\n";
  assert.equal(resolveElementAnchor(anchor("text", only), textSnapshot(replaced)).state, "stale");

  // An anchor without the occurrence count (unknown) is never moved on near context alone.
  const { occurrences: _unknown, ...legacy } = buildTextTarget(BASE, BASE.indexOf("quarterly revenue"), BASE.indexOf("quarterly revenue") + 17);
  const paragraphBefore = BASE.replace("\n\nThe quarterly", "\n\nA new paragraph.\n\nThe quarterly");
  assert.equal(resolveElementAnchor(anchor("text", legacy), textSnapshot(paragraphBefore)).state, "stale");
});

test("text: selection limits", () => {
  assert.throws(() => buildTextTarget("abc", 1, 1), /Select some text/u);
  assert.throws(() => buildTextTarget("x".repeat(3_000), 0, 2_500), /at most 2,000/u);
});

function sheets(rows: Record<string, string>, name = "Budget", extra: ElementSnapshot["sheets"] = []): ElementSnapshot {
  return { path: "/w/b.xlsx", kind: "xlsx", sha256: SHA_B, sheets: [{ name, cells: rows }, ...(extra ?? [])] };
}

const GRID = { A1: "Item", B1: "Q1", C1: "Q2", A2: "Rent", B2: "100", C2: "110", A3: "Travel", B3: "40", C3: "55" };

test("cell: current, moved by a row insert, changed, row and sheet deleted, ambiguous keys, emptied", () => {
  const target = buildCellTarget({ name: "Budget", cells: GRID }, "C3");
  assert.deepEqual([target.rowKey, target.columnKey, target.value], ["Travel", "Q2", "55"]);
  const a = anchor("xlsx", target);
  assert.equal(resolveElementAnchor(a, sheets(GRID)).state, "current");

  // A row inserted above Travel: the cell is now C4; C3 holds an unrelated value.
  const shifted = { A1: "Item", B1: "Q1", C1: "Q2", A2: "Rent", B2: "100", C2: "110", A3: "Food", B3: "70", C3: "80", A4: "Travel", B4: "40", C4: "55" };
  const moved = resolveElementAnchor(a, sheets(shifted));
  assert.equal(moved.state, "moved");
  assert.equal(moved.location?.type === "cell" && moved.location.cell, "C4");

  const changed = resolveElementAnchor(a, sheets({ ...GRID, C3: "60" }));
  assert.equal(changed.state, "stale");
  assert.match(changed.detail, /"55" to "60"/u);

  const withoutRow = { A1: "Item", B1: "Q1", C1: "Q2", A2: "Rent", B2: "100", C2: "110", A3: "Food", C3: "55" };
  // The value 55 still appears at C3, but in the Food row: the Travel row is gone.
  assert.equal(resolveElementAnchor(a, sheets(withoutRow)).state, "deleted");

  assert.equal(resolveElementAnchor(a, sheets(GRID, "Other")).state, "deleted");
  assert.equal(resolveElementAnchor(a, sheets({ ...GRID, A2: "Travel", C3: "99" })).state, "stale");
  assert.equal(resolveElementAnchor(a, sheets({ ...GRID, C3: "" })).state, "deleted");

  // A cell without keys (A1): a different value is stale, an empty cell is deleted.
  const corner = anchor("xlsx", buildCellTarget({ name: "Budget", cells: GRID }, "A1"));
  assert.equal(resolveElementAnchor(corner, sheets({ ...GRID, A1: "Line" })).state, "stale");
});

// Verifier probe (vresults/wf-r1490.md): a label that is not unique is never an anchor.
const DUPLICATE_ROWS = {
  A1: "Item", B1: "Q1", C1: "Q2", A2: "Rent", B2: "100", C2: "110",
  A3: "Travel", B3: "40", C3: "55", A4: "Food", B4: "70", C4: "55", A5: "Travel", B5: "45", C5: "55",
};

test("cell: duplicate row labels at the comment anchor by position plus fingerprint, never move", () => {
  const target = buildCellTarget({ name: "Budget", cells: DUPLICATE_ROWS }, "C3");
  assert.equal(target.rowKey, undefined);
  assert.equal(target.columnKey, "Q2");
  assert.match(target.rowFingerprint ?? "", /^[0-9a-f]{16}$/u);
  const a = anchor("xlsx", target);
  assert.equal(resolveElementAnchor(a, sheets(DUPLICATE_ROWS)).state, "current");

  // Row 3 deleted: the other Travel row moves up to row 4 and Food (also 55 in Q2) is now at row 3.
  const deleted = { A1: "Item", B1: "Q1", C1: "Q2", A2: "Rent", B2: "100", C2: "110", A3: "Food", B3: "70", C3: "55", A4: "Travel", B4: "45", C4: "55" };
  const resolution = resolveElementAnchor(a, sheets(deleted));
  assert.equal(resolution.state, "stale");
  assert.match(resolution.detail, /row at Budget!C3 changed/u);
  assert.equal(resolution.location?.type === "cell" && resolution.location.cell, "C3");
  assert.equal(elementFeedbackIncludable(resolution.state), false);

  // Another cell in the commented row changed: the position no longer holds the same row for sure.
  assert.equal(resolveElementAnchor(a, sheets({ ...DUPLICATE_ROWS, B3: "41" })).state, "stale");
  // Duplicate column headers likewise anchor the column by position.
  const columns = { A1: "Item", B1: "Total", C1: "Total", A2: "Rent", B2: "100", C2: "110" };
  const byColumn = buildCellTarget({ name: "Budget", cells: columns }, "C2");
  assert.deepEqual([byColumn.rowKey, byColumn.columnKey], ["Rent", undefined]);
  const columnDeleted = { A1: "Item", B1: "Total", A2: "Rent", B2: "110" };
  assert.notEqual(resolveElementAnchor(anchor("xlsx", byColumn), sheets(columnDeleted)).state, "moved");
});

test("cell: rows with the same values in different columns have different fingerprints", () => {
  // Two Travel rows: row 2 has 40 in Q1, row 3 has 40 in Q2. The comment is on D2.
  const original = { A1: "Item", B1: "Q1", C1: "Q2", D1: "Q3", A2: "Travel", B2: "40", D2: "55", A3: "Travel", C3: "40", D3: "55" };
  const target = buildCellTarget({ name: "Budget", cells: original }, "D2");
  assert.equal(target.rowKey, undefined);
  const a = anchor("xlsx", target);
  assert.equal(resolveElementAnchor(a, sheets(original)).state, "current");
  // Row 2 deleted: the other Travel row (40 in Q2, not Q1) is now at row 2.
  const deleted = { A1: "Item", B1: "Q1", C1: "Q2", D1: "Q3", A2: "Travel", C2: "40", D2: "55" };
  const resolution = resolveElementAnchor(a, sheets(deleted));
  assert.equal(resolution.state, "stale");
  assert.match(resolution.detail, /row at Budget!D2 changed/u);
  // The same for columns: equal values at different row offsets.
  const columns = { A1: "Item", B1: "Total", C1: "Total", A2: "Rent", B2: "40", A3: "Food", C3: "40", A4: "Fuel", B4: "9", C4: "9" };
  const byColumn = buildCellTarget({ name: "Budget", cells: columns }, "B4");
  assert.equal(byColumn.columnKey, undefined);
  assert.notEqual(byColumn.columnFingerprint, buildCellTarget({ name: "Budget", cells: columns }, "C4").columnFingerprint);
});

test("cell: a duplicate label added after the comment makes it stale, even at its own place", () => {
  const a = anchor("xlsx", buildCellTarget({ name: "Budget", cells: GRID }, "C3"));
  const duplicated = { ...GRID, A4: "Travel", B4: "1", C4: "2" };
  const resolution = resolveElementAnchor(a, sheets(duplicated));
  assert.equal(resolution.state, "stale");
  assert.match(resolution.detail, /More than one row is labelled "Travel"/u);
  const header = resolveElementAnchor(a, sheets({ ...GRID, D1: "Q2" }));
  assert.equal(header.state, "stale");
});

test("cell: a row reorder with unique labels still follows the row", () => {
  const a = anchor("xlsx", buildCellTarget({ name: "Budget", cells: GRID }, "C3"));
  const reordered = { A1: "Item", B1: "Q1", C1: "Q2", A2: "Travel", B2: "40", C2: "55", A3: "Rent", B3: "100", C3: "110" };
  const resolution = resolveElementAnchor(a, sheets(reordered));
  assert.equal(resolution.state, "moved");
  assert.equal(resolution.location?.type === "cell" && resolution.location.cell, "C2");
  // A column reorder with unique headers follows too.
  const swapped = { A1: "Item", B1: "Q2", C1: "Q1", A2: "Rent", B2: "110", C2: "100", A3: "Travel", B3: "55", C3: "40" };
  const columnMoved = resolveElementAnchor(a, sheets(swapped));
  assert.equal(columnMoved.state, "moved");
  assert.equal(columnMoved.location?.type === "cell" && columnMoved.location.cell, "B3");
});

test("cell: an anchor stored before fingerprints is never moved by its keys", () => {
  const { rowFingerprint: _row, columnFingerprint: _column, ...legacy } = buildCellTarget({ name: "Budget", cells: GRID }, "C3");
  const a = anchor("xlsx", legacy);
  assert.equal(resolveElementAnchor(a, sheets(GRID)).state, "current");
  const shifted = { A1: "Item", B1: "Q1", C1: "Q2", A2: "Rent", B2: "100", C2: "110", A3: "Food", B3: "70", C3: "80", A4: "Travel", B4: "40", C4: "55" };
  const resolution = resolveElementAnchor(a, sheets(shifted));
  assert.equal(resolution.state, "stale");
  assert.equal(resolution.location?.type === "cell" && resolution.location.cell, "C4");
  assert.equal(resolveElementAnchor(a, sheets({ ...GRID, A4: "Travel" })).state, "stale");
});

function deck(slides: Array<{ slideId: string; objects: Array<{ id: string; name: string; text: string }> }>): ElementSnapshot {
  return {
    path: "/w/d.pptx",
    kind: "pptx",
    sha256: SHA_B,
    slides: slides.map((slide, index) => ({ slideId: slide.slideId, index, objects: slide.objects.map((object) => ({ ...object, type: "shape" })) })),
  };
}

test("slide object: by slide id and object id only; reorder, text change, deleted slide with another at its position", () => {
  const original = deck([
    { slideId: "256", objects: [{ id: "2", name: "Title 1", text: "Welcome" }] },
    { slideId: "257", objects: [{ id: "2", name: "Title 2", text: "Results" }, { id: "3", name: "Chart", text: "" }] },
  ]);
  const target = buildSlideObjectTarget(original.slides![1]!, "2");
  const a = anchor("pptx", target);
  assert.equal(resolveElementAnchor(a, original).state, "current");
  assert.equal(elementTargetLabel(target), "Slide 2 · Title 2");

  const reordered = deck([original.slides![1]!, original.slides![0]!].map((slide) => ({ slideId: slide.slideId, objects: slide.objects })));
  const moved = resolveElementAnchor(a, reordered);
  assert.equal(moved.state, "moved");
  assert.equal(moved.location?.type === "slideObject" && moved.location.slideIndex, 0);

  const edited = deck([
    { slideId: "256", objects: [{ id: "2", name: "Title 1", text: "Welcome" }] },
    { slideId: "257", objects: [{ id: "2", name: "Title 2", text: "Results for 2026" }] },
  ]);
  assert.equal(resolveElementAnchor(a, edited).state, "stale");

  // Slide 257 deleted; a new slide 258 now sits at position 2 with an object of the same id and text.
  const replaced = deck([
    { slideId: "256", objects: [{ id: "2", name: "Title 1", text: "Welcome" }] },
    { slideId: "258", objects: [{ id: "2", name: "Title 2", text: "Results" }] },
  ]);
  assert.equal(resolveElementAnchor(a, replaced).state, "deleted");

  const objectGone = deck([{ slideId: "256", objects: [] }, { slideId: "257", objects: [{ id: "3", name: "Chart", text: "" }] }]);
  assert.equal(resolveElementAnchor(a, objectGone).state, "deleted");
});

test("image region: same hash current, new pixels stale, never applies to another image", () => {
  const image: ElementSnapshot = { path: "/w/a.png", kind: "image", sha256: SHA_A, image: { width: 40, height: 30, mediaType: "image/png" } };
  const target = buildImageRegionTarget(image, { x: 0.1, y: 0.2, w: 0.3, h: 0.25 });
  const a = { ...anchor("image", target), path: "/w/a.png" };
  assert.equal(resolveElementAnchor(a, image).state, "current");
  const repainted = { ...image, sha256: SHA_C };
  const stale = resolveElementAnchor(a, repainted);
  assert.equal(stale.state, "stale");
  assert.equal(stale.location?.type === "imageRegion" && stale.location.imageSha256, SHA_C);
  assert.equal(resolveElementAnchor(a, { path: "/w/a.png", kind: "text", sha256: SHA_C, text: "" }).state, "deleted");
  assert.equal(resolveElementAnchor(a, null).state, "deleted");
  assert.throws(() => buildImageRegionTarget(image, { x: 0.5, y: 0.5, w: 0, h: 0.1 }), /Draw a region/u);
  assert.equal(elementTargetLabel(target), "Region 10%,20% 30%×25%");
});

test("anchor schema accepts element anchors, refuses mismatched or malformed targets", () => {
  const good = { kind: "element", path: "/w/b.xlsx", documentKind: "xlsx", documentSha256: SHA_A, target: buildCellTarget({ name: "S", cells: {} }, "B2") };
  assert.equal(reviewCommentAnchorSchema.parse(good).kind, "element");
  assert.throws(() => reviewCommentAnchorSchema.parse({ ...good, target: { ...good.target, cell: "2B" } }));
  assert.throws(() => reviewCommentAnchorSchema.parse({ ...good, documentSha256: "xyz" }));
  const region = { type: "imageRegion", imageSha256: SHA_A, width: 1, height: 1, x: 0.9, y: 0, w: 0.5, h: 0.5 };
  assert.throws(() => reviewCommentAnchorSchema.parse({ ...good, documentKind: "image", target: region }));
  assert.equal(elementDocumentKindForPath("/w/Deck.PPTX"), "pptx");
  assert.equal(elementDocumentKindForPath("/w/file.exe"), null);
});

test("feedback item names file hash, element, current location and content", () => {
  const target = buildCellTarget({ name: "Budget", cells: GRID }, "C3");
  const item = describeElementFeedbackItem(1, { ...anchor("xlsx", target), path: "/w/b.xlsx" }, "Check this number", {
    state: "moved",
    detail: "The cell moved to Budget!C4.",
    location: { ...target, cell: "C4" },
  });
  assert.match(item, /File: \/w\/b\.xlsx/u);
  assert.match(item, new RegExp(`File SHA-256 at the comment: ${SHA_A}`, "u"));
  assert.match(item, /Element: Budget!C3/u);
  assert.match(item, /Now at: Budget!C4/u);
  assert.match(item, /Value: "55"/u);
  assert.match(item, /Row label: "Travel"/u);
  assert.match(item, /Comment:\nCheck this number/u);
});

test("feedback item gives the edit target at the current location for EditDocumentElements", () => {
  const target = buildCellTarget({ name: "Budget", cells: GRID }, "C3");
  const item = describeElementFeedbackItem(1, anchor("xlsx", target), "Check", { state: "moved", detail: "moved", location: { ...target, cell: "C4" } });
  assert.match(
    item,
    /Edit target \(EditDocumentElements\): \{"type":"cell","sheet":"Budget","cell":"C4","value":"55","row_key":"Travel","column_key":"Q2","row_fingerprint":"[0-9a-f]{16}","column_fingerprint":"[0-9a-f]{16}"\}/u,
  );
  const time = describeElementFeedbackItem(2, anchor("media", { type: "timeRange", mediaSha256: SHA_A, durationMs: 9_000, startMs: 2_000, endMs: 4_500 }), "Cut this scene");
  assert.match(time, /Element: Time 0:02\.0–0:04\.5/u);
  assert.match(time, /Edit target: none/u);
});

function markupSnapshot(source: string, sha = SHA_B): ElementSnapshot {
  return { path: "/w/page.html", kind: "markup", sha256: sha, elements: extractMarkupElements(source), markup: { mediaType: "text/html", source } };
}

test("markup element: by id only; text change stale, removed deleted, same coordinates elsewhere never used", () => {
  const page = '<main><h1 id="headline">Quarterly results</h1><p id="summary">Revenue grew.</p><p>Unlabelled</p></main>';
  assert.equal(elementDocumentKindForPath("/w/chart.SVG"), "markup");
  const target = buildMarkupElementTarget(markupSnapshot(page), "headline");
  assert.deepEqual(target, { type: "markupElement", elementId: "headline", tag: "h1", text: "Quarterly results" });
  const a = anchor("markup", target);
  assert.equal(resolveElementAnchor(a, markupSnapshot(page, SHA_A)).state, "current");
  // Moved in the document (another element first): still current, it is found by id.
  assert.equal(resolveElementAnchor(a, markupSnapshot(`<header id="top">Top</header>${page}`)).state, "current");
  assert.equal(resolveElementAnchor(a, markupSnapshot(page.replace("Quarterly results", "Q3 results"))).state, "stale");
  // The element is gone; a new element at the same place (same position and screen coordinates) is unrelated.
  const replaced = page.replace('<h1 id="headline">Quarterly results</h1>', '<h1 id="title">Quarterly results</h1>');
  assert.equal(resolveElementAnchor(a, markupSnapshot(replaced)).state, "deleted");
  assert.equal(resolveElementAnchor(a, markupSnapshot(page.replace('<p id="summary">', '<p id="headline">'))).state, "stale");
  assert.equal(resolveElementAnchor(a, markupSnapshot(page.replace("<h1 id=\"headline\">Quarterly results</h1>", "<h2 id=\"headline\">Quarterly results</h2>"))).state, "stale");
  assert.equal(elementTargetLabel(target), "#headline <h1>");
  assert.throws(() => buildMarkupElementTarget(markupSnapshot(page), "missing"), /not in the file/u);
});

test("time range: same media current; changed media stale with the range kept; range past the end deleted", () => {
  const media = (sha: string, durationMs: number): ElementSnapshot => ({ path: "/w/clip.wav", kind: "media", sha256: sha, media: { durationMs, mediaType: "audio/wav" } });
  const target = buildTimeRangeTarget(media(SHA_A, 10_000), { startMs: 6_200, endMs: 3_000 });
  assert.deepEqual([target.startMs, target.endMs, target.durationMs], [3_000, 6_200, 10_000]);
  const a = anchor("media", target);
  assert.equal(resolveElementAnchor(a, media(SHA_A, 10_000)).state, "current");
  const changed = resolveElementAnchor(a, media(SHA_B, 8_000));
  assert.equal(changed.state, "stale");
  assert.deepEqual(changed.location?.type === "timeRange" && [changed.location.mediaSha256, changed.location.durationMs, changed.location.endMs], [SHA_B, 8_000, 6_200]);
  assert.match(changed.detail, /0:10\.0 to 0:08\.0/u);
  assert.equal(resolveElementAnchor(a, media(SHA_C, 2_000)).state, "deleted");
  assert.equal(resolveElementAnchor(a, null).state, "deleted");
  assert.throws(() => reviewCommentAnchorSchema.parse({ kind: "element", path: "/w/clip.wav", documentKind: "media", documentSha256: SHA_A, target: { ...target, endMs: 20_000 } }));
});

test("markup extraction and media duration from real bytes", () => {
  const svg = '<svg xmlns="http://www.w3.org/2000/svg"><g id="legend"><text id="l1">North &amp; South</text><rect id="r1"/></g><script>/* <text id="x">no</text> */</script></svg>';
  assert.deepEqual(extractMarkupElements(svg), [
    { id: "legend", tag: "g", text: "North & South" },
    { id: "l1", tag: "text", text: "North & South" },
    { id: "r1", tag: "rect", text: "" },
  ]);
  // A 1.5 s 8 kHz mono 16-bit WAV.
  const samples = 12_000;
  const wav = Buffer.alloc(44 + samples * 2);
  wav.write("RIFF", 0, "latin1");
  wav.writeUInt32LE(36 + samples * 2, 4);
  wav.write("WAVEfmt ", 8, "latin1");
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(8_000, 24);
  wav.writeUInt32LE(16_000, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write("data", 36, "latin1");
  wav.writeUInt32LE(samples * 2, 40);
  assert.equal(mediaDurationMs(wav), 1_500);
  // An MP4 with a version-0 mvhd: timescale 1000, duration 2500.
  const box = (type: string, body: Buffer) => Buffer.concat([Buffer.from([0, 0, 0, 0]), Buffer.from(type, "latin1"), body]).fill(0, 0, 0);
  const sized = (type: string, body: Buffer) => {
    const out = box(type, body);
    out.writeUInt32BE(out.length, 0);
    return out;
  };
  const mvhd = Buffer.alloc(100);
  mvhd.writeUInt32BE(1_000, 12);
  mvhd.writeUInt32BE(2_500, 16);
  const mp4 = Buffer.concat([sized("ftyp", Buffer.from("isom0000", "latin1")), sized("moov", sized("mvhd", mvhd))]);
  assert.equal(mediaDurationMs(mp4), 2_500);
  assert.equal(formatMediaTime(61_250), "1:01.3");
});
