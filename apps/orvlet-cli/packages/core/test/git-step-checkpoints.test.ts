// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/git-step-checkpoints.test.ts
// Row 3408 (specs/trajectory-time-travel-row3408.md, "Git step checkpoints"): which checkpoint stands for
// a point, one step per tool batch, shell-only steps, and the Git file state merged over the file-tool
// state. Pure, with a fake tree port.
import assert from "node:assert/strict";
import test from "node:test";
import { groupTurnSteps, type ConversationTurn, type FileHistoryRecord } from "../src/runtime/helpers/checkpoint-tree-plan.ts";
import { resolveGitPoint } from "../src/runtime/helpers/git-checkpoint-file-state.ts";
import type { GitStepCheckpointRecord } from "../src/runtime/helpers/git-step-checkpoint.ts";
import { gitPointFor, turnStepsWithGit, withGitFileState } from "../src/runtime/methods/checkpoint-tree-git.ts";
import type { TurnWorktreeTreePort } from "../src/runtime/types.ts";

const record = (id: string, time: number, messageId: string, toolMessageId?: string, toolName = "Write"): FileHistoryRecord => ({
  id, kind: "tool", time, sequence: time, toolName, messageId, ...(toolMessageId ? { toolMessageId } : {}), shell: false,
  changes: [{ path: `/ws/${id}.txt`, after: id }],
} as FileHistoryRecord);

const git = (key: string, kind: "turnStart" | "step", userMessageId: string, createdAt: number, toolMessageId?: string, commit = key.padEnd(40, "0")): GitStepCheckpointRecord => ({
  key, kind, userMessageId, createdAt, sequence: createdAt, durationMs: 5,
  ...(toolMessageId ? { toolMessageId } : {}),
  git: { root: "/repo", scope: "", commit, head: "h".padEnd(40, "0"), ref: `refs/orvlet/checkpoints/t/${key}`, skippedFiles: [] },
});

const TURN: ConversationTurn = { index: 1, userMessageId: "U1", createdAt: 0, messageIds: ["U1", "A1", "A2", "A3"] };

test("steps are one per assistant message's tool batch; older records group by their user message", () => {
  const steps = groupTurnSteps([record("r1", 1, "U1", "A1"), record("r2", 2, "U1", "A1"), record("r3", 3, "U1", "A2")]);
  assert.deepEqual(steps.map((step) => step.map((entry) => entry.id)), [["r1", "r2"], ["r3"]]);
  const old = groupTurnSteps([record("o1", 1, "U1"), record("o2", 2, "U1")]);
  assert.deepEqual(old.map((step) => step.map((entry) => entry.id)), [["o1", "o2"]]);
});

test("a batch that changed files only through the shell is a step when it has a Git checkpoint", () => {
  const records = [record("r1", 10, "U1", "A1"), record("r3", 30, "U1", "A3")];
  const gits = [git("k0", "turnStart", "U1", 5), git("k1", "step", "U1", 11, "A1"), git("k2", "step", "U1", 20, "A2"), git("k3", "step", "U1", 31, "A3")];
  const steps = turnStepsWithGit(TURN, records, gits);
  assert.deepEqual(steps.map((step) => (step.kind === "git" ? `git:${step.record.key}` : step.records.map((entry) => entry.id).join())), ["r1", "git:k2", "r3"]);
});

test("each point resolves to its own checkpoint, and says so when there is none", () => {
  const records = [record("r1", 10, "U1", "A1"), record("r3", 30, "U1", "A3"), record("old", 40, "U2")];
  const turns: ConversationTurn[] = [TURN, { index: 2, userMessageId: "U2", createdAt: 35, messageIds: ["U2"] }];
  const gits = [git("k0", "turnStart", "U1", 5), git("k1", "step", "U1", 11, "A1"), git("k2", "step", "U1", 20, "A2"), git("k3", "step", "U1", 31, "A3")];
  const keyOf = (id: string) => {
    const point = gitPointFor(id, turns, records);
    const resolution = point ? resolveGitPoint(gits, point) : null;
    return resolution && "record" in resolution ? resolution.record.key : resolution?.unavailable;
  };
  assert.equal(keyOf("start"), "k0");
  assert.equal(keyOf("step:r1"), "k1");
  assert.equal(keyOf("step:git:k2"), "k2");
  assert.equal(keyOf("turn:U1"), "k3", "a turn: the checkpoint after its last batch");
  assert.equal(keyOf("step:old"), "notRecorded", "an older record without a tool message");
  assert.equal(keyOf("turn:U2"), "notRecorded", "a turn with no checkpoint at all");
  // A turn whose last batch has no checkpoint is not exact.
  assert.equal(resolveGitPoint(gits.slice(0, 3), { kind: "turn", userMessageId: "U1", toolMessageIds: ["A1", "A3"] }).hasOwnProperty("unavailable"), true);
  // `start` needs the first turn's turn-start.
  assert.deepEqual(resolveGitPoint(gits.slice(1), { kind: "start", firstUserMessageId: "U1" }), { unavailable: "notRecorded" });
  const failed: GitStepCheckpointRecord = { key: "kf", kind: "step", userMessageId: "U1", toolMessageId: "A9", createdAt: 50, sequence: 50, durationMs: 1, unavailable: "failed", reason: "config names a program" };
  assert.deepEqual(resolveGitPoint([failed], { kind: "step", toolMessageId: "A9" }), { unavailable: "failed", reason: "config names a program" });
});

