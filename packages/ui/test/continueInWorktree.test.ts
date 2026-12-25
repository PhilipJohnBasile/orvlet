// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/continueInWorktree.test.ts
// specs/worktrees.md, "Continue a task in a new worktree": refusals, the order summary → worktree →
// task, nothing created when the summary fails, no task when creation or carrying fails, the new
// task in the worktree's own workspace, and sending only with a next step.
import assert from "node:assert/strict";
import test from "node:test";
import type { GitWorktreeCreateRequest, GitWorktreeCreateResult, OrvletMessageWithParts } from "@orvlet/shared";
import type { SuggestedTaskStartRequest } from "../src/lib/suggestedTaskStart.js";
import {
  buildWorktreeContinuationFirstMessage,
  CONTINUE_IN_WORKTREE_APP_COMMAND,
  parseContinueInWorktreeCommand,
  refuseContinueInWorktree,
  runContinueInWorktree,
  type ContinueInWorktreeDeps,
} from "../src/v4/continueInWorktree.js";

const message = (role: "user" | "assistant", text: string) =>
  ({ info: { role }, parts: [{ type: "text", text }] }) as unknown as OrvletMessageWithParts;

function created(overrides: Partial<GitWorktreeCreateResult> = {}): GitWorktreeCreateResult {
  return {
    worktreePath: "/data/worktrees/0123456789abcdef/wt-1",
    branch: "orvlet/fix-parser",
    baseCommit: "a".repeat(40),
    metadata: {} as GitWorktreeCreateResult["metadata"],
    copiedFiles: [],
    skippedIncludes: [],
    ...overrides,
  };
}

function fakeDeps(options: {
  summary?: string;
  summaryFails?: boolean;
  createFails?: boolean;
  result?: GitWorktreeCreateResult;
  messages?: OrvletMessageWithParts[];
} = {}) {
  const events: string[] = [];
  const createRequests: GitWorktreeCreateRequest[] = [];
  const started: SuggestedTaskStartRequest[] = [];
  const notices: string[] = [];
  const deps: ContinueInWorktreeDeps = {
    readSession: async () => ({
      session: { title: "Fix parser" },
      settings: { model: { current: { providerId: "p", modelId: "task-model" } } },
      messages: options.messages ?? [message("user", "Fix the parser"), message("assistant", "Fixed half")],
    }),
    generateWorkspaceText: async (params) => {
      events.push(`summary:${params.selection.modelId}`);
      if (options.summaryFails) throw new Error("provider down");
      return { text: options.summary ?? "- parser half fixed" };
    },
    createWorktree: async (request) => {
      events.push("create");
      createRequests.push(request);
      if (options.createFails) throw new Error("Uncommitted changes can only be brought to a worktree that starts at HEAD.");
      return options.result ?? created({ carriedChanges: { status: "carried", message: "", trackedFiles: 2, copiedUntrackedFiles: [], skippedUntrackedFiles: [] } });
    },
    reportCreated: () => events.push("report"),
    startTask: (request) => {
      events.push("start");
      started.push(request);
      return true;
    },
    notify: (text) => notices.push(text),
  };
  return { deps, events, createRequests, started, notices };
}

const target = { workspacePath: "/Users/me/repo", sessionId: "task-1" };
const options = { branchName: "", carryUncommittedChanges: true, parentLabel: "repo" };

test("/worktree parses and is offered as an app command", () => {
  assert.deepEqual(parseContinueInWorktreeCommand("/worktree"), {});
  assert.deepEqual(parseContinueInWorktreeCommand("  /Worktree  add tests "), { nextStep: "add tests" });
  assert.equal(parseContinueInWorktreeCommand("/worktrees"), null);
  assert.equal(parseContinueInWorktreeCommand("please /worktree"), null);
  assert.equal(CONTINUE_IN_WORKTREE_APP_COMMAND.insertText, "/worktree ");
});

