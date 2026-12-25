// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/moveTaskBack.row1674.test.ts
// Ledger row 1674, specs/task-host-move.md "Desktop": Move back to this Mac reads the runner task
// through its own agent, asks the Host over that task's own connection with its full identity, and
// starts one local task in the returned worktree; a running, empty, local or non-SSH task is
// refused and nothing starts when a step fails. The Git-state move's first message names the
// worktree branch and commit.
import assert from "node:assert/strict";
import test from "node:test";
import type { OrvletMessageWithParts } from "@orvlet/shared";
import type { RunnerMoveBackRequest, RunnerMoveBackResult } from "@orvlet/services";
import type { SuggestedTaskStartRequest } from "../src/lib/suggestedTaskStart.js";
import { buildRunnerHandoffFirstMessage, describeMovedToRunner, type RunnerChoice } from "../src/runner-handoff/moveTaskToRunner.js";
import { describeMovedBack, refuseMoveTaskBack, runMoveTaskBack, type MoveTaskBackDeps } from "../src/runner-handoff/moveTaskBack.js";
import { addMoveTaskBackHost, requestMoveTaskBack } from "../src/runner-handoff/moveToRunnerRequests.js";

const text = (role: "user" | "assistant", value: string) =>
  ({ info: { role }, parts: [{ type: "text", text: value }] }) as unknown as OrvletMessageWithParts;
const IDENTITY = "remote:ssh:127.0.0.1:2222:dev:/home/dev/orvlet-runner/app-task1234";
const SOURCE = { sessionId: "runner-task", workspacePath: "/home/dev/orvlet-runner/app-task1234", workspaceIdentity: IDENTITY, remoteSessionId: "remote-1" };
const RESULT: RunnerMoveBackResult = {
  moveId: "0123456789abcdef",
  worktreePath: "/Users/me/.orvlet/worktrees/0011223344556677/move-0123456789ab",
  branch: "feature-back-01234567",
  baseCommit: "a".repeat(40),
  sourceTaskId: "local-task",
  returnedFiles: 1,
  skippedSecretFiles: [".env.runner"],
  skippedNestedRepositories: [],
};

function deps(overrides: Partial<MoveTaskBackDeps> = {}, status = "idle") {
  const calls: string[] = [];
  const moveBacks: Array<{ sessionId: string; request: RunnerMoveBackRequest }> = [];
  const starts: SuggestedTaskStartRequest[] = [];
  const value: MoveTaskBackDeps = {
    readSession: async (params) => {
      calls.push(`read ${params.sessionId}`);
      return { session: { title: "Parser on the runner", status }, messages: [text("user", "Continue the parser"), text("assistant", "Runner made runner-new.txt")] };
    },
    moveBack: async (sessionId, request) => {
      calls.push("moveBack");
      moveBacks.push({ sessionId, request });
      return RESULT;
    },
    startTask: (request) => {
      calls.push("start");
      starts.push(request);
      return true;
    },
    ...overrides,
  };
  return { value, calls, moveBacks, starts };
}

