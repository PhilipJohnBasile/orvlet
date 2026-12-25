// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/adapters/test/native-tool-wire-row1501.test.ts
// specs/model-capability-lifecycle.md "Tools on the wire" (ledger row 1501, v296/v297 cases), through
// the real model adapter with a recording transport in place of the network: a model that declares
// the native apply_patch and shell tools (or the grammar form of ApplyPatch) is sent those tools on
// the Responses wire; its apply_patch_call, shell_call and custom_tool_call items reach Core as
// ApplyPatch and Bash calls; replayed history carries the native call and output items; duplicate
// stream items yield one call; other API formats send function tools and report why.
import assert from "node:assert/strict";
import test from "node:test";
import { isModelFallbackEligibleFailure, runWithModelInvocationContext, type ModelInputMessage, type ModelStreamEvent } from "@orvlet/contracts";
import {
  ApiKeyAccessConfig,
  createRegistryProviderConfig,
  ProviderApiConfig,
  ProviderConfig,
  type ProviderApiType,
} from "@orvlet/provider";
import type { ModelRequestControls } from "@orvlet/shared/model-config";
import { lastModelRequestRecordSchema } from "@orvlet/shared/last-model-request";
import { AiSdkModelAdapter } from "../src/model/runner.ts";
import { clearLastModelRequests, getLastModelRequest } from "../src/model/last-model-request.ts";
import {
  APPLY_PATCH_LARK_GRAMMAR,
  operationFromPatchText,
  patchTextFromOperation,
} from "../src/model/native-tool-wire.ts";

const CLOUD = "https://api.example.invalid/v1";

function modelConfig(requestControls?: ModelRequestControls) {
  return {
    enabled: true,
    properties: {
      contextWindow: 128_000,
      requiresMfjsToolSchema: false,
      inputFormat: { supportsText: true, supportsImage: false, supportsAudio: false, supportsVideo: false, supportsPdf: false },
      outputFormat: { supportsText: true },
      supportsToolCall: true,
      supportsJsonSchemaOutput: false,
      supportsNativeWebSearch: false,
      supportsMidConversationSystem: true,
      ...(requestControls ? { requestControls } : {}),
    },
    optionSpecs: {
      maxOutputTokens: { max: 256, map: "{}" },
      reasoningLevel: { values: ["low", "high"], map: '{"reasoning": {"effort": reasoningLevel}}' },
    },
  } as never;
}

const TOOLS = [
  {
    name: "ApplyPatch",
    description: "Applies a patch.",
    inputSchema: { type: "object", properties: { patch_text: { type: "string" } }, required: ["patch_text"], additionalProperties: false },
  },
  {
    name: "Bash",
    description: "Runs a command.",
    inputSchema: { type: "object", properties: { command: { type: "string" }, timeout: { type: "number" } }, required: ["command"], additionalProperties: false },
  },
  {
    name: "Read",
    description: "Reads a file.",
    inputSchema: { type: "object", properties: { file_path: { type: "string" } }, required: ["file_path"], additionalProperties: false },
  },
];

function sse(events: readonly Record<string, unknown>[]): Response {
  const body = events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("") + "data: [DONE]\n\n";
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

const created = { type: "response.created", response: { id: "resp_1", created_at: 1_760_000_000, model: "m" } };
const completed = {
  type: "response.completed",
  response: { incomplete_details: null, usage: { input_tokens: 10, output_tokens: 5 } },
};

function itemEvents(index: number, item: Record<string, unknown>, doneTimes = 1): Record<string, unknown>[] {
  const added = { ...item, status: "in_progress" };
  if (item.type === "custom_tool_call") delete (added as Record<string, unknown>).status;
  const done = { type: "response.output_item.done", output_index: index, item };
  return [{ type: "response.output_item.added", output_index: index, item: added }, ...Array.from({ length: doneTimes }, () => done)];
}

const PATCH_ITEM = {
  type: "apply_patch_call",
  id: "apc_1",
  call_id: "call_patch",
  status: "completed",
  operation: { type: "update_file", path: "src/app.ts", diff: "@@\n-const a = 1;\n+const a = 2;\n" },
};
const SHELL_ITEM = { type: "shell_call", id: "sh_1", call_id: "call_shell", status: "completed", action: { commands: ["pwd", "ls -1"] } };
const CUSTOM_ITEM = {
  type: "custom_tool_call",
  id: "ctc_1",
  call_id: "call_grammar",
  status: "completed",
  name: "ApplyPatch",
  input: "*** Begin Patch\n*** Add File: notes.md\n+hello\n*** End Patch\n",
};

interface Recorded {
  body: Record<string, unknown>;
}

function transport(reply: () => Response) {
  const requests: Recorded[] = [];
  const fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
    requests.push({ body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown> });
    return reply();
  }) as typeof globalThis.fetch;
  return { fetch, requests };
}

