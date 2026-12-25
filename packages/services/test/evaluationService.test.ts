// Evaluations on the Local Host (specs/evaluations.md): the results database, recording a run from
// `orvlet eval --json` lines, crashes, cancellation, one run per workspace and remote refusal.
// A fake CLI stands in for `orvlet eval`.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { EvaluationResult } from "@orvlet/shared/evaluations";
import {
  createEvaluationService,
  removeEvaluationRunWorktrees,
} from "../src/evaluations/evaluationService.js";
import { EvaluationResultsRepo } from "../src/evaluations/evaluationResultsRepo.js";
import { deriveEvaluationCliCommand } from "../src/evaluations/evaluationCliCommand.js";

const FAKE_CLI = `
const args = process.argv.slice(1);
const out = (line) => process.stdout.write(JSON.stringify(line) + "\\n");
const value = (flag) => args[args.indexOf(flag) + 1];
if (args.includes("--list")) {
  out({ type: "cases", cases: [{ name: "a", file: "evals/a.yaml", prompt: "p", assertions: [{ type: "command", run: "true" }] }], problems: [{ file: "evals/bad.yaml", message: "prompt: Required" }] });
  process.exit(0);
}
const mode = process.env.FAKE_EVAL_MODE;
const runId = value("--run-id");
out({ type: "run-started", runId, startedAt: 1, cases: ["a"], models: ["m/x"], parallel: false });
const result = (status) => ({ caseName: "a", caseFile: "evals/a.yaml", model: "m/x", status, durationMs: 5, inputTokens: 1, outputTokens: 2, totalTokens: 3, costUsd: null, sessionId: "sess_1", transcriptPath: "/t.jsonl", assertions: [{ description: "command exits 0: true", passed: status === "passed" }] });
if (mode === "crash") { out({ type: "result", result: result("failed") }); process.stderr.write("disk full\\n"); process.exit(3); }
if (mode === "hang") {
  process.on("SIGTERM", () => { out({ type: "result", result: result("cancelled") }); out({ type: "run-finished", runId, finishedAt: 9, passed: 0, total: 1, cancelled: true }); process.exit(1); });
  setInterval(() => {}, 1000);
} else {
  out({ type: "result", result: result("passed") });
  out({ type: "run-finished", runId, finishedAt: 9, passed: 1, total: 1, cancelled: false });
}
`;

async function withService(
  t: test.TestContext,
  mode: string,
  run: (service: ReturnType<typeof createEvaluationService>, dbPath: string) => Promise<void>,
) {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-evaluation-service-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const dbPath = join(dir, "evaluations.sqlite");
  const service = createEvaluationService({
    dbPath,
    baseEnv: { ...process.env, FAKE_EVAL_MODE: mode },
    resolveCliCommand: async () => ({ file: process.execPath, args: ["-e", FAKE_CLI] }),
  });
  try {
    await run(service, dbPath);
  } finally {
    service.disposeAll();
  }
}

function waitForRun(service: ReturnType<typeof createEvaluationService>, runId: string) {
  return new Promise<void>((resolveWait, reject) => {
    const timer = setTimeout(() => reject(new Error("run did not end")), 15_000);
    const check = async () => {
      const run = await service.getRun({ runId });
      if (run && run.status !== "running") {
        clearTimeout(timer);
        subscription.dispose();
        resolveWait();
      }
    };
    const subscription = service.onDidChangeRun(() => void check());
    void check();
  });
}

test("the CLI invocation reuses the agent command without its protocol arguments", () => {
  assert.deepEqual(
    deriveEvaluationCliCommand({
      command: "/Electron",
      args: ["/app/orvlet.cjs", "app-server", "--stdio", "--surface", "desktop"],
      env: { ELECTRON_RUN_AS_NODE: "1" },
    }),
    { file: "/Electron", args: ["/app/orvlet.cjs"], env: { ELECTRON_RUN_AS_NODE: "1" } },
  );
  assert.throws(() => deriveEvaluationCliCommand({ command: "/custom", args: ["serve"] }), /custom agent command/);
  assert.throws(() => deriveEvaluationCliCommand(null), /not configured/);
});

