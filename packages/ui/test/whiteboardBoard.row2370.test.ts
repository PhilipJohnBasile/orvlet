import assert from "node:assert/strict";
import { test } from "node:test";
import { applyBoardOperations, boardToFile, exportInkColor, parseWhiteboardFile, whiteboardFilePath, whiteboardToSvg, type BoardShape } from "@orvlet/shared/whiteboard-board";

const board = { id: "whiteboard:1", name: "Plan", width: 1280, height: 800, strokes: [
  { id: "s1", tool: "pen" as const, color: "#ff0000", width: 4, points: [{ x: 10, y: 10 }, { x: 50.123, y: 60 }] },
  { id: "s2", tool: "eraser" as const, color: "#000000", width: 12, points: [{ x: 30, y: 30 }] },
], undoneStrokes: [], createdAt: 1, updatedAt: 2 };
const rect: BoardShape = { id: "r1", kind: "rect", x: 100, y: 100, width: 200, height: 100, stroke: "#00f", strokeWidth: 2, fill: "#eef" };
const text: BoardShape = { id: "t1", kind: "text", x: 120, y: 160, size: 24, fill: "#111827", text: "A < B & \"C\"" };

test("SVG export draws strokes then shapes and escapes text", () => {
  const svg = whiteboardToSvg(board, [rect, text]);
  assert.match(svg, /^<svg [^>]*width="1280" height="800"/u);
  assert.match(svg, /<polyline points="10,10 50.12,60" [^>]*stroke="#ff0000"/u);
  assert.match(svg, /<polyline [^>]*stroke="#ffffff" stroke-width="12"/u, "eraser strokes are white");
  assert.ok(svg.indexOf("<polyline") < svg.indexOf("M 100 100"), "shapes after strokes");
  assert.match(svg, />A &lt; B &amp; &quot;C&quot;<\/text>/u);
});

test("the editable file round-trips and refuses anything else", () => {
  const parsed = parseWhiteboardFile(boardToFile(board, [rect, text]));
  assert.ok(parsed.ok && parsed.value.strokes.length === 2 && parsed.value.shapes.length === 2);
  for (const bad of ["not json", "{}", JSON.stringify({ format: "orvlet-whiteboard", version: 2 }), boardToFile(board, [{ ...rect, x: 5000 }])]) assert.equal(parseWhiteboardFile(bad).ok, false);
  assert.equal(parseWhiteboardFile("x".repeat(6 * 1024 * 1024)).ok, false);
});

test("assistant edits apply atomically and never touch strokes", () => {
  const ok = applyBoardOperations([rect], [{ op: "addShape", shape: text }, { op: "updateShape", id: "r1", changes: { width: 300 } }], 1280, 800);
  assert.ok(ok.ok && ok.value.length === 2 && (ok.value[0] as { width: number }).width === 300);
  const bad = applyBoardOperations([rect], [{ op: "addShape", shape: text }, { op: "removeShape", id: "nope" }], 1280, 800);
  assert.ok(!bad.ok && /Operation 2 \(removeShape\)/u.test(bad.problem), "the whole list is rejected");
  assert.ok(!applyBoardOperations([rect], [{ op: "addShape", shape: { ...rect } }], 1280, 800).ok, "duplicate id");
  assert.ok(!applyBoardOperations([], [{ op: "addShape", shape: { ...rect, width: 5000 } }], 1280, 800).ok, "outside the canvas");
  assert.ok(!applyBoardOperations([rect], [{ op: "updateShape", id: "r1", changes: { stroke: "red" } }], 1280, 800).ok, "bad colour");
  const cleared = applyBoardOperations([rect, text], [{ op: "clearShapes" }], 1280, 800);
  assert.ok(cleared.ok && cleared.value.length === 0);
  assert.equal(board.strokes.length, 2);
});

test("new shape kinds, style fields and board file paths", () => {
  const diamond: BoardShape = { id: "d1", kind: "diamond", x: 10, y: 10, width: 100, height: 60, stroke: "#f8fafc", strokeWidth: 3, dash: "dotted", opacity: 0.5, sloppiness: 2 };
  const arrow: BoardShape = { id: "a1", kind: "arrow", x: 200, y: 200, x2: 320, y2: 260, stroke: "#ef4444", strokeWidth: 4, arrowType: "elbow", arrowhead: "arrow" };
  const note: BoardShape = { id: "n1", kind: "note", x: 400, y: 200, width: 200, height: 120, stroke: "#111827", strokeWidth: 2, fill: "#fde68a", text: "Ship it" };
  const file = parseWhiteboardFile(boardToFile(board, [diamond, arrow, note]));
  assert.ok(file.ok);
  assert.deepEqual(file.value.shapes.map((shape) => shape.kind), ["diamond", "arrow", "note"]);
  const svg = whiteboardToSvg(board, [diamond, arrow, note]);
  assert.match(svg, /stroke-dasharray="2 7"/u);
  assert.match(svg, /stroke-linejoin="round"/u);
  assert.match(svg, /Ship it/u);
  assert.equal(whiteboardFilePath("whiteboard:abc-123"), ".orvlet/whiteboards/abc-123.orvlet-whiteboard");
  assert.equal(whiteboardFilePath("weird id/with spaces"), ".orvlet/whiteboards/weird-id-with-spaces.orvlet-whiteboard");
});

test("a near-white editing colour is written as dark ink in the export", () => {
  const svg = whiteboardToSvg({ ...board, strokes: [{ id: "s3", tool: "pen", color: "#f8fafc", width: 4, points: [{ x: 1, y: 1 }, { x: 20, y: 20 }] }] }, []);
  assert.match(svg, /stroke="#111827"/u);
  assert.doesNotMatch(svg, /stroke="#f8fafc"/u);
  assert.equal(exportInkColor("#ef4444"), "#ef4444");
});
