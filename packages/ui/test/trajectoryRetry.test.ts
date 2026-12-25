// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/trajectoryRetry.test.ts
// specs/trajectory-time-travel-row3408.md: scrubber positions, per-step changes from two file states,
// the kept conversation and prompt, the first message, the retry order (read → refuse → worktree →
// files → task) and that the source task's workspace is never written.
import assert from "node:assert/strict";
import test from "node:test";
import type {
  GitWorktreeCreateRequest,
  GitWorktreeCreateResult,
  OrvletMessageWithParts,
  WriteWorkspaceTextFileRequest,
} from "@orvlet/shared";
import type { CheckpointTreeItem } from "@orvlet/shared/orvlet-protocol-v4";
import type { SuggestedTaskStartRequest } from "../src/lib/suggestedTaskStart.js";
import {
  buildTrajectoryRetryFirstMessage,
  previousCheckpointId,
  retryConversation,
  runTrajectoryRetry,
  stepFileChanges,
  trajectoryGitNote,
  trajectoryPoints,
  TRAJECTORY_RETRY_GIT_EXACT,
  TRAJECTORY_RETRY_NO_GIT,
  type CheckpointFileState,
  type TrajectoryRetryDeps,
} from "../src/v4/trajectoryRetry.js";
import { retryProfileOptions } from "../src/v4/TrajectoryRetryDialog.js";

const turn = (id: string, turnIndex: number, preview: string): CheckpointTreeItem => ({
  kind: "turn", id: `turn:${id}`, depth: 0, turnIndex, preview, createdAt: turnIndex, files: [], unreadableFileCount: 0, latest: false,
});
const step = (id: string, turnIndex: number, stepIndex: number): CheckpointTreeItem => ({
  kind: "step", id: `step:${id}`, depth: 1, turnIndex, stepIndex, createdAt: turnIndex, toolNames: ["Write"], files: [], unreadableFileCount: 0,
});
const ITEMS: CheckpointTreeItem[] = [
  { kind: "start", id: "start", depth: 0 },
  turn("U1", 1, "Create a"),
  step("c1", 1, 1),
  turn("U2", 2, "Change a and b"),
  step("c2", 2, 1),
  step("c3", 2, 2),
];
const POINTS = trajectoryPoints(ITEMS);

const message = (messageId: string, role: "user" | "assistant", text: string) =>
  ({ info: { messageId, role }, parts: [{ type: "text", text }] }) as unknown as OrvletMessageWithParts;
const MESSAGES = [
  message("U1", "user", "Create a"),
  message("A1", "assistant", "Created a."),
  message("U2", "user", "Change a and b"),
  message("A2", "assistant", "Changed both."),
];

const state = (checkpointId: string, files: Record<string, string | null>): CheckpointFileState => ({
  checkpointId,
  files: Object.entries(files).map(([path, content]) => ({ path, content })),
  notTracked: [],
  unreadable: [],
});

test("the scrubber walks turns and steps; changes are measured from the previous point", () => {
  assert.deepEqual(POINTS.map((point) => point.id), ["turn:U1", "step:c1", "turn:U2", "step:c2", "step:c3"]);
  assert.equal(previousCheckpointId(POINTS, 0), "start");
  assert.equal(previousCheckpointId(POINTS, 1), "start");
  assert.equal(previousCheckpointId(POINTS, 2), "turn:U1");
  assert.equal(previousCheckpointId(POINTS, 3), "turn:U1");
  assert.equal(previousCheckpointId(POINTS, 4), "step:c2");
  const changes = stepFileChanges(
    state("turn:U1", { "a.txt": "one\n", "b.txt": null, "c.txt": "same\n" }),
    state("turn:U2", { "a.txt": "two\n", "b.txt": "new\n", "c.txt": "same\n" }),
  );
  assert.deepEqual(changes.map((change) => [change.path, change.status]), [
    ["a.txt", "changed"],
    ["b.txt", "created"],
  ]);
  assert.deepEqual(changes[0]!.lines, ["@@ -1 +1 @@", "-one", "+two"]);
  assert.deepEqual(changes[1]!.lines.slice(1), ["+new"]);
});

