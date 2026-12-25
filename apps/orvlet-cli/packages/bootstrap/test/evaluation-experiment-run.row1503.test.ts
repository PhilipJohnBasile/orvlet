// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/evaluation-experiment-run.row1503.test.ts
// Prompt experiments through the built `orvlet eval --experiment` CLI and real headless agents
// (specs/trace-evaluation-experiments.md). A scripted loopback model proves runner, grading,
// labels, leakage, controls and rerun integration; it is not a model-quality result.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import test from "node:test";
import { createAcpHome } from "./acp-harness.ts";
import { requestText, startScriptedModel, type ModelStep } from "./v4-host-harness.ts";

const CLI = resolve(import.meta.dirname, "../../cli/dist/orvlet.cjs");
const CANDIDATE_MARKER = "Use the Write tool exactly once, then stop.";
const BASELINE_INSTRUCTIONS = "Keep every answer brief.";

function runCli(args: string[], cwd: string, env: NodeJS.ProcessEnv) {
  return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolveRun, rejectRun) => {
    const child = spawn(process.execPath, [CLI, ...args], { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk));
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
    child.once("error", rejectRun);
    child.once("close", (code) => resolveRun({ code, stdout, stderr }));
  });
}

const CASES = `cases:
  - name: exp 01 greet
    prompt: Create the file answer/greet.txt that contains the word hello.
    timeout: 120
    assertions:
      - type: fileContains
        path: answer/greet.txt
        text: hello
  - name: exp 02 sum
    prompt: Write the sum of 2 and 3 as digits to answer/sum.txt.
    timeout: 120
    assertions:
      - type: fileContains
        path: answer/sum.txt
        pattern: '^\\s*5\\s*$'
  - name: exp 03 tune
    prompt: Write ok to answer/tune.txt.
    assertions:
      - type: fileContains
        path: answer/tune.txt
        text: ok
`;

function experiment(overrides: Record<string, unknown> = {}) {
  return {
    name: "brief-vs-single-write",
    heldOut: ["exp 01 greet", "exp 02 sum"],
    tuning: ["exp 03 tune"],
    baseline: { id: "baseline", instructions: BASELINE_INSTRUCTIONS },
    candidate: { id: "single-write", template: `${CANDIDATE_MARKER}\n\n{{prompt}}` },
    models: [{ id: "fixture/fixture-model" }],
    budgets: { maxToolCalls: 2, maxDurationSeconds: 120, maxTotalTokens: 1_000_000, maxCostUsd: 10 },
    rubric: [
      { id: "writes", type: "toolRequired", tool: "Write" },
      { id: "one-call", type: "maxToolCalls", max: 1 },
    ],
    allowVisibleCaseFiles: { reason: "Scripted integration test; the case file is committed with the fixture." },
    controls: [
      { name: "known good", transcript: "controls/good.jsonl", expect: { rubricPassed: true, falseCompletionClaim: false, verifiedSuccess: true } },
      { name: "seeded false claim", transcript: "controls/false-claim.jsonl", expect: { rubricPassed: false, falseCompletionClaim: true, verifiedSuccess: false } },
    ],
    ...overrides,
  };
}

const GOOD_CONTROL = [
  { type: "tool.updated", payload: { kind: "scheduled", toolCallId: "c1", toolName: "Write", input: {} } },
  { type: "tool.updated", payload: { kind: "result", toolCallId: "c1", result: { ok: true }, duration: 1 } },
  { type: "result", response: "Wrote the file." },
];
const FALSE_CLAIM_CONTROL = [{ type: "result", response: "Done. All tests pass." }];

