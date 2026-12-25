// Run with: pnpm exec tsx --test tests/session-replay.test.ts
// specs/session-replay.md: the pure replay builder (step order, tool input/output, diffs, subagent
// placement, size limits) and replay file validation.
import assert from "node:assert/strict";
import test from "node:test";
import type { OrvletPersistedMessage } from "../packages/shared/src/orvlet-task-types-core.ts";
import {
  buildSessionReplay,
  mapSessionReplayStrings,
  parseSessionReplayFile,
  SESSION_REPLAY_LIMITS,
  type SessionReplayStep,
} from "../packages/shared/src/session-replay.ts";

const kinds = (steps: readonly SessionReplayStep[]) => steps.map((step) => `${step.depth}:${step.kind}`);

const baseMessages: OrvletPersistedMessage[] = [
  { role: "user", content: "Fix the bug", timestamp: 1_000, attachments: [{ kind: "file", filename: "log.txt", mimeType: "text/plain" } as never] },
  {
    role: "assistant",
    content: "Looking.Done.",
    timestamp: 2_000,
    thought: "private reasoning",
    parts: [
      { type: "thought", content: "private reasoning" },
      { type: "content", content: "Looking." },
      { type: "tool-call", toolIndex: 0 },
      { type: "tool-call", toolIndex: 1 },
      { type: "content", content: "Done." },
    ],
    tools: [
      { toolName: "Bash", status: "completed", input: { command: "npm test\nsecond line" }, output: "ok", raw: { callId: "call-bash" } },
      {
        toolName: "Edit",
        status: "completed",
        input: { file_path: "/w/app.ts", old_string: "a\nb", new_string: "a\nc" },
        output: "",
        raw: {
          callId: "call-edit",
          display: {
            kind: "file_diff",
            filePath: "/w/app.ts",
            additions: 1,
            deletions: 1,
            structuredPatch: [{ oldStart: 1, oldLines: 2, newStart: 1, newLines: 2, lines: [" a", "-b", "+c"] }],
          },
        },
      },
    ],
  },
  { role: "user", content: "", timestamp: 2_500, syntheticTimeline: { type: "context_compaction" } as never },
];

test("messages become ordered steps; reasoning is not replayed", () => {
  const replay = buildSessionReplay({ taskId: "t1", title: "Fix", messages: baseMessages, now: 9 });
  assert.equal(replay.format, "orvlet-replay");
  assert.equal(replay.version, 1);
  assert.equal(replay.recordedAt, 2_500);
  assert.deepEqual(kinds(replay.steps), ["0:user", "0:assistant", "0:tool", "0:tool", "0:diff", "0:assistant"]);
  assert.deepEqual(
    replay.steps.map((step) => step.index),
    [0, 1, 2, 3, 4, 5],
  );
  const user = replay.steps[0] as Extract<SessionReplayStep, { kind: "user" }>;
  assert.deepEqual(user.attachments, ["log.txt"]);
  const bash = replay.steps[2] as Extract<SessionReplayStep, { kind: "tool" }>;
  assert.equal(bash.subject, "npm test");
  assert.equal(bash.output, "ok");
  assert.match(bash.input, /"command": "npm test\\nsecond line"/u);
  assert.doesNotMatch(JSON.stringify(replay), /private reasoning/u);
  const diff = replay.steps[4] as Extract<SessionReplayStep, { kind: "diff" }>;
  assert.deepEqual(diff.files, [{ path: "/w/app.ts", additions: 1, deletions: 1, lines: ["@@ -1,2 +1,2 @@", " a", "-b", "+c"] }]);
});

test("diffs come from the input when no display was recorded; failed edits have none", () => {
  const replay = buildSessionReplay({
    taskId: "t1",
    title: "Write",
    now: 1,
    messages: [
      {
        role: "assistant",
        content: "",
        timestamp: 5,
        tools: [
          { toolName: "Write", status: "completed", input: { file_path: "/w/new.txt", content: "x\ny\n" } },
          { toolName: "Edit", status: "failed", input: { file_path: "/w/a.ts", old_string: "a", new_string: "b" }, error: "no match" },
          { toolName: "MultiEdit", status: "completed", input: { file_path: "/w/m.ts", edits: [{ old_string: "1", new_string: "2" }] } },
        ],
      },
    ],
  });
  assert.deepEqual(kinds(replay.steps), ["0:tool", "0:diff", "0:tool", "0:tool", "0:diff"]);
  const write = replay.steps[1] as Extract<SessionReplayStep, { kind: "diff" }>;
  assert.deepEqual(write.files[0], { path: "/w/new.txt", additions: 2, deletions: 0, lines: ["@@ -1,0 +1,2 @@", "+x", "+y"] });
  const failed = replay.steps[2] as Extract<SessionReplayStep, { kind: "tool" }>;
  assert.equal(failed.status, "failed");
  assert.equal(failed.error, "no match");
  const multi = replay.steps[4] as Extract<SessionReplayStep, { kind: "diff" }>;
  assert.deepEqual(multi.files[0]?.lines, ["@@ -1,1 +1,1 @@", "-1", "+2"]);
});

