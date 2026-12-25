// Run with: pnpm exec tsx --test packages/services/test/attemptCheckRanking.row1710.test.ts
// Row 1710 (specs/multi-agent-commands.md, "Check ranking"): an attempt set that declares a check
// runs that exact check in each finished attempt's worktree with the real recipe check runner inside
// the real macOS command sandbox (Seatbelt, workspace write, network off), records exit code and
// output per attempt, lists passing attempts first with the smallest change breaking ties, shows an
// attempt whose toolchain is missing as not judged (never passed), and applies nothing.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { Emitter } from "@orvlet/rpc";
import { rankAttemptsByChecks, type AttemptSetSnapshot, type TaskWalkthrough } from "@orvlet/shared";
import { createAttemptGit } from "../src/attempts/attemptGit.js";
import { createAttemptService, type AttemptTaskPort } from "../src/attempts/attemptService.js";
import { createAttemptStore } from "../src/attempts/attemptStore.js";
import { createGitCommandProvider } from "../src/git/providers/gitCommandProvider.js";
import { createGitWorktreeService } from "../src/git/worktreeService.js";
import { checkCommandPrograms, missingCheckPrograms, runSuccessCheck } from "../src/recipes/successCheckRunner.js";
import type { OrvletTaskTerminalOutcome } from "../src/session/orvletTaskService.js";

