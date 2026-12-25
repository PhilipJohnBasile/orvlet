// Run with: pnpm exec tsx --test packages/shared/test/motion-outline.row1574.test.ts
// Model-authored outlines (specs/editable-motion.md, "Agent tools"): the deterministic builder
// yields a valid, stable document with stable ids; invalid outlines are refused.
import assert from "node:assert/strict";
import test from "node:test";
import {
  applyMotionOperations,
  canonicalMotionJson,
  evaluateMotionFrame,
  motionDurationMs,
  motionFromOutline,
  motionOutlineSchema,
} from "../src/motion.ts";

const outline = {
  title: "Revenue growth",
  scenes: [
    { name: "Intro", heading: "Revenue grew 50%", text: "From 12 to 18 million in three quarters." },
    { name: "Data", heading: "By quarter", chart: { points: [{ label: "Q1", value: 12 }, { label: "Q2", value: 15 }, { label: "Q3", value: 18 }] }, durationMs: 4000 },
    { name: "Close", text: "Next: expand to two new regions." },
  ],
};

test("an outline builds a valid document with stable ids, timing and animations", () => {
  const doc = motionFromOutline(outline);
  assert.equal(doc.title, "Revenue growth");
  assert.deepEqual(doc.scenes.map((scene) => scene.id), ["scene-1", "scene-2", "scene-3"]);
  assert.deepEqual(doc.scenes[0]!.elements.map((element) => element.id), ["s1-heading", "s1-text"]);
  assert.deepEqual(doc.scenes[1]!.elements.map((element) => element.id), ["s2-heading", "s2-chart"]);
  assert.equal(motionDurationMs(doc), 3000 + 4000 + 3000);
  const chart = doc.scenes[1]!.elements[1]!;
  assert.equal(chart.type, "chart");
  assert.deepEqual(chart.type === "chart" ? chart.points.map((p) => p.value) : [], [12, 15, 18]);
  // The chart grows: progress is 0 at the scene start and 1 by its end.
  const start = evaluateMotionFrame(doc, 3000);
  const end = evaluateMotionFrame(doc, 6999);
  const progressAt = (frame: ReturnType<typeof evaluateMotionFrame>) =>
    (frame.elements.find((element) => element.id === "s2-chart") as { progress?: number } | undefined)?.progress;
  assert.equal(progressAt(start), 0);
  assert.equal(progressAt(end), 1);
  // Deterministic: the same outline is the same canonical document.
  assert.equal(canonicalMotionJson(motionFromOutline(outline)), canonicalMotionJson(doc));
});

test("a scoped edit of a built document changes only the named element", () => {
  const doc = motionFromOutline(outline);
  const next = applyMotionOperations(doc, [{ op: "setChartPoint", elementId: "s2-chart", label: "Q3", value: 21 }]);
  assert.equal(canonicalMotionJson(next.scenes[0]), canonicalMotionJson(doc.scenes[0]));
  assert.equal(canonicalMotionJson(next.scenes[2]), canonicalMotionJson(doc.scenes[2]));
  const chart = next.scenes[1]!.elements[1]!;
  assert.deepEqual(chart.type === "chart" ? chart.points.map((p) => p.value) : [], [12, 15, 21]);
});

test("invalid outlines are refused", () => {
  assert.throws(() => motionFromOutline({ title: "x", scenes: [] }));
  assert.throws(() => motionFromOutline({ title: "x", scenes: [{ name: "empty" }] }), /heading, a text or a chart/u);
  assert.throws(() => motionFromOutline({ title: "x", scenes: [{ name: "a", text: "t", durationMs: 50 }] }));
  assert.throws(() => motionFromOutline({ title: "x", scenes: [{ name: "a", text: "t" }], width: 641 }), /even/u);
  assert.throws(() => motionFromOutline({ ...outline, __proto__: { polluted: true }, extra: 1 }));
  assert.throws(() => motionFromOutline({ title: "x", scenes: [{ name: "a", chart: { points: [{ label: "a", value: Number.POSITIVE_INFINITY }] } }] }));
  assert.equal(motionOutlineSchema.safeParse({ title: "x", scenes: Array.from({ length: 13 }, () => ({ name: "a", text: "t" })) }).success, false);
});
