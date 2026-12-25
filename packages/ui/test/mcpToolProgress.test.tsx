import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { ToolCallRow } from "@orvlet/shared/orvlet-protocol-v4";
import {
  formatMcpProgressLabel,
  McpToolProgressLabel,
  readMcpToolProgress,
} from "../src/ToolCallBlocks/renderers/mcpProgress.js";
import { toolCallRowToLegacyNode } from "../src/v4/toolCallRowAdapter.js";

// MCP tool progress on the tool row (specs/mcp-tool-progress.md).

test("the label shows a percentage when the total is known, otherwise the count", () => {
  assert.equal(formatMcpProgressLabel({ progress: 2, total: 5 }), "40%");
  assert.equal(formatMcpProgressLabel({ progress: 1, total: 3 }), "33%");
  assert.equal(formatMcpProgressLabel({ progress: 12, total: 10 }), "100%");
  assert.equal(formatMcpProgressLabel({ progress: 7 }), "7");
  assert.equal(formatMcpProgressLabel({ progress: 3, total: 0, message: "Indexing" }), "3 · Indexing");
  assert.equal(formatMcpProgressLabel({ progress: 1, total: 4, message: "Indexing" }), "25% · Indexing");
});

test("the v4 row's validated progress reaches the renderer; invalid values are ignored", () => {
  const row = {
    kind: "toolCall",
    rowId: 1,
    createdAt: 1,
    createdAtSeq: 1,
    turnId: "turn-1",
    toolCallId: "call-1",
    toolName: "mcp__fixture__build",
    status: "running",
    inputText: "{}",
    display: { kind: "mcp_tool", serverName: "fixture", toolName: "build" },
    mcpProgress: { progress: 2, total: 5, message: "step 2" },
  } as ToolCallRow;
  const node = toolCallRowToLegacyNode(row);
  assert.deepEqual(readMcpToolProgress(node.toolCall.raw), { progress: 2, total: 5, message: "step 2" });
  assert.equal(readMcpToolProgress({ mcpProgress: { progress: "2" } }), undefined);
  assert.equal(readMcpToolProgress(undefined), undefined);
});

test("the rendered label is shown only while the call runs", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(<McpToolProgressLabel running progress={{ progress: 1, total: 4, message: "Indexing" }} />),
    );
    const label = container.querySelector('[data-testid="mcp-tool-progress"]');
    assert.equal(label?.textContent, "25% · Indexing");
    await act(async () => root.render(<McpToolProgressLabel running={false} progress={{ progress: 1 }} />));
    assert.equal(container.querySelector('[data-testid="mcp-tool-progress"]'), null);
  } finally {
    await act(async () => root.unmount());
  }
});