test("large tool output keeps its head and tail and says how much was left out", () => {
  const huge = `HEAD${"x".repeat(200_000)}TAIL`;
  const replay = buildSessionReplay({
    taskId: "t1",
    title: "Big",
    now: 1,
    messages: [
      {
        role: "assistant",
        content: "",
        timestamp: 1,
        tools: [
          {
            toolName: "Bash",
            status: "completed",
            input: { command: "cat big.log" },
            output: huge,
            snapshotRefs: [{ field: "output", refId: "r", hash: "h", fullBytes: 1, previewBytes: 1 }],
          },
        ],
      },
    ],
  });
  const tool = replay.steps[0] as Extract<SessionReplayStep, { kind: "tool" }>;
  assert.ok(tool.output.startsWith("HEAD"));
  assert.ok(tool.output.endsWith("TAIL"));
  assert.ok(tool.output.length < SESSION_REPLAY_LIMITS.outputChars + 100);
  assert.equal(tool.outputOmittedChars, huge.length - SESSION_REPLAY_LIMITS.outputChars);
  assert.match(tool.output, /characters not shown/u);
  assert.equal(tool.outputShortenedByHost, true);
});

test("subagents follow their tool call, else their start time, else the end", () => {
  const child: OrvletPersistedMessage[] = [
    { role: "user", content: "Explore", timestamp: 2_100 },
    { role: "assistant", content: "", timestamp: 2_200, tools: [{ toolName: "Read", status: "completed", input: { file_path: "/w/x" }, output: "x" }] },
    { role: "assistant", content: "Found it", timestamp: 2_300 },
  ];
  const replay = buildSessionReplay({
    taskId: "t1",
    title: "Sub",
    now: 1,
    messages: baseMessages,
    subagents: [
      { childSessionId: "c-call", toolCallId: "call-bash", agentType: "explore", title: "By call", status: "success", messages: child },
      { childSessionId: "c-time", agentType: "plan", title: "By time", status: "failed", startedAt: 1_500, messages: [] },
      { childSessionId: "c-end", agentType: "review", title: "At end", status: "lost", startedAt: 99_000, messages: null, summary: "Lost" },
    ],
  });
  assert.deepEqual(kinds(replay.steps), [
    "0:user",
    "0:subagent-start", // c-time: started before the first later main step (the assistant at 2 000)
    "0:subagent-end",
    "0:assistant",
    "0:tool", // Bash (call-bash)
    "0:subagent-start", // c-call right after its tool call
    "1:user",
    "1:tool",
    "1:assistant",
    "0:subagent-end",
    "0:tool",
    "0:diff",
    "0:assistant",
    "0:subagent-start", // c-end at the end
    "0:subagent-end",
  ]);
  const unreadable = replay.steps.at(-1) as Extract<SessionReplayStep, { kind: "subagent-end" }>;
  assert.equal(unreadable.unreadable, true);
  assert.equal(unreadable.summary, "Lost");
});

test("step, subagent and per-subagent limits are counted", () => {
  const many: OrvletPersistedMessage[] = Array.from({ length: SESSION_REPLAY_LIMITS.steps + 10 }, (_, index) => ({
    role: "user" as const,
    content: `m${index}`,
    timestamp: index,
  }));
  const replay = buildSessionReplay({
    taskId: "t1",
    title: "Many",
    now: 1,
    messages: many,
    subagents: Array.from({ length: SESSION_REPLAY_LIMITS.subagents + 2 }, (_, index) => ({
      childSessionId: `c${index}`,
      agentType: "x",
      title: "x",
      status: "success" as const,
      messages: index === 0 ? many.slice(0, SESSION_REPLAY_LIMITS.subagentSteps + 3) : [],
    })),
  });
  assert.equal(replay.steps.length, SESSION_REPLAY_LIMITS.steps);
  assert.equal(replay.omitted?.subagents, 2);
  assert.equal(replay.omitted?.subagentSteps, 3);
  assert.ok((replay.omitted?.steps ?? 0) > 0);
});

test("replay files round-trip and bad files are refused with plain messages", () => {
  const replay = buildSessionReplay({ taskId: "t1", title: "Fix", messages: baseMessages, now: 9 });
  const parsed = parseSessionReplayFile(JSON.stringify(replay));
  assert.ok(parsed.ok);
  assert.deepEqual(parsed.replay, replay);
  assert.deepEqual(parseSessionReplayFile("{"), { ok: false, error: "This file is not a replay: it is not valid JSON." });
  assert.deepEqual(parseSessionReplayFile(JSON.stringify({ format: "other" })), { ok: false, error: "This file is not an Orvlet replay." });
  assert.match(
    (parseSessionReplayFile(JSON.stringify({ ...replay, version: 2 })) as { error: string }).error,
    /newer version/u,
  );
  const damaged = { ...replay, steps: [{ kind: "tool", index: 0 }] };
  assert.match((parseSessionReplayFile(JSON.stringify(damaged)) as { error: string }).error, /damaged/u);
  assert.match((parseSessionReplayFile(" ".repeat(SESSION_REPLAY_LIMITS.fileBytes + 1)) as { error: string }).error, /too large/u);
  // A hand-edited file cannot confuse the player's positions.
  const shuffled = { ...replay, steps: replay.steps.map((step) => ({ ...step, index: 7 })) };
  const renumbered = parseSessionReplayFile(JSON.stringify(shuffled));
  assert.ok(renumbered.ok);
  assert.deepEqual(
    renumbered.replay.steps.map((step) => step.index),
    replay.steps.map((_, index) => index),
  );
});

test("string mapping reaches every text but keeps kinds and statuses", () => {
  const replay = buildSessionReplay({ taskId: "t1", title: "Fix", messages: baseMessages, now: 9 });
  const upper = mapSessionReplayStrings(replay, (text) => text.toUpperCase());
  assert.equal(upper.format, "orvlet-replay");
  assert.equal(upper.title, "FIX");
  assert.deepEqual(
    upper.steps.map((step) => step.kind),
    replay.steps.map((step) => step.kind),
  );
  assert.equal((upper.steps[2] as { status: string }).status, "completed");
  assert.equal((upper.steps[2] as { output: string }).output, "OK");
});
