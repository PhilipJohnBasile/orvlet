// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/stored-session-phase.test.ts
// specs/dots.md, "Terminal status after a relaunch": stored summaries report each session's real
// terminal phase instead of always completedSuccess.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import {
  createSessionPhaseRecorder,
  readStoredSessionPhase,
  storedSummaryPhase,
  withStoredSessionPhases,
  writeStoredSessionPhase,
} from "../src/orvlet-protocol/stored-session-phase.ts";

async function withRoot(run: (root: string) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), "orvlet-session-phase-"));
  try {
    await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test("stored summaries carry the persisted terminal phase after a relaunch", async () => {
  await withRoot(async (root) => {
    await writeStoredSessionPhase(root, "stopped", "completedInterrupted");
    await writeStoredSessionPhase(root, "failed", "error");
    await writeStoredSessionPhase(root, "finished", "completedSuccess");
    await writeStoredSessionPhase(root, "crashed", "running");
    await mkdir(join(root, "session-phases"), { recursive: true });
    await writeFile(join(root, "session-phases", "broken.json"), "{not json");
    const stored = ["stopped", "failed", "finished", "crashed", "broken", "unknown"].map(
      (sessionId) => ({ sessionId, phase: "completedSuccess" as const, title: sessionId }),
    );
    const result = await withStoredSessionPhases(root, stored);
    assert.deepEqual(
      result.map((summary) => `${summary.sessionId}:${summary.phase}`),
      [
        "stopped:completedInterrupted",
        "failed:error",
        "finished:completedSuccess",
        // The owning agent ended during the turn.
        "crashed:completedInterrupted",
        "broken:completedSuccess",
        "unknown:completedSuccess",
      ],
    );
  });
});

test("only real session phases are persisted, once per change, in order", async () => {
  await withRoot(async (root) => {
    const errors: unknown[] = [];
    const recorder = createSessionPhaseRecorder(root, (error) => errors.push(error));
    recorder.record("task", "draft");
    await delay(20);
    assert.equal(await readStoredSessionPhase(root, "task"), null, "drafts are not persisted");
    recorder.record("task", "running");
    recorder.record("task", "running");
    recorder.record("task", "completedInterrupted");
    await delay(50);
    assert.equal(await readStoredSessionPhase(root, "task"), "completedInterrupted");
    assert.deepEqual(
      JSON.parse(await readFile(join(root, "session-phases", "task.json"), "utf8")),
      { version: 1, phase: "completedInterrupted" },
    );
    recorder.record("../escape", "error");
    await delay(20);
    assert.deepEqual(errors, []);
  });
});

test("the summary phase maps a stored running turn to stopped and a missing file to the default", () => {
  assert.equal(storedSummaryPhase(null), "completedSuccess");
  assert.equal(storedSummaryPhase("running"), "completedInterrupted");
  assert.equal(storedSummaryPhase("error"), "error");
});
