// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/extension-result-display.test.ts
// specs/extensions.md, "Result display": an extension tool's display reaches the tool result
// metadata, validated again; the model sees only `content`.
import assert from "node:assert/strict";
import test from "node:test";
import { toolResultDisplayPayloadSchema } from "@orvlet/contracts";
import { createExtensionToolEntry } from "../src/extensions/tool-entry.js";
import { createToolResultDisplay } from "../src/tool/executor/result-display.js";
import type { ExtensionToolDefinition, ExtensionToolResult } from "../src/extensions/types.js";
import type { ToolExecutionContext } from "../src/tool/types.js";

function definition(result: ExtensionToolResult): ExtensionToolDefinition {
  return {
    extensionId: "user:report",
    extensionName: "report",
    name: "summary",
    modelName: "ext__report__summary",
    description: "Summarizes.",
    inputSchema: { type: "object", properties: {} },
    rating: "read",
    timeoutMs: 5_000,
    invoke: async () => result,
  };
}
const context = { workingDirectory: "/w", workspaceRoot: "/w", sessionId: "s", abortSignal: new AbortController().signal } as unknown as ToolExecutionContext;

test("a table display becomes an extension_result display; the model content is the text only", async () => {
  const entry = createExtensionToolEntry(definition({
    content: "two rows", isError: false, display: { format: "table", columns: ["name", "count"], rows: [["a", "1"], ["b", "2"]] },
  }));
  const output = await entry.handler({}, context);
  const display = createToolResultDisplay("ext__report__summary", output);
  assert.deepEqual(display, { kind: "extension_result", extensionId: "user:report", format: "table", columns: ["name", "count"], rows: [["a", "1"], ["b", "2"]] });
  assert.equal(toolResultDisplayPayloadSchema.safeParse(display).success, true);
  assert.equal(entry.formatModelContent!(output, {} as never), "two rows");
});

test("Markdown passes; a display that is malformed after the fact is dropped, not cut", async () => {
  const markdown = await createExtensionToolEntry(definition({ content: "c", isError: false, display: { format: "markdown", markdown: "# Hi" } })).handler({}, context);
  assert.deepEqual(createToolResultDisplay("ext__report__summary", markdown), { kind: "extension_result", extensionId: "user:report", format: "markdown", markdown: "# Hi" });
  const ragged = { content: "c", extensionDisplay: { kind: "extension_result", extensionId: "user:report", format: "table", columns: ["a", "b"], rows: [["x"]] } };
  assert.equal(createToolResultDisplay("ext__report__summary", ragged), undefined);
  const mixed = { content: "c", extensionDisplay: { kind: "extension_result", extensionId: "user:report", format: "markdown", markdown: "m", columns: ["a"], rows: [] } };
  assert.equal(createToolResultDisplay("ext__report__summary", mixed), undefined);
  const plain = await createExtensionToolEntry(definition({ content: "c", isError: false })).handler({}, context);
  assert.deepEqual(plain, { content: "c" });
  assert.equal(createToolResultDisplay("ext__report__summary", plain), undefined);
});
