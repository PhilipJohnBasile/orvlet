// Row 2844: two designs produce two structurally different bespoke native engines that build and
// render real Metal frames; row 2877: each engine's generated-editor format round-trips and the
// edited level loads and plays; row 2846: the profile carries raw samples and the tuning loop
// keeps both measurements. Native builds are slow, so the proofs share two scaffolded engines.
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import test from "node:test";
import {
  buildNativeEngine,
  decodeOlvl,
  describeNativeEngine,
  encodeOlvl,
  renderEngineTemplate,
  runNativeEngineSelfTest,
  scaffoldNativeEngine,
  starterSwiftLevel,
  type NativeEngineDesign,
} from "../src/game-studio/nativeEngine.js";
import { decodeOfld, encodeOfld, saveEngineLevel } from "../src/game-studio/engineEditor.js";
import { optimiseNativeEngine, profileNativeEngine, summarizeFrameTimes } from "../src/game-studio/engineProfile.js";

const ember: NativeEngineDesign = {
  title: "Ember Run",
  summary: "Run right, collect every ember and reach the beacon.",
  language: "swift",
  kind: "tile-platformer-2d",
  binary: "ember-run",
  targetFps: 60,
  features: ["AUDIO", "WALKERS", "PARALLAX", "GAMEPAD", "DOUBLE_JUMP", "ML_STEERING"],
  tokens: {},
  rationale: "A tile platformer wants a fixed-step loop, a tile renderer and platformer physics.",
};

const starfall: NativeEngineDesign = {
  title: "Starfall Run",
  summary: "Pilot the ship through every ring gate without losing the hull.",
  language: "cpp",
  kind: "flight-3d",
  binary: "starfall-run",
  targetFps: 60,
  features: [],
  tokens: {},
  rationale: "A 3D flight game wants a mesh pipeline with depth, sphere physics and a field of bodies.",
};

