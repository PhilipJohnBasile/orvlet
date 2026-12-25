// Run with: pnpm exec tsx --test packages/shared/test/game-engine-playtest-godot.row1529.test.ts
// Row 1529 Godot headless lane (specs/game-engine-playtest-loop.md): the loop launches a real
// child process, captures the seeded failure, applies one approved bounded repair edit, and
// re-runs the identical check to green. The child here is the protocol double in
// tests/fixtures/godot-double; the binary-absent case is asserted honestly and product code never
// falls back to the double. The real-engine pass lives in
// game-engine-playtest-godot-real.row1529.test.ts (needs ORVLET_GODOT_PATH).
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmod, cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { detectGameProject, isSupportedEngineVersion } from "../src/game-engine-playtest.ts";
import {
  GODOT_EDITOR_DAP_PORT,
  GODOT_EDITOR_LSP_PORT,
  GODOT_MIN_MODERN_SERIES,
  godotCheckOnlyArgs,
  godotEngineSeries,
  godotExportReleaseArgs,
  godotImportHeadlessArgs,
  godotMetalDriverArgs,
  godotPlaytestArgs,
  parseGodotPlaytestOutput,
  parseGodotVersionOutput,
} from "../src/godot-playtest.ts";
import {
  applyGodotRepairEdit,
  resolveGodotBinary,
  runGodotPlaytestOnce,
  runGodotPlaytestRepairLoop,
} from "./godot-playtest-node.ts";

const fixtureRoot = fileURLToPath(
  new URL("../../../tests/fixtures/godot-project/", import.meta.url),
);
const doubleDir = fileURLToPath(new URL("../../../tests/fixtures/godot-double/", import.meta.url));
const doublePath = join(doubleDir, "godot");
const supported = { unity: ["6000.0.23f1"], godot: ["4.4"] } as const;
const budget = { seconds: 5, inputEvents: 10, frames: 60, seed: 7, networkAllowed: false } as const;
const sha256 = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");

function doubleEnv(logPath: string, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    PATH: `${doubleDir}:${dirname(process.execPath)}:/usr/bin:/bin`,
    GODOT_DOUBLE_LOG: logPath,
    ...extra,
  };
}

async function copiedProject(
  prefix: string,
): Promise<{ root: string; checkpoints: string; cleanup: () => Promise<void> }> {
  const base = await mkdtemp(join(tmpdir(), prefix));
  const root = join(base, "project");
  await cp(fixtureRoot, root, { recursive: true });
  return {
    root,
    checkpoints: join(base, "checkpoints"),
    cleanup: () => rm(base, { recursive: true, force: true }),
  };
}

async function repairFor(root: string, approved: boolean) {
  const current = await readFile(join(root, "player.gd"), "utf8");
  const fixed = await readFile(join(fixtureRoot, "player.fixed.gd"), "utf8");
  return {
    operation: {
      kind: "script-replace" as const,
      path: "player.gd",
      expectedSha256: sha256(current),
      index: 0,
    },
    newContent: fixed,
    approved,
  };
}

test("the pure CLI surface is exact: version parse, check-only and playtest arguments", () => {
  assert.equal(parseGodotVersionOutput("4.2.stable.official.abc123\n"), "4.2");
  assert.equal(parseGodotVersionOutput("4.3.1.stable.official\n"), "4.3.1");
  assert.equal(parseGodotVersionOutput("not a version\n"), undefined);
  assert.deepEqual(godotCheckOnlyArgs("/p", "player.gd"), [
    "--headless",
    "--path",
    "/p",
    "--check-only",
    "--script",
    "res://player.gd",
  ]);
  assert.deepEqual(godotPlaytestArgs("/p", budget, "/run/orvlet_playtest_runner.gd"), [
    "--headless",
    "--path",
    "/p",
    "--fixed-fps",
    "60",
    "--quit-after",
    "180",
    "--script",
    "/run/orvlet_playtest_runner.gd",
    "--",
    "--seed=7",
    "--events=10",
    "--frames=60",
  ]);
  assert.equal(godotEngineSeries("4.4.1"), "4.4");
  assert.equal(godotEngineSeries("4.4"), "4.4");
  assert.equal(godotEngineSeries("4.4.1.rc"), undefined);
});

