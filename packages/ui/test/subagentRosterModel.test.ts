// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/subagentRosterModel.test.ts
// specs/agent-teams.md, "Subagent roster actions": which actions a roster row offers and how the
// pane reads the runtime's answer to `messageSubagent`.
import assert from "node:assert/strict";
import test from "node:test";
import type { BackgroundWorkSummary, CommandAck } from "@orvlet/shared/orvlet-protocol-v4";
import { commandAckSchema, commandPayloadSchemas } from "@orvlet/shared/orvlet-protocol-v4";
import {
  readSubagentMessageAck,
  subagentRosterActions,
  subagentStopTargets,
  validateSubagentMessage,
} from "../src/app-shell/subagentRosterModel.js";
import enUS from "../src/i18n/locales/en-US.js";

function work(partial: Partial<BackgroundWorkSummary> & Pick<BackgroundWorkSummary, "workId">): BackgroundWorkSummary {
  return { kind: "subagent", title: partial.workId, status: "running", startedAt: 1, anchorRowId: null, ...partial };
}

test("stop targets: one running, cancellable control work per child; ambiguous or uncancellable children get none", () => {
  const targets = subagentStopTargets([
    work({ workId: "agent_a", childSessionId: "child_a" }),
    work({ workId: "agent_b1", childSessionId: "child_b" }),
    work({ workId: "agent_b2", childSessionId: "child_b" }),
    work({ workId: "agent_c", childSessionId: "child_c", cancellable: false }),
    work({ workId: "agent_d", childSessionId: "child_d", status: "cancelled" }),
    work({ workId: "bash_1", kind: "bash" }),
  ]);
  assert.deepEqual([...targets], [["child_a", "agent_a"]]);
  assert.equal(subagentStopTargets(undefined).size, 0);
});

test("a live subagent offers Message (steer) and Stop; an ended one offers Revive only", () => {
  const targets = new Map([["child_a", "agent_a"]]);
  assert.deepEqual(subagentRosterActions({ childSessionId: "child_a", status: "running" }, targets), {
    message: "steer",
    stopWorkId: "agent_a",
  });
  assert.deepEqual(subagentRosterActions({ childSessionId: "child_x", status: "blocked" }, targets), { message: "steer" });
  for (const status of ["success", "failed", "cancelled", "lost"] as const) {
    assert.deepEqual(subagentRosterActions({ childSessionId: "child_a", status }, targets), { message: "revive" });
  }
});

test("messages are trimmed and bounded like the command schema", () => {
  assert.deepEqual(validateSubagentMessage("  keep going  "), { ok: true, text: "keep going" });
  assert.deepEqual(validateSubagentMessage("   "), { ok: false, reason: "empty" });
  assert.deepEqual(validateSubagentMessage("x".repeat(8001)), { ok: false, reason: "tooLong" });
  const schema = commandPayloadSchemas.messageSubagent;
  assert.ok(schema.safeParse({ childSessionId: "child_a", message: "x".repeat(8000) }).success);
  assert.ok(!schema.safeParse({ childSessionId: "child_a", message: "x".repeat(8001) }).success);
  assert.ok(!schema.safeParse({ childSessionId: "child_a", message: "  " }).success);
});

test("the ack is read as a delivery or as the runtime's rejection reason", () => {
  const accepted: CommandAck = commandAckSchema.parse({
    commandId: "c1",
    status: "accepted",
    revisionAtDecision: 3,
    result: { type: "messageSubagent", delivery: "resumed_background", agentId: "agent_a", childSessionId: "child_a" },
  });
  assert.deepEqual(readSubagentMessageAck(accepted), { kind: "delivered", delivery: "resumed_background" });
  const rejected: CommandAck = {
    commandId: "c2",
    status: "failed",
    revisionAtDecision: 3,
    reasonCode: "fault.command.subagentMessageRejected.not_found",
    message: "This subagent is not tracked by the task's runtime.",
  };
  assert.deepEqual(readSubagentMessageAck(rejected), {
    kind: "rejected",
    reason: "not_found",
    message: "This subagent is not tracked by the task's runtime.",
  });
});

test("every delivery and validation message has English text", () => {
  const messages = enUS as Record<string, string>;
  for (const key of [
    "subagentDirectory.delivery.steered",
    "subagentDirectory.delivery.queued",
    "subagentDirectory.delivery.resumed_background",
    "subagentDirectory.messageInvalid.empty",
    "subagentDirectory.messageInvalid.tooLong",
    "subagentDirectory.message",
    "subagentDirectory.revive",
    "subagentDirectory.stop",
  ]) {
    assert.equal(typeof messages[key], "string", key);
  }
});