test("the template renderer resolves features and tokens and refuses gaps", () => {
  const text = "a\n//#if AUDIO\nb {{TITLE}}\n//#else\nc\n//#endif\nd";
  assert.equal(renderEngineTemplate(text, new Set(["AUDIO"]), { TITLE: "X" }), "a\nb X\nd");
  assert.equal(renderEngineTemplate(text, new Set(), { TITLE: "X" }), "a\nc\nd");
  assert.throws(() => renderEngineTemplate("{{NOPE}}", new Set(), {}), /no value for \{\{NOPE\}\}/u);
  assert.throws(() => renderEngineTemplate("//#if A\nx", new Set(), {}), /no \/\/#endif/u);
});

test("OLVL and OFLD round-trip byte-identically", () => {
  const level = starterSwiftLevel(true);
  assert.deepEqual(decodeOlvl(encodeOlvl(level)), level);
  const field = { length: 1200, bodies: [{ kind: 1, x: 1.5, y: -2, z: -300, radius: 3, spin: 0.5 }, { kind: 2, x: 0, y: 0, z: -600, radius: 7, spin: 0 }] };
  assert.deepEqual(decodeOfld(encodeOfld(field)), field);
});

test("two prompts give two structurally different engines that build, render Metal frames and profile (rows 2844, 2846, 2877)", { timeout: 1_200_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-engines-"));
  const emberDir = join(root, "ember-run");
  const starfallDir = join(root, "starfall-run");
  const emberWritten = await scaffoldNativeEngine(emberDir, ember);
  await scaffoldNativeEngine(starfallDir, starfall);

  // Structurally different: different languages, file sets, formats and shaders.
  const emberDesc = await describeNativeEngine(emberDir);
  const starfallDesc = await describeNativeEngine(starfallDir);
  assert.ok(emberDesc.files.every((file) => file.path.endsWith(".swift")));
  assert.ok(starfallDesc.files.some((file) => file.path.endsWith(".mm")) && starfallDesc.files.some((file) => file.path.endsWith(".cpp")));
  assert.notDeepEqual(emberDesc.files.map((file) => file.path), starfallDesc.files.map((file) => file.path));
  assert.match(await readFile(join(emberDir, ".orvlet/game/engine-design.md"), "utf8"), /OLVL/u);
  assert.match(await readFile(join(starfallDir, ".orvlet/game/engine-design.md"), "utf8"), /OFLD/u);
  assert.ok(emberWritten.files.includes("assets/level-1.lvl"));

  await buildNativeEngine(emberDir);
  await buildNativeEngine(starfallDir);

  for (const [dir, language] of [[emberDir, "swift"], [starfallDir, "cpp"]] as const) {
    const { report } = await runNativeEngineSelfTest(dir, { frames: 300, capture: true });
    assert.equal((report.engine as { language: string }).language, language);
    assert.ok(Number(report.frames) >= 100, `${language} played ${String(report.frames)} frames`);
    const capture = report.capture as { distinctColours: number; hash: number };
    assert.ok(capture.distinctColours > 4, `${language} frame holds ${capture.distinctColours} colours`);
    const perf = report.perf as { frameMs: number[]; gpuMs: number[]; memory: { footprintBytes: number }; hardware: { chip: string } };
    assert.equal(perf.frameMs.length, 300);
    assert.ok(perf.gpuMs.some((value) => value > 0), `${language} reports real GPU time`);
    assert.ok(perf.memory.footprintBytes > 0 && perf.hardware.chip.length > 0);
    const audio = report.audio as { offlineRms: number };
    assert.ok(audio.offlineRms > 0.001, `${language} synth is not silent (rms ${audio.offlineRms})`);
    if (language === "swift") {
      const ml = report.ml as { backend: string; evaluations: number };
      assert.match(ml.backend, /Metal/u);
      assert.ok(ml.evaluations > 0, "the GPU steering net evaluated walkers");
    }
  }

  // Row 2877: an edited level in each engine's own format passes that engine's check and plays.
  const editedCheck = await saveEngineLevel(emberDir, ember, starterSwiftLevel(true));
  assert.equal(editedCheck.ok, true);
  assert.equal((await readFile(join(emberDir, "assets/level-1.lvl"))).equals(encodeOlvl(starterSwiftLevel(true))), true);
  const played = await runNativeEngineSelfTest(emberDir, { frames: 300, level: join(emberDir, "assets/level-1.lvl") });
  assert.equal((played.report.level as { digest: number }).digest, editedCheck.digest);
  await assert.rejects(() => saveEngineLevel(emberDir, ember, { ...starterSwiftLevel(), entities: [] }), /no goal|failed/iu);

  const fieldPath = join(starfallDir, "assets/field-1.fld");
  const field = decodeOfld(await readFile(fieldPath));
  field.bodies.push({ kind: 2, x: 0, y: 0, z: -60, radius: 9, spin: 0 });
  const fieldCheck = await saveEngineLevel(starfallDir, starfall, field);
  assert.equal(fieldCheck.ok, true);
  const flown = await runNativeEngineSelfTest(starfallDir, { frames: 300, level: fieldPath });
  assert.equal((flown.report.field as { digest: number }).digest, fieldCheck.digest);

  // Row 2846: profile keeps raw samples, percentiles and a graph; the tuning loop records both sides.
  const profile = await profileNativeEngine(emberDir, { frames: 300 });
  assert.equal(profile.summary.frames, 300);
  assert.match(await readFile(profile.graphPath, "utf8"), /<svg/u);
  const tuned = await optimiseNativeEngine(starfallDir, { frames: 300 });
  assert.ok(tuned.steps.length >= 2, `tried ${tuned.steps.length} tuning step(s)`);
  for (const step of tuned.steps) assert.ok(step.beforeMeanMs > 0 && step.afterMeanMs > 0);
  assert.ok(JSON.parse(await readFile(tuned.recordPath, "utf8")));
});

test("frame-time summaries use percentiles, not a single average", () => {
  const summary = summarizeFrameTimes([1, 2, 3, 4, 100], 60);
  assert.equal(summary.meanMs, 22);
  assert.equal(summary.p50Ms, 3);
  assert.equal(summary.maxMs, 100);
  assert.equal(summary.overBudget, 1);
});