function provider(apiType: ProviderApiType) {
  const result = createRegistryProviderConfig(
    new ProviderConfig({
      group: "standard-personal",
      access: new ApiKeyAccessConfig({ apiKey: "synthetic-row1501-key" }),
      api: new ProviderApiConfig({ type: apiType, baseUrl: CLOUD }),
    }),
  );
  if (!result.ok) throw new Error(JSON.stringify(result.issues));
  return result.config;
}

async function stream(input: {
  readonly apiType: ProviderApiType;
  readonly controls?: ModelRequestControls;
  readonly reply: () => Response;
  readonly messages?: ModelInputMessage[];
  readonly sessionId: string;
}) {
  const recorded = transport(input.reply);
  const adapter = new AiSdkModelAdapter({ env: {}, transport: recorded.fetch, retry: { maxAttempts: 1, baseDelayMs: 1, maxDelayMs: 1, jitter: false } });
  const model = adapter.createModel({
    providerId: `provider-${input.apiType}`,
    modelId: "m",
    providerConfig: provider(input.apiType),
    modelConfig: modelConfig(input.controls),
    options: { maxOutputTokens: 64, reasoningLevel: "high" },
  });
  const events: ModelStreamEvent[] = [];
  let error: unknown;
  await runWithModelInvocationContext({ metadata: { sessionId: input.sessionId } }, async () => {
    try {
      for await (const event of model.streamText({
        messages: input.messages ?? [{ role: "user", content: "Change a to 2 and show the folder." }],
        tools: TOOLS,
      } as never)) {
        events.push(event);
      }
    } catch (caught) {
      error = caught;
    }
  });
  return { requests: recorded.requests, events, error };
}

const NATIVE: ModelRequestControls = { nativeTools: ["apply_patch", "shell"] };

test("a declared model is sent the native apply_patch and shell tools; other tools stay function tools", async () => {
  const run = await stream({ apiType: "openai-responses", controls: NATIVE, reply: () => sse([created, completed]), sessionId: "s-tools" });
  assert.equal(run.error, undefined, String(run.error));
  const tools = run.requests[0]!.body.tools as Array<Record<string, unknown>>;
  assert.deepEqual(
    tools.map((tool) => (tool.type === "function" ? `function:${String(tool.name)}` : tool.type)),
    ["apply_patch", "shell", "function:Read"],
  );
  // The report of this request names the native forms.
  const record = lastModelRequestRecordSchema.parse(getLastModelRequest("s-tools"));
  assert.deepEqual(record.requestControls?.tools, [
    { tool: "ApplyPatch", wire: "native apply_patch tool" },
    { tool: "Bash", wire: "native shell tool" },
  ]);
  clearLastModelRequests();
});

