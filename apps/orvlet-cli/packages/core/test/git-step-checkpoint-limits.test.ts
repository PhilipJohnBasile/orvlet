// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/git-step-checkpoint-limits.test.ts
// Row 3408 (specs/trajectory-time-travel-row3408.md, "Limits"): the next tool batch never waits longer
// than the batch wait plus a short grace for a Git step checkpoint. A capture still running is ended,
// queued ones are abandoned, and each is recorded as no checkpoint, even one that finishes after its end.
// The off switch is recorded as "off". Fake tree port and session store.
import assert from "node:assert/strict";
import test from "node:test";
import {
  awaitGitStepCheckpoints,
  GIT_CHECKPOINT_ABORT_GRACE_MS,
  scheduleGitStepCheckpoint,
  type GitStepCheckpointRecord,
} from "../src/runtime/helpers/git-step-checkpoint.ts";
import type { GitStepCheckpointCapture, GitStepCheckpointOptions } from "../src/runtime/types.ts";

type Checkpoint = (folder: string, ref: string, label: string, options?: GitStepCheckpointOptions) => Promise<GitStepCheckpointCapture>;

function fakeRuntime(checkpoint: Checkpoint) {
  const saved: GitStepCheckpointRecord[] = [];
  const warnings: string[] = [];
  const runtime = {
    sessionId: "task_limits",
    workingDirectory: "/repo",
    config: { workspacePath: "/repo", workspaceIdentity: "remote:box/repo" },
    turnWorktreeTreePort: { capture: async () => ({ ok: false, reason: "unused" }), diff: async () => [], checkpoint },
    sessionStore: { saveSessionEntry: async (entry: { data: GitStepCheckpointRecord }) => void saved.push(entry.data) },
    logger: { debug() {}, warn: (_message: string, fields: { event?: string }) => void warnings.push(String(fields.event)) },
  };
  return { runtime: runtime as never, saved, warnings };
}

const ok = (commit: string): GitStepCheckpointCapture => ({ ok: true, root: "/repo", scope: "", commit, head: null, store: "/data/s.git", skippedFiles: [] });

test("a capture that respects its end is stopped at the batch wait and recorded as abandoned", async () => {
  const seen: GitStepCheckpointOptions[] = [];
  const { runtime, saved, warnings } = fakeRuntime((_folder, _ref, _label, options = {}) => {
    seen.push(options);
    return new Promise((resolve) => options.signal?.addEventListener("abort", () => resolve({ ok: false, notGit: false, reason: "ended" })));
  });
  scheduleGitStepCheckpoint(runtime, { kind: "step", userMessageId: "U1", toolMessageId: "A1" });
  scheduleGitStepCheckpoint(runtime, { kind: "step", userMessageId: "U1", toolMessageId: "A2" });
  const waited = await awaitGitStepCheckpoints(runtime, 100);
  assert.ok(waited < 100 + GIT_CHECKPOINT_ABORT_GRACE_MS, `waited ${waited} ms`);
  assert.equal(seen.length, 1, "the queued capture never started");
  assert.deepEqual(seen[0]!.workspace, { workspacePath: "/repo", workspaceIdentity: "remote:box/repo" });
  assert.equal(seen[0]!.maxNewBytes, 64 * 1024 * 1024);
  assert.deepEqual(saved.map((record) => [record.toolMessageId, record.unavailable, record.git]), [["A1", "failed", undefined], ["A2", "failed", undefined]]);
  assert.match(saved[0]!.reason ?? "", /abandoned/u);
  assert.deepEqual(warnings, ["checkpoint.git_step.abandoned"]);
});

test("a capture that ignores its end does not hold the batch past the grace, and its late result is not kept", async () => {
  let finish: (value: GitStepCheckpointCapture) => void = () => undefined;
  const { runtime, saved } = fakeRuntime(() => new Promise((resolve) => (finish = resolve)));
  scheduleGitStepCheckpoint(runtime, { kind: "step", userMessageId: "U1", toolMessageId: "A1" });
  const waited = await awaitGitStepCheckpoints(runtime, 100);
  assert.ok(waited < 100 + GIT_CHECKPOINT_ABORT_GRACE_MS + 200, `waited ${waited} ms`);
  assert.deepEqual(saved, [], "still running");
  finish(ok("c".repeat(40)));
  await awaitGitStepCheckpoints(runtime, 1_000);
  assert.equal(saved.length, 1);
  assert.equal(saved[0]!.git, undefined, "a capture that finished after its end may hold the next batch's changes");
  assert.equal(saved[0]!.unavailable, "failed");
});

test("a fast capture is kept; the off switch is recorded as off", async () => {
  const fast = fakeRuntime(async () => ok("d".repeat(40)));
  scheduleGitStepCheckpoint(fast.runtime, { kind: "turnStart", userMessageId: "U1" });
  await awaitGitStepCheckpoints(fast.runtime, 1_000);
  assert.equal(fast.saved[0]!.git?.commit, "d".repeat(40));
  assert.equal(fast.saved[0]!.git?.store, "/data/s.git");

  const off = fakeRuntime(async () => ({ ok: false, notGit: false, off: true, reason: "Git step checkpoints are turned off in Settings." }));
  scheduleGitStepCheckpoint(off.runtime, { kind: "turnStart", userMessageId: "U1" });
  await awaitGitStepCheckpoints(off.runtime, 1_000);
  assert.equal(off.saved[0]!.unavailable, "off");
});

test("ephemeral sessions never persist Git step checkpoints", async () => {
  let captures = 0;
  const { runtime, saved } = fakeRuntime(async () => { captures += 1; return ok("unused"); });
  Object.assign(runtime, { config: { ephemeral: true } });
  scheduleGitStepCheckpoint(runtime, { kind: "turnStart", userMessageId: "U1" });
  await awaitGitStepCheckpoints(runtime);
  assert.equal(captures, 0);
  assert.deepEqual(saved, []);
});

test("a replaced session receives no result of an earlier capture", async () => {
  const { runtime, saved } = fakeRuntime(async () => {
    Object.assign(runtime, { sessionId: "next" });
    return ok("earlier");
  });
  scheduleGitStepCheckpoint(runtime, { kind: "step", userMessageId: "U1", toolMessageId: "A1" });
  await awaitGitStepCheckpoints(runtime);
  assert.deepEqual(saved, []);
});
