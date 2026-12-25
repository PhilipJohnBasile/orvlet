// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/mcp-app-streaming-display-row1960.test.ts
// specs/mcp-apps.md "Streaming tool input to app views" (row 1960): the tool row of an MCP App tool
// carries its `mcp_tool` display (with `appResourceUri`) from tool_input_start, while the arguments
// still stream, so the app can be offered then. A tool that is not an MCP App has no display yet.
import assert from "node:assert/strict";
import test from "node:test";
import { SessionEventType, type SessionEvent } from "@orvlet/contracts";
import { ProductProjection } from "../src/orvlet-protocol-v4/product-projection.ts";

const SESSION = "sess_app_stream";
let sequence = 0;
function event(type: SessionEventType, payload: Record<string, unknown>): SessionEvent {
  sequence += 1;
  return {
    id: `evt_${sequence}`,
    sessionId: SESSION,
    turnId: "turn_1",
    type,
    timestamp: new Date(1_790_000_000_000 + sequence * 1_000),
    traceId: "trace",
    sequenceNumber: sequence,
    payload,
  } as unknown as SessionEvent;
}

function started(): ProductProjection {
  const projection = new ProductProjection(SESSION, "epoch");
  projection.applyEvent(event(SessionEventType.TurnStarted, { turnNumber: 1, input: "hi", messageId: "msg_user" }));
  return projection;
}

const toolRow = (projection: ProductProjection, toolCallId: string) =>
  projection.getSnapshot().rows.window.find((row) => row.kind === "toolCall" && row.toolCallId === toolCallId);

test("an MCP App tool's row has its app display from tool_input_start and keeps it while arguments stream", () => {
  const projection = started();
  const display = { kind: "mcp_tool", serverName: "notes", toolName: "show_note", appResourceUri: "ui://notes/note" };
  projection.applyEvent(event(SessionEventType.ModelStreaming, { kind: "tool_input_start", delta: "", done: false, assistantMessageId: "msg_a", toolCallId: "call_app", toolName: "mcp__notes__show_note", display }));
  const opened = toolRow(projection, "call_app");
  assert.equal(opened?.kind, "toolCall");
  assert.equal(opened?.status, "inputStreaming");
  assert.deepEqual((opened as { display?: unknown }).display, display);
  projection.applyEvent(event(SessionEventType.ModelStreaming, { kind: "tool_input_delta", delta: '{"text":"He', done: false, assistantMessageId: "msg_a", toolCallId: "call_app", toolName: "mcp__notes__show_note" }));
  projection.applyEvent(event(SessionEventType.ModelStreaming, { kind: "tool_input_end", delta: "", done: true, assistantMessageId: "msg_a", toolCallId: "call_app" }));
  const streamed = toolRow(projection, "call_app") as { display?: unknown; inputText: string };
  assert.deepEqual(streamed.display, display);
  assert.match(streamed.inputText, /He/);
});

test("a tool without an app has no display at tool_input_start", () => {
  const projection = started();
  projection.applyEvent(event(SessionEventType.ModelStreaming, { kind: "tool_input_start", delta: "", done: false, assistantMessageId: "msg_a", toolCallId: "call_plain", toolName: "Read" }));
  assert.equal((toolRow(projection, "call_plain") as { display?: unknown }).display, undefined);
});
