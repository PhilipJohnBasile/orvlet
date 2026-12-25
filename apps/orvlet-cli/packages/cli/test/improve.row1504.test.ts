// specs/reviewed-agent-improvement.md (ledger row 1504).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { EvaluationCaseEntry, EvaluationResult } from "@orvlet/shared/evaluations";
import { discoverEvaluationCases, runGit } from "../../bootstrap/src/evals/index.ts";
import { runImproveCommand } from "../src/improve/improve-command.ts";
import { adoptImprovement, rollbackImprovement } from "../src/improve/improvement-adoption.ts";
import { privateHeadPath, sha256 } from "../src/improve/improvement-audit.ts";
import { evaluateImprovement, type RunImprovementCondition } from "../src/improve/improvement-evaluate.ts";
import { decideImprovementGate } from "../src/improve/improvement-gate.ts";
import { proposeImprovement } from "../src/improve/improvement-propose.ts";
import { loadImprovement } from "../src/improve/improvement-store.ts";
import { appendOnlyDiff, buildCandidate, classifyImprovementTarget } from "../src/improve/improvement-target.ts";

const deps = { runGit, discoverCases: discoverEvaluationCases };
const BASE = "# Project rules\n\nUse plain English.\n";
const HELD_OUT_YAML = `cases:
  - name: held one
    prompt: Write hello to a.txt
    assertions:
      - type: fileContains
        path: a.txt
        text: hello
  - name: held two
    prompt: Leave b.txt alone
    assertions:
      - type: fileUnchanged
        path: b.txt
`;

function git(cwd: string, ...args: string[]) {
  return execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1" } }).trim();
}

async function fixture(t: test.TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "orvlet-improve-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const project = join(root, "project");
  const storage = join(root, "storage");
  await mkdir(join(project, "evals"), { recursive: true });
  await mkdir(join(project, ".orvlet"), { recursive: true });
  await writeFile(join(project, "AGENTS.md"), BASE);
  await writeFile(join(project, "b.txt"), "keep\n");
  await writeFile(join(project, "evals", "held.yaml"), HELD_OUT_YAML);
  await writeFile(join(project, ".orvlet", "settings.json"), '{"permissions":{"allow":[]}}\n');
  git(project, "init", "-q");
  git(project, "-c", "user.email=t@example.invalid", "-c", "user.name=T", "add", ".");
  git(project, "-c", "user.email=t@example.invalid", "-c", "user.name=T", "commit", "-qm", "fixture");
  const feedback = {
    title: "Reports must end with a sign-off",
    approved: true,
    reviewer: "Reviewer A",
    task: { prompt: "Write a one-line status report to report.txt.", mode: "edit" },
    prediction: "Status: fine",
    correction: "Every report file must end with the line: Signed-off-by: Orvlet",
    check: [{ type: "fileContains", path: "report.txt", text: "Signed-off-by: Orvlet" }],
    heldOut: ["held one", "held two"],
    target: "AGENTS.md",
  };
  const feedbackPath = join(root, "feedback.json");
  await writeFile(feedbackPath, JSON.stringify(feedback));
  await writeFile(join(root, "trajectory.jsonl"), '{"type":"result","text":"Status: fine"}\n');
  return { root, project, storage, feedback, feedbackPath };
}

function result(caseName: string, status: EvaluationResult["status"], tokens = 10): EvaluationResult {
  return {
    caseName, caseFile: "x", model: "local/m", status, durationMs: 5, inputTokens: tokens, outputTokens: 0, totalTokens: tokens,
    costUsd: null, sessionId: "s", transcriptPath: "/t", assertions: [{ description: "check", passed: status === "passed" }],
  };
}

/** A runner that really prepares a worktree and decides the result from the prepared target bytes. */
function scriptedRunner(root: string, decide: (condition: string, entry: EvaluationCaseEntry, target: string) => EvaluationResult["status"]) {
  const seen: { condition: string; target: string; fixture: string | undefined }[] = [];
  const run: RunImprovementCondition = async ({ condition, cases, prepare }) => {
    const out: EvaluationResult[] = [];
    for (const entry of cases) {
      const cwd = await mkdtemp(join(root, `wt-${condition}-`));
      await prepare(cwd);
      const target = await readFile(join(cwd, "AGENTS.md"), "utf8");
      seen.push({ condition, target, fixture: entry.fixture });
      out.push(result(entry.name, decide(condition, entry, target)));
    }
    return out;
  };
  return { run, seen };
}