const run = promisify(execFile);
const GIT_ENV = { ...process.env, GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@example.invalid" };
const git = async (cwd: string, ...args: string[]) => (await run("git", args, { cwd, env: GIT_ENV })).stdout;

async function waitFor(check: () => boolean | Promise<boolean>, label: string, timeoutMs = 60_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.fail(`Timed out waiting for ${label}`);
}

function fakeTasks() {
  const outcomes = new Map<string, Emitter<OrvletTaskTerminalOutcome>>();
  let next = 0;
  const port: AttemptTaskPort = {
    async createTask(params) {
      next += 1;
      return { taskId: `task-${next}`, workspacePath: params.workspacePath } as never;
    },
    async sendPrompt() {},
    async stopGeneration() {},
    async archiveTask() {
      return {} as never;
    },
    async closeTask() {},
    async getTaskSnapshot() {
      return { taskId: "task", messages: [] } as never;
    },
    async getTaskTokenUsage() {
      return { sessionId: "s", totalTokens: 1, inputTokens: 1, outputTokens: 0, reasoningTokens: 0, cacheCreationTokens: 0, cacheReadTokens: 0, modelRequestCount: 1, modelErrorCount: 0, inputBaselineBySource: {} };
    },
    onDynamicTaskTerminalOutcome(taskId) {
      let emitter = outcomes.get(taskId);
      if (!emitter) outcomes.set(taskId, (emitter = new Emitter<OrvletTaskTerminalOutcome>()));
      return emitter.event;
    },
  };
  return { port, finish: (taskId: string, inputId: string) => outcomes.get(taskId)?.fire({ taskId, inputId, outcome: "succeeded" }) };
}

const WALKTHROUGH: TaskWalkthrough = {
  version: 1, taskId: "x", scope: "task", inProgress: false, generatedAt: 0, turnCount: 1, changes: null,
  commands: [], checks: [], claims: [], screenshots: [], toolCallCount: 0, failedToolCallCount: 0,
};

const SANDBOX = { enforcement: "seatbelt" as const, mode: "workspace-write" as const, network: "off" as const, label: "Workspace write · network off" };

async function rig() {
  const base = await realpath(await mkdtemp(join(tmpdir(), "orvlet-1710-")));
  const repo = join(base, "repo");
  const dataRoot = join(base, "data");
  await mkdir(repo, { recursive: true });
  await git(repo, "init", "-q", "-b", "main");
  await git(repo, "config", "commit.gpgsign", "false");
  await writeFile(join(repo, "math.js"), "export const add = (a, b) => a - b;\n");
  await writeFile(join(repo, "math.test.mjs"), 'import test from "node:test";\nimport assert from "node:assert/strict";\nimport { add } from "./math.js";\ntest("add", () => assert.equal(add(2, 3), 5));\n');
  await writeFile(join(repo, "package.json"), JSON.stringify({ type: "module" }));
  await writeFile(join(repo, ".gitignore"), "tools/\n");
  await git(repo, "add", ".");
  await git(repo, "commit", "-q", "-m", "initial");
  const tasks = fakeTasks();
  const service = createAttemptService({
    store: createAttemptStore({ rootDir: () => join(dataRoot, "attempts") }),
    git: createAttemptGit(createGitCommandProvider()),
    worktrees: createGitWorktreeService({ managedRoot: () => join(dataRoot, "worktrees") }),
    tasks: tasks.port,
    walkthroughs: { getWalkthrough: async (request) => ({ ...WALKTHROUGH, taskId: request.taskId }) },
    describeModel: async () => ({ local: false, modelKey: "default" }),
    boostChecks: {
      resolveSandbox: async () => ({ ok: true, sandbox: SANDBOX }),
      run: runSuccessCheck,
      missingPrograms: (command, cwd) => missingCheckPrograms(command, cwd),
      isTrusted: async () => true,
    },
    boostReviewer: { generate: async () => ({ text: '{"recommendation": null, "summary": "No opinion."}', model: { providerId: "p", modelId: "m" } }) },
  });
  return {
    base,
    repo,
    tasks,
    service,
    async cleanup() {
      service.disposeAll();
      await service.whenIdle();
      await rm(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    },
  };
}

/** The project's own test tool, as an installed toolchain would provide it (ignored by Git). */
async function installTool(worktree: string): Promise<void> {
  await mkdir(join(worktree, "tools"), { recursive: true });
  await writeFile(join(worktree, "tools/run-tests"), `#!/bin/sh\n# The test runner of this file sets NODE_TEST_CONTEXT; a real project shell would not.\nunset NODE_TEST_CONTEXT\nexec "${process.execPath}" --test math.test.mjs\n`);
  await chmod(join(worktree, "tools/run-tests"), 0o755);
}

test("checks run per attempt in the sandbox; passing attempts rank first, smallest change first; a missing toolchain is not judged; nothing is applied", async () => {
  const r = await rig();
  try {
    const headBefore = (await git(r.repo, "rev-parse", "HEAD")).trim();
    const set = await r.service.createAttemptSet({
      workspacePath: r.repo,
      prompt: "Fix add",
      attempts: [{}, {}, {}, {}],
      boost: { task: "Fix add", checks: [{ label: "test", command: "./tools/run-tests" }], checkTimeoutSeconds: 60 },
    });
    const running = await (async () => {
      let current: AttemptSetSnapshot | null = null;
      await waitFor(async () => {
        current = await r.service.getAttemptSet({ setId: set.setId });
        return Boolean(current?.attempts.every((attempt) => attempt.status === "running"));
      }, "attempts running");
      return current!;
    })();
    const [a1, a2, a3, a4] = running.attempts.map((attempt) => attempt.worktreePath!);
    // 1: correct but larger change. 2: correct, smallest change. 3: wrong. 4: correct, but its toolchain was never installed.
    await writeFile(join(a1!, "math.js"), "// Adds two numbers.\n// Fixed: it subtracted.\nexport const add = (a, b) => {\n  return a + b;\n};\n");
    await writeFile(join(a2!, "math.js"), "export const add = (a, b) => a + b;\n");
    await writeFile(join(a3!, "math.js"), "export const add = (a, b) => a * b;\n");
    await writeFile(join(a4!, "math.js"), "export const add = (a, b) => a + b;\n");
    for (const worktree of [a1!, a2!, a3!]) await installTool(worktree);
    for (const attempt of running.attempts) r.tasks.finish(attempt.taskId!, `attempt:${set.setId}:${attempt.index}`);

    let done: AttemptSetSnapshot | null = null;
    await waitFor(async () => {
      done = await r.service.getAttemptSet({ setId: set.setId });
      return Boolean(done?.attempts.every((attempt) => attempt.checkStatus === "done") && done.boost?.review?.status === "done");
    }, "checks and review done", 120_000);
    const attempts = done!.attempts;
    const status = (index: number) => attempts[index]!.checks!.map((check) => check.status);
    assert.deepEqual(status(0), ["passed"]);
    assert.deepEqual(status(1), ["passed"]);
    assert.deepEqual(status(2), ["failed"]);
    assert.deepEqual(status(3), ["unjudged"], "the missing toolchain is never a pass");
    assert.equal(attempts[0]!.checks![0]!.exitCode, 0);
    assert.notEqual(attempts[2]!.checks![0]!.exitCode, 0);
    assert.match(attempts[2]!.checks![0]!.outputTail ?? "", /not ok|fail/iu, "the real test output is recorded");
    assert.match(attempts[3]!.checks![0]!.error ?? "", /\.\/tools\/run-tests is not installed/u);
    assert.equal(attempts[3]!.checks![0]!.exitCode, undefined, "an unjudged check is not run");
    assert.ok(attempts[1]!.checkedChange && attempts[0]!.checkedChange);
    assert.ok(attempts[1]!.checkedChange!.added + attempts[1]!.checkedChange!.removed < attempts[0]!.checkedChange!.added + attempts[0]!.checkedChange!.removed);

    const compare = await r.service.compareAttemptSet({ setId: set.setId });
    assert.deepEqual(
      compare.ranking?.map((rank) => `${rank.index}:${rank.verdict}`),
      ["2:passed", "1:passed", "4:unjudged", "3:failed"],
    );
    assert.match(compare.ranking![2]!.reason, /toolchain is missing/u);
    // Nothing was applied: the project's checkout is untouched and the set is not applied.
    assert.equal(compare.set.applied, undefined);
    assert.equal((await git(r.repo, "rev-parse", "HEAD")).trim(), headBefore);
    assert.equal((await git(r.repo, "status", "--porcelain")).trim(), "");

    // An attempt edited after its checks no longer inherits their verdict.
    await writeFile(join(a2!, "math.js"), "export const add = (a, b) => a + b + 0;\n");
    const after = await r.service.compareAttemptSet({ setId: set.setId });
    const second = after.ranking!.find((rank) => rank.index === 2)!;
    assert.equal(second.verdict, "unjudged");
    assert.match(second.reason, /changed after its checks ran/u);
    assert.equal(after.ranking![0]!.index, 1);
  } finally {
    await r.cleanup();
  }
});

test("a shell 'command not found' (exit 127) inside the check is not judged, not failed", async () => {
  const r = await rig();
  try {
    const set = await r.service.createAttemptSet({
      workspacePath: r.repo,
      prompt: "Fix add",
      attempts: [{}, {}],
      boost: { task: "Fix add", checks: [{ label: "lint", command: "sh -c 'orvlet-row1710-missing-linter --check .'" }], checkTimeoutSeconds: 30 },
    });
    let current: AttemptSetSnapshot | null = null;
    await waitFor(async () => {
      current = await r.service.getAttemptSet({ setId: set.setId });
      return Boolean(current?.attempts.every((attempt) => attempt.status === "running"));
    }, "running");
    for (const attempt of current!.attempts) r.tasks.finish(attempt.taskId!, `attempt:${set.setId}:${attempt.index}`);
    await waitFor(async () => {
      current = await r.service.getAttemptSet({ setId: set.setId });
      return Boolean(current?.attempts.every((attempt) => attempt.checkStatus === "done"));
    }, "checks done");
    for (const attempt of current!.attempts) {
      assert.equal(attempt.checks![0]!.status, "unjudged");
      assert.equal(attempt.checks![0]!.exitCode, 127);
      assert.match(attempt.checks![0]!.outputTail ?? "", /not found/u);
    }
    const compare = await r.service.compareAttemptSet({ setId: set.setId });
    assert.ok(compare.ranking!.every((rank) => rank.verdict === "unjudged"));
  } finally {
    await r.cleanup();
  }
});

test("program detection and ranking rules", async () => {
  assert.deepEqual(checkCommandPrograms("CI=1 pnpm test && cargo test | tee out.txt"), ["pnpm", "cargo", "tee"]);
  assert.deepEqual(checkCommandPrograms("cd app && env FOO=1 python -m pytest -q"), ["python"]);
  assert.deepEqual(checkCommandPrograms("./gradlew test"), ["./gradlew"]);
  assert.deepEqual(await missingCheckPrograms("orvlet-row1710-nope test && sh -c true", "/tmp", { PATH: "/usr/bin:/bin" }), ["orvlet-row1710-nope"]);
  const ranks = rankAttemptsByChecks([
    { attemptId: "1", index: 1, status: "completed", checkStatus: "done", checks: [{ label: "t", command: "t", status: "passed" }], checkedChange: { files: 0, added: 0, removed: 0, patchHash: "h1" } },
    { attemptId: "2", index: 2, status: "completed", checkStatus: "done", checks: [{ label: "t", command: "t", status: "passed" }], checkedChange: { files: 2, added: 30, removed: 1, patchHash: "h2" } },
    { attemptId: "3", index: 3, status: "failed" },
    { attemptId: "4", index: 4, status: "completed", checkStatus: "done", checks: [{ label: "t", command: "t", status: "unavailable" }] },
  ]);
  assert.deepEqual(ranks.map((rank) => `${rank.index}:${rank.verdict}`), ["2:passed", "1:passed", "4:unjudged", "3:not-checked"]);
  assert.match(ranks[1]!.reason, /changed nothing/u, "a passing attempt that changed nothing ranks after one that changed something");
});
