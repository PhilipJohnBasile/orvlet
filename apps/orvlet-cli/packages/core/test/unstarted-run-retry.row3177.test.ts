// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/unstarted-run-retry.row3177.test.ts
// specs/interrupted-turns.md, "Accepted runs that never started (row 3177)": which admitted inputs
// are candidates for the one retry. The classifier reads the record only; every other admitted
// start-now input keeps the existing restart rule (discarded, offered for sending again).
import assert from "node:assert/strict";
import { test } from "node:test";
import type { SessionInputRecord } from "@orvlet/contracts";
import {
  UNSTARTED_RUN_RETRY_PAYLOAD_KEY,
  unstartedRunRetryCandidate,
} from "../src/runtime/methods/unstarted-run-retry.ts";
import { restorableQueuedInput } from "../src/runtime/methods/steering-input-discard.ts";

const COMMAND = "cmd-1";

function record(
  overrides: Partial<SessionInputRecord> & { payload?: Record<string, unknown>; snapshot?: Record<string, unknown> | null } = {},
): SessionInputRecord {
  const { snapshot, payload, ...rest } = overrides;
  const id = rest.id ?? `queue_${COMMAND}`;
  return {
    id,
    sessionID: "sess_1" as SessionInputRecord["sessionID"],
    kind: "sendText",
    delivery: "startNow",
    admittedSequence: 7,
    status: "admitted",
    time: { created: 1_700_000_000_000, updated: 1_700_000_000_500 },
    ...rest,
    payload: {
      text: "Run the tests",
      intent: { queueItemId: id, kind: "sendText", sourceCommandId: COMMAND },
      sourceCommandType: "sendText",
      ...(snapshot === null
        ? {}
        : {
            [UNSTARTED_RUN_RETRY_PAYLOAD_KEY]: {
              v: 1,
              commandId: COMMAND,
              clientId: "client-1",
              branchGeneration: 2,
              workspaceKey: "/work/project",
              payload: { text: "Run the tests", toolDisallowlist: ["Bash"] },
              ...snapshot,
            },
          }),
      ...payload,
    },
  } as SessionInputRecord;
}

test("an admitted start-now message with its retry snapshot is a candidate", () => {
  const candidate = unstartedRunRetryCandidate(record());
  assert.deepEqual(candidate, {
    commandId: COMMAND,
    queueItemId: `queue_${COMMAND}`,
    clientId: "client-1",
    admittedSequence: 7,
    admittedAt: 1_700_000_000_000,
    branchGeneration: 2,
    workspaceKey: "/work/project",
    payload: { text: "Run the tests", toolDisallowlist: ["Bash"] },
  });
});

test("a record the snapshot cannot reproduce exactly is not a candidate", () => {
  const no = (value: SessionInputRecord, why: string) => assert.equal(unstartedRunRetryCandidate(value), null, why);
  no(record({ snapshot: null }), "no snapshot (an older build, or a command that gets none)");
  no(record({ status: "promoted" }), "already started");
  no(record({ status: "cancelled" }), "cancelled before it started");
  no(record({ status: "discarded" }), "already discarded");
  no(record({ status: "failed" }), "already failed");
  no(record({ delivery: "queue" }), "a queued input follows the queue restore rule");
  no(record({ delivery: "guide" }), "a guide");
  no(record({ kind: "compact" }), "not a message");
  no(record({ payload: { sourceCommandType: "editUserQuery" } }), "an edit of an earlier message");
  no(record({ payload: { sourceCommandType: undefined } }), "a record that does not name its command");
  no(record({ snapshot: { v: 2 } }), "an unknown snapshot version");
  no(record({ snapshot: { commandId: "cmd-other" } }), "a snapshot for another command");
  no(record({ id: "queue_cmd-other" }), "a record under another durable input id");
  no(record({ payload: { intent: { queueItemId: `queue_${COMMAND}`, sourceCommandId: "cmd-other" } } }), "an intent that names another command");
  no(record({ snapshot: { payload: { text: "Another text" } } }), "a snapshot whose text is not the record's text");
  no(record({ snapshot: { payload: "text" } }), "a snapshot payload that is not an object");
  no(record({ snapshot: { branchGeneration: -1 } }), "an invalid branch generation");
  no(record({ snapshot: { branchGeneration: 1.5 } }), "a fractional branch generation");
  no(record({ snapshot: { workspaceKey: "  " } }), "an empty workspace key");
  no(record({ snapshot: { clientId: 3 } }), "an invalid client id");
});

test("the first message of a new task is a candidate too", () => {
  const candidate = unstartedRunRetryCandidate(record({ payload: { sourceCommandType: "createSession" } }));
  assert.equal(candidate?.commandId, COMMAND);
  assert.deepEqual(candidate?.payload, { text: "Run the tests", toolDisallowlist: ["Bash"] });
});

test("a candidate is never also a restorable queue input", () => {
  assert.equal(restorableQueuedInput(record()), null);
});