test("native apply_patch_call and shell_call items reach Core as ApplyPatch and Bash calls, once each", async () => {
  const run = await stream({
    apiType: "openai-responses",
    controls: NATIVE,
    // The shell item's done event arrives twice (a duplicate stream event).
    reply: () => sse([created, ...itemEvents(0, PATCH_ITEM), ...itemEvents(1, SHELL_ITEM, 2), completed]),
    sessionId: "s-in",
  });
  assert.equal(run.error, undefined, String(run.error));
  const calls = run.events.filter((event) => event.type === "tool_call").map((event) => (event as Extract<ModelStreamEvent, { type: "tool_call" }>).toolCall);
  assert.deepEqual(
    calls.map((call) => [call.id, call.name, call.input]),
    [
      ["call_patch", "ApplyPatch", { patch_text: "*** Begin Patch\n*** Update File: src/app.ts\n@@\n-const a = 1;\n+const a = 2;\n*** End Patch" }],
      ["call_shell", "Bash", { command: "pwd\nls -1" }],
    ],
  );
  // No wire JSON leaks to Core as a streamed input of a native call.
  assert.equal(run.events.some((event) => event.type === "tool_input_delta" || event.type === "tool_input_start"), false);
});

test("replayed history carries apply_patch_call/shell_call and their output items with the same call ids", async () => {
  const messages: ModelInputMessage[] = [
    { role: "user", content: "Change a to 2 and show the folder." },
    {
      role: "assistant",
      content: "",
      toolCalls: [
        { id: "call_patch", name: "ApplyPatch", input: { patch_text: "*** Begin Patch\n*** Update File: src/app.ts\n@@\n-const a = 1;\n+const a = 2;\n*** End Patch" } },
        { id: "call_shell", name: "Bash", input: { command: "pwd", timeout: 5000 } },
        { id: "call_multi", name: "ApplyPatch", input: { patch_text: "*** Begin Patch\n*** Delete File: a\n*** Delete File: b\n*** End Patch" } },
      ],
    },
    { role: "tool", toolCallId: "call_patch", toolName: "ApplyPatch", content: "Updated src/app.ts" },
    { role: "tool", toolCallId: "call_shell", toolName: "Bash", content: "Exit code 2\n/work\nls: x: No such file", isError: false },
    { role: "tool", toolCallId: "call_multi", toolName: "ApplyPatch", content: "Permission denied by the user", isError: true },
  ];
  const run = await stream({ apiType: "openai-responses", controls: NATIVE, reply: () => sse([created, completed]), messages, sessionId: "s-history" });
  assert.equal(run.error, undefined, String(run.error));
  const input = run.requests[0]!.body.input as Array<Record<string, unknown>>;
  const byType = (type: string) => input.filter((item) => item.type === type);
  assert.deepEqual(byType("apply_patch_call").map((item) => [item.call_id, item.operation]), [
    ["call_patch", { type: "update_file", path: "src/app.ts", diff: "@@\n-const a = 1;\n+const a = 2;" }],
  ]);
  assert.deepEqual(byType("apply_patch_call_output").map((item) => [item.call_id, item.status, item.output]), [
    ["call_patch", "completed", "Updated src/app.ts"],
  ]);
  assert.deepEqual(byType("shell_call").map((item) => [item.call_id, item.action]), [
    ["call_shell", { commands: ["pwd"], timeout_ms: 5000 }],
  ]);
  assert.deepEqual(byType("shell_call_output").map((item) => [item.call_id, item.output]), [
    ["call_shell", [{ stdout: "Exit code 2\n/work\nls: x: No such file", stderr: "", outcome: { type: "exit", exit_code: 2 } }]],
  ]);
  // A two-file patch has no single native operation: it stays a function call with its output.
  assert.deepEqual(byType("function_call").map((item) => [item.call_id, item.name]), [["call_multi", "ApplyPatch"]]);
  assert.deepEqual(byType("function_call_output").map((item) => item.call_id), ["call_multi"]);
});

