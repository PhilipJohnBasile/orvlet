// Run with: pnpm exec tsx --test packages/shared/test/game-engine-playtest.row1529.test.ts
// Game-engine detection, edit preconditions, bounded playtest admission and restart reconciliation,
// defect reproduction and repair verification (specs/game-engine-playtest-loop.md). Pure: no engine
// process, no file system. Compile and unit-test evidence is refused as playtest evidence.
import assert from "node:assert/strict";
import test from "node:test";
import {
  admitPlaytestRun,
  checkEditPrecondition,
  defectReproduction,
  detectGameProject,
  editIdempotencyKey,
  gameEditOperationSchema,
  playtestBudgetSchema,
  playtestGateSatisfied,
  playtestRunRecordSchema,
  reconcileRunAfterRestart,
  transitionRunState,
  validateRootRelativePath,
  verifyRepair,
  type PlaytestRunRecord,
} from "../src/game-engine-playtest.ts";

const supported = { unity: ["6000.0.23f1"], godot: ["4"] } as const;
const sha = (c: string) => c.repeat(64);

test("detects exactly one engine from its marker and refuses unknown or ambiguous roots", () => {
  const unity = detectGameProject(
    { "ProjectSettings/ProjectVersion.txt": "m_EditorVersion: 6000.0.23f1\nm_EditorVersionWithRevision: x\n" },
    supported,
  );
  assert.deepEqual(unity, { ok: true, engine: "unity", markerPath: "ProjectSettings/ProjectVersion.txt", engineVersion: "6000.0.23f1" });

  const godot = detectGameProject({ "project.godot": "config_version=5\n[application]\n" }, supported);
  assert.equal(godot.ok, false, "Godot config_version 5 is not in the declared list");
  assert.equal(godot.ok === false && godot.reason, "unsupported-version");

  const godot4 = detectGameProject({ "project.godot": "config_version=4\n" }, supported);
  assert.equal(godot4.ok && godot4.engine, "godot");

  assert.equal(detectGameProject({ "README.md": "x" }, supported).ok, false);
  const both = detectGameProject(
    { "project.godot": "config_version=4\n", "ProjectSettings/ProjectVersion.txt": "m_EditorVersion: 6000.0.23f1\n" },
    supported,
  );
  assert.equal(both.ok === false && both.reason, "ambiguous-engine");

  const unknownUnity = detectGameProject({ "ProjectSettings/ProjectVersion.txt": "m_EditorVersion: 2019.4.1f1\n" }, supported);
  assert.equal(unknownUnity.ok === false && unknownUnity.reason, "unsupported-version");
});

test("root-relative paths reject traversal, absolute, backslash and NUL forms", () => {
  assert.deepEqual(validateRootRelativePath("Assets/Scenes/Main.unity"), { ok: true });
  for (const bad of ["/etc/passwd", "../x", "a/../b", "a\\b", "C:/x", "a//b", "a/./b", "a\0b", ""]) {
    assert.equal(validateRootRelativePath(bad).ok, false, `expected refusal for ${JSON.stringify(bad)}`);
  }
});

test("script edits refuse engine metadata and invalid paths, scene patches may target scene files", () => {
  const base = { path: "Assets/Player.cs", expectedSha256: sha("a"), index: 0 };
  assert.equal(gameEditOperationSchema.safeParse({ kind: "script-replace", ...base }).success, true);
  assert.equal(
    gameEditOperationSchema.safeParse({ kind: "script-replace", ...base, path: "Assets/Player.cs.meta" }).success,
    false,
  );
  assert.equal(
    gameEditOperationSchema.safeParse({ kind: "script-replace", ...base, path: "project.godot" }).success,
    false,
  );
  assert.equal(
    gameEditOperationSchema.safeParse({ kind: "scene-patch", ...base, path: "../escape.tscn" }).success,
    false,
  );
  assert.equal(gameEditOperationSchema.safeParse({ kind: "scene-patch", ...base, expectedSha256: "NOT-HEX" }).success, false);
});

test("an edit is refused when the file changed since it was read, and a missing file is distinct", () => {
  const op = { expectedSha256: sha("a") };
  assert.deepEqual(checkEditPrecondition(op, sha("a")), { ok: true });
  assert.deepEqual(checkEditPrecondition(op, sha("b")), { ok: false, reason: "stale" });
  assert.deepEqual(checkEditPrecondition(op, null), { ok: false, reason: "missing-file" });
});

test("the playtest budget is bounded and network access is off by default", () => {
  const parsed = playtestBudgetSchema.parse({ seconds: 60, inputEvents: 200, frames: 3600, seed: 7 });
  assert.equal(parsed.networkAllowed, false);
  assert.equal(playtestBudgetSchema.safeParse({ seconds: 601, inputEvents: 1, frames: 1, seed: 0 }).success, false);
  assert.equal(
    playtestBudgetSchema.safeParse({ seconds: 1, inputEvents: 1, frames: 1, seed: 0, networkAllowed: true }).success,
    false,
  );
});

