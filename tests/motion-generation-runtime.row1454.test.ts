// Run with: pnpm exec tsx --test tests/motion-generation-runtime.row1454.test.ts
// Row 1454 (specs/motion-generation-row1454.md, "Placed model runtimes and glTF export"): the
// runtime manifest format, the Host's spawn path against the shipped scripted runtime double, its
// refusals, and glTF export read back and compared with the BVH of the same motion.
import assert from "node:assert/strict";
import { chmod, cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { admitMotionModel, generateMotion, parseBvh, type MotionModelManifest } from "../packages/shared/src/motion-generation.ts";
import { exportGltf, parseGltfMotion, zxyEulerToQuaternion } from "../packages/shared/src/motion-generation-gltf.ts";
import { createMotionGenerationAccess } from "../packages/services/src/system/motionGenerationAccess.ts";
import { createSystemService } from "../packages/services/src/system/systemService.ts";

const FIXTURE = new URL("./fixtures/motion-runtime-fixture.row1454/", import.meta.url);

async function placedModel(changes: Record<string, unknown> = {}): Promise<{ home: string; manifest: string; folder: string }> {
  const home = await mkdtemp(join(tmpdir(), "orvlet-motion-runtime-"));
  const folder = join(home, ".orvlet", "motion");
  await mkdir(folder, { recursive: true });
  await cp(new URL("run.mjs", FIXTURE), join(folder, "run.mjs"));
  await chmod(join(folder, "run.mjs"), 0o755);
  const raw = JSON.parse(await readFile(new URL("motion-model.json", FIXTURE), "utf8")) as Record<string, unknown>;
  const manifest = join(folder, "motion-model.json");
  await writeFile(manifest, JSON.stringify({ ...raw, ...changes }));
  return { home, manifest, folder };
}

const envFor = (home: string): NodeJS.ProcessEnv => ({ HOME: home, PATH: process.env.PATH, SECRET_TOKEN: "must-not-reach-the-runtime" });

test("the runtime format is admitted with its program and the fixture format still is", async () => {
  const raw = JSON.parse(await readFile(new URL("motion-model.json", FIXTURE), "utf8"));
  const admission = admitMotionModel(raw);
  assert.equal(admission.ok, true);
  assert.equal((admission as { ok: true; model: MotionModelManifest }).model.format, "orvlet-motion-runtime-v1");
  assert.equal(admitMotionModel({ ...raw, runtime: undefined }).ok, false, "a runtime manifest needs its program");
  assert.equal(admitMotionModel({ ...raw, runtime: { command: "run.mjs", args: Array(33).fill("x") } }).ok, false);
  assert.throws(() => generateMotion((admission as { ok: true; model: MotionModelManifest }).model, "walk", 1), /its own runtime/u);
});

test("the Host runs the placed runtime and exports BVH and glTF of the same motion", async () => {
  const { home } = await placedModel();
  try {
    const service = createSystemService({ env: envFor(home) });
    const ready = await service.getMotionGenerationAvailability!();
    assert.equal(ready.state, "ready");
    assert.equal(ready.state === "ready" && ready.generatedBy, "runtime");
    const result = await service.generateMotionBvh!({ prompt: "a person walking forward", durationSeconds: 1.5 });
    assert.equal(result.generatedBy, "runtime");
    assert.match(result.license, /no learned weights/u);
    assert.equal(result.frameCount, 30);
    const bvh = parseBvh(result.bvh);
    assert.equal(bvh.jointNames.length, 5);
    assert.equal(bvh.frameCount, 30);
    assert.ok(Math.abs(bvh.durationSeconds - 1.5) < 1e-6);
    const gltf = parseGltfMotion(result.gltf);
    assert.deepEqual(gltf.jointNames, bvh.jointNames);
    assert.deepEqual(gltf.parents, [null, "Hips", "Spine", "Hips", "Hips"]);
    assert.equal(gltf.frameCount, 30);
    assert.ok(Math.abs(gltf.durationSeconds - 1.5) < 1e-6);
    for (let frame = 0; frame < bvh.frameCount; frame += 7) {
      const row = bvh.frames[frame]!;
      assert.deepEqual(gltf.rootTranslation[frame]!.map((value) => Math.round(value * 1e3)), row.slice(0, 3).map((value) => Math.round(value * 1e3)));
      for (let joint = 0; joint < 5; joint += 1) {
        const expected = zxyEulerToQuaternion(row[3 + joint * 3]!, row[4 + joint * 3]!, row[5 + joint * 3]!);
        gltf.rotations[joint]![frame]!.forEach((value, index) => assert.ok(Math.abs(value - expected[index]!) < 1e-5));
      }
    }
    // The prompt drives the runtime: running doubles the leg swing rate.
    const run = await service.generateMotionBvh!({ prompt: "a person running", durationSeconds: 1.5 });
    assert.notEqual(run.bvh, result.bvh);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("the runtime gets only PATH, HOME, LANG and TMPDIR", async () => {
  const { home, folder } = await placedModel({ runtime: { command: "env.mjs" } });
  try {
    await writeFile(join(folder, "env.mjs"), `#!/usr/bin/env node\nprocess.stdin.resume();process.stdin.on("end",()=>{process.stderr.write(Object.keys(process.env).sort().join(",")+"\\n");process.exit(9)});\n`);
    await chmod(join(folder, "env.mjs"), 0o755);
    const access = createMotionGenerationAccess({ env: envFor(home) });
    const error = await access.generate("walk", 1).then(() => null, (cause: Error) => cause.message);
    assert.ok(error && /status 9/u.test(error), error ?? "");
    assert.doesNotMatch(error!, /SECRET_TOKEN/u);
    const keys = error!.slice(error!.lastIndexOf(": ") + 2, -1).split(",");
    assert.ok(keys.every((key) => ["PATH", "HOME", "LANG", "TMPDIR", "__CF_USER_TEXT_ENCODING"].includes(key)), keys.join(","));
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("bad runtime answers, failures, timeouts, paths and overlap are refused with nothing partial", async () => {
  const cases: Array<[string, Record<string, unknown>, RegExp]> = [
    ["short", { runtime: { command: "run.mjs", args: ["--mode", "short"] } }, /returned 19 frames, not 20/u],
    ["nan", { runtime: { command: "run.mjs", args: ["--mode", "nan"] } }, /not a finite number/u],
    ["exit", { runtime: { command: "run.mjs", args: ["--mode", "exit"] } }, /status 3: fixture runtime: weights file is damaged/u],
    ["outside", { runtime: { command: "/bin/echo" } }, /must be inside the model folder/u],
    ["missing", { runtime: { command: "nope.mjs" } }, /does not exist/u],
  ];
  for (const [name, change, pattern] of cases) {
    const { home } = await placedModel(change);
    try {
      await assert.rejects(createMotionGenerationAccess({ env: envFor(home) }).generate("walk", 1), pattern, name);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  }
  const { home, folder } = await placedModel({ runtime: { command: "run.mjs", args: ["--mode", "hang"] } });
  try {
    await writeFile(join(folder, "plain.mjs"), "#!/usr/bin/env node\n");
    const access = createMotionGenerationAccess({ env: envFor(home), runtimeTimeoutMs: 1_500 });
    const first = access.generate("walk", 1);
    await assert.rejects(access.generate("walk", 1), /already running/u);
    await assert.rejects(first, /did not answer within 2 s/u);
    const notExecutable = await placedModel({ runtime: { command: "plain.mjs" } });
    await writeFile(join(notExecutable.folder, "plain.mjs"), "x");
    await chmod(join(notExecutable.folder, "plain.mjs"), 0o644);
    await assert.rejects(createMotionGenerationAccess({ env: envFor(notExecutable.home) }).generate("walk", 1), /not executable/u);
    await rm(notExecutable.home, { recursive: true, force: true });
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("glTF export of the fixture engine motion parses back with its skeleton and duration", async () => {
  const raw = JSON.parse(await readFile(new URL("./fixtures/motion-fixture-model.row1454.json", import.meta.url), "utf8"));
  const admission = admitMotionModel(raw);
  assert.equal(admission.ok, true);
  const motion = generateMotion((admission as { ok: true; model: MotionModelManifest }).model, "a person waving", 2);
  const parsed = parseGltfMotion(exportGltf(motion));
  assert.equal(parsed.jointNames.length, 7);
  assert.equal(parsed.frameCount, 60);
  assert.ok(Math.abs(parsed.durationSeconds - 2) < 1e-6);
  for (const series of parsed.rotations) for (const q of series) assert.ok(Math.abs(Math.hypot(...q) - 1) < 1e-5, "unit quaternions");
  assert.deepEqual(zxyEulerToQuaternion(0, 0, 0), [0, 0, 0, 1]);
  const z90 = zxyEulerToQuaternion(90, 0, 0);
  assert.ok(Math.abs(z90[2] - Math.SQRT1_2) < 1e-9 && Math.abs(z90[3] - Math.SQRT1_2) < 1e-9);
});