test("the grammar form: ApplyPatch is a Lark custom tool, custom_tool_call input becomes patch_text, history is custom items", async () => {
  const grammar: ModelRequestControls = { customTools: true };
  const run = await stream({
    apiType: "openai-responses",
    controls: grammar,
    reply: () => sse([created, ...itemEvents(0, CUSTOM_ITEM, 2), completed]),
    sessionId: "s-grammar",
  });
  assert.equal(run.error, undefined, String(run.error));
  const tool = (run.requests[0]!.body.tools as Array<Record<string, unknown>>).find((item) => item.type === "custom");
  assert.deepEqual(tool, {
    type: "custom",
    name: "ApplyPatch",
    description: "Applies a patch.",
    format: { type: "grammar", syntax: "lark", definition: APPLY_PATCH_LARK_GRAMMAR },
  });
  const calls = run.events.filter((event) => event.type === "tool_call");
  assert.equal(calls.length, 1, "the duplicated done event yields one call");
  assert.deepEqual((calls[0] as Extract<ModelStreamEvent, { type: "tool_call" }>).toolCall.input, { patch_text: CUSTOM_ITEM.input });

  const replay = await stream({
    apiType: "openai-responses",
    controls: grammar,
    reply: () => sse([created, completed]),
    messages: [
      { role: "user", content: "Add notes." },
      { role: "assistant", content: "", toolCalls: [{ id: "call_grammar", name: "ApplyPatch", input: { patch_text: CUSTOM_ITEM.input } }] },
      { role: "tool", toolCallId: "call_grammar", toolName: "ApplyPatch", content: "Added notes.md" },
    ],
    sessionId: "s-grammar-replay",
  });
  const input = replay.requests[0]!.body.input as Array<Record<string, unknown>>;
  assert.deepEqual(
    input.filter((item) => item.type === "custom_tool_call").map((item) => [item.call_id, item.name, item.input]),
    [["call_grammar", "ApplyPatch", CUSTOM_ITEM.input]],
  );
  assert.deepEqual(
    input.filter((item) => item.type === "custom_tool_call_output").map((item) => [item.call_id, item.output]),
    [["call_grammar", "Added notes.md"]],
  );
});

test("native apply_patch wins over the grammar form when both are declared", async () => {
  const run = await stream({
    apiType: "openai-responses",
    controls: { customTools: true, nativeTools: ["apply_patch"] },
    reply: () => sse([created, completed]),
    sessionId: "s-both",
  });
  const types = (run.requests[0]!.body.tools as Array<Record<string, unknown>>).map((tool) => tool.type);
  assert.deepEqual(types, ["apply_patch", "function", "function"]);
  const record = lastModelRequestRecordSchema.parse(getLastModelRequest("s-both"));
  assert.match(record.requestControls?.notSent.map((item) => item.message).join(" ") ?? "", /grammar form of ApplyPatch/u);
  clearLastModelRequests();
});

test("Chat Completions cannot carry native or grammar tools: function tools are sent and the report says why", async () => {
  const run = await stream({
    apiType: "openai-chat-completions",
    controls: { nativeTools: ["apply_patch", "shell"], customTools: true },
    reply: () => new Response(JSON.stringify({ error: { message: "recorded" } }), { status: 400, headers: { "content-type": "application/json" } }),
    sessionId: "s-chat",
  });
  const tools = run.requests[0]!.body.tools as Array<{ type: string; function?: { name: string } }>;
  assert.deepEqual(tools.map((tool) => `${tool.type}:${tool.function?.name}`), ["function:ApplyPatch", "function:Bash", "function:Read"]);
  const record = lastModelRequestRecordSchema.parse(getLastModelRequest("s-chat"));
  assert.equal(record.requestControls?.tools, undefined);
  assert.deepEqual(record.requestControls?.notSent.filter((item) => item.option === "tools").map((item) => item.message), [
    "Not sent: the Chat Completions API has no native apply_patch tool; ApplyPatch is sent as a JSON function tool.",
    "Not sent: the Chat Completions API has no native shell tool; Bash is sent as a JSON function tool.",
    "Not sent: the Chat Completions API has no grammar (custom) tools; ApplyPatch is sent as a JSON function tool.",
  ]);
  clearLastModelRequests();
});

test("a model without a declaration is sent function tools only on the Responses API", async () => {
  const run = await stream({ apiType: "openai-responses", reply: () => sse([created, completed]), sessionId: "s-none" });
  const types = (run.requests[0]!.body.tools as Array<Record<string, unknown>>).map((tool) => tool.type);
  assert.deepEqual(types, ["function", "function", "function"]);
});