test("a turn keeps itself and asks the next prompt; a step asks its own turn again", () => {
  const fromTurn = retryConversation(POINTS, POINTS[0]!, MESSAGES);
  assert.equal(fromTurn.prompt, "Change a and b");
  assert.equal(fromTurn.transcript, "User: Create a\n\nAssistant: Created a.");
  const fromStep = retryConversation(POINTS, POINTS[3]!, MESSAGES);
  assert.equal(fromStep.prompt, "Change a and b");
  assert.equal(fromStep.transcript, "User: Create a\n\nAssistant: Created a.");
  const text = buildTrajectoryRetryFirstMessage({ title: "Task", point: POINTS[0]!, branch: "orvlet/task-retry", ...fromTurn, prompt: "Again" });
  assert.match(text, /^Retrying the task "Task" from turn 1 in a new worktree on branch orvlet\/task-retry\./u);
  assert.ok(text.endsWith("> User: Create a\n> Assistant: Created a.\nNew request\nAgain"), text);
  assert.doesNotMatch(text, /\n\s*\n/u, "no empty lines");
});

const GIT = { commit: "c".repeat(40), head: "b".repeat(40) as string | null, skippedFiles: [], truncatedPaths: 0 };

function fakeDeps(options: { unreadable?: boolean; createFails?: boolean; worktreeFiles?: Record<string, string>; git?: CheckpointFileState["git"]; restoreFails?: boolean } = {}) {
  const events: string[] = [];
  const worktree = new Map(Object.entries(options.worktreeFiles ?? { "/wt/a.txt": "final\n", "/wt/b.txt": "final b\n" }));
  const writes: WriteWorkspaceTextFileRequest[] = [];
  const started: SuggestedTaskStartRequest[] = [];
  const notices: string[] = [];
  const deps: TrajectoryRetryDeps = {
    readFileState: async (checkpointId) => {
      events.push(`state:${checkpointId}`);
      return {
        ...state(checkpointId, { "a.txt": "one\n", "b.txt": null, "dir/c.txt": "c\n" }),
        ...(options.git ? { git: options.git, files: [{ path: "a.txt", content: "one\n" }, { path: "image.png", omitted: "binary" as const }] } : { git: null, gitUnavailable: "notRecorded" as const }),
        unreadable: options.unreadable ? [{ id: "r", message: "gone" }] : [],
      };
    },
    checkPoint: async () => true,
    readMessages: async () => MESSAGES,
    createWorktree: async (request: GitWorktreeCreateRequest): Promise<GitWorktreeCreateResult> => {
      events.push(
        request.restoreTree
          ? `create:${request.workspacePath}:base=${request.baseRef}:restore=${request.restoreTree}${request.restoreTreeStore ? `:store=${request.restoreTreeStore}` : ""}:carry=${request.carryUncommittedChanges}`
          : `create:${request.workspacePath}:${request.carryUncommittedChanges}`,
      );
      if (options.createFails) throw new Error("not a repository");
      return {
        worktreePath: "/wt", branch: "orvlet/task-retry", baseCommit: request.baseRef ?? "a".repeat(40), metadata: { readiness: { phase: "ready" } } as GitWorktreeCreateResult["metadata"], copiedFiles: [], skippedIncludes: [],
        ...(request.carryUncommittedChanges ? { carriedChanges: { status: "carried" as const, message: "", trackedFiles: 1, copiedUntrackedFiles: [], skippedUntrackedFiles: [] } } : {}),
        ...(request.restoreTree ? { checkpointRestore: { status: options.restoreFails ? "failed" as const : "restored" as const, checkpoint: request.restoreTree, changedPaths: 2, ...(options.restoreFails ? { message: "restore failed" } : {}) } } : {}),
      };
    },
    readTextFile: async ({ path }) => {
      const content = worktree.get(path);
      return content === undefined ? { status: "missing", message: "missing" } : { status: "ok", path, content, version: { sha256: `sha:${content}`, size: content.length, mtimeMs: 0 } };
    },
    writeTextFile: async (request) => {
      events.push(`write:${request.path}`);
      writes.push(request);
      worktree.set(request.path, request.content);
      return { status: "saved", version: { sha256: "x", size: 0, mtimeMs: 0 } };
    },
    deleteTextFile: async ({ path }) => {
      events.push(`delete:${path}`);
      worktree.delete(path);
      return { status: "deleted" };
    },
    startTask: (request) => {
      events.push(`start:${request.workspacePath}`);
      started.push(request);
      return true;
    },
    notify: (text) => notices.push(text),
  };
  return { deps, events, worktree, writes, started, notices };
}

