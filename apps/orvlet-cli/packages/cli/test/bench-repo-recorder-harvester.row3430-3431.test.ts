// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/cli/test/bench-repo-recorder-harvester.row3430-3431.test.ts
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import test, { type TestContext } from "node:test";
import { promisify } from "node:util";
import type { ModelToolCall } from "@orvlet/contracts";
import { detectRepeatedFailedToolCallBreaker } from "../../core/src/runtime/helpers/model-anomaly.js";
import { resolveConservativeLatencyP99 } from "@orvlet/shared/cli-and-ops/harness-presets-and-telemetry";
import { runBenchRepoCli } from "../src/bench-repo-command.js";
import { captureTeacherPatchEvidence, createLiveBenchAttemptRecorder } from "../src/bench-repo-recorder.js";

const execFileAsync = promisify(execFile);
const sha256 = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");

test("FM #79 shipping model-loop breaker caps parallel failed tool calls at <= +1 per modelTurn", () => {
  const state: {
    repeatedFailedToolSignature?: string;
    repeatedFailedToolStreakCount?: number;
    repeatedFailedToolLastModelTurn?: number;
  } = {};
  const batchTurn1 = Array.from({ length: 10 }, (_, idx) => ({
    id: `t1_${idx}`,
    name: "Read",
    input: { file_path: "/missing.ts", offset: idx },
  })) as unknown as ModelToolCall[];
  const resultsTurn1 = batchTurn1.map((call) => ({ toolCallId: call.id, success: false }));

  // 10 parallel failures in modelTurn 1 must only count as 1 strike (never aborting on Turn 1).
  assert.equal(detectRepeatedFailedToolCallBreaker(batchTurn1, resultsTurn1, state, 1), undefined);
  assert.equal(state.repeatedFailedToolStreakCount, 1);

  // Calling again on the same modelTurn 1 is idempotent.
  assert.equal(detectRepeatedFailedToolCallBreaker(batchTurn1.slice(0, 2), resultsTurn1.slice(0, 2), state, 1), undefined);
  assert.equal(state.repeatedFailedToolStreakCount, 1);

  // Consecutive Turn 2 warns; Turn 3 breaks.
  const turn2 = detectRepeatedFailedToolCallBreaker(
    [{ id: "t2_0", name: "Read", input: { file_path: "/missing.ts" } } as unknown as ModelToolCall],
    [{ toolCallId: "t2_0", success: false }],
    state,
    2,
  );
  assert.equal(turn2?.kind, "warn");
  assert.equal(turn2?.observedCount, 2);

  const turn3 = detectRepeatedFailedToolCallBreaker(
    [{ id: "t3_0", name: "Read", input: { file_path: "/missing.ts" } } as unknown as ModelToolCall],
    [{ toolCallId: "t3_0", success: false }],
    state,
    3,
  );
  assert.equal(turn3?.kind, "break");
  assert.equal(turn3?.observedCount, 3);
});

test("FM #79 resolveConservativeLatencyP99 emits true p99 from samples, falls back strictly to max_ms, and flags p95 aliasing", () => {
  const samples = Array.from({ length: 100 }, (_, i) => i + 1);
  const fromSamples = resolveConservativeLatencyP99({ samples_ms: samples });
  assert.equal(fromSamples.p99_ms, 99);
  assert.equal(fromSamples.max_ms, 100);
  assert.equal(fromSamples.source, "samples");
  assert.equal(fromSamples.rejectedP95Alias, false);

  const fallback = resolveConservativeLatencyP99({ max_ms: 480, p95_ms: 210, claimed_p99_ms: 210 });
  assert.equal(fallback.p99_ms, 480);
  assert.equal(fallback.source, "conservative_max_fallback");
  assert.equal(fallback.rejectedP95Alias, true);

  const empty = resolveConservativeLatencyP99({});
  assert.equal(empty.p99_ms, null);
  assert.equal(empty.source, "none");
});

