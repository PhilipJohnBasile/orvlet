import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { ToolCallRow } from "@orvlet/shared/orvlet-protocol-v4";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { AgentToolCallBlock } from "../src/ToolCallBlocks/renderers/agent.js";
import { toolCallRowToLegacyNode } from "../src/v4/toolCallRowAdapter.js";

const message = "Waiting for a free subagent slot (1 of 1 running, 1 waiting)";
const row = {
  kind: "toolCall", rowId: 1, createdAt: 1, createdAtSeq: 1, turnId: "turn-1", toolCallId: "call-1",
  toolName: "Agent", status: "running", inputText: JSON.stringify({ description: "second", prompt: "p", subagent_type: "general-purpose" }),
  mcpProgress: { progress: 0, message },
} as ToolCallRow;

test("a running Agent row shows the waiting line in the real renderer", async () => {
  const toolCallNode = toolCallRowToLegacyNode(row);
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(
        <OrvletIntlProvider>
          <AgentToolCallBlock {...({ toolCallNode, isRunning: true, workspacePath: "/w", statusLabel: "Running" } as never)} />
        </OrvletIntlProvider>,
      ),
    );
    assert.ok(container.textContent?.includes(message), container.textContent ?? "");
  } finally {
    await act(async () => root.unmount());
  }
});