const TARGET = { workspacePath: "/project", sessionId: "sess" };
const OPTIONS = {
  title: "Task",
  points: POINTS,
  point: POINTS[0]!,
  branchName: "",
  prompt: "Change a and b, but differently",
  modelSelection: { providerId: "local", modelId: "model-b" },
  agentProfile: { profileId: "custom:Warm", profileName: "Warm" },
};

test("retry reads, creates the worktree, puts files back and starts the task on the chosen model", async () => {
  const fake = fakeDeps();
  assert.equal(await runTrajectoryRetry(fake.deps, TARGET, OPTIONS), "started");
  assert.deepEqual(fake.events, [
    "state:turn:U1",
    "create:/project:true",
    "write:/wt/a.txt",
    "delete:/wt/b.txt",
    "write:/wt/dir/c.txt",
    "start:/wt",
  ]);
  assert.equal(fake.worktree.get("/wt/a.txt"), "one\n");
  assert.equal(fake.worktree.has("/wt/b.txt"), false);
  assert.equal(fake.writes.find((write) => write.path === "/wt/dir/c.txt")?.create, true);
  assert.ok(fake.writes.every((write) => write.workspaceRoot === "/wt"), "only the worktree is written");
  assert.deepEqual(fake.started[0]?.modelSelection, OPTIONS.modelSelection);
  assert.deepEqual(fake.started[0]?.agentProfile, OPTIONS.agentProfile);
  assert.match(fake.started[0]!.prompt, /Change a and b, but differently$/u);
});

test("with a Git checkpoint the worktree starts at its HEAD with its exact files; nothing is written file by file", async () => {
  const fake = fakeDeps({ git: GIT });
  assert.equal(await runTrajectoryRetry(fake.deps, TARGET, OPTIONS), "started");
  assert.deepEqual(fake.events, [
    "state:turn:U1",
    `create:/project:base=${GIT.head}:restore=${GIT.commit}:carry=undefined`,
    "start:/wt",
  ]);
  assert.deepEqual(fake.writes, [], "binary and other files come from the checkpoint, not from text writes");
  assert.match(fake.started[0]!.prompt, new RegExp(TRAJECTORY_RETRY_GIT_EXACT.replace(/[.()]/gu, "\\$&"), "u"));
  const failed = fakeDeps({ git: GIT, restoreFails: true });
  assert.equal(await runTrajectoryRetry(failed.deps, TARGET, OPTIONS), "failed");
  assert.deepEqual(failed.started, []);
  assert.match(failed.notices.at(-1) ?? "", /could not write the Git checkpoint/u);
  // A checkpoint in Orvlet's own store: the worktree is restored from that store; skipped credential files are named.
  const stored = fakeDeps({ git: { ...GIT, store: "/data/checkpoints/s.git", skippedCredentialFiles: [".env", "keys/id_ed25519"] } });
  assert.equal(await runTrajectoryRetry(stored.deps, TARGET, OPTIONS), "started");
  assert.equal(stored.events[1], `create:/project:base=${GIT.head}:restore=${GIT.commit}:store=/data/checkpoints/s.git:carry=undefined`);
  assert.ok(stored.notices.some((notice) => notice.includes("2 files whose names suggest credentials were never stored in the checkpoint and are not in the worktree: .env, keys/id_ed25519.")), stored.notices.join("\n"));
  const unborn = fakeDeps({ git: { ...GIT, head: null } });
  assert.equal(await runTrajectoryRetry(unborn.deps, TARGET, OPTIONS), "refused");
  assert.deepEqual(unborn.events, ["state:turn:U1"]);
});