test("FM #79/#81/#82 live recorder binds shipping model turns to EpisodeGuard, captures hardened-git patches, and harvests visible-only traces", async (t: TestContext) => {
  const workDir = await mkdtemp(join(tmpdir(), "orvlet-live-harvest-"));
  t.after(() => rm(workDir, { recursive: true, force: true }));

  const repoDir = join(workDir, "repo");
  await execFileAsync("git", ["init", repoDir]);
  await execFileAsync("git", ["-C", repoDir, "config", "user.email", "test@orvlet.local"]);
  await execFileAsync("git", ["-C", repoDir, "config", "user.name", "Orvlet Test"]);
  await writeFile(join(repoDir, "app.py"), "def add(a, b):\n    return a - b\n", "utf8");
  await execFileAsync("git", ["-C", repoDir, "add", "app.py"]);
  await execFileAsync("git", ["-C", repoDir, "commit", "-m", "initial"]);

  // Apply real fix on disk and capture hardened-git patch + Python before/after blobs
  await writeFile(join(repoDir, "app.py"), "def add(a, b):\n    return a + b\n", "utf8");
  const captured = await captureTeacherPatchEvidence(repoDir, "HEAD");
  assert.deepEqual(captured.trackedGitDiffPaths, ["app.py"]);
  assert.equal(captured.teacherPatch.pythonFiles.length, 1);
  assert.match(captured.teacherPatch.gitDiff, /return a \+ b/u);

  const turnZeroToolsJson = JSON.stringify([
    { name: "read_file", description: "Read file" },
    { name: "edit_file", description: "Edit file" },
    { name: "run_pytest", description: "Run pytest" },
  ]);

  const recordTeacher = (modelId: string) => {
    const recorder = createLiveBenchAttemptRecorder({
      taskId: "fix-add",
      modelId,
      presetId: "structured-tools",
      turnZeroToolsJson,
      phases: [{ name: "solve", maxDispatches: 20, toolCaps: { read_file: 0, edit_file: 5, run_pytest: 5 } }],
      editTools: ["edit_file"],
    });
    // Turn 1: 10 parallel refused read_file calls consume only 1 refusal under model-turn accounting
    const afterTurn1 = recorder.observeModelStepBatch({
      modelTurn: 1,
      toolCalls: Array.from({ length: 10 }, (_, i) => ({ id: `r_${i}`, name: "read_file", input: { path: `f${i}.py` } })),
      results: Array.from({ length: 10 }, (_, i) => ({ toolCallId: `r_${i}`, toolName: "read_file", success: false })),
    });
    assert.equal(afterTurn1.stallStreak, 1);
    assert.equal(afterTurn1.aborted, false);

    // Non-monotonic stale modelTurn must throw
    assert.throws(() => recorder.observeModelStepBatch({ modelTurn: 1, toolCalls: [], results: [] }), /Non-monotonic/u);

    // Turn 2: edit applied resets stall streak
    const afterTurn2 = recorder.observeModelStepBatch({
      modelTurn: 2,
      toolCalls: [{ id: "e_1", name: "edit_file", input: { path: "app.py" } }],
      results: [{ toolCallId: "e_1", toolName: "edit_file", success: true }],
    });
    assert.equal(afterTurn2.stallStreak, 0);

    // Turn 3: visible passing pytest
    recorder.observeModelStepBatch({
      modelTurn: 3,
      toolCalls: [{ id: "p_1", name: "run_pytest", input: { target: "tests/" } }],
      results: [{ toolCallId: "p_1", toolName: "run_pytest", success: true, output: { exitCode: 0, stdout: "1 passed in 0.02s" } }],
    });

    return recorder.finalizeAttempt({
      inputTokens: 120,
      cachedInputTokens: 60,
      outputTokens: 45,
      agentWallMs: 320,
      verifyLatencyMs: 40,
      verifyPassed: true,
      trackedGitDiffPaths: captured.trackedGitDiffPaths,
      teacherPatch: captured.teacherPatch,
    });
  };

  // Two distinct teachers: 1 matches student lineage (Qwen3ForCausalLM), 1 independent (DeepseekV3ForCausalLM) -> 50% cap satisfied
  const attemptStudentLineage = recordTeacher("teacher-qwen");
  const attemptIndependent = recordTeacher("teacher-deepseek");
  // Inject a private tool observation into attemptIndependent to prove the harvester strips it cleanly
  attemptIndependent.episode!.push({
    turn: 4,
    tools: [{
      role: "tool",
      name: "run_pytest",
      callFingerprint: sha256("private-grade"),
      visibility: "private",
      outcome: "ok",
      exitCode: 0,
      stdout: "PRIVATE_HIDDEN_GRADER_STDOUT",
    }],
  });

  const manifestObj = {
    version: 1,
    repoName: "demo-py",
    tasks: [{ id: "fix-add", title: "Fix add", prompt: "Fix add(a,b)", verifyCommand: "pytest" }],
  };
  const manifestBytes = Buffer.from(JSON.stringify(manifestObj, null, 2));
  const attemptsBytes = Buffer.from(JSON.stringify([attemptStudentLineage, attemptIndependent], null, 2));
  const studentCfgBytes = Buffer.from(JSON.stringify({ architectures: ["Qwen3ForCausalLM"] }));
  const teacherQwenCfgBytes = Buffer.from(JSON.stringify({ architectures: ["Qwen3ForCausalLM"] }));
  const teacherDeepseekCfgBytes = Buffer.from(JSON.stringify({ architectures: ["DeepseekV3ForCausalLM"] }));

  await writeFile(join(workDir, "manifest.json"), manifestBytes);
  await writeFile(join(workDir, "attempts.json"), attemptsBytes);
  await writeFile(join(workDir, "student-config.json"), studentCfgBytes);
  await writeFile(join(workDir, "teacher-qwen-config.json"), teacherQwenCfgBytes);
  await writeFile(join(workDir, "teacher-deepseek-config.json"), teacherDeepseekCfgBytes);

  const policyObj = {
    schemaVersion: 1,
    manifestSourceSha256: sha256(manifestBytes),
    attemptsSha256: sha256(attemptsBytes),
    student: { configFile: "student-config.json", configSha256: sha256(studentCfgBytes) },
    teachers: [
      { modelId: "teacher-qwen", configFile: "teacher-qwen-config.json", configSha256: sha256(teacherQwenCfgBytes) },
      { modelId: "teacher-deepseek", configFile: "teacher-deepseek-config.json", configSha256: sha256(teacherDeepseekCfgBytes) },
    ],
  };
  const policyBytes = Buffer.from(JSON.stringify(policyObj, null, 2));
  await writeFile(join(workDir, "teacher-policy.json"), policyBytes);

  const runCli = async (extra: string[]) => {
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const chunks: Buffer[] = [];
    stdout.on("data", (chunk: Buffer) => chunks.push(chunk));
    const code = await runBenchRepoCli({
      cwd: workDir,
      argv: [
        "--manifest", "manifest.json",
        "--manifest-sha256", sha256(manifestBytes),
        "--attempts-file", "attempts.json",
        "--teacher-audit", "teacher-policy.json",
        "--teacher-audit-sha256", sha256(policyBytes),
        "--json",
        ...extra,
      ],
      stdout,
      stderr,
    });
    return { code, payload: JSON.parse(Buffer.concat(chunks).toString("utf8")) };
  };

  // Run 1: passes admission (1/2 = 50% student lineage) and writes harvested traces with zero private leakage
  const ok = await runCli(["--harvest-output", "harvested.json"]);
  assert.equal(ok.code, 0);
  assert.equal(ok.payload.teacherAdmission.passed, true);
  assert.equal(ok.payload.teacherAdmission.studentLineageTraceCount, 1);
  assert.equal(ok.payload.teacherAdmission.eligibleTraceCount, 2);

  const harvestedText = await readFile(join(workDir, "harvested.json"), "utf8");
  assert.doesNotMatch(harvestedText, /PRIVATE_HIDDEN_GRADER_STDOUT/u);
  const harvested = JSON.parse(harvestedText) as { traces: Array<{ modelId: string; visiblePytestStdout: string[] }> };
  assert.equal(harvested.traces.length, 2);
  assert.deepEqual(harvested.traces[0]!.visiblePytestStdout, ["1 passed in 0.02s"]);
  assert.deepEqual(harvested.traces[1]!.visiblePytestStdout, ["1 passed in 0.02s"]);

  // Run 2: single student-lineage-only model exceeds 50% cap (1/1 = 100%) and writes NO harvest file
  const blocked = await runCli(["--model", "teacher-qwen", "--harvest-output", "blocked-harvest.json"]);
  assert.equal(blocked.code, 1);
  assert.equal(blocked.payload.teacherAdmission.reason, "student_lineage_cap_exceeded");
  await assert.rejects(() => stat(join(workDir, "blocked-harvest.json")));
});
