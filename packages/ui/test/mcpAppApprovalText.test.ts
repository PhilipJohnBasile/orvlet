import assert from "node:assert/strict";
import { test } from "node:test";
import { describeMcpAppToolCallApproval } from "../src/artifacts/mcpAppApprovalText.js";

test("the MCP App header never claims approval under Full access, and names always-allow rules", () => {
  const full = describeMcpAppToolCallApproval("yolo");
  assert.doesNotMatch(full, /ask for approval/);
  assert.match(full, /Full access/);
  assert.match(full, /without asking/);
  for (const mode of ["build", "edit", "plan"]) {
    const text = describeMcpAppToolCallApproval(mode);
    assert.match(text, /ask for approval unless an always-allow rule covers them/);
  }
  const unknown = describeMcpAppToolCallApproval(null);
  assert.match(unknown, /Full access or an always-allow rule/);
});
