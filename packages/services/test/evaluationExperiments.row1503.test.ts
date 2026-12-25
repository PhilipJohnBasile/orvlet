// Run with: pnpm exec tsx --test packages/services/test/evaluationExperiments.row1503.test.ts
// Settings → Evaluations → Prompt experiments on the Local Host (specs/trace-evaluation-experiments.md):
// listing experiment files and reports, one experiment per project, validated --json lines,
// cancellation and remote refusal. A fake CLI stands in for `orvlet eval --experiment`.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createEvaluationService } from "../src/evaluations/evaluationService.js";

const SHA = "a".repeat(64);
const FAKE_CLI = `
const fs = require("fs");
const args = process.argv.slice(1);
const value = (flag) => args[args.indexOf(flag) + 1];
const out = (line) => process.stdout.write(JSON.stringify({ protocol: 1, ...line }) + "\\n");
fs.writeFileSync(process.env.FAKE_ARGS_FILE, JSON.stringify(args));
const report = value("--out");
const finish = (cancelled) => {
  const counts = { trajectories: 1, successesWithinBudget: cancelled ? 0 : 1, falseCompletionClaims: 0, invalid: 0, pricedCostUsd: 0.01 };
  const body = { format: "orvlet.trace-experiment", name: "exp", createdAt: "2026-10-11T12:00:00.000Z", cancelled, excluded: [{ case: "x", reason: "contamination" }],
    summary: { "m/x": { baseline: counts, candidate: counts } }, paired: { candidateWins: 0, baselineWins: 0, ties: 1 }, reportSha256: "${SHA}" };
  fs.writeFileSync(report, JSON.stringify(body));
  out({ type: "experiment-finished", report, reportSha256: "${SHA}", cancelled, exitCode: cancelled ? 1 : 0, summary: { "m/x": { baseline: counts, candidate: counts } }, paired: body.paired });
  process.exit(cancelled ? 1 : 0);
};
out({ type: "experiment-started", name: "exp", experimentSha256: "${SHA}", corpusSha256: "${SHA}", models: ["m/x"], heldOut: 1, excluded: [], plannedTrajectories: 2, leakageWarnings: [] });
const trajectory = (verifiedSuccess) => out({ type: "trajectory", caseName: "a", model: "m/x", condition: "baseline", repetition: 1, attempt: null, status: verifiedSuccess ? "passed" : "failed",
  verifiedSuccess, invalid: false, rubricPassed: true, withinBudget: true, falseCompletionClaim: false, compactions: 0, totalTokens: 3, costUsd: 0.01, durationMs: 5, transcriptSha256: "${SHA}" });
process.stdout.write("not a protocol line\\n");
trajectory(true);
if (process.env.FAKE_MODE === "hang") {
  process.on("SIGTERM", () => finish(true));
  setInterval(() => {}, 1000);
} else if (process.env.FAKE_MODE === "refuse") {
  out({ type: "error", message: "Leakage between the conditions and the held-out cases.", exitCode: 2 });
  process.exit(2);
} else {
  trajectory(false);
  finish(false);
}
`;

const EXPERIMENT = { name: "exp", heldOut: ["a"], baseline: { id: "b" }, candidate: { id: "c", template: "Check.\n{{prompt}}" }, models: [{ id: "m/x" }] };

