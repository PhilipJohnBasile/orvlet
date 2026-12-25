// Run with: ORVLET_GODOT_PATH=<Godot.app/Contents/MacOS/Godot> pnpm exec tsx --test packages/shared/test/game-engine-playtest-godot-real.row1529.test.ts
// Row 1529 real-engine pass (specs/game-engine-playtest-loop.md, "Real engine pass"): the same
// loop as the double tests, against a real headless Godot 4 binary the user already has. Without
// ORVLET_GODOT_PATH every test is skipped and says so; nothing is downloaded or installed here.
// Each run uses a copied synthetic project, an isolated HOME and a private runner folder.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cp, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  probeGodotVersion,
  runGodotPlaytestOnce,
  runGodotPlaytestRepairLoop,
  writeGodotPlaytestRunner,
} from "./godot-playtest-node.ts";

const godot = process.env.ORVLET_GODOT_PATH?.trim();
const skip = godot ? false : "ORVLET_GODOT_PATH is not set: no real Godot binary, real-engine pass not run";
const fixtureRoot = fileURLToPath(new URL("../../../tests/fixtures/godot-project/", import.meta.url));
const supported = { unity: [], godot: ["4.4"] } as const;
const budget = { seconds: 20, inputEvents: 10, frames: 60, seed: 7, networkAllowed: false } as const;
const sha256 = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");

async function project(prefix: string) {
  const base = await mkdtemp(join(tmpdir(), prefix));
  const root = join(base, "project");
  const home = join(base, "home");
  await cp(fixtureRoot, root, { recursive: true });
  await mkdir(home);
  const env: NodeJS.ProcessEnv = { HOME: home, PATH: "/usr/bin:/bin" };
  return { base, root, env, checkpoints: join(base, "checkpoints"), cleanup: () => rm(base, { recursive: true, force: true }) };
}

async function tree(root: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  async function walk(dir: string) {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) await walk(path);
      else out[relative(root, path)] = sha256(await readFile(path));
    }
  }
  await walk(root);
  return out;
}

function enginesFor(root: string): string[] {
  try {
    return execFileSync("/usr/bin/pgrep", ["-f", root], { encoding: "utf8" }).trim().split("\n").filter(Boolean);
  } catch {
    return [];
  }
}

async function noOrphans(root: string): Promise<string[]> {
  const deadline = Date.now() + 4_000;
  let found = enginesFor(root);
  while (found.length > 0 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    found = enginesFor(root);
  }
  return found;
}

async function repair(root: string, approved: boolean) {
  const current = await readFile(join(root, "player.gd"));
  return {
    operation: { kind: "script-replace" as const, path: "player.gd", expectedSha256: sha256(current), index: 0 },
    newContent: await readFile(join(fixtureRoot, "player.fixed.gd"), "utf8"),
    approved,
  };
}

test("real Godot: version probe reports a supported 4.4 series binary", { skip }, async () => {
  const { env, cleanup } = await project("orvlet-godot-real-probe-");
  try {
    const probe = await probeGodotVersion(godot ?? "", { env });
    assert.equal(probe.ok, true);
    assert.match(probe.ok ? probe.version : "", /^4\.4(\.[0-9]+)?$/u);
  } finally {
    await cleanup();
  }
});

test("real Godot: seeded defect fails playtest 1, the approved repair passes playtest 2, project preserved", { skip }, async () => {
  const { root, env, checkpoints, cleanup } = await project("orvlet-godot-real-loop-");
  try {
    const before = await tree(root);
    const result = await runGodotPlaytestRepairLoop({
      projectRoot: root,
      checkpointDir: checkpoints,
      supportedVersions: supported,
      budget,
      runIdPrefix: "real",
      repair: await repair(root, true),
      explicitBinaryPath: godot ?? "",
      env,
    });
    assert.equal(result.status, "repair-verified", result.detail);
    assert.equal(result.binary?.source, "explicit");
    assert.match(result.binary?.version ?? "", /^4\.4/u);
    const [first, second] = result.runs;
    assert.equal(first?.state, "completed");
    assert.equal(first?.exitCode, 1);
    assert.deepEqual(first?.observedDefectIds, ["body-never-moves"]);
    assert.equal(first?.output.defects[0]?.path, "player.gd");
    assert.equal(first?.output.defects[0]?.frame, 60);
    assert.equal(second?.state, "completed");
    assert.equal(second?.exitCode, 0);
    assert.equal(second?.output.playtestOk, true);
    assert.equal(second?.output.framesObserved, 60);
    assert.equal(first?.output.inputEvents.length, 10, "the scripted input was delivered");
    assert.deepEqual(first?.output.inputEvents, second?.output.inputEvents, "the same seeded input both times");
    const after = await tree(root);
    const fixed = await readFile(join(fixtureRoot, "player.fixed.gd"));
    assert.deepEqual(
      { ...after, "player.gd": "" },
      { ...before, "player.gd": "" },
      "no file was added, removed or changed except the repaired script (assets, project.godot, scene intact)",
    );
    assert.equal(after["player.gd"], sha256(fixed));
    if (result.edit?.applied) {
      assert.equal(sha256(await readFile(result.edit.checkpointPath)), before["player.gd"], "the checkpoint holds the original bytes");
    }
    assert.deepEqual(await noOrphans(root), [], "no engine process outlives the loop");
  } finally {
    await cleanup();
  }
});