test("without a Git checkpoint the first message and the note say so instead of claiming an exact state", async () => {
  const fake = fakeDeps();
  assert.equal(await runTrajectoryRetry(fake.deps, TARGET, OPTIONS), "started");
  assert.ok(fake.started[0]!.prompt.includes(TRAJECTORY_RETRY_NO_GIT));
  assert.ok(!fake.started[0]!.prompt.includes("exactly"));
  const none = trajectoryGitNote({ ...state("turn:U1", {}), git: null, gitUnavailable: "notRecorded" });
  assert.deepEqual(none, { exact: false, text: "No Git checkpoint was recorded for this step, so only files edited by file tools are shown; shell changes and commits are not." });
  assert.equal(trajectoryGitNote(state("turn:U1", {})).exact, false, "an older Host without the field is not exact either");
  assert.match(trajectoryGitNote({ ...state("turn:U1", {}), gitUnavailable: "notGit" }).text, /not a Git repository/u);
  const exact = trajectoryGitNote({ ...state("turn:U1", {}), git: { ...GIT, skippedFiles: ["big.bin"] } });
  assert.equal(exact.exact, true);
  assert.match(exact.text, /including changes made by shell commands\. 1 untracked file was too large/u);
  const credentials = trajectoryGitNote({ ...state("turn:U1", {}), git: { ...GIT, skippedCredentialFiles: [".env", ".npmrc"] } });
  assert.match(credentials.text, /Not stored because the names suggest credentials: \.env, \.npmrc\./u);
  assert.match(trajectoryGitNote({ ...state("turn:U1", {}), git: null, gitUnavailable: "off" }).text, /turned off in Settings/u);
  assert.match(trajectoryGitNote({ ...state("turn:U1", {}), git: null, gitUnavailable: "gone" }).text, /no longer available \(it expired after 14 days/u);
});

test("an unreadable history, a remote project or a failed creation starts nothing", async () => {
  const unreadable = fakeDeps({ unreadable: true });
  assert.equal(await runTrajectoryRetry(unreadable.deps, TARGET, OPTIONS), "refused");
  assert.deepEqual(unreadable.events, ["state:turn:U1"]);
  const remote = fakeDeps();
  assert.equal(await runTrajectoryRetry(remote.deps, { ...TARGET, workspaceIdentity: "ssh://host/project" }, OPTIONS), "refused");
  assert.deepEqual(remote.events, []);
  const failed = fakeDeps({ createFails: true });
  assert.equal(await runTrajectoryRetry(failed.deps, TARGET, OPTIONS), "failed");
  assert.deepEqual(failed.started, []);
});

test("the profile list shows each profile's temperature and keeps Default first", () => {
  const options = retryProfileOptions([
    { name: "Warm", source: "user", enabled: true, scope: "user", generationDefaults: { temperature: 0.9 } },
    { name: "Plain", source: "user", enabled: true, scope: "workspace" },
    { name: "Off", source: "user", enabled: false, scope: "user" },
  ] as never);
  assert.deepEqual(options.map((option) => option.label), [
    "Default · model default temperature",
    "Plain · model default temperature",
    "Warm · temperature 0.9",
  ]);
  assert.equal(options[2]!.profileId, "custom:Warm");
});

test("an unconfirmed restore or changed task cannot start a retry", async () => {
  const fake = fakeDeps({ git: GIT });
  const create = fake.deps.createWorktree;
  fake.deps.createWorktree = async (request) => {
    const result = await create(request);
    delete result.checkpointRestore;
    return result;
  };
  assert.equal(await runTrajectoryRetry(fake.deps, TARGET, OPTIONS), "failed");
  assert.deepEqual(fake.started, []);
  const stale = fakeDeps();
  stale.deps.checkPoint = async () => false;
  assert.equal(await runTrajectoryRetry(stale.deps, TARGET, OPTIONS), "refused");
  assert.deepEqual(stale.events, ["state:turn:U1"]);
  const remote = fakeDeps();
  assert.equal(await runTrajectoryRetry(remote.deps, { ...TARGET, remoteSessionId: "remote" }, OPTIONS), "refused");
  assert.deepEqual(remote.events, []);
});

test("retry refuses unsafe paths and incomplete file records before creating anything", async () => {
  for (const file of [{ path: "missing" }, ...["../x", ".git/config", "a/.Git/index", ".env", "/x", "a\\b"].map((path) => ({ path, content: null }))]) {
    const fake = fakeDeps();
    fake.deps.readFileState = async (id) => ({ ...state(id, {}), files: [file] });
    assert.equal(await runTrajectoryRetry(fake.deps, TARGET, OPTIONS), "refused");
    assert.deepEqual(fake.events, []);
  }
});

test("retry omits inactive messages and secrets and refuses a missing prompt boundary", () => {
  const points = POINTS.map((point) => point.id === "turn:U1" ? { ...point, messageIds: ["U1", "A1"] } : point);
  const messages = [message("U1", "user", "API_KEY=hidden-value-123"), message("removed", "assistant", "inactive"), ...MESSAGES.slice(1)];
  const result = retryConversation(points, points[0]!, messages);
  assert.doesNotMatch(result.transcript, /inactive|hidden-value-123/u);
  assert.throws(() => retryConversation(points, points[0]!, messages.slice(0, 2)), /no longer available/u);
});