test("a binary from another engine series is refused before anything runs", async () => {
  const { root, checkpoints, cleanup } = await copiedProject("orvlet-godot-series-");
  try {
    const marker = (await readFile(join(root, "project.godot"), "utf8")).replace('"4.4"', '"4.3"');
    await writeFile(join(root, "project.godot"), marker);
    const logPath = join(root, "..", "double.log");
    const result = await runGodotPlaytestRepairLoop({
      projectRoot: root,
      checkpointDir: checkpoints,
      supportedVersions: { unity: [], godot: ["4.3", "4.4"] },
      budget,
      runIdPrefix: "series",
      env: doubleEnv(logPath),
    });
    assert.equal(result.status, "engine-version-mismatch", result.detail);
    assert.equal(result.runs.length, 0);
    const playtests = (await readFile(logPath, "utf8")).split("\n").filter((line) => line.includes("--quit-after"));
    assert.equal(playtests.length, 0, "only the version probe ran");
  } finally {
    await cleanup();
  }
});

test("output parsing reads script errors, defect lines and the clean-run line", () => {
  const failed = parseGodotPlaytestOutput(
    "ORVLET_PLAYTEST_DEFECT id=body-never-moves path=res://player.gd frame=12 seed=7\n",
    "SCRIPT ERROR: Playtest assertion failed: player never moves.\n   at: _physics_process (res://player.gd:5)\n",
  );
  assert.equal(failed.playtestOk, false);
  assert.deepEqual(failed.defects, [
    { defectId: "body-never-moves", path: "player.gd", frame: 12, seed: 7 },
  ]);
  assert.equal(failed.scriptErrors.length, 1);
  assert.equal(failed.scriptErrors[0]?.path, "player.gd");
  assert.equal(failed.scriptErrors[0]?.line, 5);
  const clean = parseGodotPlaytestOutput("ORVLET_PLAYTEST_OK frames=60 seed=7\n", "");
  assert.deepEqual(clean, { scriptErrors: [], inputEvents: [], defects: [], playtestOk: true, framesObserved: 60 });
  const inputs = parseGodotPlaytestOutput(
    "ORVLET_PLAYTEST_INPUT frame=0 action=ui_right\nORVLET_PLAYTEST_INPUT frame=6 action=ui_left\nORVLET_PLAYTEST_OK frames=12 seed=7\n",
    "",
  );
  assert.deepEqual(inputs.inputEvents, ["0:ui_right", "6:ui_left"]);
});

test("a real Godot 4 project marker (config_version=5) detects the features version", async () => {
  const marker = await readFile(join(fixtureRoot, "project.godot"), "utf8");
  const detection = detectGameProject({ "project.godot": marker }, supported);
  assert.deepEqual(detection, {
    ok: true,
    engine: "godot",
    markerPath: "project.godot",
    engineVersion: "4.4",
  });
});

test("binary-absent is reported honestly: no run, no edit, no fallback to the double", async () => {
  const { root, checkpoints, cleanup } = await copiedProject("orvlet-godot-absent-");
  try {
    const env: NodeJS.ProcessEnv = { PATH: dirname(process.execPath) };
    assert.equal((await resolveGodotBinary({ env })).ok, false);
    const before = await readFile(join(root, "player.gd"), "utf8");
    const result = await runGodotPlaytestRepairLoop({
      projectRoot: root,
      checkpointDir: checkpoints,
      supportedVersions: supported,
      budget,
      runIdPrefix: "absent",
      repair: await repairFor(root, true),
      env,
    });
    assert.equal(result.status, "binary-not-found");
    assert.equal(result.runs.length, 0);
    assert.equal(
      await readFile(join(root, "player.gd"), "utf8"),
      before,
      "no edit without a binary",
    );
  } finally {
    await cleanup();
  }
});

