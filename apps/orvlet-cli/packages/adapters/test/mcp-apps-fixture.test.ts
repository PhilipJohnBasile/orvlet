import assert from "node:assert/strict";
import { resolve } from "node:path";
import { test } from "node:test";
import { createMcpAdapter } from "../src/mcp/index.js";
import { parseMcpToolUiMeta } from "../src/mcp/mcp-apps/tool-ui-meta.js";

const FIXTURE = resolve(import.meta.dirname, "fixtures/mcp-apps-fixture-server.mjs");

test("tool _meta.ui keeps only ui:// URIs and valid visibility", () => {
  assert.deepEqual(parseMcpToolUiMeta({ _meta: { ui: { resourceUri: "ui://a/b" } } }), { resourceUri: "ui://a/b" });
  assert.deepEqual(parseMcpToolUiMeta({ _meta: { "ui/resourceUri": "ui://legacy" } }), { resourceUri: "ui://legacy" });
  assert.equal(parseMcpToolUiMeta({ _meta: { ui: { resourceUri: "https://x" } } }), undefined);
  assert.deepEqual(parseMcpToolUiMeta({ _meta: { ui: { visibility: ["app"] } } }), { visibility: ["app"] });
  assert.equal(parseMcpToolUiMeta({ _meta: { ui: { visibility: ["app", "root"] } } }), undefined);
  assert.equal(parseMcpToolUiMeta({ name: "x" }), undefined);
});

test("the fixture server lists a tool linked to a ui:// app and the adapter reads it", async () => {
  const adapter = createMcpAdapter({ clientVersion: "test" });
  try {
    const status = await adapter.connectServer("fixture", {
      type: "stdio",
      command: process.execPath,
      args: [FIXTURE],
    });
    assert.equal(status.status, "connected");
    const tools = await adapter.listTools();
    const show = tools.find((tool) => tool.toolName === "show_counter");
    const increment = tools.find((tool) => tool.toolName === "increment");
    assert.deepEqual(show?.ui, { resourceUri: "ui://fixture/counter" });
    assert.deepEqual(increment?.ui, { resourceUri: "ui://fixture/counter", visibility: ["app"] });
    const read = await adapter.readResource!({ serverName: "fixture", uri: "ui://fixture/counter" });
    assert.equal(read.contents[0]?.mimeType, "text/html;profile=mcp-app");
    assert.match(read.contents[0]?.text ?? "", /ui\/initialize/);
    const called = await adapter.callTool({ serverName: "fixture", toolName: "increment", arguments: { by: 2 } });
    assert.deepEqual(called.structuredContent, { count: 2 });
    await assert.rejects(adapter.readResource!({ serverName: "missing", uri: "ui://x" }), /not connected/);
  } finally {
    await adapter.close();
  }
});