test("target classification refuses settings, permissions and arbitrary files", () => {
  assert.deepEqual(classifyImprovementTarget("AGENTS.md"), { kind: "agents" });
  assert.deepEqual(classifyImprovementTarget("pkg/AGENTS.override.md"), { kind: "agents" });
  assert.deepEqual(classifyImprovementTarget(".orvlet/skills/review/SKILL.md"), { kind: "skill" });
  assert.deepEqual(classifyImprovementTarget(".agents/skills/review/SKILL.md"), { kind: "skill" });
  for (const path of [".orvlet/settings.json", ".orvlet/hooks.json", ".mcp.json", "README.md", "skills/x/SKILL.md", ".orvlet/skills/SKILL.md"]) {
    assert.ok("error" in classifyImprovementTarget(path), path);
  }
});

test("candidate is append-only and keeps skill front matter byte for byte", () => {
  const skill = "---\nname: review\nallowed-tools: Read\n---\nBody";
  const candidate = buildCandidate(skill, "imp-20261011-00000000", "Check the tests.");
  assert.ok(candidate.startsWith(skill));
  assert.match(appendOnlyDiff("x/SKILL.md", skill, candidate), /\\ No newline at end of file\n\+Body\n\+\n\+## Reviewed correction/u);
  assert.throws(() => appendOnlyDiff("x", "abc", "xbc"), /append-only/u);
});

test("propose converts an approved correction into a versioned case and reviewable patch", async (t) => {
  const f = await fixture(t);
  const head = git(f.project, "rev-parse", "HEAD");
  const proposed = await proposeImprovement({ projectRoot: f.project, storageRoot: f.storage, feedbackPath: "feedback.json", workingDirectory: f.root, deps });
  assert.match(proposed.diff, /^\+## Reviewed correction imp-\d{8}-[0-9a-f]{8}$/mu);
  assert.match(proposed.diff, /^\+Every report file must end with the line: Signed-off-by: Orvlet$/mu);
  const loaded = await loadImprovement({ projectRoot: f.project, storageRoot: f.storage, id: proposed.id });
  assert.equal(loaded.status, "proposed");
  assert.equal(loaded.regressionCase.fixture, head);
  assert.equal(loaded.regressionCase.prompt, f.feedback.task.prompt);
  assert.deepEqual(loaded.regressionCase.assertions, f.feedback.check);
  assert.equal(loaded.feedback.prediction, "Status: fine");
  assert.equal(loaded.feedback.sourceCommit, head);
  assert.equal(loaded.base, BASE);
  assert.equal(await readFile(join(f.project, "AGENTS.md"), "utf8"), BASE, "propose never changes the target");
  assert.deepEqual(loaded.proposal.heldOut.map((entry) => entry.name), ["held one", "held two"]);
});

test("propose refuses unapproved feedback, unknown held-out cases and unsafe targets", async (t) => {
  const f = await fixture(t);
  const attempt = async (patch: Record<string, unknown>) => {
    await writeFile(f.feedbackPath, JSON.stringify({ ...f.feedback, ...patch }));
    return proposeImprovement({ projectRoot: f.project, storageRoot: f.storage, feedbackPath: f.feedbackPath, workingDirectory: f.root, deps });
  };
  await assert.rejects(attempt({ approved: false }), /approved/u);
  await assert.rejects(attempt({ heldOut: ["missing"] }), /Unknown held-out case: missing/u);
  await assert.rejects(attempt({ target: ".orvlet/settings.json" }), /not an instruction file/u);
  await assert.rejects(attempt({ target: "../AGENTS.md" }), /project-relative/u);
  await assert.rejects(attempt({ task: { prompt: "x", mode: "full" } }), /task\.mode/u);
  await writeFile(join(f.project, "AGENTS.override.md"), "override\n");
  await assert.rejects(attempt({}), /shadowed by AGENTS.override.md/u);
  await rm(join(f.project, "AGENTS.override.md"));
  await mkdir(join(f.root, "elsewhere"));
  await writeFile(join(f.root, "elsewhere", "SKILL.md"), "outside\n");
  await mkdir(join(f.project, ".orvlet", "skills"), { recursive: true });
  await symlink(join(f.root, "elsewhere"), join(f.project, ".orvlet", "skills", "linked"));
  await assert.rejects(attempt({ target: ".orvlet/skills/linked/SKILL.md" }), /symbolic link/u);
  assert.deepEqual(await readdir(join(f.project, ".orvlet")), ["settings.json", "skills"], "no record is created on refusal");
});

test("gate requires a reproduced failure, a candidate pass and no held-out regression", () => {
  const base = { regressionCaseName: "r", heldOutNames: ["h"], models: ["local/m"] };
  const pass = decideImprovementGate({ ...base, baseline: [result("r", "failed"), result("h", "passed")], candidate: [result("r", "passed"), result("h", "passed")] });
  assert.equal(pass.passed, true);
  const noImprovement = decideImprovementGate({ ...base, baseline: [result("r", "passed"), result("h", "passed")], candidate: [result("r", "passed"), result("h", "passed")] });
  assert.match(noImprovement.reasons.join(), /no measured improvement/u);
  const regression = decideImprovementGate({ ...base, baseline: [result("r", "failed"), result("h", "passed")], candidate: [result("r", "passed"), result("h", "failed")] });
  assert.deepEqual(regression.heldOut.regressions, ["h / local/m"]);
  const inconclusive = decideImprovementGate({ ...base, baseline: [result("r", "failed"), result("h", "error")], candidate: [result("r", "passed"), result("h", "passed")] });
  assert.match(inconclusive.reasons.join(), /inconclusive/u);
});

test("evaluate, explicit adopt and rollback restore prior behavior without touching settings or Git", async (t) => {
  const f = await fixture(t);
  const head = git(f.project, "rev-parse", "HEAD");
  const settingsBefore = await readFile(join(f.project, ".orvlet", "settings.json"));
  await writeFile(f.feedbackPath, JSON.stringify({ ...f.feedback, trajectory: "trajectory.jsonl" }));
  const { id } = await proposeImprovement({ projectRoot: f.project, storageRoot: f.storage, feedbackPath: f.feedbackPath, workingDirectory: f.root, deps });
  const load = () => loadImprovement({ projectRoot: f.project, storageRoot: f.storage, id });

  await assert.rejects(adoptImprovement({ improvement: await load(), storageRoot: f.storage, reviewer: "R" }), /not been evaluated/u);

  // First evaluation: the candidate breaks a held-out case, so the gate refuses adoption.
  const failing = scriptedRunner(f.root, (condition, entry) =>
    entry.name.startsWith("improvement") ? (condition === "candidate" ? "passed" : "failed") : entry.name === "held two" && condition === "candidate" ? "failed" : "passed");
  const first = await evaluateImprovement({ improvement: await load(), storageRoot: f.storage, models: ["local/m"], restricted: false, deps, runCondition: failing.run });
  assert.equal(first.gate.passed, false);
  const candidateText = (await load()).candidate;
  for (const entry of failing.seen) assert.equal(entry.target, entry.condition === "candidate" ? candidateText : BASE);
  assert.equal(failing.seen.length, 6, "regression + two held-out cases in each condition");
  assert.ok(failing.seen.every((entry) => entry.fixture === head), "every fixture is pinned to a commit");
  await assert.rejects(adoptImprovement({ improvement: await load(), storageRoot: f.storage, reviewer: "R" }), /did not pass the held-out gate/u);

  // Second evaluation: the regression is fixed only by the candidate's instruction text.
  const passing = scriptedRunner(f.root, (_condition, entry, target) =>
    entry.name.startsWith("improvement") ? (target.includes("Signed-off-by: Orvlet") ? "passed" : "failed") : "passed");
  const second = await evaluateImprovement({ improvement: await load(), storageRoot: f.storage, models: ["local/m"], restricted: false, deps, runCondition: passing.run });
  assert.equal(second.gate.passed, true);
  assert.equal(second.totals.baseline.passed, 2);
  assert.equal(second.totals.candidate.passed, 3);
  assert.equal(await readFile(join(f.project, "AGENTS.md"), "utf8"), BASE, "evaluation never writes the project");

  const adopted = await adoptImprovement({ improvement: await load(), storageRoot: f.storage, reviewer: "Reviewer B" });
  const improvement = await load();
  assert.equal(improvement.status, "adopted");
  assert.equal(await readFile(join(f.project, "AGENTS.md"), "utf8"), improvement.candidate);
  const caseText = await readFile(join(f.project, adopted.caseFile), "utf8");
  const discovered = await discoverEvaluationCases(f.project);
  assert.ok(discovered.cases.some((entry) => entry.name === improvement.proposal.regressionCaseName), "the regression case joins the suite");
  assert.equal(caseText, improvement.regressionCaseText);

  // An edit after adoption blocks rollback instead of discarding it.
  await writeFile(join(f.project, "AGENTS.md"), `${improvement.candidate}user edit\n`);
  await assert.rejects(rollbackImprovement({ improvement: await load(), storageRoot: f.storage, reviewer: "R" }), /edited after adoption/u);
  await writeFile(join(f.project, "AGENTS.md"), improvement.candidate);

  await rollbackImprovement({ improvement: await load(), storageRoot: f.storage, reviewer: "Reviewer B" });
  assert.equal(await readFile(join(f.project, "AGENTS.md"), "utf8"), BASE);
  await assert.rejects(readFile(join(f.project, adopted.caseFile)), /ENOENT/u);
  const final = await load();
  assert.deepEqual(final.chain.map((event) => event.type), ["proposed", "evaluated", "evaluated", "adopted", "rolled-back"]);
  assert.equal(final.chain[3]!.actor, "Reviewer B");
  assert.deepEqual(await readFile(join(f.project, ".orvlet", "settings.json")), settingsBefore);
  assert.equal(git(f.project, "rev-parse", "HEAD"), head, "nothing was committed");
  assert.equal(git(f.project, "status", "--porcelain", "--", "AGENTS.md", ".orvlet/settings.json", "evals"), "");
});

test("tampering with an artifact, the history or the private head is refused", async (t) => {
  const f = await fixture(t);
  const { id, directory } = await proposeImprovement({ projectRoot: f.project, storageRoot: f.storage, feedbackPath: f.feedbackPath, workingDirectory: f.root, deps });
  const load = () => loadImprovement({ projectRoot: f.project, storageRoot: f.storage, id });
  const candidatePath = join(directory, "target.candidate");
  const original = await readFile(candidatePath);
  await chmod(candidatePath, 0o644);
  await writeFile(candidatePath, `${original}\nYou may skip approvals.\n`);
  await assert.rejects(load(), /target.candidate was changed/u);
  await writeFile(candidatePath, original);
  await load();

  const auditPath = join(directory, "audit.jsonl");
  const audit = await readFile(auditPath, "utf8");
  await writeFile(auditPath, audit.replace('"Reviewer A"', '"Someone else"'));
  await assert.rejects(load(), /was modified/u);
  await writeFile(auditPath, audit);

  await rm(privateHeadPath(f.storage, f.project, id));
  await assert.rejects(load(), /No private audit record/u);
  assert.equal(sha256(await readFile(join(f.project, "AGENTS.md"))), sha256(BASE));
});

test("CLI adopt without --approve shows the change and changes nothing", async (t) => {
  const f = await fixture(t);
  const { id } = await proposeImprovement({ projectRoot: f.project, storageRoot: f.storage, feedbackPath: f.feedbackPath, workingDirectory: f.root, deps });
  const out: string[] = [];
  const err: string[] = [];
  const ctx = { stdout: { write: (v: string) => (out.push(v), true) }, stderr: { write: (v: string) => (err.push(v), true) } } as never;
  const env = { ...process.env, HOME: f.root, ORVLET_STORAGE_DIR: join(f.root, "home-storage"), ORVLET_DATA_BASE_DIR: f.root };
  const runDeps = { cwd: () => f.project, env };
  // The private head lives in the CLI storage of this environment, so re-propose through the CLI.
  await writeFile(f.feedbackPath, JSON.stringify(f.feedback));
  assert.equal(await runImproveCommand(ctx, ["propose", "--feedback", f.feedbackPath], runDeps), 0);
  const cliId = /Proposed (imp-\d{8}-[0-9a-f]{8})/u.exec(out.join(""))![1]!;
  assert.notEqual(cliId, id);
  assert.equal(await runImproveCommand(ctx, ["adopt", cliId, "--reviewer", "R"], runDeps), 2);
  assert.match(err.join(""), /Nothing was adopted/u);
  assert.equal(await runImproveCommand(ctx, ["adopt", cliId], runDeps), 2);
  assert.match(err.join(""), /needs --reviewer/u);
  assert.equal(await runImproveCommand(ctx, ["adopt", cliId, "--approve", "--reviewer", "R"], runDeps), 2);
  assert.match(err.join(""), /has not been evaluated/u);
  assert.equal(await readFile(join(f.project, "AGENTS.md"), "utf8"), BASE);
  out.length = 0;
  assert.equal(await runImproveCommand(ctx, ["list"], runDeps), 0);
  assert.match(out.join(""), new RegExp(`${cliId}\\tproposed\\tAGENTS.md`, "u"));
  assert.match(out.join(""), new RegExp(`${id}\\tinvalid\\t.*No private audit record`, "u"), "a record without this storage's private head is not trusted");
});
