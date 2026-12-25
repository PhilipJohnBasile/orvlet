// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/checkpoint-restore-command.test.ts
// specs/checkpoints.md: the restoreCheckpoint command handler (busy guard, blocked result, projection
// rebuild after a conversation change) and the CAS/row rules of its envelope.
import assert from "node:assert/strict";
import test from "node:test";
import { parseCommandEnvelope, type CommandEnvelope } from "@orvlet/shared/orvlet-protocol-v4";
import { checkpointRestoreHandlers } from "../src/orvlet-protocol-v4/commands/handlers/checkpoint-restore.ts";
import type { V4CommandCoreHost } from "../src/orvlet-protocol-v4/commands/types.ts";

function envelope(payload: Record<string, unknown>): CommandEnvelope {
  return {
    commandId: "cmd_1",
    clientId: "client",
    sessionId: "sess",
    baseRevision: 3,
    type: "restoreCheckpoint",
    payload,
    issuedAt: 0,
  } as unknown as CommandEnvelope;
}

function host(options: {
  running?: boolean;
  result: unknown;
  calls: string[];
}): V4CommandCoreHost {
  const record = {
    app: {
      sessionId: "sess",
      runtime: {
        applyCheckpointRestore: async (input: { checkpointId: string; mode: string }) => {
          options.calls.push(`apply:${input.checkpointId}:${input.mode}`);
          return options.result;
        },
      },
    },
    traceContext: { traceId: "trace", spanId: "span" },
    ...(options.running ? { activeAbortController: new AbortController() } : {}),
  };
  return {
    getRecord: () => record,
    rebuildConversationProjection: async (sessionId: string) => {
      options.calls.push(`rebuild:${sessionId}`);
    },
    afterLegacyStateMutation: async (_record: unknown, reason: string) => {
      options.calls.push(`mutation:${reason}`);
    },
  } as unknown as V4CommandCoreHost;
}

test("the envelope requires a base revision and a checkpoint id", () => {
  const valid = parseCommandEnvelope(envelope({ checkpointId: "turn:m1", mode: "files" }));
  assert.equal(valid.ok, true);
  const missingRevision = parseCommandEnvelope({
    ...envelope({ checkpointId: "turn:m1", mode: "files" }),
    baseRevision: undefined,
  });
  assert.equal(missingRevision.ok, false);
  assert.equal(parseCommandEnvelope(envelope({ checkpointId: "m1", mode: "files" })).ok, false);
});

test("a running task is refused with the busy guard and nothing is applied", async () => {
  const calls: string[] = [];
  await assert.rejects(
    checkpointRestoreHandlers.restoreCheckpoint(
      host({ running: true, result: null, calls }),
      envelope({ checkpointId: "turn:m1", mode: "both" }),
    ),
    (error: unknown) => (error as { reasonCode?: string }).reasonCode === "guard.checkpointRestoreBusy",
  );
  assert.deepEqual(calls, []);
});

test("a blocked plan is returned with its preview and does not rebuild the projection", async () => {
  const calls: string[] = [];
  const preview = {
    checkpointId: "turn:m1",
    modes: {
      both: { available: true },
      files: { available: true },
      conversation: { available: true },
    },
    conversation: null,
    files: [],
    notTracked: [],
    externalEditCount: 1,
  };
  const result = await checkpointRestoreHandlers.restoreCheckpoint(
    host({
      calls,
      result: { applied: false, reason: "externalEdits", preview, response: "choose" },
    }),
    envelope({ checkpointId: "turn:m1", mode: "files" }),
  );
  assert.equal(result?.type, "restoreCheckpoint");
  assert.equal(result?.type === "restoreCheckpoint" ? result.disposition : "", "blocked");
  assert.equal(result?.type === "restoreCheckpoint" ? result.reason : "", "externalEdits");
  assert.deepEqual(calls, ["apply:turn:m1:files"]);
});

test("a conversation change rebuilds the projection before acknowledging", async () => {
  const calls: string[] = [];
  const result = await checkpointRestoreHandlers.restoreCheckpoint(
    host({
      calls,
      result: {
        applied: true,
        restoreId: "restore_1",
        conversationChanged: true,
        writtenFileCount: 2,
        preview: {},
        response: "Restored the conversation and 2 files.",
      },
    }),
    envelope({ checkpointId: "restore:restore_0", mode: "both" }),
  );
  assert.equal(result?.type === "restoreCheckpoint" ? result.restoreId : "", "restore_1");
  assert.deepEqual(calls, [
    "apply:restore:restore_0:both",
    "rebuild:sess",
    "mutation:session_rewound",
  ]);
});

test("a projection rebuild drops memory events of turns cut from the active branch", async () => {
  const { SessionEventType } = await import("@orvlet/contracts");
  const { mergeColdConversationEvents } = await import(
    "../src/orvlet-protocol-v4/cold-event-merge.ts"
  );
  let sequence = 0;
  const event = (type: string, turnId: string, payload: Record<string, unknown> = {}) => {
    sequence += 1;
    return {
      id: `evt_${sequence}`,
      sessionId: "sess",
      turnId,
      type,
      timestamp: new Date(1_000 + sequence),
      traceId: "trace",
      sequenceNumber: sequence,
      payload,
    };
  };
  const memoryEvents = [
    event(SessionEventType.TurnStarted, "turn_cut", { messageId: "msg_cut", input: "undone" }),
    event(SessionEventType.TurnComplete, "turn_cut", { response: "done" }),
  ] as never;
  const withoutCut = mergeColdConversationEvents({ memoryEvents, messages: [], sessionId: "sess" });
  assert.ok(withoutCut.events.some((item) => String(item.turnId) === "turn_cut"));
  const withCut = mergeColdConversationEvents({
    memoryEvents,
    messages: [],
    sessionId: "sess",
    inactiveTurnIds: ["turn_cut"],
  });
  assert.equal(
    withCut.events.some((item) => String(item.turnId) === "turn_cut"),
    false,
  );
});