async function project(t: test.TestContext) {
  const root = await mkdtemp(join(tmpdir(), "orvlet-experiments-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "evals", "experiments"), { recursive: true });
  await writeFile(join(root, "evals", "experiments", "prompt.json"), JSON.stringify(EXPERIMENT));
  await writeFile(join(root, "evals", "experiments", "broken.json"), "{ not json");
  await writeFile(join(root, "evals", "experiments", "judge.json"), JSON.stringify({ ...EXPERIMENT, judge: { model: "m/x" } }));
  return root;
}

function service(root: string, mode: string) {
  return createEvaluationService({
    dbPath: join(root, "evaluations.sqlite"),
    cleanupAtStartup: false,
    baseEnv: { ...process.env, FAKE_MODE: mode, FAKE_ARGS_FILE: join(root, "args.json") },
    resolveCliCommand: async () => ({ file: process.execPath, args: ["-e", FAKE_CLI] }),
  });
}

async function until<T>(read: () => Promise<T>, done: (value: T) => boolean): Promise<T> {
  const deadline = Date.now() + 15_000;
  for (;;) {
    const value = await read();
    if (done(value)) return value;
    if (Date.now() > deadline) throw new Error("timed out");
    await new Promise((ready) => setTimeout(ready, 50));
  }
}

test("lists experiment files with their problems, runs one and lists its report", async (t) => {
  const root = await project(t);
  const evaluations = service(root, "ok");
  try {
    const listing = await evaluations.listExperiments({ workspacePath: root });
    assert.deepEqual(listing.files.map((file) => [file.file, file.problem === null]), [
      ["evals/experiments/broken.json", false],
      ["evals/experiments/judge.json", false],
      ["evals/experiments/prompt.json", true],
    ]);
    assert.match(listing.files[1]!.problem!, /Model judging is not supported/u);
    assert.deepEqual(listing.files[2]!.conditions, { baseline: "b", candidate: "c" });

    await assert.rejects(evaluations.startExperiment({ workspacePath: root, file: "../outside.json" }), /Choose an experiment file/u);
    await assert.rejects(evaluations.startExperiment({ workspacePath: root, file: "evals/experiments/broken.json" }), /invalid/u);
    await assert.rejects(
      evaluations.startExperiment({ workspacePath: root, workspaceIdentity: "ssh://host/repo", file: "evals/experiments/prompt.json" }),
      /this project is remote/u,
    );

    const started = await evaluations.startExperiment({ workspacePath: root, file: "evals/experiments/prompt.json" });
    const done = await until(() => evaluations.getExperimentRun({ runId: started.runId }), (run) => run?.status !== "running");
    assert.equal(done?.status, "finished");
    assert.equal(done?.plannedTrajectories, 2);
    assert.equal(done?.finishedTrajectories, 2);
    assert.equal(done?.verifiedTrajectories, 1);
    assert.ok(done?.report?.startsWith(join(root, ".orvlet", "evals", "experiment-reports")));
    const args = JSON.parse(await readFile(join(root, "args.json"), "utf8")) as string[];
    assert.deepEqual(args.slice(args.indexOf("eval")), ["eval", "--experiment", join(root, "evals/experiments/prompt.json"), "--json", "--out", done!.report!, "--cwd", root]);

    const after = await evaluations.listExperiments({ workspacePath: root });
    assert.equal(after.reports.length, 1);
    assert.deepEqual(after.reports[0]!.models[0]!.baseline, { trajectories: 1, successesWithinBudget: 1, falseCompletionClaims: 0, invalid: 0, pricedCostUsd: 0.01 });
    assert.equal(after.reports[0]!.excluded, 1);
    assert.equal(after.running, null);
  } finally {
    evaluations.disposeAll();
  }
});

test("one experiment per project; cancel keeps the cancelled report; a refusal is an error", async (t) => {
  const root = await project(t);
  const hanging = service(root, "hang");
  try {
    const started = await hanging.startExperiment({ workspacePath: root, file: "evals/experiments/prompt.json" });
    await until(() => hanging.getExperimentRun({ runId: started.runId }), (run) => (run?.finishedTrajectories ?? 0) >= 1);
    await assert.rejects(hanging.startExperiment({ workspacePath: root, file: "evals/experiments/prompt.json" }), /already running/u);
    assert.equal((await hanging.listExperiments({ workspacePath: root })).running?.runId, started.runId);
    await hanging.cancelExperiment({ runId: started.runId });
    const cancelled = await until(() => hanging.getExperimentRun({ runId: started.runId }), (run) => run?.status !== "running");
    assert.equal(cancelled?.status, "cancelled");
    assert.ok(cancelled?.report, "the cancelled report is still written");
    assert.equal((await hanging.listExperiments({ workspacePath: root })).reports[0]?.cancelled, true);
  } finally {
    hanging.disposeAll();
  }
  const refusing = service(root, "refuse");
  try {
    const started = await refusing.startExperiment({ workspacePath: root, file: "evals/experiments/prompt.json" });
    const refused = await until(() => refusing.getExperimentRun({ runId: started.runId }), (run) => run?.status !== "running");
    assert.equal(refused?.status, "error");
    assert.match(refused?.error ?? "", /Leakage/u);
  } finally {
    refusing.disposeAll();
  }
});
