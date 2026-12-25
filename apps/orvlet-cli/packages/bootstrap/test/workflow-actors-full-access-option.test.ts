// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/workflow-actors-full-access-option.test.ts
// specs/dynamic-workflows.md, "Permission mode": the workflow confirmation offers "Let workflow
// agents act without asking (Full access)" only when the core offered it (the task is in Full
// access); the broker maps that answer to the explicit choice only for such a request, and never
// for another tool or a request that did not offer it.
import assert from "node:assert/strict";
import test from "node:test";
import { SessionEventType, type SessionEvent } from "@orvlet/contracts";
import { WORKFLOW_ACTORS_FULL_ACCESS_PERMISSION_OPTION_ID } from "@orvlet/shared";
import { v4AnswerToPermissionResponse } from "../src/orvlet-protocol/interaction-broker.ts";
import { buildProtocolPermissionOptions } from "../src/permission-options.ts";
import { ProductProjection } from "../src/orvlet-protocol-v4/product-projection.ts";

const OPTION = WORKFLOW_ACTORS_FULL_ACCESS_PERMISSION_OPTION_ID;

function pendingOptions(payload: Record<string, unknown>): string[] {
  const projection = new ProductProjection("sess_wf", "epoch");
  projection.applyEvent({
    id: "evt_wf",
    sessionId: "sess_wf",
    type: SessionEventType.PermissionRequested,
    timestamp: new Date(1_790_000_000_000),
    traceId: "trace",
    sequenceNumber: 1,
    payload: {
      requestId: "perm_wf",
      toolCallId: "call_wf",
      reason: "createWorkflow.runConfirmation",
      input: { script: "phase('x');" },
      ...payload,
    },
  } as unknown as SessionEvent);
  const pending = projection
    .getSnapshot()
    .pendingInteractions.find((item) => item.payload.kind === "permission");
  assert.ok(pending);
  if (pending.payload.kind !== "permission") return [];
  return pending.payload.options.map((option) => option.optionId);
}

test("the confirmation carries the actors' Full access option only when the core offered it", () => {
  assert.ok(pendingOptions({ toolName: "CreateWorkflow", workflowActorsFullAccessOffered: true }).includes(OPTION));
  assert.ok(pendingOptions({ toolName: "AmendWorkflow", workflowActorsFullAccessOffered: true }).includes(OPTION));
  assert.ok(!pendingOptions({ toolName: "CreateWorkflow" }).includes(OPTION), "not in Ask before changes");
  assert.ok(!pendingOptions({ toolName: "Bash", workflowActorsFullAccessOffered: true }).includes(OPTION));
});

test("the answer maps to the explicit choice only for a request that offered it", () => {
  const options = buildProtocolPermissionOptions({ toolName: "CreateWorkflow", input: {} });
  const chosen = v4AnswerToPermissionResponse({ optionId: OPTION }, options, "CreateWorkflow", undefined, true);
  assert.equal(chosen.decision, "allow");
  assert.equal(chosen.workflowActorsFullAccess, true);

  const notOffered = v4AnswerToPermissionResponse({ optionId: OPTION }, options, "CreateWorkflow", undefined, false);
  assert.equal(notOffered.decision, "deny", "an answer cannot claim what was not offered");
  assert.equal(notOffered.workflowActorsFullAccess, undefined);

  const otherTool = v4AnswerToPermissionResponse(
    { optionId: OPTION },
    buildProtocolPermissionOptions({ toolName: "Bash", input: { command: "ls" } }),
    "Bash",
    undefined,
    true,
  );
  assert.equal(otherTool.decision, "deny");

  const plainRun = v4AnswerToPermissionResponse({ optionId: "allowOnce" }, options, "CreateWorkflow", undefined, true);
  assert.equal(plainRun.decision, "allow");
  assert.equal(plainRun.workflowActorsFullAccess, undefined, "Run without the checkbox is a plain approval");
});