test("real Godot: an unapproved repair stops after playtest 1 and changes nothing", { skip }, async () => {
  const { root, env, checkpoints, cleanup } = await project("orvlet-godot-real-unapproved-");
  try {
    const before = await tree(root);
    const result = await runGodotPlaytestRepairLoop({
      projectRoot: root,
      checkpointDir: checkpoints,
      supportedVersions: supported,
      budget,
      runIdPrefix: "real-unapproved",
      repair: await repair(root, false),
      explicitBinaryPath: godot ?? "",
      env,
    });
    assert.equal(result.status, "repair-not-approved");
    assert.equal(result.runs.length, 1);
    assert.deepEqual(await tree(root), before);
  } finally {
    await cleanup();
  }
});

const HANG = "extends CharacterBody2D\n\nfunc _ready():\n\twhile true:\n\t\tpass\n";
const CRASH = "extends CharacterBody2D\n\nfunc _ready():\n\tOS.kill(OS.get_process_id())\n";

test("real Godot: an engine crash ends the run crashed and no edit is applied", { skip }, async () => {
  const { root, env, checkpoints, cleanup } = await project("orvlet-godot-real-crash-");
  try {
    await writeFile(join(root, "player.gd"), CRASH);
    const before = await tree(root);
    const result = await runGodotPlaytestRepairLoop({
      projectRoot: root,
      checkpointDir: checkpoints,
      supportedVersions: supported,
      budget,
      runIdPrefix: "real-crash",
      repair: await repair(root, true),
      explicitBinaryPath: godot ?? "",
      env,
    });
    assert.equal(result.status, "playtest-failed", result.detail);
    assert.equal(result.runs[0]?.state, "crashed");
    assert.deepEqual(result.runs[0]?.evidence, []);
    assert.equal(result.edit, undefined);
    assert.deepEqual(await tree(root), before, "no partial edit");
    assert.deepEqual(await noOrphans(root), []);
  } finally {
    await cleanup();
  }
});

test("real Godot: a hung game times out, the process group is stopped and no edit is applied", { skip }, async () => {
  const { root, env, checkpoints, cleanup } = await project("orvlet-godot-real-timeout-");
  try {
    await writeFile(join(root, "player.gd"), HANG);
    const before = await tree(root);
    const started = Date.now();
    const result = await runGodotPlaytestRepairLoop({
      projectRoot: root,
      checkpointDir: checkpoints,
      supportedVersions: supported,
      budget: { ...budget, seconds: 3 },
      runIdPrefix: "real-timeout",
      repair: await repair(root, true),
      explicitBinaryPath: godot ?? "",
      env,
    });
    assert.equal(result.status, "playtest-failed", result.detail);
    assert.equal(result.runs[0]?.state, "timed-out");
    assert.ok(Date.now() - started < 15_000, "the hung engine was stopped, not awaited");
    assert.deepEqual(await tree(root), before);
    assert.deepEqual(await noOrphans(root), [], "no orphan engine after the timeout");
  } finally {
    await cleanup();
  }
});

test("real Godot: cancelling a running playtest stops the engine and records cancelled", { skip }, async () => {
  const { root, env, checkpoints, cleanup } = await project("orvlet-godot-real-cancel-");
  try {
    await writeFile(join(root, "player.gd"), HANG);
    const runner = await writeGodotPlaytestRunner(checkpoints);
    const controller = new AbortController();
    const running = runGodotPlaytestOnce({
      binaryPath: godot ?? "",
      projectRoot: root,
      runId: "real-cancel-1",
      budget,
      runnerScriptPath: runner,
      env,
      signal: controller.signal,
    });
    const deadline = Date.now() + 10_000;
    while (enginesFor(root).length === 0 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
    assert.ok(enginesFor(root).length > 0, "the engine was running before the cancel");
    controller.abort();
    const run = await running;
    assert.equal(run.state, "cancelled");
    assert.deepEqual(run.evidence, []);
    assert.deepEqual(await noOrphans(root), [], "no orphan engine after cancel");
    assert.ok((await stat(runner)).isFile(), "the runner lives outside the project");
    assert.equal(runner.startsWith(root), false);
  } finally {
    await cleanup();
  }
});
