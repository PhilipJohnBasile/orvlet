// Row 3134 (specs/session-auto-reconnect.md): a queued compact proves execution with the exact
// admitted command id in its context_compaction timeline part. Admission-only markers, other
// timeline types, another command id and absent/unknown statuses must not make it look consumed.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { MessageWithParts } from "@orvlet/contracts";
import {
  compactExecutionEvidenceBySourceCommandId,
  isCompactExecutionStatus,
  isTerminalCompactExecutionStatus,
} from "../src/runtime/methods/queued-input-execution-evidence.ts";

function message(
  id: string,
  part: Record<string, unknown> = {},
): MessageWithParts {
  return {
    info: { id, role: "assistant" },
    parts: [
      {
        id: `${id}_part`,
        sessionID: "sess_1",
        messageID: id,
        type: "timeline",
        timelineType: "context_compaction",
        display: "separator",
        operationId: "cmp_1",
        trigger: "manual",
        ...part,
      },
    ],
  } as unknown as MessageWithParts;
}

test("a completed compact timeline proves the exact command ran", () => {
  const evidence = compactExecutionEvidenceBySourceCommandId([
    message("msg_1", { sourceCommandId: "cmd_1", status: "completed" }),
  ]);
  assert.deepEqual(evidence.get("cmd_1"), {
    sourceCommandId: "cmd_1",
    messageID: "msg_1",
    status: "completed",
  });
  assert.equal(evidence.has("cmd_2"), false, "another command is not this command");
  assert.equal(evidence.has("cmd_1_extra"), false, "an exact identity is not a prefix");
});

test("started and retrying compact timelines prove execution but are not terminal", () => {
  for (const status of ["started", "retrying"]) {
    const evidence = compactExecutionEvidenceBySourceCommandId([
      message("msg_1", { sourceCommandId: "cmd_1", status }),
    ]);
    assert.equal(evidence.get("cmd_1")?.status, status);
    assert.equal(isCompactExecutionStatus(status), true);
    assert.equal(isTerminalCompactExecutionStatus(status), false);
  }
});

test("skipped, completed, failed and interrupted are terminal execution evidence", () => {
  for (const status of ["skipped", "completed", "failed", "interrupted"]) {
    assert.equal(isCompactExecutionStatus(status), true);
    assert.equal(isTerminalCompactExecutionStatus(status), true);
  }
});

test("admission-only, pending and unrelated timeline markers do not prove execution", () => {
  const evidence = compactExecutionEvidenceBySourceCommandId([
    message("msg_queued", { sourceCommandId: "cmd_queued", status: "queued" }),
    message("msg_pending", { sourceCommandId: "cmd_pending", status: "pending" }),
    message("msg_absent", { sourceCommandId: "cmd_absent" }),
    message("msg_fork", {
      sourceCommandId: "cmd_fork",
      status: "completed",
      timelineType: "session_fork",
    }),
    message("msg_model", {
      sourceCommandId: "cmd_model",
      status: "completed",
      timelineType: "model_change",
    }),
  ]);
  assert.equal(evidence.size, 0);
  assert.equal(isCompactExecutionStatus("queued"), false);
  assert.equal(isCompactExecutionStatus("pending"), false);
  assert.equal(isCompactExecutionStatus(undefined), false);
  assert.equal(isTerminalCompactExecutionStatus("queued"), false);
});

test("a never-started compact has no execution evidence", () => {
  assert.equal(compactExecutionEvidenceBySourceCommandId([]).size, 0);
});

test("the latest timeline status wins for the same exact command", () => {
  const evidence = compactExecutionEvidenceBySourceCommandId([
    message("msg_1", { sourceCommandId: "cmd_1", status: "started" }),
    message("msg_1", { sourceCommandId: "cmd_1", status: "interrupted" }),
  ]);
  assert.equal(evidence.get("cmd_1")?.status, "interrupted");
  assert.equal(isTerminalCompactExecutionStatus(evidence.get("cmd_1")?.status), true);
});