test("end to end against the double: launch, capture failure, bounded repair, same check green", async () => {
  const { root, checkpoints, cleanup } = await copiedProject("orvlet-godot-loop-");
  const logPath = join(root, "..", "double.log");
  try {
    const projectGodotBefore = await readFile(join(root, "project.godot"), "utf8");
    const result = await runGodotPlaytestRepairLoop({
      projectRoot: root,
      checkpointDir: checkpoints,
      supportedVersions: supported,
      budget,
      runIdPrefix: "loop",
      repair: await repairFor(root, true),
      env: doubleEnv(logPath),
    });
    assert.equal(result.status, "repair-verified", result.detail);
    assert.equal(result.binary?.path, doublePath, "evidence is against the double, named as such");
    assert.equal(result.binary?.version, "4.4.1");
    assert.equal(result.runs.length, 2);
    assert.equal(result.runs[0]?.exitCode, 1, "first run captures the seeded failure");
    assert.deepEqual(result.runs[0]?.observedDefectIds, ["body-never-moves"]);
    assert.equal(result.runs[0]?.output.scriptErrors[0]?.path, "player.gd");
    assert.equal(result.runs[1]?.exitCode, 0, "repeat run is green");
    assert.equal(result.runs[1]?.output.playtestOk, true);
    assert.equal(result.verification?.ok, true);
    // The same check means the identical playtest argv both times (double invocation log).
    const invocations = (await readFile(logPath, "utf8"))
      .trim()
      .split("\n")
      .map((line) => (JSON.parse(line) as { argv: string[] }).argv);
    const playtests = invocations.filter((argv) => argv.includes("--quit-after"));
    assert.equal(playtests.length, 2);
    assert.deepEqual(playtests[0], playtests[1], "identical check before and after the repair");
    // The edit landed, the checkpoint holds the original bytes, engine metadata is untouched.
    assert.equal(result.edit?.applied, true);
    const fixed = await readFile(join(fixtureRoot, "player.fixed.gd"), "utf8");
    assert.equal(await readFile(join(root, "player.gd"), "utf8"), fixed);
    if (result.edit?.applied) {
      const original = await readFile(join(fixtureRoot, "player.gd"), "utf8");
      assert.equal(await readFile(result.edit.checkpointPath, "utf8"), original);
      assert.notEqual(result.edit.beforeSha256, result.edit.afterSha256);
    }
    assert.equal(await readFile(join(root, "project.godot"), "utf8"), projectGodotBefore);
  } finally {
    await cleanup();
  }
});

test("an unapproved repair stops after the failing run and changes nothing", async () => {
  const { root, checkpoints, cleanup } = await copiedProject("orvlet-godot-unapproved-");
  try {
    const before = await readFile(join(root, "player.gd"), "utf8");
    const result = await runGodotPlaytestRepairLoop({
      projectRoot: root,
      checkpointDir: checkpoints,
      supportedVersions: supported,
      budget,
      runIdPrefix: "unapproved",
      repair: await repairFor(root, false),
      env: doubleEnv(join(root, "..", "double.log")),
    });
    assert.equal(result.status, "repair-not-approved");
    assert.equal(result.runs.length, 1);
    assert.equal(await readFile(join(root, "player.gd"), "utf8"), before);
  } finally {
    await cleanup();
  }
});

test("a stale repair is refused and the user's external edit is preserved; repeats are no-ops", async () => {
  const { root, checkpoints, cleanup } = await copiedProject("orvlet-godot-stale-");
  try {
    const repair = await repairFor(root, true);
    const userEdit = `${await readFile(join(root, "player.gd"), "utf8")}# user change\n`;
    await writeFile(join(root, "player.gd"), userEdit);
    const refused = await applyGodotRepairEdit({
      projectRoot: root,
      checkpointDir: checkpoints,
      runId: "stale-1",
      operation: repair.operation,
      newContent: repair.newContent,
    });
    assert.deepEqual(
      { applied: refused.applied, reason: refused.applied ? "" : refused.reason },
      { applied: false, reason: "stale" },
    );
    assert.equal(await readFile(join(root, "player.gd"), "utf8"), userEdit);
    const appliedKeys = new Set<string>();
    const fresh = await repairFor(root, true);
    const first = await applyGodotRepairEdit({
      projectRoot: root,
      checkpointDir: checkpoints,
      runId: "stale-1",
      operation: fresh.operation,
      newContent: fresh.newContent,
      appliedKeys,
    });
    assert.equal(first.applied, true);
    const repeat = await applyGodotRepairEdit({
      projectRoot: root,
      checkpointDir: checkpoints,
      runId: "stale-1",
      operation: fresh.operation,
      newContent: fresh.newContent,
      appliedKeys,
    });
    assert.equal(repeat.applied === false && repeat.reason, "duplicate");
    const protectedEdit = await applyGodotRepairEdit({
      projectRoot: root,
      checkpointDir: checkpoints,
      runId: "stale-1",
      operation: {
        kind: "scene-patch",
        path: "project.godot",
        expectedSha256: sha256("x"),
        index: 9,
      },
      newContent: "nope",
    });
    assert.equal(protectedEdit.applied === false && protectedEdit.reason, "protected-path");
  } finally {
    await cleanup();
  }
});

