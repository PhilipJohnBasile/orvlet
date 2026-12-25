// A2UI surfaces over MCP (specs/a2ui-surfaces.md): an original stdio fixture server called through
// Orvlet's MCP client, and the bounded display capture the desktop renders from.
// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/adapters/test/a2ui-fixture-mcp.test.ts
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { test } from "node:test";
import { readA2uiDocument } from "@orvlet/shared/a2ui";
import { createMcpAdapter } from "../src/mcp/index.js";
import {
  boundedA2uiMessagesJson,
  createMcpToolDisplay,
  MCP_A2UI_OVERSIZE_MARKER,
} from "../../core/src/tool/executor/result-display.js";

const FIXTURE = resolve(import.meta.dirname, "../../../../../tests/fixtures/a2ui-fixture-mcp-server.mjs");

test("the fixture's A2UI resources reach the display through Orvlet's MCP client", async () => {
  const adapter = createMcpAdapter({ clientVersion: "test" });
  try {
    const status = await adapter.connectServer("a2ui", { type: "stdio", command: process.execPath, args: [FIXTURE] });
    assert.equal(status.status, "connected");
    const names = (await adapter.listTools()).map((tool) => tool.toolName).sort();
    // The fixture also serves the rows 1951-1954 real-app proofs (echo_ping, mcp_action_surface).
    assert.deepEqual(names, ["echo_ping", "mcp_action_surface", "mixed_surface", "order_form"]);
    const order = await adapter.callTool({ serverName: "a2ui", toolName: "order_form", arguments: {} });
    const display = createMcpToolDisplay({ serverName: "a2ui", toolName: "order_form" }, order);
    assert.equal(display?.kind, "mcp_tool");
    const json = (display as { a2uiMessagesJson?: string }).a2uiMessagesJson;
    assert.ok(json, "the A2UI resource text is captured");
    const document = readA2uiDocument(json);
    assert.deepEqual(document.notes, []);
    assert.equal(document.surfaces[0]?.surfaceId, "order");
    assert.equal(document.surfaces[0]?.components.get("buy")?.component, "Button");
    const mixed = await adapter.callTool({ serverName: "a2ui", toolName: "mixed_surface", arguments: {} });
    const mixedDocument = readA2uiDocument(boundedA2uiMessagesJson(mixed)!);
    assert.equal(mixedDocument.surfaces.length, 2);
    assert.equal(mixedDocument.surfaces[1]?.catalogSupported, false);
    assert.match(mixedDocument.notes[0]!.message, /Unsupported A2UI version/u);
  } finally {
    await adapter.close();
  }
});

test("capture: only A2UI resources, JSON Lines, the oversize marker and no capture without one", () => {
  const message = { version: "v0.9", createSurface: { surfaceId: "s", catalogId: "x" } };
  const jsonl = { content: [{ type: "resource", resource: { mimeType: "application/a2ui+json; charset=utf-8", text: `${JSON.stringify(message)}\n${JSON.stringify(message)}` } }] };
  assert.equal(JSON.parse(boundedA2uiMessagesJson(jsonl)!).length, 2);
  assert.equal(boundedA2uiMessagesJson({ content: [{ type: "resource", resource: { mimeType: "application/json", text: "[]" } }] }), undefined);
  assert.equal(boundedA2uiMessagesJson({ content: [{ type: "text", text: JSON.stringify([message]) }] }), undefined);
  const big = { content: [{ type: "resource", resource: { mimeType: "application/json+a2ui", text: "x".repeat(70 * 1024) } }] };
  assert.equal(boundedA2uiMessagesJson(big), MCP_A2UI_OVERSIZE_MARKER);
  const plain = createMcpToolDisplay({ serverName: "a", toolName: "b" }, { content: [{ type: "text", text: "hi" }] });
  assert.deepEqual(plain, { kind: "mcp_tool", serverName: "a", toolName: "b" });
});
