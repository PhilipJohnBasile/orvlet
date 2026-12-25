// Run with: pnpm exec tsx --test tests/motion-generation.row1454.test.ts
// Row 1454 (specs/motion-generation-row1454.md): fixture-model admission, deterministic generation,
// BVH export parsed back through a reader, and the no-model surface offering no fake generation.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  MOTION_MODEL_MANIFEST_NAME,
  admitMotionModel,
  exportBvh,
  generateMotion,
  motionGenerationAvailability,
  parseBvh,
  type MotionModelManifest,
} from "../packages/shared/src/motion-generation.ts";

const fixtureRaw: unknown = JSON.parse(
  readFileSync(new URL("./fixtures/motion-fixture-model.row1454.json", import.meta.url), "utf8"),
);

function admittedFixture(): MotionModelManifest {
  const admission = admitMotionModel(fixtureRaw);
  assert.equal(admission.ok, true);
  return (admission as { ok: true; model: MotionModelManifest }).model;
}

test("the fixture model is admitted and named with its licence", () => {
  const model = admittedFixture();
  const availability = motionGenerationAvailability(model);
  assert.deepEqual(
    { state: availability.state, canGenerate: availability.canGenerate },
    { state: "ready", canGenerate: true },
  );
  assert.ok(availability.state === "ready" && availability.modelName.includes("Fixture"));
  assert.ok(availability.state === "ready" && availability.license.length > 0);
});

test("admission refuses each named defect and never substitutes a model", () => {
  const base = fixtureRaw as Record<string, unknown>;
  const cases: [string, unknown][] = [
    ["missing licence", { ...base, license: "" }],
    ["unknown format", { ...base, format: "other" }],
    [
      "missing parent",
      { ...base, joints: [{ name: "Hips", parent: null, offset: [0, 0, 0] }, { name: "Toe", parent: "Foot", offset: [0, 0, 0] }] },
    ],
    [
      "parent cycle",
      { ...base, joints: [{ name: "A", parent: "B", offset: [0, 0, 0] }, { name: "B", parent: "A", offset: [0, 0, 0] }, { name: "R", parent: null, offset: [0, 0, 0] }] },
    ],
    [
      "duplicate joint",
      { ...base, joints: [{ name: "Hips", parent: null, offset: [0, 0, 0] }, { name: "Hips", parent: null, offset: [0, 0, 0] }] },
    ],
  ];
  for (const [label, raw] of cases) {
    const admission = admitMotionModel(raw);
    assert.equal(admission.ok, false, label);
    if (!admission.ok) assert.ok(admission.problem.length > 0, label);
  }
});

test("a fixture run exports BVH that parses back: joints, frames, duration, channels", () => {
  const model = admittedFixture();
  const motion = generateMotion(model, "a person waves hello", 2);
  assert.equal(motion.frames.length, 60, "2 seconds at 30 fps");
  const parsed = parseBvh(exportBvh(motion));
  assert.deepEqual(parsed.jointNames, ["Hips", "Spine", "Head", "LeftArm", "RightArm", "LeftLeg", "RightLeg"]);
  assert.equal(parsed.frameCount, 60);
  assert.ok(Math.abs(parsed.durationSeconds - 2) < 1e-6, `duration ${parsed.durationSeconds}`);
  assert.equal(parsed.channelCount, 3 + 7 * 3, "root position plus ZXY rotations per joint (root channels counted in BVH as 6)");
  assert.deepEqual(parsed.frames[0], [...motion.frames[0]!.slice(0, 3), ...motion.frames[0]!.slice(3)]);
  // The motion actually moves: at least one joint channel varies across frames.
  const channel = parsed.frames.map((f) => f[6] as number);
  assert.ok(Math.max(...channel) - Math.min(...channel) > 1, "generated motion is not a static pose");
});

test("generation is deterministic per prompt and refuses bad requests", () => {
  const model = admittedFixture();
  const a = generateMotion(model, "walk in a circle", 1);
  const b = generateMotion(model, "walk in a circle", 1);
  assert.deepEqual(a.frames, b.frames);
  const c = generateMotion(model, "jump once", 1);
  assert.notDeepEqual(c.frames, a.frames);
  assert.throws(() => generateMotion(model, "  ", 1));
  assert.throws(() => generateMotion(model, "x", 0));
  assert.throws(() => generateMotion(model, "x", 999));
});

test("with no model placed, the surface names the missing model and offers no fake generation", () => {
  const availability = motionGenerationAvailability(null);
  assert.equal(availability.state, "missing-model");
  assert.equal(availability.canGenerate, false);
  assert.ok(availability.state === "missing-model" && availability.missingManifest === MOTION_MODEL_MANIFEST_NAME);
  assert.ok(availability.state === "missing-model" && availability.message.includes("downloads nothing"));
});
