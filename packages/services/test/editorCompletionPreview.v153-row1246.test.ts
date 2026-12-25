import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { EditFlowRequest } from "@orvlet/shared";
import {
  createEditorCompletionService,
  type CompletionProviderFacts,
} from "../src/editor-completions/editorCompletionService.js";

const workspacePath = mkdtempSync(join(tmpdir(), "orvlet-edit-flow-preview-"));
mkdirSync(join(workspacePath, "src"));
writeFileSync(join(workspacePath, "src", "api.ts"), "old api\n");
writeFileSync(join(workspacePath, "src", "test.ts"), "old test\n");
test.after(() => rmSync(workspacePath, { recursive: true, force: true }));

const provider: CompletionProviderFacts = {
  providerId: "local-llama",
  name: "llama.cpp",
  apiType: "openai-chat-completions",
  baseUrl: "http://127.0.0.1:9/v1",
  local: true,
  keyless: true,
  privacyFilter: false,
  engine: false,
};

const request: EditFlowRequest = {
  requestId: "row1246-preview",
  workspacePath,
  files: [
    { path: "src/api.ts", diff: "--- a/src/api.ts\n+++ b/src/api.ts\n-old api\n+new api" },
    { path: "src/test.ts", diff: "--- a/src/test.ts\n+++ b/src/test.ts\n-old test\n+new test" },
  ],
  dependents: [],
};

test("synthesizeEditFlow returns the typed multiline preview from its single model response", async () => {
  const calls: Array<Record<string, unknown>> = [];
  const service = createEditorCompletionService({
    fileAllowed: async () => true,
    currentModel: async () => ({ providerId: provider.providerId, modelId: "qwen2.5-coder-1.5b" }),
    describeProvider: () => provider,
    generateText: async (params) => {
      calls.push(params as unknown as Record<string, unknown>);
      return {
        text: JSON.stringify({
          intent: "Rename the API function",
          steps: [
            {
              title: "Update the test",
              path: "src/test.ts",
              kind: "test",
              preview: "test(\n  loadUser()\n);",
            },
          ],
        }),
      };
    },
  });

  const result = await service.synthesizeEditFlow(request);
  assert.equal(result.status, "ok");
  if (result.status !== "ok") return;
  assert.deepEqual(result.steps, [
    {
      title: "Update the test",
      path: "src/test.ts",
      kind: "test",
      preview: "test(\n  loadUser()\n);",
    },
  ]);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.querySource, "editor_edit_flow");
  assert.match(String(calls[0]!.prompt), /multiline preview/u);
});