test("cases come from the CLI's --list --json line", async (t) => {
  await withService(t, "pass", async (service) => {
    const listed = await service.listCases({ workspacePath: tmpdir() });
    assert.deepEqual(listed.cases.map((entry) => entry.name), ["a"]);
    assert.equal(listed.problems[0]?.file, "evals/bad.yaml");
  });
});

test("a run is recorded from the result lines and finishes", async (t) => {
  await withService(t, "pass", async (service) => {
    const started = await service.startRun({ workspacePath: tmpdir(), cases: ["a"], models: ["m/x"], parallel: false });
    assert.equal(started.status, "running");
    await waitForRun(service, started.runId);
    const run = await service.getRun({ runId: started.runId });
    assert.equal(run?.status, "finished");
    assert.equal(run?.passed, 1);
    assert.equal(run?.results[0]?.transcriptPath, "/t.jsonl");
    const runs = await service.listRuns({ workspacePath: tmpdir() });
    assert.equal(runs[0]?.runId, started.runId);
  });
});

test("a crash keeps the results received and records the error", async (t) => {
  await withService(t, "crash", async (service) => {
    const started = await service.startRun({ workspacePath: tmpdir(), cases: ["a"], models: ["m/x"], parallel: false });
    await waitForRun(service, started.runId);
    const run = await service.getRun({ runId: started.runId });
    assert.equal(run?.status, "error");
    assert.match(run?.error ?? "", /disk full/);
    assert.equal(run?.results.length, 1);
  });
});

test("cancel ends the run as cancelled; one run per workspace; remote projects are refused", async (t) => {
  await withService(t, "hang", async (service) => {
    const started = await service.startRun({ workspacePath: tmpdir(), cases: ["a"], models: ["m/x"], parallel: false });
    await assert.rejects(
      service.startRun({ workspacePath: tmpdir(), cases: ["a"], models: ["m/x"], parallel: false }),
      /already running/,
    );
    // Let the fake CLI install its signal handler first.
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 500));
    await service.cancelRun({ runId: started.runId });
    await waitForRun(service, started.runId);
    assert.equal((await service.getRun({ runId: started.runId }))?.status, "cancelled");
    await assert.rejects(
      service.listCases({ workspacePath: "/w", workspaceIdentity: "remote:ssh:host:/w" }),
      /this Mac only/,
    );
    await assert.rejects(
      service.startRun({ workspacePath: tmpdir(), cases: [], models: ["m/x"], parallel: false }),
      /at least one case/,
    );
  });
});

test("the results database: migration ledger, abandoned runs of dead Hosts only", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-evaluation-repo-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const repo = new EvaluationResultsRepo(join(dir, "e.sqlite"));
  repo.insertRun({ runId: "r1", workspaceKey: "/p", workspacePath: "/p", startedAt: 1, cases: ["a"], models: ["m/x"], parallel: true });
  const result: EvaluationResult = {
    caseName: "a",
    caseFile: "evals/a.yaml",
    model: "m/x",
    status: "failed",
    durationMs: 10,
    inputTokens: null,
    outputTokens: null,
    totalTokens: null,
    costUsd: 0.5,
    sessionId: null,
    transcriptPath: null,
    assertions: [{ description: "d", passed: false, detail: "why" }],
    error: "boom",
  };
  repo.addResult("r1", result);
  assert.equal(repo.markAbandonedRuns(5, () => true).length, 0);
  assert.deepEqual(repo.markAbandonedRuns(5, () => false), [{ runId: "r1", workspacePath: "/p" }]);
  const run = repo.getRun("r1");
  assert.equal(run?.status, "error");
  assert.equal(run?.parallel, true);
  assert.deepEqual(run?.results[0], result);
  repo.close();
  // Reopening keeps the data and the migration ledger.
  const reopened = new EvaluationResultsRepo(join(dir, "e.sqlite"));
  assert.equal(reopened.listRuns("/p")[0]?.total, 1);
  reopened.close();
});

