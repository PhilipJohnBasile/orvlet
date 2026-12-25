// Run with: cd packages/ui && ../../node_modules/.bin/tsx --test test/resumeAtReset.row3181.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import {
  readResumeAtReset,
  resumeWorkspaceKey,
  sanitizeResumeAtReset,
  useResumeAtResetStore,
} from "../src/sidebar-tasks/resumeAtResetStore.ts";

function memoryStorage(initial: Record<string, string> = {}) {
  const values = new Map(Object.entries(initial));
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
    values,
  };
}

const NOW = Date.parse("2026-11-09T12:00:00Z");

test("row 3181: continuations survive a restart and are keyed by identity and task", () => {
  const storage = memoryStorage();
  const data = {
    continuations: [{ workspaceKey: "remote:ssh:box:/w", taskId: "t1", resumeAt: NOW + 1000, createdAt: NOW }],
    settings: { resumeAtResetDefault: true },
  };
  storage.setItem("orvlet-resume-at-reset", JSON.stringify(data));
  const read = readResumeAtReset(storage);
  assert.deepEqual(read.continuations, data.continuations);
  assert.equal(read.settings.resumeAtResetDefault, true);
  assert.equal(resumeWorkspaceKey("/w", " remote:ssh:box:/w "), "remote:ssh:box:/w");
  assert.equal(resumeWorkspaceKey("/w"), "/w");
});

test("row 3181: junk is dropped and the setting defaults on", () => {
  const data = sanitizeResumeAtReset({
    continuations: [
      { workspaceKey: "/w", taskId: "t1", resumeAt: NOW, createdAt: NOW },
      { workspaceKey: "", taskId: "t2", resumeAt: NOW, createdAt: NOW },
      { workspaceKey: "/w", taskId: "t3", resumeAt: -1, createdAt: NOW },
    ],
    settings: {},
  });
  assert.equal(data.continuations.length, 1);
  assert.equal(data.settings.resumeAtResetDefault, true);
  assert.equal(sanitizeResumeAtReset({ settings: { resumeAtResetDefault: false } }).settings.resumeAtResetDefault, false);
});

test("row 3181: a due continuation is taken once, a failed send can put it back, and cancel removes it", () => {
  useResumeAtResetStore.setState({ continuations: [], settings: { resumeAtResetDefault: true } });
  useResumeAtResetStore.getState().schedule({ workspaceKey: "/w", taskId: "t1", resumeAt: NOW - 1000, createdAt: NOW - 10_000, workspacePath: "/w" });
  const due = useResumeAtResetStore.getState().takeDue(NOW);
  assert.equal(due.length, 1);
  assert.equal(useResumeAtResetStore.getState().continuations.length, 0, "taken before the send");
  useResumeAtResetStore.getState().retryLater(due[0]!);
  assert.equal(useResumeAtResetStore.getState().continuations.length, 1);
  useResumeAtResetStore.getState().cancel("/w", "t1");
  assert.equal(useResumeAtResetStore.getState().continuations.length, 0);
});
