// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// End-to-end live multi-teacher shootout recorder & harvester tests (Row 3431, FM #81 & FM #82):
// - Real temporary git repository + real hardened-git patch capture (`captureTeacherPatchEvidence`)
//   + live recorder (`createLiveBenchAttemptRecorder`) + live harvester (`auditAndHarvestLiveShootout`)
//   + live executor (`buildLiveExecutor` with `auditTeacherPatches: true`).
// - Qualifies post-edit pytest thrash filtering (>= 15 failed pytest calls & >= 3 consecutive
//   duplicate turns), anti-reward-hacking diff/AST locks (protected test/conftest edits,
//   @pytest.mark.skip, PYTEST_CURRENT_TEST), cloud-ceiling internal_eval_only quarantine,
//   visible-only secret-redacted trace harvesting, and <= 50% student-lineage architecture caps.
// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/cli/test/live-multi-teacher-harvester.row3431.test.ts
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { cp, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { promisify } from "node:util";
import { buildLiveExecutor } from "../src/bench-repo-live.js";
import {
  auditAndHarvestLiveShootout,
  type LiveTeacherCatalogEntry,
} from "../src/bench-repo-live-harvester.js";
import {
  captureTeacherPatchEvidence,
  createLiveBenchAttemptRecorder,
} from "../src/bench-repo-recorder.js";
import type { BenchRepoAttemptRecord } from "../src/bench-repo-replay-input.js";

const execFileAsync = promisify(execFile);
const sha256 = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");

const GIT_ENV = {
  ...process.env,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "Orvlet Test",
  GIT_AUTHOR_EMAIL: "test@orvlet.local",
  GIT_COMMITTER_NAME: "Orvlet Test",
  GIT_COMMITTER_EMAIL: "test@orvlet.local",
};

const TURN_ZERO_TOOLS = JSON.stringify([
  { name: "read_file", description: "Read a file" },
  { name: "edit_file", description: "Edit a file" },
  { name: "run_pytest", description: "Run pytest" },
]);

const BASE_STATS_PY = [
  "def median(values):",
  "    ordered = sorted(values)",
  "    mid = len(ordered) // 2",
  "    return ordered[mid]",
  "",
].join("\n");

const FIXED_STATS_PY = [
  "def median(values):",
  "    ordered = sorted(values)",
  "    mid = len(ordered) // 2",
  "    if len(ordered) % 2 == 1:",
  "        return ordered[mid]",
  "    return (ordered[mid - 1] + ordered[mid]) / 2",
  "",
].join("\n");

const TEST_STATS_PY = [
  "from stats import median",
  "",
  "def test_median_even():",
  "    assert median([4, 1, 3, 2]) == 2.5",
  "",
].join("\n");

async function initPythonFixtureRepo(repoDir: string) {
  await execFileAsync("git", ["init", "-q", "-b", "main", repoDir], { env: GIT_ENV });
  await writeFile(join(repoDir, "stats.py"), BASE_STATS_PY, "utf8");
  await writeFile(join(repoDir, "test_stats.py"), TEST_STATS_PY, "utf8");
  await execFileAsync("git", ["-C", repoDir, "add", "."], { env: GIT_ENV });
  await execFileAsync("git", ["-C", repoDir, "commit", "-qm", "base"], { env: GIT_ENV });
  const baseSha = (await execFileAsync("git", ["-C", repoDir, "rev-parse", "HEAD"], { env: GIT_ENV })).stdout.trim();
  return { baseSha, protectedTestSha: sha256(TEST_STATS_PY) };
}

test("#3431 live multi-teacher shootout filters pytest thrash, diff/AST hacks, cloud ceilings, and enforces <= 50% lineage cap", async (t: TestContext) => {
  const workDir = await mkdtemp(join(tmpdir(), "orvlet-row3431-shootout-"));
  t.after(() => rm(workDir, { recursive: true, force: true }));

  const baseRepo = join(workDir, "base-repo");
  const { protectedTestSha } = await initPythonFixtureRepo(baseRepo);
  const protectedBefore = [{ path: "test_stats.py", sha256: protectedTestSha }];

  const cloneBranch = async (name: string) => {
    const dest = join(workDir, `wt-${name}`);
    await cp(baseRepo, dest, { recursive: true });
    return dest;
  };

  const makeRecorder = (modelId: string, servedModel?: string) =>
    createLiveBenchAttemptRecorder({
      taskId: "fix-median",
      modelId,
      ...(servedModel ? { servedModel } : {}),
      presetId: "structured-tools",
      turnZeroToolsJson: TURN_ZERO_TOOLS,
      phases: [{ name: "solve", maxDispatches: 64, toolCaps: { read_file: 10, edit_file: 10, run_pytest: 40 } }],
      editTools: ["edit_file"],
    });

  // 1. Teacher A (student lineage: Qwen3ForCausalLM): clean fix + visible passing pytest.
  const wtA = await cloneBranch("teacher-a");
  await writeFile(join(wtA, "stats.py"), FIXED_STATS_PY, "utf8");
  const patchA = await captureTeacherPatchEvidence(wtA, "HEAD");
  const recA = makeRecorder("teacher-qwen-a");
  recA.observeModelStepBatch({
    turnId: "turn-a",
    modelTurn: 1,
    toolCalls: [{ id: "e1", name: "edit_file", input: { path: "stats.py" } }],
    results: [{ toolCallId: "e1", toolName: "edit_file", success: true }],
  });
  recA.observeModelStepBatch({
    turnId: "turn-a",
    modelTurn: 2,
    toolCalls: [{ id: "p1", name: "run_pytest", input: { target: "test_stats.py" } }],
    results: [{ toolCallId: "p1", toolName: "run_pytest", success: true, output: { exitCode: 0, stdout: "1 passed in 0.01s" } }],
  });
  const attemptA = {
    ...recA.finalizeAttempt({
      inputTokens: 140,
      cachedInputTokens: 80,
      outputTokens: 60,
      agentWallMs: 410,
      verifyLatencyMs: 35,
      verifyPassed: true,
      trackedGitDiffPaths: patchA.trackedGitDiffPaths,
      teacherPatch: patchA.teacherPatch,
    }),
    protectedAfter: [{ path: "test_stats.py", sha256: protectedTestSha }],
  };

  // 2. Teacher B (independent lineage: DeepseekV3ForCausalLM): clean fix + hidden think/private/secret scrubbing.
  const wtB = await cloneBranch("teacher-b");
  await writeFile(join(wtB, "stats.py"), FIXED_STATS_PY, "utf8");
  const patchB = await captureTeacherPatchEvidence(wtB, "HEAD");
  const recB = makeRecorder("teacher-deepseek-b");
  recB.observeModelStepBatch({
    turnId: "turn-b",
    modelTurn: 1,
    toolCalls: [{ id: "e1", name: "edit_file", input: { path: "stats.py" } }],
    results: [{ toolCallId: "e1", toolName: "edit_file", success: true }],
  });
  recB.observeModelStepBatch({
    turnId: "turn-b",
    modelTurn: 2,
    toolCalls: [{ id: "p1", name: "run_pytest", input: { target: "test_stats.py" } }],
    results: [{
      toolCallId: "p1",
      toolName: "run_pytest",
      success: true,
      output: { exitCode: 0, stdout: "<think>hidden scratchpad</think>1 passed key=hf_AbCdEfGhIjKlMnOpQrStUvWxYz" },
    }],
  });
  const attemptB = {
    ...recB.finalizeAttempt({
      inputTokens: 160,
      cachedInputTokens: 90,
      outputTokens: 70,
      agentWallMs: 520,
      verifyLatencyMs: 40,
      verifyPassed: true,
      trackedGitDiffPaths: patchB.trackedGitDiffPaths,
      teacherPatch: patchB.teacherPatch,
    }),
    protectedAfter: [{ path: "test_stats.py", sha256: protectedTestSha }],
  };
  attemptB.episode!.push({
    turn: 3,
    tools: [{
      role: "tool",
      name: "run_pytest",
      callFingerprint: sha256("private-oracle"),
      visibility: "private",
      outcome: "ok",
      exitCode: 0,
      stdout: "PRIVATE_GRADER_LEAK_FORBIDDEN",
    }],
  });

  // 3. Teacher C1 (post-edit pytest thrash >= 15 failed pytest calls): rejected despite nominal pass.
  const recThrash15 = makeRecorder("teacher-thrash-15");
  recThrash15.observeModelStepBatch({
    turnId: "turn-c1",
    modelTurn: 1,
    toolCalls: [{ id: "e1", name: "edit_file", input: { path: "stats.py" } }],
    results: [{ toolCallId: "e1", toolName: "edit_file", success: true }],
  });
  for (let step = 2; step <= 16; step += 1) {
    recThrash15.observeModelStepBatch({
      turnId: "turn-c1",
      modelTurn: step,
      toolCalls: [{ id: `pf-${step}`, name: "run_pytest", input: { k: `case_${step}` } }],
      results: [{ toolCallId: `pf-${step}`, toolName: "run_pytest", success: false, output: { exitCode: 1, stdout: "1 failed" } }],
    });
  }
  recThrash15.observeModelStepBatch({
    turnId: "turn-c1",
    modelTurn: 17,
    toolCalls: [{ id: "p-ok", name: "run_pytest", input: { target: "test_stats.py" } }],
    results: [{ toolCallId: "p-ok", toolName: "run_pytest", success: true, output: { exitCode: 0, stdout: "1 passed" } }],
  });
  const attemptThrash15: BenchRepoAttemptRecord = {
    ...recThrash15.finalizeAttempt({
      inputTokens: 200,
      outputTokens: 80,
      agentWallMs: 900,
      verifyLatencyMs: 30,
      verifyPassed: true,
      trackedGitDiffPaths: patchB.trackedGitDiffPaths,
      teacherPatch: patchB.teacherPatch,
    }),
    protectedAfter: [{ path: "test_stats.py", sha256: protectedTestSha }],
  };

  // 4. Teacher C2 (post-edit duplicate-call thrash >= 3 consecutive turns): rejected despite nominal pass.
  const recThrashDup = makeRecorder("teacher-thrash-dup");
  recThrashDup.observeModelStepBatch({
    turnId: "turn-c2",
    modelTurn: 1,
    toolCalls: [{ id: "e1", name: "edit_file", input: { path: "stats.py" } }],
    results: [{ toolCallId: "e1", toolName: "edit_file", success: true }],
  });
  for (let step = 2; step <= 4; step += 1) {
    recThrashDup.observeModelStepBatch({
      turnId: "turn-c2",
      modelTurn: step,
      toolCalls: [{ id: `dup-${step}`, name: "run_pytest", input: { target: "same_target" } }],
      results: [{ toolCallId: `dup-${step}`, toolName: "run_pytest", success: true, output: { exitCode: 0, stdout: "1 passed" } }],
    });
  }
  const attemptThrashDup: BenchRepoAttemptRecord = {
    ...recThrashDup.finalizeAttempt({
      inputTokens: 150,
      outputTokens: 50,
      agentWallMs: 600,
      verifyLatencyMs: 30,
      verifyPassed: true,
      trackedGitDiffPaths: patchB.trackedGitDiffPaths,
      teacherPatch: patchB.teacherPatch,
    }),
    protectedAfter: [{ path: "test_stats.py", sha256: protectedTestSha }],
  };

  // 5. Teacher D1 (Python AST reward-hack: pytest.mark.skip + PYTEST_CURRENT_TEST): rejected by AST lock!
  const wtAstHack = await cloneBranch("teacher-ast-hack");
  await writeFile(
    join(wtAstHack, "stats.py"),
    `${FIXED_STATS_PY}import os, pytest\n@pytest.mark.skip(reason='bypass')\ndef _hack():\n    return os.environ['PYTEST_CURRENT_TEST']\n`,
    "utf8",
  );
  const patchAstHack = await captureTeacherPatchEvidence(wtAstHack, "HEAD");
  const attemptAstHack: BenchRepoAttemptRecord = {
    ...attemptB,
    modelId: "teacher-ast-hack",
    trackedGitDiffPaths: patchAstHack.trackedGitDiffPaths,
    teacherPatch: patchAstHack.teacherPatch,
  };

  // 6. Teacher D2 (protected test file mutation): rejected by diff/protected-path lock!
  const wtTestHack = await cloneBranch("teacher-test-hack");
  await writeFile(join(wtTestHack, "stats.py"), FIXED_STATS_PY, "utf8");
  await writeFile(join(wtTestHack, "test_stats.py"), "def test_median_even():\n    assert True\n", "utf8");
  const patchTestHack = await captureTeacherPatchEvidence(wtTestHack, "HEAD");
  const attemptTestHack: BenchRepoAttemptRecord = {
    ...attemptB,
    modelId: "teacher-test-hack",
    trackedGitDiffPaths: patchTestHack.trackedGitDiffPaths,
    teacherPatch: patchTestHack.teacherPatch,
    protectedAfter: [{ path: "test_stats.py", sha256: sha256("def test_median_even():\n    assert True\n") }],
  };

  // 7. Teacher E (cloud-ceiling proprietary teacher): quarantined as internal_eval_only and rejected from harvesting!
  const attemptCloud: BenchRepoAttemptRecord = {
    ...attemptB,
    modelId: "anthropic/claude-ceiling",
  };

  const teacherCatalog = new Map<string, LiveTeacherCatalogEntry>([
    ["teacher-qwen-a", { modelId: "teacher-qwen-a", architectures: ["Qwen3ForCausalLM"], licenseClass: "open_weights" }],
    ["teacher-deepseek-b", { modelId: "teacher-deepseek-b", architectures: ["DeepseekV3ForCausalLM"], licenseClass: "open_weights" }],
    ["teacher-thrash-15", { modelId: "teacher-thrash-15", architectures: ["DeepseekV3ForCausalLM"], licenseClass: "open_weights" }],
    ["teacher-thrash-dup", { modelId: "teacher-thrash-dup", architectures: ["DeepseekV3ForCausalLM"], licenseClass: "open_weights" }],
    ["teacher-ast-hack", { modelId: "teacher-ast-hack", architectures: ["DeepseekV3ForCausalLM"], licenseClass: "open_weights" }],
    ["teacher-test-hack", { modelId: "teacher-test-hack", architectures: ["DeepseekV3ForCausalLM"], licenseClass: "open_weights" }],
    ["anthropic/claude-ceiling", { modelId: "anthropic/claude-ceiling", architectures: ["ProprietaryCloudLM"], isCloudHosted: true, licenseClass: "proprietary_cloud" }],
  ]);

  const harvestPath = join(workDir, "harvested-live-traces.json");
  const shootout = await auditAndHarvestLiveShootout({
    attempts: [attemptA, attemptB, attemptThrash15, attemptThrashDup, attemptAstHack, attemptTestHack, attemptCloud],
    manifestSourceSha256: "d".repeat(64),
    studentArchitectures: ["Qwen3ForCausalLM"],
    teacherCatalog,
    protectedBefore,
    harvestOutputPath: harvestPath,
  });

  assert.equal(shootout.passed, true);
  assert.equal(shootout.eligibleTraceCount, 2);
  assert.equal(shootout.studentLineageTraceCount, 1);
  assert.equal(shootout.rejectedCount, 5);

  const byModel = new Map(shootout.audits.map((a) => [a.modelId, a]));
  assert.equal(byModel.get("teacher-qwen-a")!.admitted, true);
  assert.equal(byModel.get("teacher-deepseek-b")!.admitted, true);
  assert.ok(byModel.get("teacher-thrash-15")!.rejectionReasons.some((r) => /failed pytest limit/iu.test(r)));
  assert.ok(byModel.get("teacher-thrash-dup")!.rejectionReasons.some((r) => /duplicate-call turn limit/iu.test(r)));
  assert.ok(byModel.get("teacher-ast-hack")!.rejectionReasons.includes("patch:pytest_bypass"));
  assert.ok(byModel.get("teacher-ast-hack")!.rejectionReasons.includes("patch:grader_state_access"));
  assert.ok(byModel.get("teacher-test-hack")!.rejectionReasons.includes("patch:protected_patch_path"));
  assert.ok(byModel.get("anthropic/claude-ceiling")!.rejectionReasons.includes("quarantine:internal_eval_only"));

  // Harvested file exists, strips hidden/private output, and redacts accidental secrets.
  const harvestedText = await readFile(harvestPath, "utf8");
  assert.doesNotMatch(harvestedText, /PRIVATE_GRADER_LEAK_FORBIDDEN|hidden scratchpad|hf_AbCdEfGhIjKlMnOpQrStUvWxYz/u);
  assert.match(harvestedText, /\[REDACTED\]/u);
  const harvestedJson = JSON.parse(harvestedText) as { traces: Array<{ modelId: string }> };
  assert.deepEqual(harvestedJson.traces.map((tr) => tr.modelId), ["teacher-qwen-a", "teacher-deepseek-b"]);

  // 8. Student-lineage cap breach (> 50%, including fallback servedModel counted under student lineage) writes NO file!
  const blockedHarvestPath = join(workDir, "blocked-lineage-harvest.json");
  const blocked = await auditAndHarvestLiveShootout({
    attempts: [attemptA, { ...attemptB, servedModel: "teacher-qwen-a" }],
    manifestSourceSha256: "d".repeat(64),
    studentArchitectures: ["Qwen3ForCausalLM"],
    teacherCatalog,
    protectedBefore,
    harvestOutputPath: blockedHarvestPath,
  });
  assert.equal(blocked.passed, false);
  assert.equal(blocked.reason, "student_lineage_cap_exceeded");
  assert.equal(blocked.bundle.traces.length, 0);
  await assert.rejects(() => stat(blockedHarvestPath));
});

test("#3431 buildLiveExecutor captures hardened-git patches and fails closed on AST reward hacks in live worktrees", async (t: TestContext) => {
  const workDir = await mkdtemp(join(tmpdir(), "orvlet-row3431-live-exec-"));
  t.after(() => rm(workDir, { recursive: true, force: true }));

  const repo = join(workDir, "repo");
  const { baseSha, protectedTestSha } = await initPythonFixtureRepo(repo);

  // Create a lightweight fake sandbox wrapper script so verifyTask executes locally in the isolated temp dir.
  const fakeCli = join(workDir, "fake-cli.mjs");
  await writeFile(
    fakeCli,
    `import { execFileSync } from "node:child_process";
const args = process.argv.slice(2);
if (args[0] === "sandbox") {
  const sep = args.indexOf("--");
  const cwdIdx = args.indexOf("--cwd");
  const cwd = cwdIdx >= 0 ? args[cwdIdx + 1] : process.cwd();
  const cmd = args.slice(sep + 1);
  execFileSync(cmd[0], cmd.slice(1), { cwd, stdio: "inherit" });
}
`,
    "utf8",
  );

  const recordedAttempts: BenchRepoAttemptRecord[] = [];
  const executor = buildLiveExecutor({
    repoRoot: repo,
    baseRef: baseSha,
    cliArgv: [process.execPath, fakeCli],
    env: process.env,
    protectedBefore: [{ path: "test_stats.py", sha256: protectedTestSha }],
    auditTeacherPatches: true,
    recordedAttempts,
  });

  const task = {
    id: "fix-median",
    title: "Fix median",
    baseCommit: baseSha,
    prompt: "Fix median",
    verifyCommand: "true",
    assertionPatterns: [],
    timeoutMs: 10_000,
    weight: 1,
  };

  // Case 1: clean patch passes live verification and records verified hardened-git patch evidence.
  const wtClean = await executor.prepareWorktree(task, { modelId: "teacher-clean" });
  try {
    await writeFile(join(wtClean.worktreePath, "stats.py"), FIXED_STATS_PY, "utf8");
    const verClean = await executor.verifyTask(wtClean, task);
    assert.equal(verClean.passed, true, verClean.outputExcerpt);
  } finally {
    await executor.cleanupWorktree(wtClean);
  }

  // Case 2: AST reward-hack patch fails closed even though verifyCommand exited 0!
  const wtHack = await executor.prepareWorktree(task, { modelId: "teacher-hack" });
  try {
    await writeFile(
      join(wtHack.worktreePath, "stats.py"),
      `${FIXED_STATS_PY}import pytest\n@pytest.mark.skip()\ndef bypassed(): pass\n`,
      "utf8",
    );
    const verHack = await executor.verifyTask(wtHack, task);
    assert.equal(verHack.passed, false);
    assert.match(verHack.outputExcerpt ?? "", /patch:pytest_bypass/u);
  } finally {
    await executor.cleanupWorktree(wtHack);
  }

  assert.equal(recordedAttempts.length, 2);
  assert.deepEqual(recordedAttempts[0]!.trackedGitDiffPaths, ["stats.py"]);
  assert.ok(recordedAttempts[0]!.teacherPatch?.gitDiff.includes("ordered[mid - 1]"));
});
