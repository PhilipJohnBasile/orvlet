// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Focused row 3302 regression tests for shell-file-change-summaries.ts:
// drained-steering turn attribution parity between readShellSummary and addShellSummaries,
// and preservation of legacy ModelComplete shell summaries.
import assert from "node:assert/strict";
import test from "node:test";
import {
  SessionEventType,
  type EventId,
  type SessionEvent,
  type SessionId,
  type TraceId,
  type TurnFileChangeSummary,
  type TurnId,
} from "@orvlet/contracts";
import {
  buildColdFileChangeSummaries,
  readConversationFileChangesFromEvents,
} from "../src/orvlet-protocol-v4/cold-file-change-summaries.ts";
import { addShellSummaries, withShellFiles } from "../src/orvlet-protocol-v4/shell-file-change-summaries.ts";

const SESSION_ID = "sess-row3302-shell-summary" as SessionId;
const TRACE_ID = "trace-row3302" as TraceId;
const TURN_ID = "turn-1" as TurnId;

function makeEvent(
  seq: number,
  type: SessionEventType,
  payload: unknown,
  turnId: TurnId = TURN_ID,
): SessionEvent {
  return {
    id: `evt-${seq}` as EventId,
    sessionId: SESSION_ID,
    turnId,
    traceId: TRACE_ID,
    type,
    timestamp: new Date(1_700_000_000_000 + seq * 1_000),
    sequenceNumber: seq,
    payload,
  };
}

function makeShellSummary(path: string, treePath: string): TurnFileChangeSummary {
  return {
    additions: 3,
    deletions: 1,
    files: 1,
    items: [
      {
        path,
        treePath,
        origin: "shell",
        additions: 3,
        deletions: 1,
        writeCount: 1,
      },
    ],
    shell: {
      status: "tracked",
      root: "/repo",
      scope: "",
      startTree: "a".repeat(40),
      endTree: "b".repeat(40),
    },
  };
}

test("drained-steering turn keeps TurnFileChangesCaptured bound to its payload.messageId in both readShellSummary and addShellSummaries", async () => {
  const shellSummary = makeShellSummary("/repo/guided.txt", "guided.txt");
  const events: SessionEvent[] = [
    makeEvent(1, SessionEventType.TurnStarted, { turnNumber: 0, input: "first", messageId: "u1" }),
    makeEvent(2, SessionEventType.TurnSteerDrained, {
      targetTurnId: TURN_ID,
      pendingInputIds: ["q1"],
      drainedInputs: [{ pendingInputId: "q1", messageId: "u2", text: "steer", delivery: "guide" }],
    }),
    makeEvent(3, SessionEventType.ModelComplete, {
      content: "done",
      stopReason: "stop",
      querySource: "main_turn",
      toolCallCount: 0,
      usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
    }),
    makeEvent(4, SessionEventType.TurnComplete, {
      response: "done",
      tokenCount: 15,
      toolCallCount: 0,
      duration: 10,
      resultType: "success",
    }),
    makeEvent(5, SessionEventType.TurnFileChangesCaptured, {
      messageId: "u2",
      fileChanges: shellSummary,
    }),
  ];

  // Cold hydration summary map attaches shell changes only to u2, never u1.
  const cold = await buildColdFileChangeSummaries({
    events,
    messageIds: ["u1", "u2"],
    readArtifact: async () => assert.fail("no checkpoints"),
  });
  assert.equal(cold.get("u1"), undefined);
  assert.deepEqual(
    cold.get("u2")?.items.map((item) => item.path),
    ["/repo/guided.txt"],
  );

  // Querying u1 must agree with addShellSummaries and not inherit u2's shell diff via turnId.
  const u1Query = await readConversationFileChangesFromEvents({
    events,
    messageIds: ["u1"],
    targetTurnId: TURN_ID,
    readArtifact: async () => assert.fail("no checkpoints"),
  });
  assert.equal(u1Query.files, 0);
  assert.deepEqual(u1Query.items, []);
  assert.equal(u1Query.shell, undefined);

  // Querying u2 (with runtime turnId, split product turnId, or no turnId) returns u2's shell diff + hunks.
  const patchCalls: string[] = [];
  for (const targetTurnId of [TURN_ID, `${TURN_ID}~q1` as TurnId, null] as const) {
    const u2Query = await readConversationFileChangesFromEvents({
      events,
      messageIds: ["u2"],
      targetTurnId,
      readArtifact: async () => assert.fail("no checkpoints"),
      readShellPatch: async (_shell, treePath) => {
        patchCalls.push(treePath);
        return [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 3, lines: ["-old", "+a", "+b", "+c"] }];
      },
    });
    assert.equal(u2Query.files, 1);
    assert.equal(u2Query.shell, "tracked");
    assert.deepEqual(u2Query.items.map((item) => item.path), ["/repo/guided.txt"]);
    assert.equal(u2Query.items[0]!.patches.length, 1);
  }
  assert.deepEqual(patchCalls, ["guided.txt", "guided.txt", "guided.txt"]);

  // Live unsplit row query containing both [u1, u2] still sees u2's shell diff.
  const combined = await withShellFiles(
    { files: 0, additions: 0, deletions: 0, items: [] },
    events,
    ["u1", "u2"],
    TURN_ID,
    undefined,
  );
  assert.deepEqual(combined.items.map((item) => item.path), ["/repo/guided.txt"]);

  // Direct turn query without messageIds still falls back to turnId.
  const byTurnOnly = await withShellFiles(
    { files: 0, additions: 0, deletions: 0, items: [] },
    events,
    [],
    TURN_ID,
    undefined,
  );
  assert.deepEqual(byTurnOnly.items.map((item) => item.path), ["/repo/guided.txt"]);
});

test("legacy ModelComplete shell summaries remain readable in both addShellSummaries and readConversationFileChangesFromEvents", async () => {
  const legacyShell = makeShellSummary("/repo/legacy.txt", "legacy.txt");
  const events: SessionEvent[] = [
    makeEvent(1, SessionEventType.TurnStarted, { turnNumber: 0, input: "legacy", messageId: "u1" }),
    makeEvent(2, SessionEventType.ModelComplete, {
      content: "done",
      stopReason: "stop",
      querySource: "main_turn",
      toolCallCount: 0,
      usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
      fileChanges: legacyShell,
    }),
  ];

  const summaries = new Map<string, TurnFileChangeSummary>();
  addShellSummaries(summaries, events, new Set(["u1", "u2"]));
  assert.deepEqual(
    summaries.get("u1")?.items.map((item) => item.path),
    ["/repo/legacy.txt"],
  );
  assert.equal(summaries.get("u2"), undefined);

  const u1Query = await readConversationFileChangesFromEvents({
    events,
    messageIds: ["u1"],
    targetTurnId: TURN_ID,
    readArtifact: async () => assert.fail("no checkpoints"),
  });
  assert.equal(u1Query.shell, "tracked");
  assert.deepEqual(u1Query.items.map((item) => item.path), ["/repo/legacy.txt"]);

  // Split product turn id on legacy events does not leak u1's summary onto u2.
  const splitQuery = await readConversationFileChangesFromEvents({
    events,
    messageIds: ["u2"],
    targetTurnId: `${TURN_ID}~q1` as TurnId,
    readArtifact: async () => assert.fail("no checkpoints"),
  });
  assert.equal(splitQuery.files, 0);
  assert.deepEqual(splitQuery.items, []);
});