test("a run that overruns its budget ends timed-out with the process group stopped", async () => {
  const { root, cleanup } = await copiedProject("orvlet-godot-timeout-");
  try {
    const started = Date.now();
    const run = await runGodotPlaytestOnce({
      binaryPath: doublePath,
      projectRoot: root,
      runId: "timeout-1",
      budget: { ...budget, seconds: 1 },
      runnerScriptPath: join(root, "..", "runner.gd"),
      env: doubleEnv(join(root, "..", "double.log"), { GODOT_DOUBLE_SLEEP_MS: "10000" }),
    });
    assert.equal(run.state, "timed-out");
    assert.deepEqual(run.evidence, [], "a timed-out run yields no playtest evidence");
    assert.ok(Date.now() - started < 8_000, "the sleeping double was stopped, not awaited");
  } finally {
    await cleanup();
  }
});

test("Godot 4.8+ integration: version floors, Metal/C# features, macOS .app resolution, and 4.8/4.9 playtest loops", async () => {
  assert.equal(GODOT_MIN_MODERN_SERIES, "4.8");
  assert.equal(GODOT_EDITOR_LSP_PORT, 6005);
  assert.equal(GODOT_EDITOR_DAP_PORT, 6006);
  assert.deepEqual(godotMetalDriverArgs(), ["--rendering-driver", "metal"]);
  assert.deepEqual(godotImportHeadlessArgs("/p"), ["--headless", "--path", "/p", "--import", "--quit"]);
  assert.deepEqual(godotExportReleaseArgs("/p", "macOS arm64", "/out/Game.dmg"), [
    "--headless",
    "--path",
    "/p",
    "--export-release",
    "macOS arm64",
    "/out/Game.dmg",
  ]);
  assert.equal(parseGodotVersionOutput("4.8.stable.official.abc123\n"), "4.8");
  assert.equal(parseGodotVersionOutput("4.8.1.stable.mono.official.abc123\n"), "4.8.1");
  assert.equal(isSupportedEngineVersion("4.8", ["4.8+", "4.4"]), true);
  assert.equal(isSupportedEngineVersion("4.9", ["4.8+", "4.4"]), true);
  assert.equal(isSupportedEngineVersion("4.10", ["4.8+", "4.4"]), true);
  assert.equal(isSupportedEngineVersion("4.4", ["4.8+", "4.4"]), true);
  assert.equal(isSupportedEngineVersion("4.7", ["4.8+", "4.4"]), false);
  assert.equal(isSupportedEngineVersion("5.0", ["4.8+", "4.4"]), false);

  const modernSupported = { unity: [], godot: ["4.8+", "4.4"] } as const;
  const csharpMetalProject = 'config_version=5\n[application]\nconfig/features=PackedStringArray("C#", "4.8", "Metal")\n';
  assert.deepEqual(detectGameProject({ "project.godot": csharpMetalProject }, modernSupported), {
    ok: true,
    engine: "godot",
    markerPath: "project.godot",
    engineVersion: "4.8",
  });

  // Explicit macOS `.app` bundle resolves to Contents/MacOS/Godot and runs a full 4.8 repair loop.
  const { root, checkpoints, cleanup } = await copiedProject("orvlet-godot-48-");
  try {
    const marker48 = (await readFile(join(root, "project.godot"), "utf8")).replace(
      'PackedStringArray("4.4", "Forward Plus")',
      'PackedStringArray("4.8", "Metal")',
    );
    await writeFile(join(root, "project.godot"), marker48);
    const appBundle = join(root, "..", "Godot.app");
    const appExec = join(appBundle, "Contents", "MacOS", "Godot");
    await mkdir(dirname(appExec), { recursive: true });
    await writeFile(appExec, `#!/bin/sh\nexport GODOT_DOUBLE_VERSION=4.8.stable.official.double\nexec "${process.execPath}" "${doublePath}" "$@"\n`);
    await chmod(appExec, 0o755);
    const resolved = await resolveGodotBinary({ explicitPath: appBundle, platform: "darwin", env: { PATH: "" } });
    assert.deepEqual(resolved, { ok: true, path: appExec, source: "explicit" });

    const result48 = await runGodotPlaytestRepairLoop({
      projectRoot: root,
      checkpointDir: checkpoints,
      supportedVersions: modernSupported,
      budget,
      runIdPrefix: "godot48",
      repair: await repairFor(root, true),
      explicitBinaryPath: appBundle,
      env: doubleEnv(join(root, "..", "double-48.log"), { GODOT_DOUBLE_VERSION: "4.8.stable.official.double" }),
    });
    assert.equal(result48.status, "repair-verified", result48.detail);
    assert.equal(result48.binary?.version, "4.8");
  } finally {
    await cleanup();
  }
});
