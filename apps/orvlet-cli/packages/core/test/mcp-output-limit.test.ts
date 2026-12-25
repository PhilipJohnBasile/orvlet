import assert from "node:assert/strict";
import test from "node:test";
import { modelMessageContentToText, type McpPort } from "@orvlet/contracts";
import { registerMcpTools } from "../src/mcp/index.js";
import { createToolRegistry } from "../src/tool/registry.js";
import { estimateTokens } from "../src/context/utils.js";
async function run(result: unknown, limit = 100) {
  const registry = createToolRegistry();
  registerMcpTools(registry, { callTool: async () => result } as unknown as McpPort, [{ serverName: "fixture", toolName: "lookup", inputSchema: {}, maxOutputTokens: limit }]);
  const entry = registry.get("mcp__fixture__lookup")!;
  const output = await entry.handler({}, { toolCallId: "call", workingDirectory: "/tmp" } as never);
  const text = modelMessageContentToText(entry.formatModelContent!(output));
  return { output, text };
}
for (const content of [
  [{type: "text", text: (String.fromCodePoint(0x4f60) + "😀").repeat(1000)}],
  [{type: "resource", resource: {uri: "file:///notes", text: "secret research ".repeat(1000)}}],
  [{type: "resource_link", uri: "https://example.test", description: "long description ".repeat(1000)}],
]) {
  test(`cap covers ${content[0]!.type} with marker and error prefix`, async () => {
    const {text, output} = await run({ content, isError: true, structuredContent: { data: "x".repeat(5000) } });
    assert.ok(estimateTokens(text) <= 100, `${estimateTokens(text)} tokens`);
    assert.match(text, /Output truncated by Orvlet/);
    assert.match(text, /^MCP tool returned an error:/);
    assert.doesNotMatch(text, /[\uD800-\uDBFF](?![\uDC00-\uDFFF])/u);
    assert.ok(JSON.stringify(output).length < 1000);
  });
}
test("small output is unchanged", async () => {
  const result = {content: [{type: "text", text: "small"}], structuredContent: {count: 1}};
  assert.deepEqual((await run(result)).output, result);
});
test("structured-only oversized output is capped", async () => {
  const {text} = await run({content: [], structuredContent: {value: "a".repeat(4000)}});
  assert.ok(estimateTokens(text) <= 100);
  assert.match(text, /Output truncated/);
});