test("refusals: attachments, temporary chats, remote workspaces and active work", () => {
  const base = { attachments: 0, temporary: false, activeWork: false };
  assert.equal(refuseContinueInWorktree(base), null);
  assert.equal(refuseContinueInWorktree({ ...base, attachments: 1 }), "/worktree does not take attachments.");
  assert.equal(refuseContinueInWorktree({ ...base, temporary: true }), "Temporary chats cannot be continued.");
  assert.equal(
    refuseContinueInWorktree({ ...base, workspaceIdentity: "ssh:box:/repo" }),
    "Continuing in a new worktree is available for local projects only.",
  );
  assert.equal(refuseContinueInWorktree({ ...base, activeWork: true }), "Wait for this task to finish or stop it before /worktree.");
});

test("summarizes first, then creates the worktree with the carry flag and link, then starts a linked task there", async () => {
  const fake = fakeDeps();
  const outcome = await runContinueInWorktree(fake.deps, target, { ...options, nextStep: "add the missing tests" });
  assert.equal(outcome, "started");
  assert.deepEqual(fake.events, ["summary:task-model", "create", "report", "start"]);
  assert.deepEqual(fake.createRequests[0], {
    workspacePath: "/Users/me/repo",
    title: "Fix parser",
    carryUncommittedChanges: true,
    createdBy: "user",
    continuedFrom: { sessionId: "task-1", title: "Fix parser", workspacePath: "/Users/me/repo" },
  });
  // The new task lives in the worktree's own workspace (no identity borrowed from the parent).
  assert.equal(fake.started[0]?.workspacePath, "/data/worktrees/0123456789abcdef/wt-1");
  assert.equal(fake.started[0]?.workspaceIdentity, undefined);
  assert.equal(fake.started[0]?.submit, true);
  assert.equal(
    fake.started[0]?.prompt,
    buildWorktreeContinuationFirstMessage({
      title: "Fix parser",
      branch: "orvlet/fix-parser",
      parentLabel: "repo",
      carried: true,
      summary: "- parser half fixed",
      nextStep: "add the missing tests",
    }),
  );
  assert.ok(fake.started[0]?.prompt.includes("uncommitted changes brought over"));
});

test("without a next step the task is only prefilled; a chosen branch name is the slug source", async () => {
  const fake = fakeDeps({ result: created() });
  await runContinueInWorktree(fake.deps, target, { ...options, branchName: "parser-v2", carryUncommittedChanges: false });
  assert.equal(fake.createRequests[0]?.title, "parser-v2");
  assert.equal(fake.createRequests[0]?.carryUncommittedChanges, false);
  assert.equal(fake.started[0]?.submit, false);
  assert.ok(fake.started[0]?.prompt.includes("uncommitted changes not brought over"));
});

test("a failed or empty summary creates nothing", async () => {
  const failing = fakeDeps({ summaryFails: true });
  assert.equal(await runContinueInWorktree(failing.deps, target, options), "failed");
  assert.deepEqual(failing.events, ["summary:task-model"]);
  assert.ok(failing.notices.some((text) => text.startsWith("Could not summarize this task: provider down")));

  const empty = fakeDeps({ messages: [] });
  assert.equal(await runContinueInWorktree(empty.deps, target, options), "refused");
  assert.deepEqual(empty.events, []);
  assert.ok(empty.notices.includes("Nothing to summarize yet."));
});

test("no task starts when the worktree cannot be created or the changes cannot be applied", async () => {
  const refused = fakeDeps({ createFails: true });
  assert.equal(await runContinueInWorktree(refused.deps, target, options), "failed");
  assert.deepEqual(refused.started, []);
  assert.ok(refused.notices.some((text) => text.startsWith("Could not create the worktree:")));

  const carryFailed = fakeDeps({
    result: created({
      carriedChanges: {
        status: "failed",
        message: "The worktree was created, but its changes could not be applied.",
        trackedFiles: 0,
        copiedUntrackedFiles: [],
        skippedUntrackedFiles: [],
      },
    }),
  });
  assert.equal(await runContinueInWorktree(carryFailed.deps, target, options), "failed");
  assert.deepEqual(carryFailed.started, []);
  assert.ok(carryFailed.notices.some((text) => text.endsWith("No task was started.")));
});

test("a remote workspace is refused before anything runs", async () => {
  const fake = fakeDeps();
  const outcome = await runContinueInWorktree(fake.deps, { ...target, workspaceIdentity: "ssh:box:/repo" }, options);
  assert.equal(outcome, "refused");
  assert.deepEqual(fake.events, []);
});
