// Run with: pnpm exec tsx --test packages/services/test/boost.test.ts
// specs/multi-agent-commands.md "/boost": validation, the attempt prompt, checks after a completed
// attempt only and one at a time, the comparing review (bounded input, parsing, an ineligible
// recommendation), Review again, Stop all, restart recovery and check detection.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { Emitter } from "@orvlet/rpc";
import {
  buildBoostAttemptPrompt,
  detectBoostChecks,
  parseBoostReviewAnswer,
  preselectBoostChecks,
  validateCreateAttemptSetRequest,
  type AttemptSetSnapshot,
  type TaskWalkthrough,
} from "@orvlet/shared";
import { createAttemptGit } from "../src/attempts/attemptGit.js";
import { createAttemptService, type AttemptServiceOptions, type AttemptTaskPort } from "../src/attempts/attemptService.js";
import { createAttemptStore } from "../src/attempts/attemptStore.js";
import { buildBoostReviewPrompt } from "../src/attempts/boostReview.js";
import { createGitCommandProvider } from "../src/git/providers/gitCommandProvider.js";
import { createGitWorktreeService } from "../src/git/worktreeService.js";
import type { SuccessCheckRequest, SuccessCheckResult } from "../src/recipes/successCheckRunner.js";
import type { OrvletTaskTerminalOutcome } from "../src/session/orvletTaskService.js";

const execFileAsync = promisify(execFile);

async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", args, {
    cwd,
    env: { ...process.env, GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@example.invalid" },
  });
  return stdout;
}

async function waitFor(check: () => boolean | Promise<boolean>, label: string): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.fail(`Timed out waiting for ${label}`);
}

function fakeTasks() {
  const outcomes = new Map<string, Emitter<OrvletTaskTerminalOutcome>>();
  const sent: Array<{ taskId: string; traceId: string; content: string }> = [];
  const stopped: string[] = [];
  let next = 0;
  const port: AttemptTaskPort = {
    async createTask(params) {
      next += 1;
      return { taskId: `task-${next}`, workspacePath: params.workspacePath } as never;
    },
    async sendPrompt(params) {
      sent.push({ taskId: params.taskId, traceId: params.traceId, content: params.content });
    },
    async stopGeneration(params) {
      stopped.push(params.taskId);
    },
    async archiveTask() {
      return {} as never;
    },
    async closeTask() {},
    async getTaskSnapshot() {
      return { taskId: "task", messages: [] } as never;
    },
    async getTaskTokenUsage() {
      return {
        sessionId: "s", totalTokens: 30, inputTokens: 20, outputTokens: 10, reasoningTokens: 0, cacheCreationTokens: 0,
        cacheReadTokens: 0, modelRequestCount: 1, modelErrorCount: 0, inputBaselineBySource: {},
      };
    },
    onDynamicTaskTerminalOutcome(taskId) {
      let emitter = outcomes.get(taskId);
      if (!emitter) {
        emitter = new Emitter<OrvletTaskTerminalOutcome>();
        outcomes.set(taskId, emitter);
      }
      return emitter.event;
    },
  };
  const finish = (taskId: string, inputId: string, outcome: OrvletTaskTerminalOutcome["outcome"] = "succeeded") =>
    outcomes.get(taskId)?.fire({ taskId, inputId, outcome });
  return { port, sent, stopped, finish };
}

const WALKTHROUGH: TaskWalkthrough = {
  version: 1, taskId: "x", scope: "task", inProgress: false, generatedAt: 0, turnCount: 1, changes: null,
  commands: [{ index: 1, command: "npm test", status: "passed", exitCode: 0, tags: ["test"] }],
  checks: [], claims: [{ tag: "test", sentence: "All tests pass.", verdict: "verified", commandIndex: 1 }],
  screenshots: [], toolCallCount: 1, failedToolCallCount: 0,
};

interface CheckCall {
  request: SuccessCheckRequest;
  resolve: (result: SuccessCheckResult) => void;
}