test("two concurrent starts in one project admit only one run", async (t) => {
  await withService(t, "hang", async (service) => {
    const workspacePath = await mkdtemp(join(tmpdir(), "orvlet-evaluation-concurrent-"));
    t.after(() => rm(workspacePath, { recursive: true, force: true }));
    const request = { workspacePath, cases: ["a"], models: ["m/x"], parallel: false };
    const outcomes = await Promise.allSettled([service.startRun(request), service.startRun(request)]);
    const started = outcomes.filter((outcome) => outcome.status === "fulfilled");
    assert.equal(started.length, 1, JSON.stringify(outcomes.map((outcome) => outcome.status)));
    const rejected = outcomes.find((outcome) => outcome.status === "rejected");
    assert.match(String((rejected as PromiseRejectedResult).reason), /already running/);
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 500));
    const runId = (started[0] as PromiseFulfilledResult<{ runId: string }>).value.runId;
    await service.cancelRun({ runId });
    await waitForRun(service, runId);
  });
});

test("a run left by a live Host of another window blocks a second run of the project", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-evaluation-other-host-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const repo = new EvaluationResultsRepo(join(dir, "e.sqlite"));
  const base = { workspaceKey: "/p", workspacePath: "/p", startedAt: 1, cases: ["a"], models: ["m/x"], parallel: false };
  assert.equal(repo.insertRunIfProjectIdle({ ...base, runId: "r1" }, () => true), true);
  assert.equal(repo.insertRunIfProjectIdle({ ...base, runId: "r2" }, () => true), false);
  // A running row without a live owner does not block.
  assert.equal(repo.insertRunIfProjectIdle({ ...base, runId: "r3" }, () => false), true);
  assert.equal(repo.getRun("r2"), null);
  repo.close();
});

test("a database failure while recording a result fails the run instead of crashing the Host", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-evaluation-dbfail-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const warnings: unknown[] = [];
  const onUncaught = (error: unknown) => warnings.push(error);
  process.on("uncaughtException", onUncaught);
  t.after(() => process.off("uncaughtException", onUncaught));
  const original = EvaluationResultsRepo.prototype.addResult;
  EvaluationResultsRepo.prototype.addResult = () => {
    throw new Error("database is locked");
  };
  t.after(() => {
    EvaluationResultsRepo.prototype.addResult = original;
  });
  const service = createEvaluationService({
    dbPath: join(dir, "evaluations.sqlite"),
    baseEnv: { ...process.env, FAKE_EVAL_MODE: "ok" },
    resolveCliCommand: async () => ({ file: process.execPath, args: ["-e", FAKE_CLI] }),
  });
  try {
    const started = await service.startRun({ workspacePath: dir, cases: ["a"], models: ["m/x"], parallel: false });
    await waitForRun(service, started.runId);
    const run = await service.getRun({ runId: started.runId });
    assert.equal(run?.status, "error");
    assert.match(run?.error ?? "", /could not be saved: database is locked/);
    assert.deepEqual(warnings, []);
  } finally {
    service.disposeAll();
  }
});

test("worktrees a crashed run left behind are removed by the Host", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "orvlet-evaluation-worktrees-")));
  const externalWorktreeRoot = await mkdtemp(join(tmpdir(), "orvlet-eval-worktrees-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  t.after(() => rm(externalWorktreeRoot, { recursive: true, force: true }));
  const project = join(root, "project");
  await mkdir(project);
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: project, stdio: "pipe", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" } });
  git("init", "-q");
  await writeFile(join(project, "a.txt"), "a\n");
  git("add", ".");
  git("-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "-m", "init");
  const leaked = join(externalWorktreeRoot, "eval-worktrees", "eval_run1", "1");
  const other = join(externalWorktreeRoot, "eval-worktrees", "eval_run2", "1");
  git("worktree", "add", "--detach", leaked, "HEAD");
  git("worktree", "add", "--detach", other, "HEAD");
  assert.equal(await removeEvaluationRunWorktrees(project, "eval_run1"), 1);
  assert.equal(existsSync(leaked), false);
  assert.equal(existsSync(join(externalWorktreeRoot, "eval-worktrees", "eval_run1")), false);
  assert.equal(existsSync(externalWorktreeRoot), true, "another run's worktree keeps the shared test root");
  const listing = git("worktree", "list", "--porcelain").toString();
  assert.doesNotMatch(listing, /eval_run1/);
  assert.match(listing, /eval_run2/, "another run's worktree is kept");
  assert.equal(await removeEvaluationRunWorktrees(project, "eval_run2"), 1);
  assert.equal(existsSync(other), false);
  assert.equal(existsSync(externalWorktreeRoot), false, "the empty generated temporary root is removed");
});