test("Git content wins for every path it lists and those paths leave notTracked", async () => {
  const commits = { k0: "a".repeat(40), k1: "b".repeat(40) };
  const contents: Record<string, Record<string, string | null>> = {
    [commits.k1]: { "sub/x.txt": "X1\n", "sub/gone.txt": null, "sub/bin.dat": "\u0000" },
  };
  const port: TurnWorktreeTreePort = {
    capture: async () => ({ ok: false, reason: "unused" }),
    diff: async () => [],
    checkpoint: async () => ({ ok: false, notGit: false, reason: "unused" }),
    checkpointChanges: async (_root, scope, from, to) => {
      assert.equal(scope, "sub");
      assert.deepEqual([from, to], [commits.k0, commits.k1]);
      return ["sub/x.txt", "sub/gone.txt", "sub/bin.dat"];
    },
    readCheckpointFile: async (_root, commit, path) => {
      const value = contents[commit]?.[path];
      if (value === undefined || value === null) return { kind: "absent" };
      return value.includes("\u0000") ? { kind: "binary" } : { kind: "text", content: value };
    },
  };
  const gits: GitStepCheckpointRecord[] = [
    { ...git("k0", "turnStart", "U1", 5, undefined, commits.k0), git: { ...git("k0", "turnStart", "U1", 5).git!, commit: commits.k0, scope: "sub" } },
    { ...git("k1", "step", "U1", 11, "A1"), git: { ...git("k1", "step", "U1", 11, "A1").git!, commit: commits.k1, scope: "sub" } },
  ];
  const records = [record("r1", 10, "U1", "A1")];
  const base = {
    checkpointId: "step:r1",
    files: [{ path: "x.txt", content: "from the file tool\n" }, { path: "ignored.log", content: "tool only\n" }],
    notTracked: [{ path: "x.txt", toolNames: ["Bash"] }, { path: "elsewhere.txt", toolNames: ["Bash"] }],
    unreadable: [],
  };
  const merged = await withGitFileState({ port, checkpointId: "step:r1", turns: [TURN], records, gitRecords: gits, maxBytes: 1024 }, base);
  assert.deepEqual(merged.files, [
    { path: "bin.dat", omitted: "binary" },
    { path: "gone.txt", content: null },
    { path: "ignored.log", content: "tool only\n" },
    { path: "x.txt", content: "X1\n" },
  ]);
  assert.deepEqual(merged.notTracked, [{ path: "elsewhere.txt", toolNames: ["Bash"] }]);
  assert.deepEqual(merged.git, { commit: commits.k1, head: "h".padEnd(40, "0"), skippedFiles: [], truncatedPaths: 0 });

  const gone = await withGitFileState(
    { port: { ...port, checkpointAvailable: async () => false }, checkpointId: "step:r1", turns: [TURN], records, gitRecords: gits, maxBytes: 1024 },
    base,
  );
  assert.deepEqual({ git: gone.git, gitUnavailable: gone.gitUnavailable, files: gone.files }, { git: null, gitUnavailable: "gone", files: base.files }, "a checkpoint that is gone is never shown as exact");

  const none = await withGitFileState({ port, checkpointId: "step:r1", turns: [TURN], records, gitRecords: [], maxBytes: 1024 }, base);
  assert.deepEqual({ git: none.git, gitUnavailable: none.gitUnavailable, files: none.files }, { git: null, gitUnavailable: "notRecorded", files: base.files });
});
