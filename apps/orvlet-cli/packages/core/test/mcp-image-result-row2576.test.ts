// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/mcp-image-result-row2576.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import { formatMcpToolResult } from "../src/mcp/index.ts";
import { toAiSdkMessages } from "../../adapters/src/model/transform.ts";
import { sanitizeModelIODebugRecord } from "../../adapters/src/model/runner-debug-redaction.ts";

const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
const mcpResult = {
  content: [
    { type: "text", text: "chart ready" },
    { type: "image", data: PNG, mimeType: "image/png" },
  ],
};
const vision = { supportsText: true, supportsImage: true, supportsAudio: false, supportsVideo: false, supportsPdf: false };
const noVision = { ...vision, supportsImage: false };

function history() {
  const content = formatMcpToolResult(mcpResult);
  return [
    { role: "user" as const, content: "go" },
    { role: "assistant" as const, content: "", toolCalls: [{ id: "c1", name: "mcp__s__t", input: {} }] },
    { role: "tool" as const, toolCallId: "c1", toolName: "mcp__s__t", content },
  ];
}

test("MCP image block becomes an image content block", () => {
  const content = formatMcpToolResult(mcpResult);
  assert.ok(Array.isArray(content));
  const image = content.find((b) => b.type === "image");
  assert.equal(image?.type === "image" && image.mediaType, "image/png");
});

test("image block without data falls back to a text note", () => {
  const content = formatMcpToolResult({ content: [{ type: "image", mimeType: "image/png" }] });
  assert.match(String(content), /MCP image content omitted: image\/png/);
});

test("anthropic: image travels inside the tool result", () => {
  const msgs: any[] = toAiSdkMessages(history() as any, { providerKind: "anthropic", inputFormat: vision } as any);
  const tool = msgs.find((m) => m.role === "tool");
  assert.equal(tool.content[0].output.type, "content");
  assert.ok(tool.content[0].output.value.some((p: any) => p.type === "image-data" && p.mediaType === "image/png"));
});

test("openai-compatible: image is a user image part after the tool message", () => {
  const msgs: any[] = toAiSdkMessages(history() as any, { providerKind: "openai-compatible", inputFormat: vision } as any);
  const toolIdx = msgs.findIndex((m) => m.role === "tool");
  assert.equal(msgs[toolIdx].content[0].output.type, "text");
  const next = msgs[toolIdx + 1];
  assert.equal(next.role, "user");
  assert.ok(next.content.some((p: any) => p.type === "image" && p.mediaType === "image/png"));
});

test("non-vision model gets a text note, no image part", () => {
  for (const providerKind of ["anthropic", "openai-compatible"]) {
    const msgs: any[] = toAiSdkMessages(history() as any, { providerKind, inputFormat: noVision } as any);
    assert.ok(!JSON.stringify(msgs).includes(PNG), providerKind);
    assert.ok(!msgs.some((m) => m.role === "user" && Array.isArray(m.content) && m.content.some((p: any) => p.type === "image")));
    assert.match(JSON.stringify(msgs), /not supported|unsupported|does not support/i);
  }
});

test("request inspector record shows the image part, not the base64", () => {
  const msgs = toAiSdkMessages(history() as any, { providerKind: "openai-compatible", inputFormat: vision } as any);
  const shown = JSON.stringify(sanitizeModelIODebugRecord({ request: { body: { messages: msgs } } }));
  assert.ok(!shown.includes(PNG));
  assert.match(shown, /image omitted from model-io: image\/png/);
});
