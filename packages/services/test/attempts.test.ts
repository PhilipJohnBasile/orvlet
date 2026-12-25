// Run with: pnpm exec tsx --test packages/services/test/attempts.test.ts
// specs/attempts.md: validation, create, memory-gated scheduling, outcome following, stop, snapshot,
// preview, apply (clean, stale, conflict), cleanup, persistence and restart recovery.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { Emitter } from "@orvlet/rpc";
import type { AttemptSetSnapshot, ModelSelection, TaskWalkthrough } from "@orvlet/shared";
import { createAttemptGit, parseApplyConflicts, parseNumstatZ, parsePorcelainPathsZ } from "../src/attempts/attemptGit.js";
import { createAttemptService, type AttemptTaskPort } from "../src/attempts/attemptService.js";
import { createAttemptStore } from "../src/attempts/attemptStore.js";
import { createGitCommandProvider } from "../src/git/providers/gitCommandProvider.js";
import { createGitWorktreeService } from "../src/git/worktreeService.js";
import type { OrvletTaskTerminalOutcome } from "../src/session/orvletTaskService.js";

const execFileAsync = promisify(execFile);
const GIB = 1024 * 1024 * 1024;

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
  const archived: string[] = [];
  const stopped: string[] = [];
  const created: Array<{ workspacePath: string; modelSelection?: ModelSelection; agentProfile?: string; mode?: string }> = [];
  let next = 0;
  const port: AttemptTaskPort = {
    async createTask(params) {
      next += 1;
      created.push({ workspacePath: params.workspacePath, ...(params.modelSelection ? { modelSelection: params.modelSelection } : {}), ...(params.agentProfile ? { agentProfile: params.agentProfile } : {}), ...(params.mode ? { mode: params.mode } : {}) });
      return { taskId: `task-${next}`, workspacePath: params.workspacePath } as never;
    },
    async sendPrompt(params) {
      sent.push({ taskId: params.taskId, traceId: params.traceId, content: params.content });
    },
    async stopGeneration(params) {
      stopped.push(params.taskId);
    },
    async archiveTask(params) {
      archived.push(params.taskId);
      return {} as never;
    },
    async closeTask() {},
    async getTaskTokenUsage() {
      return {
        sessionId: "s",
        totalTokens: 30,
        inputTokens: 20,
        outputTokens: 10,
        reasoningTokens: 0,
        cacheCreationTokens: 0,
        cacheReadTokens: 0,
        modelRequestCount: 1,
        modelErrorCount: 0,
        inputBaselineBySource: {},
        models: [{ providerId: "p", modelId: "m", requestCount: 1, inputTokens: 20, cacheReadTokens: 0, outputTokens: 10, costUsd: 0.01, unpricedTokens: 0 }],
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
    async getTaskSnapshot(params) {
      return {
        taskId: params.taskId,
        messages: [
          { role: "user", content: "Fix add", timestamp: 0 },
          { role: "assistant", content: `Answer from ${params.taskId}`, timestamp: 1 },
        ],
      } as never;
    },
  };
  const finish = (taskId: string, inputId: string, outcome: OrvletTaskTerminalOutcome["outcome"] = "succeeded") =>
    outcomes.get(taskId)?.fire({ taskId, inputId, outcome });
  return { port, sent, archived, stopped, created, finish };
}

const WALKTHROUGH: TaskWalkthrough = {
  version: 1, taskId: "x", scope: "task", inProgress: false, generatedAt: 0, turnCount: 1, changes: null,
  commands: [], checks: [], claims: [], screenshots: [], toolCallCount: 0, failedToolCallCount: 0,
};

async function withProject(
  run: (ctx: {
    repo: string;
    dataRoot: string;
    tasks: ReturnType<typeof fakeTasks>;
    service: ReturnType<typeof createAttemptService>;
    memory: { free: number };
  }) => Promise<void>,
  options: { local?: boolean; parallelLimit?: number } = {},
): Promise<void> {
  const base = await realpath(await mkdtemp(join(tmpdir(), "orvlet-attempts-test-")));
  const repo = join(base, "repo");
  const dataRoot = join(base, "data");
  const memory = { free: 64 * GIB };
  const tasks = fakeTasks();
  const service = createAttemptService({
    store: createAttemptStore({ rootDir: () => join(dataRoot, "attempts") }),
    git: createAttemptGit(createGitCommandProvider()),
    worktrees: createGitWorktreeService({ managedRoot: () => join(dataRoot, "worktrees") }),
    tasks: tasks.port,
    walkthroughs: { getWalkthrough: async (request) => ({ ...WALKTHROUGH, taskId: request.taskId }) },
    describeModel: async (selection) => ({
      local: options.local === true,
      memoryBytes: 20 * GIB,
      modelKey: selection ? `${selection.providerId}/${selection.modelId}` : "default",
      ...(options.parallelLimit !== undefined && selection
        ? { providerKey: selection.providerId, parallelLimit: options.parallelLimit }
        : {}),
    }),
    memory: { freeBytes: () => memory.free, totalBytes: () => 64 * GIB },
  });
  try {
    await mkdir(repo, { recursive: true });
    await git(repo, "init", "-q", "-b", "main");
    await git(repo, "config", "commit.gpgsign", "false");
    await writeFile(join(repo, "math.js"), "export const add = (a, b) => a - b;\n");
    await writeFile(join(repo, "README.md"), "# Demo\n");
    await git(repo, "add", ".");
    await git(repo, "commit", "-q", "-m", "initial");
    await run({ repo, dataRoot, tasks, service, memory });
  } finally {
    service.disposeAll();
    await service.whenIdle();
    await rm(base, { recursive: true, force: true });
  }
}

async function readySet(service: ReturnType<typeof createAttemptService>, setId: string, statuses: string[]): Promise<AttemptSetSnapshot> {
  let set: AttemptSetSnapshot | null = null;
  await waitFor(async () => {
    set = await service.getAttemptSet({ setId });
    return JSON.stringify(set?.attempts.map((attempt) => attempt.status)) === JSON.stringify(statuses);
  }, `statuses ${statuses.join(",")}`);
  return set!;
}

test("parses numstat, porcelain and apply conflict output", () => {
  assert.deepEqual(parseNumstatZ("1\t2\ta.txt\0-\t-\tbin.png\0" + "3\t0\t\0old.txt\0new.txt\0"), [
    { path: "a.txt", added: 1, removed: 2 },
    { path: "bin.png", added: 0, removed: 0, binary: true },
    { path: "new.txt", oldPath: "old.txt", added: 3, removed: 0 },
  ]);
  assert.deepEqual(parsePorcelainPathsZ(" M a.txt\0?? b.txt\0R  new.txt\0old.txt\0"), ["a.txt", "b.txt", "new.txt", "old.txt"]);
  assert.deepEqual(parseApplyConflicts("Applied patch to 'x.js' with conflicts.\nU x.js\n"), ["x.js"]);
});

test("validates requests and refuses remote or non-Git projects", async () => {
  await withProject(async ({ repo, service }) => {
    await assert.rejects(service.createAttemptSet({ workspacePath: repo, prompt: "x", attempts: [{}] }), /between 2 and 4/u);
    await assert.rejects(service.createAttemptSet({ workspacePath: repo, prompt: " ", attempts: [{}, {}] }), /Enter a prompt/u);
    await assert.rejects(service.createAttemptSet({ workspacePath: repo, prompt: "x", attempts: [{}, {}], mode: "yolo" as never }), /Ask before changes/u);
    await assert.rejects(
      service.createAttemptSet({ workspacePath: repo, workspaceIdentity: "remote:host:/x", prompt: "x", attempts: [{}, {}] }),
      /local projects only/u,
    );
    const plain = await mkdtemp(join(tmpdir(), "orvlet-attempts-plain-"));
    try {
      await assert.rejects(service.createAttemptSet({ workspacePath: plain, prompt: "x", attempts: [{}, {}] }), /not a Git repository/u);
    } finally {
      await rm(plain, { recursive: true, force: true });
    }
  });
});

test("creates worktrees and tasks, sends the prompt and follows only the set's trace", async () => {
  await withProject(async ({ repo, service, tasks }) => {
    const model: ModelSelection = { providerId: "cloud", modelId: "big" };
    const set = await service.createAttemptSet({
      workspacePath: repo,
      prompt: "Fix add",
      attempts: [{ modelSelection: model }, { agentProfile: "reviewer" }],
      mode: "edit",
    });
    assert.equal(set.status, "running");
    const running = await readySet(service, set.setId, ["running", "running"]);
    assert.deepEqual(tasks.sent.map((entry) => entry.traceId), [`attempt:${set.setId}:1`, `attempt:${set.setId}:2`]);
    assert.deepEqual(tasks.created.map((entry) => [entry.modelSelection?.modelId, entry.agentProfile, entry.mode]), [["big", undefined, "edit"], [undefined, "reviewer", "edit"]]);
    for (const attempt of running.attempts) {
      assert.ok((await stat(attempt.worktreePath!)).isDirectory());
      assert.match(attempt.branch!, new RegExp(`^orvlet/attempt-${attempt.index}-fix-add`, "u"));
      assert.equal(attempt.worktreePath, tasks.created[attempt.index - 1]?.workspacePath);
    }
    // A user's own later message in the task does not count.
    tasks.finish("task-1", "user-trace", "failed");
    tasks.finish("task-1", `attempt:${set.setId}:1`);
    tasks.finish("task-2", `attempt:${set.setId}:2`, "failed");
    const done = await readySet(service, set.setId, ["completed", "failed"]);
    assert.equal(done.status, "ready");
    const compare = await service.compareAttemptSet({ setId: set.setId });
    assert.equal(compare.entries.length, 2);
    assert.equal(compare.entries[0]?.usage?.costUsd, 0.01);
    assert.equal(compare.entries[0]?.walkthrough?.taskId, "task-1");
    assert.deepEqual(compare.entries[0]?.diff?.files, []);
    assert.equal(compare.entries[0]?.answer, "Answer from task-1");
  });
});

test("local models wait for memory and run one after another", async () => {
  await withProject(
    async ({ repo, service, tasks, memory }) => {
      memory.free = 4 * GIB;
      const set = await service.createAttemptSet({
        workspacePath: repo,
        prompt: "Try",
        attempts: [{ modelSelection: { providerId: "ollama", modelId: "a" } }, { modelSelection: { providerId: "ollama", modelId: "b" } }],
      });
      await readySet(service, set.setId, ["running", "waiting-for-memory"]);
      assert.equal(tasks.sent.length, 1);
      tasks.finish("task-1", `attempt:${set.setId}:1`);
      await readySet(service, set.setId, ["completed", "running"]);
      assert.equal(tasks.sent.length, 2);
      await service.stopAttempt({ setId: set.setId, attemptId: "2" });
      await readySet(service, set.setId, ["completed", "stopped"]);
      assert.deepEqual(tasks.stopped, ["task-2"]);
    },
    { local: true },
  );
});

test("a provider's Parallel requests limit queues attempts as waiting for a free slot", async () => {
  await withProject(
    async ({ repo, service, tasks }) => {
      const set = await service.createAttemptSet({
        workspacePath: repo,
        prompt: "Try",
        attempts: [
          { modelSelection: { providerId: "lan", modelId: "a" } },
          { modelSelection: { providerId: "lan", modelId: "b" } },
          { modelSelection: { providerId: "cloud", modelId: "c" } },
        ],
      });
      // One slot for "lan": the second waits; the other provider is not limited by it.
      await readySet(service, set.setId, ["running", "waiting-for-slot", "running"]);
      assert.equal(tasks.sent.length, 2);
      tasks.finish("task-1", `attempt:${set.setId}:1`);
      await readySet(service, set.setId, ["completed", "running", "running"]);
      assert.equal(tasks.sent.length, 3);
    },
    { parallelLimit: 1 },
  );
});

test("snapshot, preview, stale and clean apply, then cleanup of the other attempt", async () => {
  await withProject(async ({ repo, service, tasks }) => {
    const set = await service.createAttemptSet({ workspacePath: repo, prompt: "Fix add", attempts: [{}, {}] });
    const running = await readySet(service, set.setId, ["running", "running"]);
    const [first, second] = running.attempts;
    await writeFile(join(first!.worktreePath!, "math.js"), "export const add = (a, b) => a + b;\n");
    await writeFile(join(first!.worktreePath!, "math.test.js"), "// new test\n");
    await writeFile(join(second!.worktreePath!, "README.md"), "# Other\n");
    tasks.finish("task-1", `attempt:${set.setId}:1`);
    tasks.finish("task-2", `attempt:${set.setId}:2`);
    await readySet(service, set.setId, ["completed", "completed"]);

    const compare = await service.compareAttemptSet({ setId: set.setId });
    assert.deepEqual(compare.entries[0]?.diff?.files.map((file) => [file.path, file.added, file.removed]), [
      ["math.js", 1, 1],
      ["math.test.js", 1, 0],
    ]);
    assert.match(compare.entries[0]?.patch ?? "", /^diff --git a\/math\.js b\/math\.js$/mu);
    assert.match(compare.entries[0]?.patch ?? "", /^-export const add = \(a, b\) => a - b;$/mu);
    assert.match(compare.entries[0]?.patch ?? "", /^\+export const add = \(a, b\) => a \+ b;$/mu);
    assert.match(compare.entries[0]?.patch ?? "", /^\+\+\+ b\/math\.test\.js$/mu);
    assert.equal(compare.entries[0]?.patchTruncated, undefined);
    assert.equal(compare.entries[1]?.answer, "Answer from task-2");
    // The attempt's own index is untouched: the new file is still untracked there.
    assert.match(await git(first!.worktreePath!, "status", "--porcelain"), /\?\? math\.test\.js/u);

    await writeFile(join(repo, "math.js"), "local edit\n");
    const blocked = await service.previewApply({ setId: set.setId, attemptId: "1" });
    assert.deepEqual(blocked.blockedPaths, ["math.js"]);
    assert.equal(blocked.canApply, false);
    await git(repo, "checkout", "--", "math.js");

    const preview = await service.previewApply({ setId: set.setId, attemptId: "1" });
    assert.equal(preview.canApply, true);
    assert.equal(preview.headMoved, false);
    assert.deepEqual(preview.expectedConflicts, []);
    const stale = await service.applyAttempt({ setId: set.setId, attemptId: "1", expectedPatchHash: "0".repeat(64) });
    assert.equal(stale.status, "stale");
    const applied = await service.applyAttempt({ setId: set.setId, attemptId: "1", expectedPatchHash: preview.patchHash });
    assert.equal(applied.status, "applied");
    assert.equal(await readFile(join(repo, "math.js"), "utf8"), "export const add = (a, b) => a + b;\n");
    assert.match(await git(repo, "status", "--porcelain"), /^M  math\.js\nA  math\.test\.js/mu);
    assert.equal(applied.set?.status, "applied");
    const again = await service.previewApply({ setId: set.setId, attemptId: "2" });
    assert.equal(again.canApply, false);

    await assert.rejects(service.cleanupAttempts({ setId: set.setId, attemptIds: ["2"], confirm: false as never }), /confirmation/u);
    const cleanup = await service.cleanupAttempts({ setId: set.setId, attemptIds: ["1", "2"], confirm: true });
    assert.deepEqual(cleanup.results.map((entry) => [entry.attemptId, entry.worktreeRemoved, entry.archived]), [
      ["1", false, false],
      ["2", true, true],
    ]);
    assert.deepEqual(tasks.archived, ["task-2"]);
    assert.equal(await stat(second!.worktreePath!).catch(() => null), null);
    assert.ok((await stat(first!.worktreePath!)).isDirectory());
    assert.doesNotMatch(await git(repo, "branch", "--list"), new RegExp(second!.branch!.replace("/", "\\/"), "u"));
    assert.equal(cleanup.set.status, "closed");
    assert.equal((await service.listAttemptSets()).length, 0);
    assert.equal((await service.listAttemptSets({ includeClosed: true })).length, 1);
  });
});

test("reports expected conflicts and leaves conflict markers without resolving them", async () => {
  await withProject(async ({ repo, service, tasks }) => {
    const set = await service.createAttemptSet({ workspacePath: repo, prompt: "Fix add", attempts: [{}, {}] });
    const running = await readySet(service, set.setId, ["running", "running"]);
    await writeFile(join(running.attempts[0]!.worktreePath!, "math.js"), "export const add = (a, b) => a + b;\n");
    tasks.finish("task-1", `attempt:${set.setId}:1`);
    await readySet(service, set.setId, ["completed", "running"]);
    await writeFile(join(repo, "math.js"), "export const add = (a, b) => b + a + 0;\n");
    await git(repo, "commit", "-q", "-am", "diverge");
    const preview = await service.previewApply({ setId: set.setId, attemptId: "1" });
    assert.equal(preview.headMoved, true);
    assert.deepEqual(preview.expectedConflicts, ["math.js"]);
    const result = await service.applyAttempt({ setId: set.setId, attemptId: "1", expectedPatchHash: preview.patchHash });
    assert.equal(result.status, "conflict");
    assert.deepEqual(result.conflictedPaths, ["math.js"]);
    assert.match(await readFile(join(repo, "math.js"), "utf8"), /<<<<<<<[\s\S]*>>>>>>>/u);
  });
});

test("restart recovery and corrupt files", async () => {
  const base = await mkdtemp(join(tmpdir(), "orvlet-attempts-store-"));
  try {
    const store = createAttemptStore({ rootDir: () => base, now: () => 7 });
    const setId = "11111111-2222-4333-8444-555555555555";
    await store.write({
      version: 1, setId, title: "t", prompt: "p", workspacePath: "/p", projectKey: "/p", status: "running", createdAt: 1, updatedAt: 1,
      attempts: [
        { attemptId: "1", index: 1, status: "running" },
        { attemptId: "2", index: 2, status: "waiting-for-memory" },
      ],
    });
    await writeFile(join(base, "22222222-2222-4333-8444-555555555555.json"), "{ not json");
    const service = createAttemptService({
      store,
      git: createAttemptGit(createGitCommandProvider()),
      worktrees: { create: async () => assert.fail("no create"), remove: async () => assert.fail("no remove") },
      tasks: fakeTasks().port,
      walkthroughs: { getWalkthrough: async () => WALKTHROUGH },
      describeModel: async () => ({ local: false, modelKey: "m" }),
    });
    const [set] = await service.listAttemptSets();
    assert.deepEqual(set?.attempts.map((attempt) => attempt.status), ["unknown", "stopped"]);
    assert.ok((await readdir(base)).some((name) => name.includes(".corrupt-7")));
    service.disposeAll();
    await service.whenIdle();
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});
