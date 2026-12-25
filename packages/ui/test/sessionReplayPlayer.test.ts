// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/sessionReplayPlayer.test.ts
// specs/session-replay.md: the player's state machine, its step interval, and export redaction and
// file names. The player is pure: it has no way to reach a task, a tool or a model.
import assert from "node:assert/strict";
import test from "node:test";
import { buildSessionReplay, parseSessionReplayFile, type SessionReplayStep } from "@orvlet/shared/session-replay";
import {
  describeReplayStep,
  initialReplayPlayerState,
  redactSessionReplay,
  replayPlayerReducer,
  replayStepIntervalMs,
  serializeSessionReplay,
  sessionReplayFileName,
  type ReplayPlayerAction,
  type ReplayPlayerState,
} from "../src/replay/sessionReplayPlayer.js";

const run = (state: ReplayPlayerState, ...actions: ReplayPlayerAction[]) => actions.reduce(replayPlayerReducer, state);

test("play advances one step per tick and stops at the end", () => {
  let state = replayPlayerReducer(initialReplayPlayerState(), { type: "load", total: 3 });
  assert.deepEqual(state, { position: 0, total: 3, playing: false, speed: 1 });
  state = run(state, { type: "play" }, { type: "tick" });
  assert.equal(state.position, 1);
  assert.equal(state.playing, true);
  state = run(state, { type: "tick" });
  assert.deepEqual([state.position, state.playing], [2, false], "the last step stops playback");
  state = run(state, { type: "tick" });
  assert.equal(state.position, 2);
  // Play at the end starts over.
  state = run(state, { type: "play" });
  assert.deepEqual([state.position, state.playing], [0, true]);
});

test("pause, step, seek, restart, end and speed", () => {
  let state = run(initialReplayPlayerState(5), { type: "play" }, { type: "tick" }, { type: "pause" });
  assert.deepEqual([state.position, state.playing], [1, false]);
  state = run(state, { type: "play" }, { type: "next" });
  assert.deepEqual([state.position, state.playing], [2, false], "stepping pauses");
  state = run(state, { type: "previous" }, { type: "previous" }, { type: "previous" });
  assert.equal(state.position, 0, "previous stops at the first step");
  state = run(state, { type: "seek", position: 99 });
  assert.equal(state.position, 4);
  state = run(state, { type: "seek", position: -3 }, { type: "end" });
  assert.equal(state.position, 4);
  state = run(state, { type: "restart" }, { type: "speed", speed: 4 }, { type: "speed", speed: 3 as never });
  assert.deepEqual([state.position, state.speed], [0, 4]);
  state = run(state, { type: "toggle" });
  assert.equal(state.playing, true);
  state = run(state, { type: "toggle" });
  assert.equal(state.playing, false);
  // A new replay keeps the chosen speed and starts at its first step.
  state = run(state, { type: "load", total: 0 });
  assert.deepEqual(state, { position: -1, total: 0, playing: false, speed: 4 });
  assert.equal(run(state, { type: "play" }).playing, false, "an empty replay cannot play");
});

test("the interval shrinks with speed and grows with long text, within bounds", () => {
  const short: SessionReplayStep = { index: 0, depth: 0, timestamp: 0, kind: "assistant", text: "ok" };
  const long: SessionReplayStep = { ...short, text: "x".repeat(50_000) };
  assert.equal(replayStepIntervalMs(short, 1), 1_200);
  assert.equal(replayStepIntervalMs(short, 2), 600);
  assert.equal(replayStepIntervalMs(short, 0.5), 2_400);
  assert.equal(replayStepIntervalMs(long, 1), 3_000);
  assert.equal(replayStepIntervalMs(undefined, 4), 300);
});

test("export redacts every string, marks the file and keeps it openable", () => {
  const replay = buildSessionReplay({
    taskId: "t1",
    title: "Deploy",
    now: 1,
    messages: [
      { role: "user", content: "Use key sk-proj-ABCDEFGHIJKLMNOPQRSTUV", timestamp: 1 },
      {
        role: "assistant",
        content: "",
        timestamp: 2,
        tools: [
          {
            toolName: "Bash",
            status: "completed",
            input: { command: "curl -H 'Authorization: Bearer abc.def' https://example.com" },
            output: "password=hunter2 in /Users/sam/project",
          },
        ],
      },
    ],
  });
  const redacted = redactSessionReplay(replay);
  assert.equal(redacted.redacted, true);
  const text = JSON.stringify(redacted);
  assert.doesNotMatch(text, /sk-proj-ABCDEFGHIJKLMNOPQRSTUV|hunter2|abc\.def|\/Users\/sam/u);
  assert.match(text, /\[REDACTED\]/u);
  assert.equal(replay.redacted, undefined, "the shown replay is not changed");
  const reopened = parseSessionReplayFile(serializeSessionReplay(replay));
  assert.ok(reopened.ok);
  assert.equal(reopened.replay.redacted, true);
  assert.equal(reopened.replay.steps.length, replay.steps.length);
});

test("file names and step labels are plain", () => {
  assert.equal(
    sessionReplayFileName("Fix: the *login* bug!", new Date("2026-09-26T10:00:00Z")),
    "Fix-the-login-bug-replay-2026-09-26.orvlet-replay.json",
  );
  assert.equal(sessionReplayFileName("", new Date("2026-09-26T10:00:00Z")), "task-replay-2026-09-26.orvlet-replay.json");
  assert.equal(
    describeReplayStep({ index: 0, depth: 0, timestamp: 0, kind: "tool", toolName: "Bash", subject: "npm test", status: "completed", input: "", output: "" }),
    "Bash · npm test",
  );
  assert.equal(
    describeReplayStep({ index: 0, depth: 0, timestamp: 0, kind: "diff", toolName: "Edit", files: [{ path: "/w/src/app.ts", additions: 1, deletions: 0, lines: [] }] }),
    "Changes · app.ts",
  );
});
