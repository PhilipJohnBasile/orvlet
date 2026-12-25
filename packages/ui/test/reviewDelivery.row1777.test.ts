// Row 1777 (specs/multi-agent-commands.md, "Review delivery"): `/review` as a turn in the current task
// (inline, the review model for that turn only) or as a separate review task (detached, on the review
// model). The Host resolves the revision on a real repository; the commands are recorded.
import assert from "node:assert/strict";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { CommandAck } from "@orvlet/shared/orvlet-protocol-v4";
import { parseReviewModelRef, resolveWorktreePreferences } from "@orvlet/shared";
import { deliverReviewCommand } from "../src/v4/reviewDelivery.js";
import { buildReviewTurnPrompt } from "../src/lib/revisionReview.js";
import { createGitService } from "../../services/src/git/gitService.js";
import { commitFiles, git, initRepo, useFixtureGitEnvironment } from "../../services/test/fixtures/gitRepoFixture.js";

async function withRepo(run: (repo: string, commits: { base: string; head: string }) => Promise<void>) {
  const restoreEnv = useFixtureGitEnvironment();
  const base = await realpath(await mkdtemp(join(tmpdir(), "orvlet-review-delivery-")));
  try {
    const repo = await initRepo(join(base, "repo"));
    await git(repo, "config", "commit.gpgsign", "false");
    const first = await commitFiles(repo, "initial", { "a.txt": "a\n" });
    const head = await commitFiles(repo, "change a", { "a.txt": "A\n", "b.txt": "b\n" });
    await run(repo, { base: first, head });
  } finally {
    restoreEnv();
    await rm(base, { recursive: true, force: true });
  }
}

function recorder(result?: CommandAck["result"]) {
  const commands: Array<{ type: string; payload: Record<string, unknown>; target: string | null }> = [];
  return {
    commands,
    dispatch: async (type: string, payload: Record<string, unknown>, target: string | null): Promise<CommandAck> => {
      commands.push({ type, payload, target });
      return { commandId: `c${commands.length}`, status: "accepted", revisionAtDecision: 1, ...(result ? { result } : {}) } as CommandAck;
    },
  };
}

test("row 1777: inline sends one turn to the current task with the review model for that turn only", async () => {
  await withRepo(async (repo, commits) => {
    const gitService = createGitService();
    const recorded = recorder();
    try {
      const outcome = await deliverReviewCommand({
        delivery: "inline",
        revision: commits.head,
        reviewModel: { providerId: "ollama", modelId: "qwen3-coder" },
        sessionId: "task-1",
        workspacePath: repo,
        workspaceKey: repo,
        gitService,
        dispatchCommand: recorded.dispatch as never,
        submission: { modelSelection: { providerId: "cloud", modelId: "big" }, mode: "default" },
      });
      assert.equal(outcome.ok, true);
      assert.equal(recorded.commands.length, 1);
      const [command] = recorded.commands;
      assert.equal(command?.type, "sendText");
      assert.equal(command?.target, "task-1");
      assert.deepEqual(command?.payload.modelSelection, { providerId: "ollama", modelId: "qwen3-coder" });
      assert.deepEqual(command?.payload.modelExecution, { selectionScope: "execution" }, "the task keeps its own model");
      assert.equal(command?.payload.mode, "default");
      assert.equal(command?.payload.planEnabled, false);
      const text = String(command?.payload.text);
      assert.match(text, new RegExp(`^Review the commit ${commits.head.slice(0, 7)} \\(change a\\) \\(\`git diff ${commits.base.slice(0, 12)}\\.\\.${commits.head.slice(0, 12)}\`, 2 files\\)\\.`));
      assert.match(text, /Do not change any files/);

      // Without a review model the turn uses the composer's model and no execution override.
      const plain = recorder();
      await deliverReviewCommand({
        delivery: "inline", revision: "", reviewModel: null, sessionId: "task-1", workspacePath: repo, workspaceKey: repo, gitService,
        dispatchCommand: plain.dispatch as never, submission: { modelSelection: { providerId: "cloud", modelId: "big" } },
      }).then((result) => assert.equal(result.ok, false, "no upstream or default branch to compare the current branch with"));
      assert.equal(plain.commands.length, 0, "a target the Host cannot resolve sends nothing");
      const plainCommit = await deliverReviewCommand({
        delivery: "inline", revision: "HEAD", reviewModel: null, sessionId: "task-1", workspacePath: repo, workspaceKey: repo, gitService,
        dispatchCommand: plain.dispatch as never, submission: { modelSelection: { providerId: "cloud", modelId: "big" } },
      });
      assert.equal(plainCommit.ok, true);
      assert.deepEqual(plain.commands[0]?.payload.modelSelection, { providerId: "cloud", modelId: "big" });
      assert.equal(plain.commands[0]?.payload.modelExecution, undefined);

      // Inline needs an open task.
      const draft = await deliverReviewCommand({
        delivery: "inline", revision: "HEAD", reviewModel: null, sessionId: null, workspacePath: repo, workspaceKey: repo, gitService,
        dispatchCommand: plain.dispatch as never, submission: null,
      });
      assert.equal(draft.ok, false);
      assert.equal(plain.commands.length, 1);
    } finally {
      gitService.disposeAll();
    }
  });
});

