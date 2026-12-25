// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import test, { type TestContext } from "node:test";
import { runBenchRepoCli } from "../src/bench-repo-command.js";
import { agentVisiblePytestStdout, benchEpisodeSchema } from "../src/bench-repo-episode.js";

const digest = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");
const manifest = { version: 1, repoName: "demo", tasks: [{ id: "task", title: "Task", prompt: "Fix task", verifyCommand: "verify" }] };
const attempt = { taskId: "task", modelId: "fixture", turns: 2, inputTokens: 20, outputTokens: 10, verifyPassed: true };

async function fixture(t: TestContext) {
  const cwd = await mkdtemp(join(tmpdir(), "orvlet-bench-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  await writeFile(join(cwd, "manifest.json"), JSON.stringify(manifest, null, 2));
  const run = async (...argv: string[]) => {
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const chunks: Buffer[] = [];
    stdout.on("data", (chunk: Buffer) => chunks.push(chunk));
    const code = await runBenchRepoCli({ cwd, argv: ["--manifest", "manifest.json", "--json", ...argv], stdout, stderr });
    return { code, payload: JSON.parse(Buffer.concat(chunks).toString("utf8")) };
  };
  return { cwd, run };
}

test("pilot snapshot preserves exact bytes and concurrent sealed admission scores once", async (t) => {
  const { cwd, run } = await fixture(t);
  const pin = (await run("--dry-run", "--freeze-manifest", "frozen.json")).payload.manifestSourceSha256;
  assert.equal(digest(await readFile(join(cwd, "frozen.json"))), pin);
  assert.equal((await run("--dry-run", "--freeze-manifest", "frozen.json")).code, 1);
  await writeFile(join(cwd, "manifest.json"), JSON.stringify(manifest));
  await mkdir(join(cwd, "seals"));
  await writeFile(join(cwd, "attempts.json"), JSON.stringify([attempt]));
  const common = ["--manifest-sha256", pin, "--preset", "structured-tools", "--seal-dir", "seals", "--attempts-file", "attempts.json"];
  const changed = await run(...common);
  assert.equal(changed.code, 1);
  assert.match(changed.payload.error, /differs from the pinned bytes/u);
  assert.deepEqual(await readdir(join(cwd, "seals")), []);
  const results = await Promise.all([run(...common, "--manifest", "frozen.json"), run(...common, "--manifest", "frozen.json")]);
  assert.deepEqual(results.map((item) => item.code).sort(), [0, 1]);
  const success = results.find((item) => item.code === 0)!;
  const refused = results.find((item) => item.code === 1)!;
  assert.match(refused.payload.error, /already has a sealed reservation/u);
  assert.deepEqual(await readdir(join(cwd, "seals")), [success.payload.sealedArm + ".json"]);
  assert.equal(success.payload.manifestSourceSha256, pin);
});

test("replay refuses fabricated snapshots, duplicate records and contradictory exits", async (t) => {
  const { cwd, run } = await fixture(t);
  const protectedFile = Buffer.from([0xff, 0x00, 0x2e]);
  await writeFile(join(cwd, "grader.bin"), protectedFile);
  const output = async (...attempts: unknown[]) => {
    await writeFile(join(cwd, "attempts.json"), JSON.stringify(attempts));
    return run("--attempts-file", "attempts.json", "--protected-path", "grader.bin");
  };
  assert.equal((await output(attempt)).code, 1);
  const admitted = { ...attempt, protectedAfter: [{ path: "grader.bin", sha256: digest(protectedFile) }] };
  assert.equal((await output(admitted)).code, 0);
  const duplicate = await output(admitted, admitted);
  assert.match(duplicate.payload.error, /Duplicate attempt/u);
  assert.equal((await output({ ...admitted, verifyExitCode: 5 })).code, 1);
  const dupSnapshot = [...admitted.protectedAfter, { path: "./grader.bin", sha256: digest(protectedFile) }];
  assert.equal((await output({ ...admitted, protectedAfter: dupSnapshot })).code, 1);
});

test("parallel refusals count once, external pass cannot hide pytest thrash, private grades stay out", async (t) => {
  const { cwd, run } = await fixture(t);
  const tool = (name: string, overrides = {}) => ({
    role: "tool", name, callFingerprint: digest(name), visibility: "agent", outcome: "ok", exitCode: 0, ...overrides,
  });
  const episode = [
    { turn: 1, tools: Array.from({ length: 10 }, (_x, i) => tool("read_file", { outcome: "refused", callFingerprint: digest(String(i)) })) },
    { turn: 2, tools: [tool("apply_patch", { appliedEdit: true })] },
    { turn: 3, tools: [tool("run_pytest", { visibility: "private", stdout: "PRIVATE_STDOUT" })] },
    { turn: 4, tools: [tool("run_pytest", { stdout: "visible pytest", grade_reason: "HIDDEN_SIDECAR" })] },
  ];
  assert.deepEqual(agentVisiblePytestStdout(benchEpisodeSchema.parse(episode)), ["visible pytest"]);
  const evaluate = async (turns: typeof episode) => {
    await writeFile(join(cwd, "attempts.json"), JSON.stringify([{ ...attempt, episode: turns }]));
    return run("--attempts-file", "attempts.json");
  };
  assert.equal((await evaluate(episode.slice(0, 3))).code, 1);
  const passed = await evaluate(episode);
  assert.equal(passed.code, 0);
  assert.equal(passed.payload.integrity.episodeVerdicts[0].refusalTurns, 1);
  assert.deepEqual(passed.payload.telemetry.byPreset[0].agentWallLatency, { samples_ms: [], p99_ms: null });
  const failed = await evaluate([...episode, ...[5, 6, 7].map((turn) => ({
    turn, tools: Array.from({ length: 5 }, () => tool("run_pytest", { outcome: "duplicate", exitCode: 4 })),
  }))]);
  assert.equal(failed.code, 1);
  const verdict = failed.payload.integrity.episodeVerdicts[0];
  assert.equal(verdict.failedPytestCalls, 15);
  assert.equal(verdict.duplicateTurns, 3);
  assert.ok(verdict.longestDuplicateRun >= 3);
  assert.doesNotMatch(JSON.stringify(failed.payload), /PRIVATE_STDOUT|HIDDEN_SIDECAR|visible pytest/u);
});

test("marginal replay scores only unsolved tasks from the independently pinned baseline report", async (t) => {
  const { cwd, run } = await fixture(t);
  const tasks = ["first-miss", "task", "last-miss"].map((id) => ({ ...manifest.tasks[0], id }));
  await writeFile(join(cwd, "manifest.json"), JSON.stringify({ ...manifest, tasks }));
  const pilotPin = (await run("--dry-run")).payload.manifestSourceSha256;
  await writeFile(join(cwd, "baseline-attempts.json"), JSON.stringify(tasks.map(({ id }) => ({
    ...attempt, taskId: id, verifyPassed: id === "task",
  }))));
  assert.equal((await run("--attempts-file", "baseline-attempts.json", "--output", "baseline.json")).code, 0);
  const baselinePin = digest(await readFile(join(cwd, "baseline.json")));
  await writeFile(join(cwd, "challenger.json"), JSON.stringify(["first-miss", "last-miss"].map((taskId) => ({
    ...attempt, modelId: "challenger", taskId,
  }))));
  const args = ["--manifest-sha256", pilotPin, "--baseline-report", "baseline.json", "--skip-solved-by", "fixture",
    "--baseline-sha256", baselinePin, "--attempts-file", "challenger.json"];
  const marginal = await run(...args);
  assert.equal(marginal.code, 0);
  assert.deepEqual(marginal.payload.baseline, { modelId: "fixture", sha256: baselinePin, pilotTaskCount: 3, excludedTaskIds: ["task"] });
  assert.deepEqual(marginal.payload.shootout.outcomes.map((row: { taskId: string }) => row.taskId), ["first-miss", "last-miss"]);
  const mismatch = await run(...args, "--baseline-sha256", "0".repeat(64));
  assert.equal(mismatch.code, 1);
  assert.match(mismatch.payload.error, /Baseline report SHA-256 differs/u);
  const incomplete = JSON.parse(await readFile(join(cwd, "baseline.json"), "utf8"));
  incomplete.shootout.outcomes.pop();
  const incompleteData = JSON.stringify(incomplete);
  await writeFile(join(cwd, "baseline.json"), incompleteData);
  const coverage = await run(...args, "--baseline-sha256", digest(incompleteData));
  assert.equal(coverage.code, 1);
  assert.match(coverage.payload.error, /does not cover every pilot task/u);
});
