// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/v4-inline-prompt-edit.test.ts
// Edit with model (specs/inline-prompt-editing.md) through the real protocol agent: the file
// editor's messages go to `workspace/generateText` (the route IOrvletAgentService.generateWorkspaceText
// uses), a scripted model on 127.0.0.1 answers with a fenced replacement, and the reply becomes the
// replacement the panel shows.
import assert from "node:assert/strict";
import test from "node:test";
import {
  INLINE_PROMPT_EDIT_MAX_OUTPUT_TOKENS,
  INLINE_PROMPT_EDIT_QUERY_SOURCE,
  buildInlineEditMessages,
  extractInlineEditReplacement,
} from "../../../../../packages/ui/src/file-editor/inlinePromptEdit.ts";
import { startProtocolAgent } from "./v4-host-harness.ts";

const FILE = "export function read(path) {\n  return fs.readFileSync(path, 'utf8');\n}\n";

test("the editor's inline edit request reaches the model and its reply is the replacement", { timeout: 60_000 }, async () => {
  const seen: Record<string, unknown>[] = [];
  const harness = await startProtocolAgent(() => ({ text: "unused" }), {
    sideResponder: (body) => {
      seen.push(body);
      return { text: "```js\n  try {\n    return fs.readFileSync(path, 'utf8');\n  } catch { return null; }\n```" };
    },
  });
  try {
    const start = FILE.indexOf("  return");
    const end = FILE.indexOf("\n}", start);
    const response = await harness.host.call(
      "workspace/generateText",
      {
        workspace: { workspacePath: harness.home.workspace, workspaceKey: harness.home.workspace },
        selection: { providerId: "fixture", modelId: "fixture-model", options: { reasoningLevel: "default" } },
        messages: buildInlineEditMessages({ path: "src/read.js", text: FILE, start, end, instruction: "Add error handling" }),
        querySource: INLINE_PROMPT_EDIT_QUERY_SOURCE,
        maxOutputTokens: INLINE_PROMPT_EDIT_MAX_OUTPUT_TOKENS,
      },
      30_000,
    );
    assert.equal(response.error, undefined, JSON.stringify(response.error));
    const text = (response.result as { text: string }).text;
    assert.equal(
      extractInlineEditReplacement(text),
      "  try {\n    return fs.readFileSync(path, 'utf8');\n  } catch { return null; }",
    );
    assert.equal(seen.length, 1);
    const sent = JSON.stringify(seen[0]!.messages);
    assert.match(sent, /only the replacement text/u);
    assert.match(sent, /File: src\/read\.js/u);
    assert.match(sent, /<selection>\\n {2}return fs\.readFileSync/u);
    assert.match(sent, /Instruction: Add error handling/u);
    assert.equal(Array.isArray(seen[0]!.tools) ? (seen[0]!.tools as unknown[]).length : 0, 0, "no tools are offered");

    // Streamed (specs/inline-prompt-editing.md): the text arrives as notifications for the operation.
    const streamed = await harness.host.call(
      "workspace/generateText",
      {
        workspace: { workspacePath: harness.home.workspace, workspaceKey: harness.home.workspace },
        selection: { providerId: "fixture", modelId: "fixture-model", options: { reasoningLevel: "default" } },
        messages: buildInlineEditMessages({ path: "src/read.js", text: FILE, start, end, instruction: "Add error handling" }),
        querySource: INLINE_PROMPT_EDIT_QUERY_SOURCE,
        maxOutputTokens: INLINE_PROMPT_EDIT_MAX_OUTPUT_TOKENS,
        operationId: "inline-edit-op-1",
        streamDeltas: true,
      },
      30_000,
    );
    assert.equal(streamed.error, undefined, JSON.stringify(streamed.error));
    const deltas = harness.host.notifications
      .filter((message) => message.method === "workspace/generateTextDelta")
      .map((message) => message.params as { operationId: string; delta: string });
    assert.ok(deltas.length >= 1, "at least one delta");
    assert.ok(deltas.every((delta) => delta.operationId === "inline-edit-op-1"));
    assert.equal(deltas.map((delta) => delta.delta).join(""), (streamed.result as { text: string }).text);
    assert.equal(seen.at(-1)!.stream, true, "the model was asked to stream");
  } finally {
    await harness.close();
  }
});
