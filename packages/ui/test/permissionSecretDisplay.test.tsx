import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { JSDOM } from "jsdom";
import type { OrvletPermissionRequest } from "@orvlet/shared";
import { PermissionDialog } from "../src/PermissionDialog.js";
import { ToolCallBlock } from "../src/ToolCallBlocks.js";
import type { TaskChatToolCallTreeNode } from "../src/lib/toolCallTree.js";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";

const secret = "sk-proj-APPROVALSYNTHETIC1234567890";
const command = `/usr/bin/printf '%s\\n' 'TOKEN=${secret}'`;

test("the actual permission panel shows the exact raw command without approving it", () => {
  const request: OrvletPermissionRequest = {
    type: "permission_request",
    taskId: "approval-task",
    traceId: "approval-trace" as OrvletPermissionRequest["traceId"],
    requestId: "approval-request",
    kind: "execute",
    title: "Bash",
    options: [
      { optionId: "once", kind: "allow_once", name: "Allow" },
      { optionId: "always", kind: "allow_always", name: "Always allow this command" },
      { optionId: "deny", kind: "reject_once", name: "Deny" },
    ],
    raw: { toolName: "Bash", rawInput: { command } },
  };
  const before = JSON.stringify(request);
  let responses = 0;
  const html = renderToStaticMarkup(
    <OrvletIntlProvider>
      <PermissionDialog request={request} workspacePath="/tmp/project" onRespond={() => { responses++; }} />
    </OrvletIntlProvider>,
  );
  const dom = new JSDOM(html);
  try {
    const panel = dom.window.document.querySelector('[data-testid="permission-panel"]');
    assert.ok(panel);
    assert.equal(panel.querySelector("pre")?.textContent, command);
    assert.equal(panel.querySelector('[data-testid="secret-mask-notice"]'), null);
    assert.equal(panel.querySelector('[data-testid="secret-reveal"]'), null);
    assert.deepEqual(
      [...panel.querySelectorAll("[data-permission-option-kind]")].map((option) => option.getAttribute("data-permission-option-kind")),
      ["allowOnce", "allowAlways", "rejectOnce"],
    );
    assert.equal(responses, 0);
    assert.equal(JSON.stringify(request), before);
  } finally {
    dom.window.close();
  }
});

test("ordinary execution history keeps masking the same command and output", () => {
  const node = {
    toolCall: {
      toolId: "completed-bash",
      toolName: "Bash",
      kind: "execute",
      title: `TOKEN=${secret}`,
      input: { command },
      output: `TOKEN=${secret}`,
      status: "completed",
    },
    childToolCalls: [],
  } as TaskChatToolCallTreeNode;
  const before = JSON.stringify(node);
  const html = renderToStaticMarkup(
    <OrvletIntlProvider><ToolCallBlock toolCallNode={node} workspacePath="/tmp/project" /></OrvletIntlProvider>,
  );
  assert.equal(html.includes(secret), false);
  assert.ok(html.includes("••••••••"));
  assert.equal(JSON.stringify(node), before);
});
