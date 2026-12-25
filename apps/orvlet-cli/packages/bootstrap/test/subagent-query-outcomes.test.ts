// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/subagent-query-outcomes.test.ts
// Cold subagent status derivation (row 1589): after an agent runtime restart there is no live
// background task and no stopped event in the fresh event store, so the ended status must come
// from the child's persisted outcome. A background launch ACK completes the parent tool part
// before the child runs; reading that completion as success resurrects failed/cancelled
// helpers as done.
import assert from "node:assert/strict";
import test from "node:test";
import type { MessageWithParts, ToolPart } from "@orvlet/contracts";
import type { SubagentCandidate } from "../src/orvlet-protocol/subagent-query-contracts.ts";
import { endedStatus, lastChildOutcome } from "../src/orvlet-protocol/subagent-query-outcomes.ts";

function candidate(overrides: Partial<SubagentCandidate> = {}): SubagentCandidate {
  const part: ToolPart = {
    id: "part_1" as ToolPart["id"],
    sessionID: "sess_parent" as ToolPart["sessionID"],
    messageID: "msg_1" as ToolPart["messageID"],
    type: "tool",
    callID: "call_1",
    tool: "Agent",
    state: {
      status: "completed",
      input: { description: "Helper", prompt: "work", run_in_background: true },
      // The persisted background launch ACK is plain text, not the JSON AgentOutput.
      output: "Async agent launched successfully.\nagentId: agent_1 (internal ID)",
      title: "Helper",
      metadata: {},
      time: { start: 1, end: 2 },
    },
  };
  return {
    childSessionId: "sess_child",
    runInBackground: true,
    output: null,
    part,
    subagentType: "general-purpose",
    title: "Helper",
    ...overrides,
  };
}

test("cold background candidate keeps the child's failed outcome instead of the launch ACK", () => {
  assert.equal(
    endedStatus({ candidate: candidate(), childOutcome: { status: "failed" } }),
    "failed",
  );
});

test("cold background candidate keeps the child's cancelled outcome instead of the launch ACK", () => {
  assert.equal(
    endedStatus({ candidate: candidate(), childOutcome: { status: "cancelled" } }),
    "cancelled",
  );
});

test("cold background candidate with no child outcome is lost, never a fabricated success", () => {
  assert.equal(endedStatus({ candidate: candidate(), childOutcome: {} }), "lost");
});

test("cold background candidate with a successful child outcome stays success", () => {
  assert.equal(
    endedStatus({ candidate: candidate(), childOutcome: { status: "success" } }),
    "success",
  );
});

test("foreground candidate still reads its completed tool part as success", () => {
  assert.equal(
    endedStatus({ candidate: candidate({ runInBackground: false }), childOutcome: {} }),
    "success",
  );
});

test("live terminal background status still wins over the cold derivation", () => {
  assert.equal(
    endedStatus({
      candidate: candidate(),
      childOutcome: { status: "success" },
      background: { status: "cancelled" } as never,
    }),
    "cancelled",
  );
});

function childMessage(error: unknown): MessageWithParts {
  return {
    info: { role: "assistant", time: { created: 1, completed: 2 }, error },
    parts: [],
  } as unknown as MessageWithParts;
}

test("child outcome reads cancellation from the adapter error's structured data", () => {
  // The exact persisted shape of a pane-stopped child's final assistant message.
  const outcome = lastChildOutcome([
    childMessage({
      name: "AiSdkModelAdapterError",
      data: {
        message: "Model request was cancelled.",
        code: "model_request_cancelled",
        attribution: { source: "runtime", reason: "cancelled" },
        turnResult: "cancelled",
      },
    }),
  ]);
  assert.equal(outcome.status, "cancelled");
});

test("child outcome keeps a provider rejection failed under the same generic error name", () => {
  const outcome = lastChildOutcome([
    childMessage({
      name: "AiSdkModelAdapterError",
      data: {
        message: "Provider rejected the model request.",
        code: "invalid_model_request",
        attribution: { source: "provider", reason: "invalid_request" },
      },
    }),
  ]);
  assert.equal(outcome.status, "failed");
});

test("a recorded stopped status still wins over the cold derivation", () => {
  assert.equal(
    endedStatus({
      candidate: candidate({ stoppedStatus: "failed" }),
      childOutcome: { status: "success" },
    }),
    "failed",
  );
});