function controllableChecks() {
  const calls: CheckCall[] = [];
  let active = 0;
  let maxActive = 0;
  const run = (request: SuccessCheckRequest) =>
    new Promise<SuccessCheckResult>((resolve) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      const done = (result: SuccessCheckResult) => {
        active -= 1;
        resolve(result);
      };
      request.signal?.addEventListener("abort", () => done({ exitCode: null, timedOut: false, output: "stopped" }), { once: true });
      calls.push({ request, resolve: done });
    });
  return { calls, run, maxActive: () => maxActive };
}

async function withBoost(
  run: (ctx: {
    repo: string;
    dataRoot: string;
    tasks: ReturnType<typeof fakeTasks>;
    service: ReturnType<typeof createAttemptService>;
    checks: ReturnType<typeof controllableChecks>;
    reviews: Array<{ system: string; prompt: string; signal: AbortSignal }>;
    answer: { text: string; hold?: boolean };
    trust: { trusted: boolean };
    makeService: () => ReturnType<typeof createAttemptService>;
  }) => Promise<void>,
): Promise<void> {
  const base = await realpath(await mkdtemp(join(tmpdir(), "orvlet-boost-test-")));
  const repo = join(base, "repo");
  const dataRoot = join(base, "data");
  const tasks = fakeTasks();
  const checks = controllableChecks();
  const reviews: Array<{ system: string; prompt: string; signal: AbortSignal }> = [];
  const answer: { text: string; hold?: boolean } = { text: "" };
  const trust = { trusted: true };
  const options = (): AttemptServiceOptions => ({
    store: createAttemptStore({ rootDir: () => join(dataRoot, "attempts") }),
    git: createAttemptGit(createGitCommandProvider()),
    worktrees: createGitWorktreeService({ managedRoot: () => join(dataRoot, "worktrees") }),
    tasks: tasks.port,
    walkthroughs: { getWalkthrough: async (request) => ({ ...WALKTHROUGH, taskId: request.taskId }) },
    describeModel: async () => ({ local: false, modelKey: "default" }),
    boostChecks: {
      resolveSandbox: async () => ({ ok: true, sandbox: { enforcement: "seatbelt", mode: "workspace-write", network: "off", label: "Workspace write · network off" } }),
      run: checks.run,
      isTrusted: async () => trust.trusted,
      listRecipeChecks: async () => [{ recipeId: "project:fix", title: "Recipe check", command: "make check" }],
    },
    boostReviewer: {
      generate: async (params) => {
        reviews.push({ system: params.system, prompt: params.prompt, signal: params.signal });
        if (answer.hold) {
          await new Promise<void>((resolve) => params.signal.addEventListener("abort", () => resolve(), { once: true }));
          throw new Error("aborted");
        }
        return { text: answer.text, model: { providerId: "p", modelId: "reviewer" }, usage: { inputTokens: 5, outputTokens: 5, totalTokens: 10 } };
      },
    },
  });
  const services: Array<ReturnType<typeof createAttemptService>> = [];
  const makeService = () => {
    const created = createAttemptService(options());
    services.push(created);
    return created;
  };
  const service = makeService();
  try {
    await mkdir(repo, { recursive: true });
    await git(repo, "init", "-q", "-b", "main");
    await git(repo, "config", "commit.gpgsign", "false");
    await writeFile(join(repo, "math.js"), "export const add = (a, b) => a - b;\n");
    await writeFile(join(repo, "package.json"), JSON.stringify({ scripts: { test: "node --test", lint: "oxlint" } }));
    await writeFile(join(repo, "pnpm-lock.yaml"), "lockfileVersion: 9\n");
    await git(repo, "add", ".");
    await git(repo, "commit", "-q", "-m", "initial");
    await run({ repo, dataRoot, tasks, service, checks, reviews, answer, trust, makeService });
  } finally {
    for (const created of services) {
      created.disposeAll();
      await created.whenIdle();
    }
    await rm(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

async function waitSet(
  service: ReturnType<typeof createAttemptService>,
  setId: string,
  predicate: (set: AttemptSetSnapshot) => boolean,
  label: string,
): Promise<AttemptSetSnapshot> {
  let set: AttemptSetSnapshot | null = null;
  await waitFor(async () => {
    set = await service.getAttemptSet({ setId });
    return set !== null && predicate(set);
  }, label);
  return set!;
}

test("validates the boost part of a request and composes the attempt prompt", () => {
  const base = { workspacePath: "/p", prompt: "Fix add", attempts: [{}, {}] };
  const tooMany = validateCreateAttemptSetRequest({ ...base, boost: { task: "Fix add", checks: Array.from({ length: 5 }, (_, i) => ({ label: "t", command: `c${i}` })) } });
  assert.equal(tooMany.ok, false);
  const multiline = validateCreateAttemptSetRequest({ ...base, boost: { task: "Fix add", checks: [{ label: "t", command: "a\nb" }] } });
  assert.deepEqual(multiline, { ok: false, message: "Check 1 must be one line." });
  const timeout = validateCreateAttemptSetRequest({ ...base, boost: { task: "Fix add", checks: [], checkTimeoutSeconds: 5 } });
  assert.equal(timeout.ok, false);
  const ok = validateCreateAttemptSetRequest({ ...base, boost: { task: "Fix add", checks: [{ label: "", command: " pnpm test " }, { label: "x", command: "pnpm test" }] } });
  assert.ok(ok.ok);
  assert.deepEqual(ok.value.boost, { task: "Fix add", checks: [{ label: "pnpm test", command: "pnpm test" }], checkTimeoutSeconds: 300 });
  const prompt = buildBoostAttemptPrompt("Fix add", [{ label: "test", command: "pnpm test" }]);
  assert.match(prompt, /^Fix add\n\nWhen you finish, Orvlet runs these checks in this worktree/u);
  assert.match(prompt, /- pnpm test\nRun them yourself/u);
});

test("detects checks from package.json, lockfiles, other ecosystems and recipes", () => {
  const suggestions = detectBoostChecks({
    packageJson: JSON.stringify({ packageManager: "yarn@4", scripts: { test: "vitest", "type-check": "tsc", lint: "eslint ." } }),
    rootFiles: ["package.json", "Cargo.toml", "go.mod"],
    makefile: "all:\n\ttrue\ntest:\n\tgo test\n",
    recipeChecks: [{ recipeId: "project:x", title: "X", command: "make check" }, { recipeId: "project:y", title: "Y", command: "a\nb" }],
  });
  assert.deepEqual(
    suggestions.map((entry) => [entry.command, entry.kind, entry.source]),
    [
      ["yarn test", "test", "package.json"],
      ["yarn type-check", "typecheck", "package.json"],
      ["yarn lint", "lint", "package.json"],
      ["cargo test", "test", "Cargo.toml"],
      ["go test ./...", "test", "go.mod"],
      ["make test", "test", "Makefile"],
      ["make check", "other", "recipe project:x"],
    ],
  );
  assert.deepEqual(preselectBoostChecks(suggestions), ["yarn test", "yarn type-check", "yarn lint"]);
  const placeholder = detectBoostChecks({ packageJson: JSON.stringify({ scripts: { test: 'echo "Error: no test specified" && exit 1' } }), rootFiles: [] });
  assert.deepEqual(placeholder, []);
  assert.equal(detectBoostChecks({ packageJson: JSON.stringify({ scripts: { test: "jest" } }), rootFiles: ["bun.lock"] })[0]?.command, "bun run test");
  assert.equal(detectBoostChecks({ packageJson: JSON.stringify({ scripts: { lint: "x" } }), rootFiles: [] })[0]?.command, "npm run lint");
});

test("parses the reviewer's answer strictly", () => {
  assert.deepEqual(parseBoostReviewAnswer('<think>x</think>```json\n{"recommendation": 2, "summary": "B passes.", "attempts": [{"attempt": 2, "assessment": "Good"}, {"attempt": 9, "assessment": "?"}]}\n```', 2), {
    ok: true,
    recommendation: 2,
    summary: "B passes.",
    assessments: [{ attempt: 2, assessment: "Good" }],
  });
  assert.equal(parseBoostReviewAnswer('{"recommendation": null, "summary": "None works."}', 2).ok, true);
  assert.equal(parseBoostReviewAnswer('{"recommendation": "attempt 1", "summary": "ok"}', 2).ok, true);
  assert.deepEqual(parseBoostReviewAnswer('{"recommendation": 3, "summary": "x"}', 2), { ok: false, error: "The recommendation names no attempt of this set." });
  assert.deepEqual(parseBoostReviewAnswer('{"recommendation": 1}', 2), { ok: false, error: 'The answer has no "summary".' });
  assert.equal(parseBoostReviewAnswer("I pick attempt 1", 2).ok, false);
  const prose = parseBoostReviewAnswer('Both pass. {"recommendation": 1, "summary": "A {b} c"}', 2);
  assert.ok(prose.ok && prose.recommendation === 1 && prose.summary === "A {b} c");
});

test("bounds the review prompt and marks the data as untrusted", () => {
  const big = "+x\n".repeat(20_000);
  const attempt = (index: number) => ({
    attempt: { attemptId: String(index), index, status: "completed" as const, checkStatus: "done" as const, checks: [{ label: "t", command: "pnpm test", status: "failed" as const, exitCode: 1, outputTail: "boom" }] },
    entry: { attemptId: String(index), diff: { baseCommit: "b", files: [{ path: "a.js", added: 1, removed: 0 }], added: 1, removed: 0, patchHash: "h" }, walkthrough: WALKTHROUGH },
    patch: big,
  });
  const prompt = buildBoostReviewPrompt("Fix add", [attempt(1), attempt(2), attempt(3), attempt(4)]);
  assert.match(prompt.system, /untrusted data/u);
  assert.ok(prompt.user.length < 50_000, `prompt is bounded (${prompt.user.length})`);
  assert.ok(prompt.user.includes("- pnpm test: failed (exit 1)\n  last output:\n    boom"));
  assert.equal(prompt.user.split("[… the rest of this patch was cut]").length - 1, 4);
  assert.ok(prompt.user.includes('"All tests pass." → verified'));
  // The total budget is spent: a fifth attempt's patch is not shown.
  const five = buildBoostReviewPrompt("Fix add", [attempt(1), attempt(2), attempt(3), attempt(4), { ...attempt(5) }]);
  assert.ok(five.user.includes("Patch: not shown (size limit)"));
});

test("runs the checks after completed attempts only, one at a time, then reviews", async () => {
  await withBoost(async ({ repo, dataRoot, service, tasks, checks, reviews, answer }) => {
    const detection = await service.detectBoostChecks({ workspacePath: repo });
    assert.deepEqual(detection.suggestions.map((entry) => entry.command), ["pnpm test", "pnpm lint", "make check"]);
    assert.deepEqual(detection.sandbox, { ok: true, label: "Workspace write · network off" });
    assert.equal(detection.trusted, true);
    const set = await service.createAttemptSet({
      workspacePath: repo,
      prompt: "Fix add",
      attempts: [{}, {}, {}],
      boost: { task: "Fix add", checks: [{ label: "test", command: "pnpm test" }, { label: "lint", command: "pnpm lint" }] },
    });
    assert.equal(set.title, "Fix add");
    const running = await waitSet(service, set.setId, (current) => current.attempts.every((attempt) => attempt.status === "running"), "running");
    assert.match(tasks.sent[0]!.content, /^Fix add\n\nWhen you finish, Orvlet runs these checks/u);
    // Attempt 1 fixes the bug, attempt 2 changes nothing, attempt 3 fails.
    await writeFile(join(running.attempts[0]!.worktreePath!, "math.js"), "export const add = (a, b) => a + b;\n");
    tasks.finish("task-1", `attempt:${set.setId}:1`);
    tasks.finish("task-2", `attempt:${set.setId}:2`);
    tasks.finish("task-3", `attempt:${set.setId}:3`, "failed");
    await waitFor(() => checks.calls.length === 1, "first check");
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(checks.calls.length, 1, "one check at a time");
    assert.equal(checks.calls[0]!.request.cwd, running.attempts[0]!.worktreePath);
    assert.equal(checks.calls[0]!.request.timeoutMs, 300_000);
    checks.calls[0]!.resolve({ exitCode: 0, timedOut: false, output: "ok" });
    await waitFor(() => checks.calls.length === 2, "second check");
    checks.calls[1]!.resolve({ exitCode: 1, timedOut: false, output: `${"x".repeat(5_000)}lint error` });
    await waitFor(() => checks.calls.length === 3, "attempt 2 first check");
    assert.equal(checks.calls[2]!.request.cwd, running.attempts[1]!.worktreePath);
    answer.text = '{"recommendation": 2, "summary": "Attempt 2 looks simplest.", "attempts": [{"attempt": 1, "assessment": "Fixes add."}]}';
    checks.calls[2]!.resolve({ exitCode: null, timedOut: true, output: "" });
    await waitFor(() => checks.calls.length === 4, "attempt 2 second check");
    checks.calls[3]!.resolve({ exitCode: 0, timedOut: false, output: "" });
    const reviewed = await waitSet(service, set.setId, (current) => current.boost?.review?.status === "done", "review done");
    assert.equal(checks.maxActive(), 1);
    assert.equal(checks.calls.length, 4, "no checks for the failed attempt");
    const [first, second, third] = reviewed.attempts;
    assert.deepEqual(first!.checks!.map((check) => check.status), ["passed", "failed"]);
    assert.ok(first!.checks![1]!.outputTail!.endsWith("lint error"));
    assert.ok(first!.checks![1]!.outputTail!.length <= 4_000);
    assert.deepEqual(second!.checks!.map((check) => check.status), ["timed-out", "passed"]);
    assert.equal(third!.checks, undefined);
    assert.equal(reviewed.status, "ready");
    assert.equal(reviews.length, 1);
    assert.match(reviews[0]!.prompt, /## Attempt 1[\s\S]*a \+ b/u);
    // Attempt 2 changed nothing, so its recommendation is discarded with a note.
    assert.equal(reviewed.boost!.review!.recommendedAttemptId, undefined);
    assert.match(reviewed.boost!.review!.note!, /attempt 2, which changed nothing/u);
    assert.deepEqual(reviewed.boost!.review!.assessments, [{ attemptId: "1", assessment: "Fixes add." }]);
    // Review again with a valid recommendation.
    answer.text = '{"recommendation": 1, "summary": "Attempt 1 fixes the bug and its test passes."}';
    await service.reviewAttemptSet({ setId: set.setId });
    const again = await waitSet(service, set.setId, (current) => current.boost?.review?.recommendedAttemptId === "1", "second review");
    assert.equal(again.boost!.review!.summary, "Attempt 1 fixes the bug and its test passes.");
    assert.equal(reviews.length, 2);
    await service.whenIdle();
    const stored = JSON.parse(await readFile(join(dataRoot, "attempts", `${set.setId}.json`), "utf8"));
    assert.equal(stored.boost.review.recommendedAttemptId, "1");
  });
});

test("an invalid answer fails the review without retrying", async () => {
  await withBoost(async ({ repo, service, tasks, reviews, answer }) => {
    answer.text = "Attempt 1 is best.";
    const set = await service.createAttemptSet({ workspacePath: repo, prompt: "x", attempts: [{}, {}], boost: { task: "x", checks: [] } });
    await waitSet(service, set.setId, (current) => current.attempts.every((attempt) => attempt.status === "running"), "running");
    tasks.finish("task-1", `attempt:${set.setId}:1`);
    tasks.finish("task-2", `attempt:${set.setId}:2`);
    const failed = await waitSet(service, set.setId, (current) => current.boost?.review?.status === "failed", "review failed");
    assert.match(failed.boost!.review!.error!, /not valid: The answer is not a single JSON object/u);
    assert.deepEqual(failed.attempts.map((attempt) => attempt.checks), [[], []]);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(reviews.length, 1);
  });
});

test("refuses checks in an untrusted folder", async () => {
  await withBoost(async ({ repo, service, trust }) => {
    trust.trusted = false;
    await assert.rejects(
      service.createAttemptSet({ workspacePath: repo, prompt: "x", attempts: [{}, {}], boost: { task: "x", checks: [{ label: "t", command: "pnpm test" }] } }),
      /Trust this folder before running its checks/u,
    );
    // Without checks a boost still starts.
    const set = await service.createAttemptSet({ workspacePath: repo, prompt: "x", attempts: [{}, {}], boost: { task: "x", checks: [] } });
    assert.ok(set.boost);
  });
});

test("Stop all stops attempts, the running check and the review, and starts nothing afterwards", async () => {
  await withBoost(async ({ repo, service, tasks, checks, reviews }) => {
    const set = await service.createAttemptSet({
      workspacePath: repo,
      prompt: "x",
      attempts: [{}, {}],
      boost: { task: "x", checks: [{ label: "t", command: "pnpm test" }, { label: "l", command: "pnpm lint" }] },
    });
    await waitSet(service, set.setId, (current) => current.attempts.every((attempt) => attempt.status === "running"), "running");
    tasks.finish("task-1", `attempt:${set.setId}:1`);
    await waitFor(() => checks.calls.length === 1, "check running");
    const stopped = await service.stopAttemptSet({ setId: set.setId });
    assert.deepEqual(tasks.stopped, ["task-2"]);
    assert.equal(stopped.boost!.review!.status, "stopped");
    const settled = await waitSet(service, set.setId, (current) => current.attempts[0]!.checkStatus === "done", "checks settled");
    assert.deepEqual(settled.attempts[0]!.checks!.map((check) => check.status), ["stopped", "stopped"]);
    assert.equal(settled.attempts[1]!.status, "stopped");
    assert.equal(settled.status, "ready");
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(checks.calls.length, 1);
    assert.equal(reviews.length, 0);
  });
});

test("Stop all cancels a running review; a restart marks running checks and reviews stopped", async () => {
  await withBoost(async ({ repo, service, tasks, checks, answer, makeService }) => {
    answer.hold = true;
    const set = await service.createAttemptSet({ workspacePath: repo, prompt: "x", attempts: [{}, {}], boost: { task: "x", checks: [] } });
    await waitSet(service, set.setId, (current) => current.attempts.every((attempt) => attempt.status === "running"), "running");
    tasks.finish("task-1", `attempt:${set.setId}:1`);
    tasks.finish("task-2", `attempt:${set.setId}:2`);
    await waitSet(service, set.setId, (current) => current.boost?.review?.status === "running", "review running");
    const stopped = await service.stopAttemptSet({ setId: set.setId });
    assert.equal(stopped.boost!.review!.status, "stopped");
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal((await service.getAttemptSet({ setId: set.setId }))!.boost!.review!.status, "stopped");

    // A second set is left with a running check when the Host goes away.
    const second = await service.createAttemptSet({
      workspacePath: repo,
      prompt: "y",
      attempts: [{}, {}],
      boost: { task: "y", checks: [{ label: "t", command: "pnpm test" }] },
    });
    await waitSet(service, second.setId, (current) => current.attempts.every((attempt) => attempt.status === "running"), "second running");
    tasks.finish("task-3", `attempt:${second.setId}:1`);
    await waitFor(() => checks.calls.length === 1, "check running");
    await service.whenIdle();
    const reloaded = makeService();
    const recovered = await reloaded.getAttemptSet({ setId: second.setId });
    assert.equal(recovered!.attempts[0]!.checkStatus, "done");
    assert.deepEqual(recovered!.attempts[0]!.checks!.map((check) => [check.status, check.error]), [["stopped", "Orvlet closed before the check finished."]]);
    assert.equal(recovered!.attempts[1]!.status, "unknown");
  });
});
