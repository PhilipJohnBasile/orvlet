// Run with: pnpm exec tsx --test packages/shared/test/motion.test.ts
// Editable motion model (specs/editable-motion.md): validation, scoped edits, rebase check, frame
// evaluation at boundaries, chart snapshot provenance and the playback state machine.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import {
  applyMotionOperations,
  canonicalMotionJson,
  chartGeometry,
  createMotionPlayback,
  evaluateMotionExportFrame,
  evaluateMotionFrame,
  motionDurationMs,
  motionExportDisclosures,
  motionFrameCount,
  motionFromChartSnapshot,
  motionOperationsSchema,
  motionRebaseConflicts,
  parseMotionDocument,
  reduceMotionPlayback,
  chartSnapshotResultText,
  type MotionDocument,
  type MotionOperation,
} from "../src/motion.js";

const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const rows = [
  { label: "North", value: 40 },
  { label: "South", value: 25 },
  { label: "West", value: 60 },
];
function snapshot() {
  return {
    chartId: "chart-1",
    title: "Revenue by region",
    sourceHash: sha("source"),
    queryHash: sha("query"),
    resultHash: sha(chartSnapshotResultText(rows)),
    rows,
  };
}
const doc = () => motionFromChartSnapshot(snapshot(), sha);

test("a chart snapshot becomes a valid editable document that cites its hashes", () => {
  const motion = doc();
  assert.equal(motionDurationMs(motion), 5000);
  assert.equal(motionFrameCount(motion), 75);
  assert.deepEqual(motion.source, {
    kind: "chart-snapshot",
    chartId: "chart-1",
    sourceHash: sha("source"),
    queryHash: sha("query"),
    resultHash: sha(chartSnapshotResultText(rows)),
  });
  assert.equal(motion.inputs.total!.value, 125);
  assert.deepEqual(parseMotionDocument(JSON.stringify(motion)), motion);
});

test("a snapshot whose rows do not match the cited result hash is refused", () => {
  const bad = snapshot();
  bad.rows = [...bad.rows.slice(0, 2), { label: "West", value: 61 }];
  assert.throws(() => motionFromChartSnapshot(bad, sha), /do not match the cited result hash/);
});

test("validation rejects duplicate ids, missing assets, undefined inputs and odd sizes", () => {
  const base = doc();
  const clone = (mutate: (value: MotionDocument) => void) => {
    const copy = structuredClone(base);
    mutate(copy);
    return copy;
  };
  assert.throws(() => parseMotionDocument(clone((value) => (value.scenes[1]!.id = value.scenes[0]!.id))), /Duplicate scene/);
  assert.throws(
    () => parseMotionDocument(clone((value) => (value.scenes[1]!.elements[0]!.id = "chart"))),
    /Duplicate element/,
  );
  assert.throws(
    () =>
      parseMotionDocument(
        clone((value) => {
          const element = value.scenes[1]!.elements[0]!;
          if (element.type === "text") element.text = "{{missing}}";
        }),
      ),
    /undefined input missing/,
  );
  assert.throws(() => parseMotionDocument(clone((value) => (value.width = 641))), /even/);
  assert.throws(() => parseMotionDocument({ ...base, extra: 1 }));
  assert.throws(() =>
    parseMotionDocument(
      clone((value) => {
        value.scenes[0]!.elements.push({
          id: "pic",
          type: "image",
          assetId: "none",
          x: 0,
          y: 0,
          w: 10,
          h: 10,
          opacity: 1,
          animations: [],
        });
      }),
    ),
  );
});

test("a scoped edit changes only its target and leaves everything else byte-identical", () => {
  const before = doc();
  const after = applyMotionOperations(before, [{ op: "setChartPoint", elementId: "chart", label: "South", value: 30 }]);
  const strip = (value: MotionDocument) => {
    const copy = structuredClone(value);
    const chart = copy.scenes[0]!.elements[1]!;
    if (chart.type === "chart") chart.points = chart.points.filter((point) => point.label !== "South");
    return canonicalMotionJson(copy);
  };
  assert.equal(strip(before), strip(after));
  const chart = after.scenes[0]!.elements[1]!;
  assert.equal(chart.type === "chart" && chart.points.find((point) => point.label === "South")!.value, 30);
  // The original object was not mutated.
  const original = before.scenes[0]!.elements[1]!;
  assert.equal(original.type === "chart" && original.points.find((point) => point.label === "South")!.value, 25);
});

test("setText, setInput and scene duration keep stable ids and named inputs", () => {
  const before = doc();
  const after = applyMotionOperations(before, [
    { op: "setText", elementId: "title", text: "Sales by region" },
    { op: "setInput", name: "total", value: 130 },
    { op: "setSceneDuration", sceneId: "scene-summary", durationMs: 2500 },
  ]);
  assert.equal(motionDurationMs(after), 5500);
  assert.deepEqual(
    after.scenes.flatMap((scene) => [scene.id, ...scene.elements.map((element) => element.id)]),
    before.scenes.flatMap((scene) => [scene.id, ...scene.elements.map((element) => element.id)]),
  );
  assert.equal(after.inputs.top!.value, "West");
  const summary = evaluateMotionFrame(after, 4000).elements.find((element) => element.id === "summary")!;
  assert.equal(summary.type === "text" && summary.text, "Total 130, highest West");
});