const run = (over: Partial<PlaytestRunRecord> = {}): PlaytestRunRecord => ({
  runId: "run-1",
  projectKey: "/projects/game-a",
  engine: "godot",
  engineVersion: "4",
  state: "running",
  budget: { seconds: 60, inputEvents: 200, frames: 3600, seed: 7, networkAllowed: false },
  ...over,
});

test("only one active playtest per project is admitted, and other projects are unaffected", () => {
  const active = [run()];
  assert.deepEqual(admitPlaytestRun("/projects/game-a", active), { ok: false, reason: "project-busy", blockingRunId: "run-1" });
  assert.deepEqual(admitPlaytestRun("/projects/game-b", active), { ok: true });
  assert.deepEqual(admitPlaytestRun("/projects/game-a", [run({ state: "completed" })]), { ok: true });
});

test("restart marks live runs interrupted without replaying anything, and terminal runs stay put", () => {
  assert.equal(reconcileRunAfterRestart(run({ state: "running" })).state, "interrupted");
  assert.equal(reconcileRunAfterRestart(run({ state: "starting" })).state, "interrupted");
  assert.equal(reconcileRunAfterRestart(run({ state: "completed" })).state, "completed");
});

test("cancellation is final and invalid transitions are refused", () => {
  assert.deepEqual(transitionRunState("running", "cancelled"), { ok: true, state: "cancelled" });
  assert.deepEqual(transitionRunState("cancelled", "running"), { ok: false, reason: "terminal" });
  assert.deepEqual(transitionRunState("queued", "completed"), { ok: false, reason: "invalid" });
});

test("idempotency keys are stable per run and index", () => {
  assert.equal(editIdempotencyKey("run-1", 3), "run-1#3");
  assert.notEqual(editIdempotencyKey("run-1", 3), editIdempotencyKey("run-2", 3));
});

test("a defect is reproduced only by a repeat completed run with the same seed", () => {
  const defect = {
    defectId: "d1",
    observedRunId: "run-1",
    symptom: "player falls through floor",
    seed: 7,
    eventIndex: 42,
    evidence: "playtest-observed" as const,
    affectedPath: "Assets/Player.cs",
  };
  assert.equal(defectReproduction(defect, []), "observed-once");
  assert.equal(
    defectReproduction(defect, [{ runId: "run-2", seed: 8, state: "completed", observedDefectIds: ["d1"] }]),
    "observed-once",
  );
  assert.equal(
    defectReproduction(defect, [{ runId: "run-2", seed: 7, state: "crashed", observedDefectIds: ["d1"] }]),
    "observed-once",
  );
  assert.equal(
    defectReproduction(defect, [{ runId: "run-2", seed: 7, state: "completed", observedDefectIds: ["d1"] }]),
    "reproduced",
  );
});

test("a repair is verified only by a later completed playtest that no longer observes the defect", () => {
  const repair = {
    defectId: "d1",
    repairRunId: "run-3",
    originalRunId: "run-1",
    seed: 7,
    beforeSha256: sha("a"),
    afterSha256: sha("b"),
  };
  const good = { runId: "run-3", seed: 7, state: "completed" as const, observedDefectIds: [], evidence: ["playtest-observed" as const] };
  assert.deepEqual(verifyRepair(repair, good), { ok: true });
  assert.deepEqual(verifyRepair(repair, { ...good, observedDefectIds: ["d1"] }), { ok: false, reason: "defect-still-observed" });
  assert.deepEqual(verifyRepair(repair, { ...good, state: "timed-out" }), { ok: false, reason: "run-not-completed" });
  assert.deepEqual(verifyRepair(repair, { ...good, seed: 8 }), { ok: false, reason: "seed-mismatch" });
  assert.deepEqual(verifyRepair({ ...repair, afterSha256: sha("a") }, good), { ok: false, reason: "no-content-change" });
  assert.deepEqual(verifyRepair({ ...repair, originalRunId: "run-3" }, good), { ok: false, reason: "not-a-repeat-run" });
  assert.deepEqual(verifyRepair(repair, { ...good, evidence: ["compile", "unit-test"] }), {
    ok: false,
    reason: "no-playtest-evidence",
  });
});

test("compile and unit-test evidence never satisfies the playtest gate", () => {
  assert.equal(playtestGateSatisfied(["compile", "unit-test"]), false);
  assert.equal(playtestGateSatisfied([]), false);
  assert.equal(playtestGateSatisfied(["compile", "performance"]), true);
});

test("run records validate their state and budget at the boundary", () => {
  assert.equal(playtestRunRecordSchema.safeParse(run()).success, true);
  assert.equal(playtestRunRecordSchema.safeParse(run({ state: "paused" as never })).success, false);
});