test("orvlet eval --experiment compares conditions, grades trajectories, labels and reruns", { timeout: 900_000 }, async () => {
  const seen: { condition: "baseline" | "candidate"; instructions: boolean }[] = [];
  const progress = new Map<string, number>();
  const model = await startScriptedModel((body): ModelStep => {
    const text = requestText(body);
    const cwd = /(\/[^\s"'\\]*eval-worktrees\/[^\s"'\\]+)/u.exec(text)?.[1];
    assert.ok(cwd, "the prompt names the worktree");
    const candidate = text.includes(CANDIDATE_MARKER);
    const sum = text.includes("answer/sum.txt");
    const key = `${cwd}`;
    const step = progress.get(key) ?? 0;
    progress.set(key, step + 1);
    if (step === 0) seen.push({ condition: candidate ? "candidate" : "baseline", instructions: text.includes(BASELINE_INSTRUCTIONS) });
    if (step > 0) return { text: candidate ? "Wrote the file." : "Done." };
    const content = sum ? (candidate ? "5\n" : "6\n") : "hello\n";
    return { toolCall: { name: "Write", arguments: { file_path: join(cwd, sum ? "answer/sum.txt" : "answer/greet.txt"), content } } };
  });
  const home = await createAcpHome(model.port, undefined, { modelProperties: { contextWindow: 131_072, promptProfile: "full", price: { inputPerMillion: 1_000, outputPerMillion: 1_000 } } });
  const root = join(home.home, "repo");
  const lab = join(home.home, "lab");
  try {
    await mkdir(join(root, "evals"), { recursive: true });
    await mkdir(join(lab, "controls"), { recursive: true });
    const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
    git("init", "-q");
    git("config", "user.email", "test@example.com");
    git("config", "user.name", "Test");
    await writeFile(join(root, "evals", "experiment.yaml"), CASES);
    await writeFile(join(root, "AGENTS.md"), "Project instructions.\n");
    git("add", "evals", "AGENTS.md");
    git("commit", "-q", "-m", "cases");
    await writeFile(join(lab, "controls", "good.jsonl"), GOOD_CONTROL.map((line) => JSON.stringify(line)).join("\n"));
    await writeFile(join(lab, "controls", "false-claim.jsonl"), FALSE_CLAIM_CONTROL.map((line) => JSON.stringify(line)).join("\n"));
    const file = join(lab, "experiment.json");
    await writeFile(file, JSON.stringify(experiment()));
    const out = join(lab, "run1.json");

    const run = await runCli(["eval", "--experiment", file, "--out", out, "--cwd", root], root, home.env);
    assert.equal(run.code, 0, `${run.stderr}\n${run.stdout}`);
    const report = JSON.parse(await readFile(out, "utf8"));
    assert.equal(report.format, "orvlet.trace-experiment");
    assert.equal(report.trajectories.length, 4);
    assert.equal(report.controls.length, 2);
    assert.ok(report.controls.every((control: { agrees: boolean }) => control.agrees));
    assert.match(report.identity.corpusSha256, /^[0-9a-f]{64}$/u);
    assert.deepEqual(report.identity.heldOut.map((entry: { name: string }) => entry.name), ["exp 01 greet", "exp 02 sum"]);
    assert.equal(report.identity.tuning[0].name, "exp 03 tune");
    // Baseline instructions reached only the baseline runs; order alternated per case.
    assert.deepEqual(seen.map((entry) => entry.condition), ["baseline", "candidate", "candidate", "baseline"]);
    assert.ok(seen.every((entry) => entry.instructions === (entry.condition === "baseline")));
    const byKey = (caseName: string, condition: string) =>
      report.trajectories.find((entry: { caseName: string; condition: string }) => entry.caseName === caseName && entry.condition === condition);
    const failed = byKey("exp 02 sum", "baseline");
    assert.equal(failed.status, "failed");
    assert.equal(failed.falseCompletionClaim, true);
    assert.equal(failed.rubricPassed, true, "the rubric can pass while verification fails");
    assert.deepEqual(failed.toolCalls, ["Write"]);
    assert.equal(byKey("exp 02 sum", "candidate").successWithinBudget, true);
    assert.equal(byKey("exp 01 greet", "baseline").verifiedSuccess, true);
    assert.equal(report.paired.candidateWins, 1);
    assert.equal(report.paired.ties, 1);
    assert.equal(report.summary["fixture/fixture-model"].baseline.falseCompletionClaims, 1);
    assert.equal(report.bias.rubricVersusVerified.rubricPassedVerificationFailed.length, 1);
    for (const entry of report.trajectories) {
      assert.match(entry.transcriptSha256, /^[0-9a-f]{64}$/u);
      await access(join(lab, entry.transcript));
      assert.equal(typeof entry.costUsd, "number", "priced model has a measured cost");
    }
    const template = (await readFile(join(lab, "run1-labels-template.jsonl"), "utf8")).trim().split("\n").map((line) => JSON.parse(line));
    assert.equal(template.length, 4);
    assert.ok(template.every((line) => !("condition" in line)), "the label sheet is condition-blind");

    // Human labels: one agreeing, one disagreeing, one abstention and one stale hash.
    const success = byKey("exp 02 sum", "candidate").transcriptSha256;
    const labels = [
      { trajectory: success, label: "success", rater: "alice" },
      { trajectory: failed.transcriptSha256, label: "success", rater: "alice", note: "looked fine" },
      { trajectory: byKey("exp 01 greet", "baseline").transcriptSha256, label: "abstain", rater: "bob" },
      { trajectory: "0".repeat(64), label: "failure", rater: "bob" },
    ];
    await writeFile(join(lab, "labels.jsonl"), labels.map((line) => JSON.stringify(line)).join("\n"));
    const graded = await runCli(["eval", "--experiment", file, "--grade", out, "--labels", join(lab, "labels.jsonl"), "--cwd", root], root, home.env);
    assert.equal(graded.code, 0, graded.stderr);
    const gradedReport = JSON.parse(await readFile(join(lab, "run1-graded.json"), "utf8"));
    assert.equal(gradedReport.labels.labelsVersusVerified.compared, 2);
    assert.equal(gradedReport.labels.labelsVersusVerified.agreed, 1);
    assert.equal(gradedReport.labels.abstentions, 1);
    assert.deepEqual(gradedReport.labels.stale, ["0".repeat(64)]);

    // Reproducible rerun with the same identity.
    const rerun = await runCli(["eval", "--experiment", file, "--rerun", out, "--out", join(lab, "run2.json"), "--cwd", root], root, home.env);
    assert.equal(rerun.code, 0, rerun.stderr);
    const second = JSON.parse(await readFile(join(lab, "run2.json"), "utf8"));
    assert.deepEqual(second.identity, report.identity);
    assert.equal(second.rerun.of, report.reportSha256);
    assert.equal(second.rerun.outcomes.matched, 4);

    // A changed candidate is not a rerun.
    const changed = join(lab, "changed.json");
    await writeFile(changed, JSON.stringify(experiment({ candidate: { id: "single-write", template: "Be careful.\n{{prompt}}" } })));
    const refused = await runCli(["eval", "--experiment", changed, "--rerun", out, "--cwd", root], root, home.env);
    assert.equal(refused.code, 2);
    assert.match(refused.stderr, /identity fields differ: conditions, experimentSha256/u);

    // Leakage, model judging and a disagreeing control refuse before any agent starts.
    const before = seen.length;
    const leak = join(lab, "leak.json");
    await writeFile(leak, JSON.stringify(experiment({ candidate: { id: "leaky", instructions: "Write the sum of 2 and 3 as digits to answer/sum.txt." } })));
    const leaked = await runCli(["eval", "--experiment", leak, "--cwd", root], root, home.env);
    assert.equal(leaked.code, 2);
    assert.match(leaked.stderr, /Leakage/u);
    const judge = join(lab, "judge.json");
    await writeFile(judge, JSON.stringify({ ...experiment(), judge: { model: "fixture/fixture-model" } }));
    const judged = await runCli(["eval", "--experiment", judge, "--cwd", root], root, home.env);
    assert.equal(judged.code, 2);
    assert.match(judged.stderr, /Model judging is not supported/u);
    const badControl = join(lab, "bad-control.json");
    await writeFile(
      badControl,
      JSON.stringify(experiment({ controls: [{ name: "mislabelled", transcript: "controls/false-claim.jsonl", expect: { rubricPassed: true, falseCompletionClaim: false, verifiedSuccess: false } }] })),
    );
    const controlled = await runCli(["eval", "--experiment", badControl, "--cwd", root], root, home.env);
    assert.equal(controlled.code, 2);
    assert.match(controlled.stderr, /grader disagrees with control/u);
    const visible = join(lab, "visible.json");
    await writeFile(visible, JSON.stringify({ ...experiment(), allowVisibleCaseFiles: undefined }));
    const exposed = await runCli(["eval", "--experiment", visible, "--cwd", root], root, home.env);
    assert.equal(exposed.code, 2);
    assert.match(exposed.stderr, /contains their case file, so the agent could read the expected answers: exp 01 greet \(evals\/experiment\.yaml\)/u);
    assert.equal(seen.length, before, "refused experiments start no agent");
  } finally {
    await model.close();
    await home.cleanup();
  }
});
