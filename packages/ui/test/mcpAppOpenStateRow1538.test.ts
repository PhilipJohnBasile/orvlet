import assert from "node:assert/strict";
import { test } from "node:test";
import { mcpAppOpenState } from "../src/ToolCallBlocks/renderers/mcp.js";

// Row 1538: a denied or cancelled MCP tool call is a legacy `stopped` row. It still offers
// "Open app from <server>" and opens with tool-cancelled instead of a result.
test("mcpAppOpenState offers the app for completed, failed and stopped rows", () => {
  assert.deepEqual(mcpAppOpenState("completed"), { failed: false, finished: true });
  assert.deepEqual(mcpAppOpenState("failed"), { failed: true, finished: true });
  assert.deepEqual(mcpAppOpenState("stopped"), { failed: true, finished: true });
  assert.deepEqual(mcpAppOpenState("pending"), { failed: false, finished: false });
  assert.deepEqual(mcpAppOpenState("in_progress"), { failed: false, finished: false });
});
