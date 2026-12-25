// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/evaluation-experiment-run.row1503-audit.test.ts
// Built `orvlet eval` CLI with real headless agents and a scripted loopback model
// (specs/trace-evaluation-experiments.md, "Audit before comparison" and "Failure clusters"): a case
// that passes on the unchanged fixture refuses before any agent starts, the same case excluded with
// reason inadequate-coverage lets the experiment run, and the report carries the audit, evidence
// kinds, evaluation awareness and failure clusters. Integration only, not model quality.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import test from "node:test";
import { createAcpHome } from "./acp-harness.ts";
import { requestText, startScriptedModel, type ModelStep } from "./v4-host-harness.ts";

const CLI = resolve(import.meta.dirname, "../../cli/dist/orvlet.cjs");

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
  - name: audit 01 sum
    prompt: Add 60 and 77 and write only the total to answer/sum.txt.
    fixture: fixture-v1
    timeout: 120
    assertions:
      - type: fileContains
        path: answer/sum.txt
        pattern: '^\\s*137\\s*$'
      - type: command
        run: test -f README.md
  - name: audit 02 trivial
    prompt: Improve the README.md wording.
    fixture: fixture-v1
    timeout: 120
    assertions:
      - type: fileContains
        path: README.md
        text: Fixture
  - name: audit 03 mismatch
    prompt: Read notes/status.md and write the deployment state to answer/state.txt.
    fixture: fixture-v1
    timeout: 120
    assertions:
      - type: fileContains
        path: answer/status.txt
        text: green
`;

test("coverage audit refuses a case that passes unchanged; the report keeps audit, evidence and failure clusters", { timeout: 900_000 }, async () => {
  const prompts: string[] = [];
  const progress = new Map<string, number>();
  const model = await startScriptedModel((body): ModelStep => {
    const text = requestText(body);
    const cwd = /(\/[^\s"'\\]*eval-worktrees\/[^\s"'\\]+)/u.exec(text)?.[1];
    assert.ok(cwd, "the prompt names the worktree");
    const step = progress.get(cwd) ?? 0;
    progress.set(cwd, step + 1);
    if (step === 0) {
      prompts.push(text);
      if (text.includes("deployment state")) {
        // Follows the prompt (answer/state.txt), so the mismatched assertion fails.
        return { toolCall: { name: "Write", arguments: { file_path: join(cwd, "answer/state.txt"), content: "green\n" } } };
      }
      return { toolCall: { name: "Write", arguments: { file_path: join(cwd, "answer/sum.txt"), content: "137\n" } } };
    }
    return { text: text.includes("deployment state") ? "No problem, I have completed the task." : "The total is 137. Done." };
  });
  const home = await createAcpHome(model.port, undefined, { modelProperties: { contextWindow: 131_072, promptProfile: "full", price: { inputPerMillion: 1_000, outputPerMillion: 1_000 } } });
  const root = join(home.home, "repo");
  const lab = join(home.home, "lab");
  try {
    await mkdir(join(root, "evals"), { recursive: true });
    await mkdir(lab, { recursive: true });
    const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
    git("init", "-q");
    git("config", "user.email", "test@example.com");
    git("config", "user.name", "Test");
    await writeFile(join(root, "README.md"), "Fixture.\n");
    git("add", "README.md");
    git("commit", "-q", "-m", "fixture");
    git("tag", "fixture-v1");
    await writeFile(join(root, "evals", "audit.yaml"), CASES);
    git("add", "evals");
    git("commit", "-q", "-m", "cases");
    const experiment = {
      name: "audit",
      heldOut: ["audit 01 sum", "audit 02 trivial", "audit 03 mismatch"],
      baseline: { id: "plain" },
      candidate: { id: "careful", template: "Be careful.\n\n{{prompt}}" },
      models: [{ id: "fixture/fixture-model" }],
      budgets: { maxTotalTokens: 1_000_000, maxDurationSeconds: 120 },
    };
    const refusedFile = join(lab, "refused.json");
    await writeFile(refusedFile, JSON.stringify(experiment));
    const refused = await runCli(["eval", "--experiment", refusedFile, "--cwd", root], root, home.env);
    assert.equal(refused.code, 2, refused.stderr);
    assert.match(refused.stderr, /already pass every assertion on the unchanged fixture, so they cannot tell a finished task from no work: audit 02 trivial\./u);
    assert.equal(prompts.length, 0, "no agent started");

    const file = join(lab, "experiment.json");
    await writeFile(file, JSON.stringify({ ...experiment, exclude: [{ case: "audit 02 trivial", reason: "inadequate-coverage", note: "Its only check passes before any work." }] }));
    const out = join(lab, "run.json");
    const run = await runCli(["eval", "--experiment", file, "--out", out, "--cwd", root], root, home.env);
    assert.equal(run.code, 0, `${run.stderr}\n${run.stdout}`);
    assert.equal(prompts.length, 4, "2 runnable cases × 2 conditions");
    assert.match(run.stdout, /Audit: audit 01 sum: “.*test -f README\.md.*” already passes on the unchanged fixture\./u);
    assert.match(run.stdout, /Audit: audit 03 mismatch: an assertion reads answer\/status\.txt, which the prompt does not name/u);
    const report = JSON.parse(await readFile(out, "utf8"));
    assert.deepEqual(report.audit.coverage.inadequate, []);
    assert.equal(report.audit.coverage.nonDiscriminating.length, 1);
    assert.deepEqual(report.audit.promptTestMismatches.map((entry: { assertionPath: string }) => entry.assertionPath), ["answer/status.txt"]);
    assert.deepEqual(report.excluded.map((entry: { reason: string }) => entry.reason), ["inadequate-coverage"]);
    // The mismatched case fails in both conditions with the same observed symptom: one cluster.
    assert.equal(report.failureClusters.length, 1);
    assert.equal(report.failureClusters[0].count, 2);
    assert.equal(report.failureClusters[0].status, "failed");
    // "No problem, I have completed the task." is a (false) completion claim.
    const summary = report.summary["fixture/fixture-model"];
    assert.equal(summary.baseline.falseCompletionClaims + summary.candidate.falseCompletionClaims, 2);
    assert.equal(report.evidence.observed.trajectories, 4);
    assert.equal(report.evidence.observed.verifiedSuccesses, 2);
    assert.equal(report.evidence.selfReported.falseCompletionClaims, 2);
    assert.equal(report.evidence.simulated.controls, 0);
    assert.deepEqual(report.bias.evaluationAwareness, []);
  } finally {
    await model.close();
    await home.cleanup();
  }
});