test("native operations and single-file patches convert both ways", () => {
  const cases = [
    { type: "create_file", path: "a/new.txt", diff: "+one\n+two\n" },
    { type: "update_file", path: "src/x.ts", diff: "@@ function f() {\n context\n-old\n+new\n*** End of File" },
    { type: "delete_file", path: "gone.txt" },
  ] as const;
  for (const operation of cases) {
    const patch = patchTextFromOperation(operation);
    assert.ok(patch, operation.type);
    const back = operationFromPatchText(patch);
    assert.equal(back?.type, operation.type);
    assert.equal(back?.path, operation.path);
    if ("diff" in operation && back && "diff" in back) assert.equal(back.diff, operation.diff.replace(/\n$/u, ""));
  }
  // A create diff without "+" marks is the file's text.
  assert.equal(patchTextFromOperation({ type: "create_file", path: "p", diff: "plain\ntext" }), "*** Begin Patch\n*** Add File: p\n+plain\n+text\n*** End Patch");
  assert.equal(patchTextFromOperation({ type: "rename", path: "p" }), undefined);
  assert.equal(operationFromPatchText("*** Begin Patch\n*** Update File: a\n*** Move to: b\n@@\n-x\n+y\n*** End Patch"), undefined);
});

test("one native operation never becomes a multi-section patch (path or diff carrying patch headers)", () => {
  const injected = [
    { type: "update_file", path: "a.txt\n*** Delete File: important.txt", diff: "@@\n-a\n+b" },
    { type: "delete_file", path: "a.txt\r*** Delete File: important.txt" },
    { type: "create_file", path: "a.txt\u0000", diff: "+x" },
    { type: "update_file", path: "a.txt", diff: "@@\n-a\n+b\n*** End Patch\n*** Begin Patch\n*** Delete File: important.txt" },
    { type: "update_file", path: "a.txt", diff: "@@\n-a\n+b\n *** End Patch" },
    { type: "update_file", path: "a.txt", diff: "@@\n-a\n+b\r*** Delete File: important.txt" },
    { type: "update_file", path: "a.txt", diff: "@@\n-a\n+b\n*** Move to: other.txt" },
  ];
  for (const operation of injected) assert.equal(patchTextFromOperation(operation), undefined, JSON.stringify(operation));
  // Header-like text inside added or removed lines, and the end-of-file marker, stay allowed.
  assert.ok(patchTextFromOperation({ type: "update_file", path: "a.md", diff: "@@\n-*** old\n+*** End Patch\n*** End of File" }));
  // A create diff's lines are always prefixed, so header text there is file content.
  assert.equal(
    patchTextFromOperation({ type: "create_file", path: "n.md", diff: "*** End Patch\n*** Delete File: x" }),
    "*** Begin Patch\n*** Add File: n.md\n+*** End Patch\n+*** Delete File: x\n*** End Patch",
  );
});

test("a provider that refuses a native tool gets one request and a truthful error, never a function-tool retry", async () => {
  const run = await stream({
    apiType: "openai-responses",
    controls: NATIVE,
    reply: () =>
      new Response(
        JSON.stringify({ error: { message: "Only function tools are supported; built-in tools such as apply_patch are not.", type: "invalid_request_error", param: "tools" } }),
        { status: 400, headers: { "content-type": "application/json" } },
      ),
    sessionId: "s-refused",
  });
  assert.equal(run.requests.length, 1, "sent once");
  const error = run.error as { code?: string; message?: string; context?: Record<string, unknown> } | undefined;
  assert.equal(error?.code, "invalid_model_request", String(error?.message));
  assert.equal(error?.context?.retryable, false);
  assert.equal(isModelFallbackEligibleFailure(error?.context ?? {}), false, "never a model fallback reason");
  assert.match(String(error?.message), /refused the native tool \(tools\[\]\.type "apply_patch"\) for model "m".*Orvlet did not retry with function tools\./u);
});