test("row 1777: detached starts a separate review task on the review model in the same project", async () => {
  await withRepo(async (repo, commits) => {
    const gitService = createGitService();
    const recorded = recorder({ type: "createSession", sessionId: "review-task" } as never);
    try {
      const outcome = await deliverReviewCommand({
        delivery: "detached",
        revision: `${commits.base}..${commits.head}`,
        reviewModel: { providerId: "ollama", modelId: "qwen3-coder" },
        sessionId: "task-1",
        workspacePath: repo,
        workspaceKey: repo,
        gitService,
        dispatchCommand: recorded.dispatch as never,
        submission: { modelSelection: { providerId: "cloud", modelId: "big" } },
      });
      assert.ok(outcome.ok && outcome.delivery === "detached");
      assert.equal(outcome.taskId, "review-task");
      const [command] = recorded.commands;
      assert.equal(command?.type, "createSession");
      assert.equal(command?.target, null, "a new task, not the current one");
      assert.equal(command?.payload.workspaceId, repo);
      assert.deepEqual(command?.payload.config, { modelSelection: { providerId: "ollama", modelId: "qwen3-coder" } });
      const firstInput = command?.payload.firstInput as { text: string; modelSelection: unknown };
      assert.deepEqual(firstInput.modelSelection, { providerId: "ollama", modelId: "qwen3-coder" });
      assert.match(firstInput.text, new RegExp(`^Review the changes in ${commits.base}\\.\\.${commits.head}`));
    } finally {
      gitService.disposeAll();
    }
  });
});

test("row 1777: the delivery and review model settings", () => {
  assert.equal(resolveWorktreePreferences(undefined).reviewDelivery, "dialog");
  assert.equal(resolveWorktreePreferences({ reviewDelivery: "detached" }).reviewDelivery, "detached");
  assert.equal(resolveWorktreePreferences({ reviewDelivery: "sideways" as never }).reviewDelivery, "dialog");
  assert.deepEqual(resolveWorktreePreferences({ reviewModel: "lmstudio/qwen/qwen3-coder-30b" }).reviewModel, { providerId: "lmstudio", modelId: "qwen/qwen3-coder-30b" });
  assert.equal(resolveWorktreePreferences({ reviewModel: "nomodel" }).reviewModel, null);
  assert.equal(parseReviewModelRef("a/ b"), null);
  assert.match(buildReviewTurnPrompt({ label: "changes on x since main", baseCommit: "a".repeat(40), headCommit: "b".repeat(40), files: [] }), /0 files/);
});
