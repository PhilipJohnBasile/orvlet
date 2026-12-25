// Run with: pnpm exec tsx --test packages/services/test/dotRunningTurns.test.ts
// specs/dots.md, "Only while you are away": local tasks with a running turn are counted from the
// sessions-index turn-start and terminal transitions, per workspace identity and session.
import assert from "node:assert/strict";
import test from "node:test";
import { Emitter } from "@orvlet/rpc";
import { trackRunningTurns } from "../src/dots/runningTurns.js";

test("a turn start counts the task until its terminal phase; repeats and unknown ends change nothing", () => {
  const started = new Emitter<{ target: { workspacePath: string; workspaceIdentity?: string; sessionId: string } }>();
  const ended = new Emitter<{ target: { workspacePath: string; workspaceIdentity?: string; sessionId: string }; kind: "turn.completed" }>();
  const reports: number[] = [];
  const tracker = trackRunningTurns(
    { onSessionTurnStarted: started.event, onSessionTerminalEvent: ended.event } as never,
    { onRunningTaskCountChanged: (event) => void reports.push(event.runningTaskCount) },
  );
  const a = { workspacePath: "/p", sessionId: "s1" };
  const remote = { workspacePath: "/p", workspaceIdentity: "remote:ssh:host", sessionId: "s1" };
  started.fire({ target: a });
  started.fire({ target: a });
  started.fire({ target: remote });
  assert.equal(tracker.count(), 2, "same path on another identity is another task");
  ended.fire({ target: { workspacePath: "/p", sessionId: "other" }, kind: "turn.completed" });
  ended.fire({ target: a, kind: "turn.completed" });
  ended.fire({ target: remote, kind: "turn.completed" });
  assert.equal(tracker.count(), 0);
  assert.deepEqual(reports, [1, 2, 1, 0]);
  tracker.dispose();
  started.fire({ target: a });
  assert.equal(tracker.count(), 0, "disposed");
});

test("two syncers report the same shared turn once, even when a peer changes owner before settlement", () => {
  const started = new Emitter<{ target: { workspacePath: string; sessionId: string } }>();
  const ended = new Emitter<{ target: { workspacePath: string; sessionId: string }; kind: "turn.completed" }>();
  const stream = { onSessionTurnStarted: started.event, onSessionTerminalEvent: ended.event };
  const notices: string[] = [];
  let active = "A";
  const handles = ["A", "B"].map((id) => trackRunningTurns(stream as never, {
    onRunningTaskCountChanged: ({runningTaskCount}) => void notices.push(id + runningTaskCount),
  }, () => id === active));
  const target = { workspacePath: "/p", sessionId: "s1" };
  started.fire({ target });
  active = "B";
  ended.fire({ target, kind: "turn.completed" });
  started.fire({ target });
  ended.fire({ target, kind: "turn.completed" });
  assert.deepEqual(notices, ["A1", "A0", "B1", "B0"]);
  handles.forEach((handle) => handle.dispose());
});