test("a move back reads the runner task, asks its own connection with its identity and starts one local task in the worktree", async () => {
  const { value, calls, moveBacks, starts } = deps();
  const outcome = await runMoveTaskBack(value, SOURCE, { includeSecretFiles: false, nextStep: "Run the tests here." });
  assert.equal(outcome.status, "started");
  assert.deepEqual(calls, ["read runner-task", "moveBack", "start"]);
  assert.deepEqual(moveBacks, [{ sessionId: "remote-1", request: { runnerWorkspacePath: SOURCE.workspacePath, runnerWorkspaceIdentity: IDENTITY, runnerTaskId: "runner-task", includeSecretFiles: false } }]);
  assert.equal(starts.length, 1);
  assert.equal(starts[0]!.workspacePath, RESULT.worktreePath, "the worktree is the new local task's project");
  assert.equal(starts[0]!.workspaceIdentity, undefined, "a local task: no remote identity");
  assert.equal(starts[0]!.remoteSessionId, undefined);
  assert.equal(starts[0]!.submit, true);
  assert.match(starts[0]!.prompt, /^This task was moved back to this Mac from the runner remote:ssh:127\.0\.0\.1:2222:dev:/u);
  assert.match(starts[0]!.prompt, /new Git worktree on branch feature-back-01234567 at the runner's commit \(aaaaaaaaaaaa\)/u);
  assert.match(starts[0]!.prompt, /left out because they may contain secrets: \.env\.runner/u);
  assert.match(starts[0]!.prompt, /<earlier-conversation>\nUser: Continue the parser\n\nAssistant: Runner made runner-new\.txt\n<\/earlier-conversation>/u);
  assert.match(starts[0]!.prompt, /Run the tests here\.$/u);
  assert.match(describeMovedBack(RESULT), /^Moved back to this Mac · .*move-0123456789ab on branch feature-back-01234567\. The runner task stays there unchanged\. Left out/u);
});

test("only SSH runner tasks that are not running can move back; nothing is asked or started otherwise", async () => {
  assert.match(refuseMoveTaskBack({}) ?? "", /SSH runner workspace only/u);
  assert.match(refuseMoveTaskBack({ workspaceIdentity: IDENTITY }) ?? "", /SSH runner workspace only/u, "a path or identity without its remote session is never enough");
  assert.match(refuseMoveTaskBack({ workspaceIdentity: "remote:docker:dev:/w", remoteSessionId: "r" }) ?? "", /SSH runner workspace only/u);
  assert.equal(refuseMoveTaskBack({ workspaceIdentity: IDENTITY, remoteSessionId: "r" }), null);
  for (const status of ["running", "waiting", "paused"]) {
    const { value, calls } = deps({}, status);
    const outcome = await runMoveTaskBack(value, SOURCE, { includeSecretFiles: false });
    assert.deepEqual(outcome, { status: "refused", message: "Wait for this task to finish or stop it before moving it back." });
    assert.deepEqual(calls, ["read runner-task"], `${status}: nothing moved`);
  }
  const local = deps();
  assert.equal((await runMoveTaskBack(local.value, { sessionId: "t", workspacePath: "/Users/me/app" }, { includeSecretFiles: false })).status, "refused");
  assert.deepEqual(local.calls, []);
  const empty = deps({ readSession: async () => ({ session: { title: "x" }, messages: [] }) });
  assert.deepEqual(await runMoveTaskBack(empty.value, SOURCE, { includeSecretFiles: false }), { status: "refused", message: "Nothing to move yet: this task has no messages." });
});

test("a failed move back starts nothing; a refused start says where the worktree is", async () => {
  const failed = deps({ moveBack: async () => { throw new Error("This task was not moved to this runner with its Git state; only a task moved with Move to runner… can move back."); } });
  const outcome = await runMoveTaskBack(failed.value, SOURCE, { includeSecretFiles: false });
  assert.equal(outcome.status, "failed");
  assert.match((outcome as { message: string }).message, /^Could not move this task back: This task was not moved/u);
  assert.equal(failed.starts.length, 0);
  const noStart = deps({ startTask: () => false });
  const refused = await runMoveTaskBack(noStart.value, SOURCE, { includeSecretFiles: false });
  assert.equal(refused.status, "failed");
  assert.match((refused as { message: string }).message, /Restored .*move-0123456789ab on branch feature-back-01234567, but could not start a task/u);
});

test("the Git-state move's first message and toast name the worktree branch and commit; a copy keeps its wording", () => {
  const base = { title: "Parser", projectName: "app", transcript: "User: hi", copy: { copiedFiles: 3, skippedSecretFiles: [".env"], skippedNestedRepositories: [] } };
  const git = { moveId: "0123456789abcdef", branch: "feature-01234567", baseCommit: "b".repeat(40), snapshotCommit: "c".repeat(40), runnerWorkspaceIdentity: IDENTITY };
  assert.match(buildRunnerHandoffFirstMessage({ ...base, copy: { ...base.copy, git } }), /^This task was moved to this machine from another computer \(task "Parser", project app\)\. The current folder is a Git worktree on branch feature-01234567 at the same commit \(bbbbbbbbbbbb\), with the same uncommitted changes \(3 files visible to Git; left out because they may contain secrets: \.env\)\./u);
  assert.match(buildRunnerHandoffFirstMessage(base), /The project's files were copied into the current folder: 3 files, uncommitted changes included; left out/u);
  const runner = { key: "k", label: "dev@127.0.0.1:2222", target: { kind: "ssh", host: "127.0.0.1", port: 2222, username: "dev" }, lastOpenedAt: 1 } as RunnerChoice;
  assert.match(describeMovedToRunner(runner, { remotePath: SOURCE.workspacePath, copiedFiles: 3, archiveBytes: 1, skippedSecretFiles: [], skippedNestedRepositories: [], git }), /app-task1234 on branch feature-01234567\. This task stays here unchanged\.$/u);
});

test("the move-back request carries the task's own identity and remote session; incomplete requests reach no host", () => {
  const listeners = new Map<string, (event: Event) => void>();
  const previousWindow = (globalThis as { window?: unknown }).window;
  (globalThis as { window?: unknown }).window = {
    addEventListener: (name: string, listener: (event: Event) => void) => listeners.set(name, listener),
    removeEventListener: (name: string) => listeners.delete(name),
    dispatchEvent: (event: Event) => {
      listeners.get(event.type)?.(event);
      return !event.defaultPrevented;
    },
  };
  const seen: unknown[] = [];
  const remove = addMoveTaskBackHost((request) => seen.push(request));
  try {
    assert.equal(requestMoveTaskBack({ taskId: "t", workspacePath: "/w", workspaceIdentity: IDENTITY, remoteSessionId: "remote-1", title: "Parser" }), true);
    assert.equal(requestMoveTaskBack({ taskId: "t", workspacePath: "/w", workspaceIdentity: IDENTITY, remoteSessionId: " " }), false);
    assert.equal(requestMoveTaskBack({ taskId: "t", workspacePath: "/w", workspaceIdentity: "", remoteSessionId: "remote-1" }), false);
    remove();
    assert.equal(requestMoveTaskBack({ taskId: "t", workspacePath: "/w", workspaceIdentity: IDENTITY, remoteSessionId: "remote-1" }), false, "no host after removal");
  } finally {
    (globalThis as { window?: unknown }).window = previousWindow;
  }
  assert.deepEqual(seen, [{ taskId: "t", workspacePath: "/w", workspaceIdentity: IDENTITY, remoteSessionId: "remote-1", title: "Parser" }]);
});