test("invalid operations name their target and never partially apply", () => {
  const before = doc();
  assert.throws(
    () => applyMotionOperations(before, [{ op: "setText", elementId: "nope", text: "x" }]),
    /element nope does not exist/,
  );
  assert.throws(() => applyMotionOperations(before, [{ op: "setText", elementId: "chart", text: "x" }]), /not text/);
  assert.throws(() => applyMotionOperations(before, [{ op: "setInput", name: "total", value: "x" }]), /is a number/);
  assert.throws(() => applyMotionOperations(before, [{ op: "setSceneDuration", sceneId: "scene-chart", durationMs: 5 }]));
  assert.equal(motionOperationsSchema.safeParse([{ op: "setText", elementId: "title", text: "a", extra: 1 }]).success, false);
  assert.equal(canonicalMotionJson(before), canonicalMotionJson(doc()));
});

test("rebase conflicts name the targets that changed between base and head", () => {
  const base = doc();
  const head = applyMotionOperations(base, [{ op: "setText", elementId: "title", text: "Edited elsewhere" }]);
  const unrelated: MotionOperation[] = [{ op: "setChartPoint", elementId: "chart", label: "North", value: 41 }];
  const related: MotionOperation[] = [{ op: "setText", elementId: "title", text: "Mine" }];
  assert.deepEqual(motionRebaseConflicts(base, head, unrelated), []);
  assert.deepEqual(motionRebaseConflicts(base, head, related), ["element:title"]);
});

test("frame values at scene and animation boundaries, clamping and export frame times", () => {
  const motion = doc();
  const at = (ms: number) => evaluateMotionFrame(motion, ms);
  assert.equal(at(0).sceneId, "scene-chart");
  assert.equal(at(2999.9).sceneId, "scene-chart");
  assert.equal(at(3000).sceneId, "scene-summary");
  assert.equal(at(5000).sceneId, "scene-summary");
  assert.equal(at(99999).timeMs, 5000);
  assert.equal(at(-5).timeMs, 0);
  const progress = (ms: number) => at(ms).elements.find((element) => element.id === "chart")!.progress;
  assert.equal(progress(0), 0);
  assert.equal(progress(300), 0);
  assert.equal(progress(2300), 1);
  assert.equal(progress(2999), 1);
  assert.ok(progress(1300) > 0.4 && progress(1300) < 0.6);
  const opacity = (ms: number) => at(ms).elements.find((element) => element.id === "title")!.opacity;
  assert.equal(opacity(0), 0);
  assert.equal(opacity(500), 1);
  // Export frame i is evaluated at i / fps.
  assert.equal(evaluateMotionExportFrame(motion, 15).timeMs, 1000);
  assert.equal(evaluateMotionExportFrame(motion, 45).sceneId, "scene-summary");
  assert.equal(evaluateMotionExportFrame(motion, motionFrameCount(motion) - 1).timeMs < 5000, true);
});

test("chart geometry grows bars with progress and bars stay inside the plot", () => {
  const motion = doc();
  const chartAt = (ms: number) => {
    const frame = evaluateMotionFrame(motion, ms);
    return chartGeometry(frame.elements.find((element) => element.type === "chart") as never);
  };
  const empty = chartAt(0);
  const full = chartAt(2500);
  assert.equal(empty.bars.every((bar) => bar.h === 0), true);
  assert.equal(full.bars.length, 3);
  const heights = full.bars.map((bar) => bar.h);
  assert.ok(heights[2]! > heights[0]! && heights[0]! > heights[1]!);
  for (const bar of full.bars) assert.ok(bar.y >= full.plot.y - 1e-9 && bar.y + bar.h <= full.baselineY + 1e-9);
});

test("export disclosures list non-ASCII text instead of flattening it silently", () => {
  assert.deepEqual(motionExportDisclosures(doc()), []);
  const edited = applyMotionOperations(doc(), [{ op: "setText", elementId: "title", text: "Ventes en été" }]);
  assert.deepEqual(
    motionExportDisclosures(edited).map((item) => [item.code, item.elementId]),
    [["non-ascii-text", "title"]],
  );
});

test("playback: play, pause, scrub, scene select, end clamp, no runaway, audio only when present", () => {
  const motion = doc();
  let state = createMotionPlayback(motion);
  assert.equal(state.audio, null);
  state = reduceMotionPlayback(motion, state, { type: "tick", deltaMs: 500 });
  assert.equal(state.timeMs, 0, "a paused player does not advance");
  state = reduceMotionPlayback(motion, state, { type: "toggle" });
  assert.equal(state.playing, true);
  state = reduceMotionPlayback(motion, state, { type: "tick", deltaMs: 1000 });
  assert.equal(state.timeMs, 1000);
  state = reduceMotionPlayback(motion, state, { type: "selectScene", index: 1 });
  assert.equal(state.timeMs, 3000);
  assert.equal(state.sceneIndex, 1);
  state = reduceMotionPlayback(motion, state, { type: "tick", deltaMs: 10 * 60 * 1000 });
  assert.equal(state.timeMs, 5000);
  assert.equal(state.playing, false, "playback stops at the end");
  state = reduceMotionPlayback(motion, state, { type: "tick", deltaMs: 1000 });
  assert.equal(state.timeMs, 5000);
  state = reduceMotionPlayback(motion, state, { type: "seek", timeMs: 2999 });
  assert.equal(state.sceneIndex, 0);
  state = reduceMotionPlayback(motion, state, { type: "step", frames: 1 });
  assert.ok(Math.abs(state.timeMs - (2999 + 1000 / 15)) < 1e-9);
  assert.equal(state.sceneIndex, 1);
  state = reduceMotionPlayback(motion, state, { type: "step", frames: -1000 });
  assert.equal(state.timeMs, 0);
  state = reduceMotionPlayback(motion, state, { type: "restart" });
  assert.equal(state.playing, true);
  assert.equal(reduceMotionPlayback(motion, state, { type: "mute", muted: true }).audio, null);
});
