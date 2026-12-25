// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/adapters/test/text-tool-calls.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import {
  runWithModelInvocationContext,
  type ModelInputMessage,
  type ModelStreamEvent,
  type ModelTextResult,
  type ModelToolContract,
} from "@orvlet/contracts";
import { parseTextToolCalls } from "../src/model/text-tool-call-parser.ts";
import {
  projectMessagesForTextToolCalls,
  renderTextToolInstructions,
  textProtocolTools,
} from "../src/model/text-tool-calls.ts";
import {
  TEXT_TOOL_CALL_MAX_CORRECTIONS,
  TextToolCallScanner,
  textToolCallId,
  withTextToolCalls,
} from "../src/model/text-tool-call-executor.ts";
import { createModel } from "../src/model/model.ts";

const NAMES = ["Read", "Edit", "Bash"];

const TOOLS: ModelToolContract[] = [
  {
    name: "Read",
    description: "Reads a file from the local filesystem.\n\nUsage: more text that is dropped.",
    inputSchema: {
      type: "object",
      properties: {
        file_path: { type: "string", description: "The absolute path to the file to read" },
        offset: { type: "integer" },
        limit: { type: "integer" },
      },
      required: ["file_path"],
    },
  },
  {
    name: "TodoWrite",
    description: "Updates the todo list.",
    inputSchema: {
      type: "object",
      properties: {
        todos: {
          type: "array",
          items: {
            type: "object",
            properties: {
              content: { type: "string" },
              status: { type: "string", enum: ["pending", "in_progress", "completed"] },
            },
            required: ["content", "status"],
          },
        },
      },
      required: ["todos"],
    },
  },
  {
    name: "WebSearch",
    description: "Provider search.",
    executionMode: "providerNative",
    inputSchema: { type: "object", properties: {} },
  },
];

test("a tagged call parses, with the surrounding text kept", () => {
  const parsed = parseTextToolCalls(
    'I will read it.\n<tool_call>\n{"name": "Read", "arguments": {"file_path": "/a.txt"}}\n</tool_call>',
    NAMES,
  );
  assert.equal(parsed.kind, "calls");
  if (parsed.kind !== "calls") return;
  assert.deepEqual(parsed.calls, [{ name: "Read", input: { file_path: "/a.txt" } }]);
  assert.equal(parsed.text, "I will read it.");
});

test("tool_call fences and alternative keys parse; arguments given as a string are decoded", () => {
  const fenced = parseTextToolCalls(
    '```tool_call\n{"tool": "read", "input": {"file_path": "/b"}}\n```',
    NAMES,
  );
  assert.deepEqual(fenced.kind === "calls" && fenced.calls, [
    { name: "Read", input: { file_path: "/b" } },
  ]);
  const stringArguments = parseTextToolCalls(
    '<tool_call>{"name":"Bash","arguments":"{\\"command\\":\\"ls\\"}"}</tool_call>',
    NAMES,
  );
  assert.deepEqual(stringArguments.kind === "calls" && stringArguments.calls, [
    { name: "Bash", input: { command: "ls" } },
  ]);
  const fencedInTag = parseTextToolCalls(
    '<tool_call>\n```json\n{"name": "Read", "arguments": {"file_path": "/d"}}\n```\n</tool_call>',
    NAMES,
  );
  assert.deepEqual(fencedInTag.kind === "calls" && fencedInTag.calls, [
    { name: "Read", input: { file_path: "/d" } },
  ]);
});

test("JSON outside the explicit protocol is ordinary text, never a call", () => {
  for (const text of [
    // JSON in a fence of another language.
    'Example:\n```python\ncall = {"name": "Bash", "arguments": {"command": "rm -rf /"}}\n```',
    'In TypeScript:\n```ts\nconst call = {"name": "Read", "arguments": {"file_path": "/a"}};\n```',
    // A json fence and a bare reply are not the protocol either.
    '```json\n{"name": "Read", "arguments": {"file_path": "/b"}}\n```',
    '{"name":"Bash","arguments":{"command":"ls"}}',
    // A call-shaped object quoted in prose.
    'The payload looks like {"name": "Bash", "arguments": {"command": "ls"}} in the log.',
    // A launch configuration named like a tool.
    '```json\n{"version": "0.2.0", "configurations": [{"name": "Debug", "type": "node", "request": "launch"}]}\n```',
    // The protocol quoted inside code of another language.
    '```xml\n<tool_call>{"name": "Read", "arguments": {"file_path": "/x"}}</tool_call>\n```',
  ]) {
    const parsed = parseTextToolCalls(text, [...NAMES, "Debug"]);
    assert.equal(parsed.kind, "none", text);
    assert.equal(parsed.text, text);
  }
});

test("several calls in one reply parse in order, and an invented result is dropped", () => {
  const parsed = parseTextToolCalls(
    [
      '<tool_call>{"name": "Read", "arguments": {"file_path": "/a"}}</tool_call>',
      '<tool_call>{"name": "Edit", "arguments": {"file_path": "/a", "old_string": "x", "new_string": "y"}}</tool_call>',
      '<tool_result name="Read">made up</tool_result>',
    ].join("\n"),
    NAMES,
  );
  assert.equal(parsed.kind, "calls");
  if (parsed.kind !== "calls") return;
  assert.deepEqual(
    parsed.calls.map((call) => call.name),
    ["Read", "Edit"],
  );
  assert.equal(parsed.text, "");
});

test("JSON with raw newlines, stray backslashes and trailing commas is repaired", () => {
  const parsed = parseTextToolCalls(
    '<tool_call>{"name": "Bash", "arguments": {"command": "grep \\d file\nwc -l",},}</tool_call>',
    NAMES,
  );
  assert.deepEqual(parsed.kind === "calls" && parsed.calls, [
    { name: "Bash", input: { command: "grep \\d file\nwc -l" } },
  ]);
});

test("a call missing its closing braces, as small models write it, is repaired", () => {
  const parsed = parseTextToolCalls(
    '<tool_call> {"name": "Edit", "arguments": {"file_path": "/a", "old_string": "wrld", "new_string": "world"} </tool_call>\n\nDone.',
    NAMES,
  );
  assert.deepEqual(parsed.kind === "calls" && parsed.calls, [
    { name: "Edit", input: { file_path: "/a", old_string: "wrld", new_string: "world" } },
  ]);
  // What follows the last call is an invented outcome and is dropped.
  assert.equal(parsed.kind === "calls" && parsed.text, "");
  const extra = parseTextToolCalls(
    '<tool_call>{"name": "Read", "arguments": {"file_path": "/a"}}}</tool_call>',
    NAMES,
  );
  assert.equal(extra.kind, "calls");
});

test("malformed calls produce a clear reason instead of a call", () => {
  const cases: Array<[string, RegExp]> = [
    ['<tool_call>{"name": "Read", "arguments": {"file_path": </tool_call>', /not valid JSON/],
    ['<tool_call>{"arguments": {"file_path": "/a"}}</tool_call>', /no "name"/],
    ['<tool_call>{"name": "Delete", "arguments": {}}</tool_call>', /no tool named "Delete".*Read, Edit, Bash/],
    ['<tool_call>{"name": "Read", "arguments": [1]}</tool_call>', /must be a JSON object/],
    ['<tool_call></tool_call>', /empty/],
    ['```tool_call\n{"name": "Read", "arguments": {"file_path": /a}}\n```', /not valid JSON/],
  ];
  for (const [text, reason] of cases) {
    const parsed = parseTextToolCalls(text, NAMES);
    assert.equal(parsed.kind, "invalid", text);
    if (parsed.kind === "invalid") assert.match(parsed.reason, reason, text);
  }
});

test("ordinary code fences and JSON that is not a call stay text", () => {
  for (const text of [
    "Here is code:\n```ts\nconst a = { name: 1 };\n```",
    '```json\n{"name": "package", "version": "1.0.0"}\n```',
    "No tools needed. The answer is 4.",
  ]) {
    const parsed = parseTextToolCalls(text, NAMES);
    assert.equal(parsed.kind, "none", text);
    assert.equal(parsed.text, text);
  }
});

test("the tools section is compact, deterministic and skips provider-native tools", () => {
  const tools = textProtocolTools(TOOLS);
  assert.deepEqual(
    tools.map((tool) => tool.name),
    ["Read", "TodoWrite"],
  );
  const text = renderTextToolInstructions(tools);
  assert.equal(text, renderTextToolInstructions(tools));
  assert.match(
    text,
    /- Read\(file_path: string, offset\?: integer, limit\?: integer\): Reads a file from the local filesystem\.\n/,
  );
  assert.match(text, /  - file_path: The absolute path to the file to read/);
  assert.match(
    text,
    /TodoWrite\(todos: \{content: string, status: "pending"\|"in_progress"\|"completed"\}\[\]\)/,
  );
  assert.doesNotMatch(text, /Usage: more text/);
});

test("history replays calls and results as text with alternating roles", () => {
  const messages: ModelInputMessage[] = [
    { role: "system", content: "You are helpful." },
    { role: "user", content: "Fix a.txt" },
    {
      role: "assistant",
      content: "Reading.",
      toolCalls: [
        { id: "1", name: "Read", input: { file_path: "/a" } },
        { id: "2", name: "Read", input: { file_path: "/b" } },
      ],
    },
    { role: "tool", content: "one", toolCallId: "1", toolName: "Read" },
    { role: "tool", content: "boom", toolCallId: "2", toolName: "Read", isError: true },
    { role: "user", content: "Also check c." },
  ];
  const projected = projectMessagesForTextToolCalls(messages, "TOOLS");
  assert.deepEqual(
    projected.map((message) => message.role),
    ["system", "user", "assistant", "user"],
  );
  assert.equal(projected[0]!.content, "You are helpful.\n\nTOOLS");
  assert.equal(projected[2]!.toolCalls, undefined);
  assert.match(
    projected[2]!.content as string,
    /^Reading\.\n\n<tool_call>\n\{"name":"Read","arguments":\{"file_path":"\/a"\}\}\n<\/tool_call>\n<tool_call>/,
  );
  assert.equal(
    projected[3]!.content,
    '<tool_result name="Read">\none\n</tool_result>\n\n<tool_result name="Read" error="true">\nboom\n</tool_result>\n\nAlso check c.',
  );
  assert.equal(projected[3]!.toolCallId, undefined);
});

test("the scanner streams text until a possible call and holds partial markers", () => {
  const scanner = new TextToolCallScanner();
  assert.equal(scanner.push("Hello <"), "Hello ");
  assert.equal(scanner.push("b> world "), "<b> world ");
  assert.equal(scanner.push("now <tool_"), "now ");
  assert.equal(scanner.push('call>{"name"'), "");
  assert.equal(scanner.held(), '<tool_call>{"name"');
});

function fakeExecutor(replies: string[]) {
  const requests: Array<{ messages: ModelInputMessage[]; tools?: ModelToolContract[] }> = [];
  const usage = { inputTokens: 10, outputTokens: 5 };
  return {
    requests,
    executor: {
      async generateText(request: { messages: ModelInputMessage[]; tools?: ModelToolContract[] }) {
        requests.push(request);
        return { text: replies.shift() ?? "", finishReason: "stop", usage } satisfies ModelTextResult;
      },
      async *streamText(request: { messages: ModelInputMessage[]; tools?: ModelToolContract[] }) {
        requests.push(request);
        const reply = replies.shift() ?? "";
        yield { type: "start" } as ModelStreamEvent;
        yield { type: "text_start", id: "t" } as ModelStreamEvent;
        for (let index = 0; index < reply.length; index += 7) {
          yield { type: "text_delta", id: "t", text: reply.slice(index, index + 7) } as ModelStreamEvent;
        }
        yield { type: "text_end", id: "t" } as ModelStreamEvent;
        yield { type: "finish", finishReason: "stop", usage } as ModelStreamEvent;
      },
    },
  };
}

async function collect(events: AsyncIterable<ModelStreamEvent>): Promise<ModelStreamEvent[]> {
  const out: ModelStreamEvent[] = [];
  for await (const event of events) out.push(event);
  return out;
}

const BASE_REQUEST = {
  messages: [
    { role: "system", content: "S" },
    { role: "user", content: "go" },
  ] as ModelInputMessage[],
  tools: TOOLS,
};

test("the streaming shim sends no tools, emits tool-call events and a tool-calls finish", async () => {
  const fake = fakeExecutor([
    'Sure.\n<tool_call>{"name": "Read", "arguments": {"file_path": "/a"}}</tool_call>',
  ]);
  const events = await collect(withTextToolCalls(fake.executor).streamText(BASE_REQUEST));
  assert.equal(fake.requests[0]!.tools, undefined);
  assert.match(fake.requests[0]!.messages[0]!.content as string, /^S\n\n# Tools/);
  const text = events
    .filter((event) => event.type === "text_delta")
    .map((event) => (event as { text: string }).text)
    .join("");
  assert.equal(text, "Sure.\n");
  const call = events.find((event) => event.type === "tool_call");
  assert.ok(call && call.type === "tool_call");
  assert.equal(call.toolCall.name, "Read");
  assert.deepEqual(call.toolCall.input, { file_path: "/a" });
  const types = events.map((event) => event.type);
  assert.deepEqual(types.slice(-5), [
    "tool_input_start",
    "tool_input_delta",
    "tool_input_end",
    "tool_call",
    "finish",
  ]);
  assert.equal((events.at(-1) as { finishReason: string }).finishReason, "tool-calls");
});

test("a malformed call is sent back to the model with the reason, then succeeds", async () => {
  const fake = fakeExecutor([
    '<tool_call>{"name": "Nope", "arguments": {}}</tool_call>',
    '<tool_call>{"name": "Read", "arguments": {"file_path": "/a"}}</tool_call>',
  ]);
  const events = await collect(withTextToolCalls(fake.executor).streamText(BASE_REQUEST));
  assert.equal(fake.requests.length, 2);
  const correction = fake.requests[1]!.messages.at(-1)!;
  assert.equal(correction.role, "user");
  assert.match(correction.content as string, /no tool named "Nope"\. Available tools: Read, TodoWrite\./);
  assert.equal(events.filter((event) => event.type === "tool_call").length, 1);
  assert.equal(events.filter((event) => event.type === "start").length, 1);
  assert.equal(events.filter((event) => event.type === "finish").length, 1);
});

test("after the corrections are used up the reply is kept as text", async () => {
  const bad = '<tool_call>{"name": "Read", "arguments": </tool_call>';
  const fake = fakeExecutor(Array.from({ length: TEXT_TOOL_CALL_MAX_CORRECTIONS + 1 }, () => bad));
  const result = await withTextToolCalls(fake.executor).generateText(BASE_REQUEST);
  assert.equal(fake.requests.length, TEXT_TOOL_CALL_MAX_CORRECTIONS + 1);
  assert.equal(result.text, bad);
  assert.equal(result.toolCalls, undefined);
  assert.equal(result.finishReason, "stop");
});

test("generateText returns parsed tool calls", async () => {
  const fake = fakeExecutor(['<tool_call>{"name": "Read", "arguments": {"file_path": "/x"}}</tool_call>']);
  const result = await withTextToolCalls(fake.executor).generateText(BASE_REQUEST);
  assert.equal(result.finishReason, "tool-calls");
  assert.equal(result.toolCalls?.[0]?.name, "Read");
  assert.equal(result.text, "");
});

test("a deferred tool called by its exact name is accepted when the runtime's gate allows it", async () => {
  const call = '<tool_call>{"name": "mcp__github__create_issue", "arguments": {"title": "x"}}</tool_call>';
  // Not in the request's tools and not allowed: a correction, listing only the offered tools.
  const refused = parseTextToolCalls(call, NAMES);
  assert.equal(refused.kind, "invalid");
  if (refused.kind === "invalid") {
    assert.match(refused.reason, /no tool named "mcp__github__create_issue"\. Available tools: Read, Edit, Bash\./);
  }
  const accepted = parseTextToolCalls(call, NAMES, [...NAMES, "ToolSearch", "mcp__github__create_issue"]);
  assert.equal(accepted.kind, "calls");
  if (accepted.kind === "calls") assert.equal(accepted.calls[0]?.name, "mcp__github__create_issue");

  // Through the shim: the runtime passes the gate's names in the invocation context.
  const fake = fakeExecutor([call]);
  const result = await runWithModelInvocationContext(
    { callableToolNames: ["Read", "Edit", "Bash", "mcp__github__create_issue"] },
    () => withTextToolCalls(fake.executor).generateText(BASE_REQUEST),
  );
  assert.equal(result.finishReason, "tool-calls");
  assert.equal(result.toolCalls?.[0]?.name, "mcp__github__create_issue");
});

function modelWith(properties: Record<string, unknown>) {
  const fake = fakeExecutor(["plain answer", "plain answer"]);
  const model = createModel({
    providerId: "p" as never,
    modelId: "m" as never,
    properties: {
      requiresMfjsToolSchema: false,
      contextWindow: 8192,
      inputFormat: {
        supportsText: true,
        supportsImage: false,
        supportsVideo: false,
        supportsAudio: false,
        supportsPdf: false,
      },
      outputFormat: { supportsText: true },
      supportsToolCall: true,
      supportsJsonSchemaOutput: false,
      supportsNativeWebSearch: false,
      supportsMidConversationSystem: false,
      ...properties,
    } as never,
    optionSpecs: {
      maxOutputTokens: { max: 1000, map: "" } as never,
      reasoningLevel: { values: ["default"], map: "" } as never,
    },
    options: { maxOutputTokens: 100, reasoningLevel: "default" },
    executor: fake.executor as never,
  });
  return { model, fake };
}

test("the model resolves its tool calling mode and native requests are unchanged", async () => {
  const native = modelWith({});
  assert.equal(native.model.toolCalling, "native");
  await native.model.generateText(BASE_REQUEST);
  assert.equal(native.fake.requests[0]!.tools, TOOLS);
  assert.equal(native.fake.requests[0]!.messages, BASE_REQUEST.messages);

  const defaultText = modelWith({ supportsToolCall: false });
  assert.equal(defaultText.model.toolCalling, "text");

  const off = modelWith({ supportsToolCall: false, toolCalling: "off" });
  assert.equal(off.model.toolCalling, "off");
  await off.model.generateText(BASE_REQUEST);
  assert.equal(off.fake.requests[0]!.tools, undefined);
  assert.equal(off.fake.requests[0]!.messages, BASE_REQUEST.messages);

  const text = modelWith({ supportsToolCall: false, toolCalling: "text" });
  assert.equal(text.model.toolCalling, "text");
  assert.equal(text.model.bind({ maxOutputTokens: 50 }).toolCalling, "text");
  await text.model.generateText(BASE_REQUEST);
  assert.equal(text.fake.requests[0]!.tools, undefined);
  assert.match(text.fake.requests[0]!.messages[0]!.content as string, /# Tools/);
});

test("a reply cut off by the output limit is kept as text and never executed", async () => {
  const fake = fakeExecutor([]);
  const executor = {
    ...fake.executor,
    async generateText() {
      return {
        text: '<tool_call>{"name": "Read", "arguments": {"file_path": "/a"}}</tool_call>',
        finishReason: "length",
        usage: {},
      } satisfies ModelTextResult;
    },
  };
  const result = await withTextToolCalls(executor).generateText(BASE_REQUEST);
  assert.equal(result.toolCalls, undefined);
  assert.equal(result.finishReason, "length");
});

test("quoted numbers and booleans are converted where the schema expects them", async () => {
  const { coerceTextToolArguments } = await import("../src/model/text-tool-calls.ts");
  const schema = {
    type: "object",
    properties: {
      file_path: { type: "string" },
      offset: { type: "integer" },
      ratio: { type: "number" },
      replace_all: { type: "boolean" },
    },
  };
  assert.deepEqual(
    coerceTextToolArguments(
      { file_path: "12", offset: "0", ratio: "1.5", replace_all: "false", extra: "3" },
      schema,
    ),
    { file_path: "12", offset: 0, ratio: 1.5, replace_all: false, extra: "3" },
  );
  assert.deepEqual(coerceTextToolArguments({ offset: "ten" }, schema), { offset: "ten" });
  assert.deepEqual(coerceTextToolArguments({ FILE_PATH: "/a", Offset: "3" }, schema), {
    file_path: "/a",
    offset: 3,
  });
});

test("the stream stops once the model starts inventing a result after its calls", async () => {
  let pulled = 0;
  const executor = {
    async generateText(): Promise<ModelTextResult> {
      throw new Error("unused");
    },
    async *streamText() {
      yield { type: "start" } as ModelStreamEvent;
      const parts = [
        '<tool_call>{"name": "Read", "arguments": {"file_path": "/a"}}</tool_call>\n',
        "<tool_res",
        'ult>made up</tool_result>\n',
      ];
      for (const text of parts) {
        pulled += 1;
        yield { type: "text_delta", id: "t", text } as ModelStreamEvent;
      }
      for (let index = 0; index < 1_000; index += 1) {
        pulled += 1;
        yield { type: "text_delta", id: "t", text: `Note ${index}: world ` } as ModelStreamEvent;
      }
      yield { type: "finish", finishReason: "length", usage: {} } as ModelStreamEvent;
    },
  };
  const events = await collect(withTextToolCalls(executor).streamText(BASE_REQUEST));
  assert.equal(pulled, 3);
  assert.equal(events.filter((event) => event.type === "tool_call").length, 1);
  assert.equal((events.at(-1) as { finishReason: string }).finishReason, "tool-calls");
});

test("protocol tags inside a JSON string argument are content, not the end of the call", () => {
  const names = [...NAMES, "Write"];
  const content = "Results come back in <tool_result> blocks; end a call with </tool_call>.\nLast line.";
  const reply = `<tool_call>\n${JSON.stringify({ name: "Write", arguments: { file_path: "/x/doc.md", content } })}\n</tool_call>\nDone.`;
  const parsed = parseTextToolCalls(reply, names);
  assert.equal(parsed.kind, "calls");
  assert.ok(parsed.kind === "calls");
  assert.deepEqual(parsed.calls, [{ name: "Write", input: { file_path: "/x/doc.md", content } }]);
  // A result the model invents after the call is still cut off.
  const invented = parseTextToolCalls(`${reply.replace("\nDone.", "")}\n<tool_result name="Write">ok</tool_result>`, names);
  assert.ok(invented.kind === "calls");
  assert.equal(invented.calls[0]!.input.content, content);
});

test("streaming reads the whole call when an argument quotes <tool_result", async () => {
  const filePath = "/notes/<tool_result> and </tool_call>.md";
  const reply = `<tool_call>${JSON.stringify({ name: "Read", arguments: { file_path: filePath } })}</tool_call>`;
  const fake = fakeExecutor([reply]);
  const events = await collect(withTextToolCalls(fake.executor).streamText(BASE_REQUEST));
  const call = events.find((event) => event.type === "tool_call");
  assert.ok(call && call.type === "tool_call");
  assert.deepEqual(call.toolCall.input, { file_path: filePath });
});

test("a correction attempt does not repeat text already shown and keeps every attempt's usage", async () => {
  const fake = fakeExecutor([
    'I will read it.\n<tool_call>{"name": "Nope", "arguments": {}}</tool_call>',
    'I will read it.\n<tool_call>{"name": "Read", "arguments": {"file_path": "/a"}}</tool_call>',
  ]);
  const events = await collect(withTextToolCalls(fake.executor).streamText(BASE_REQUEST));
  const text = events
    .filter((event) => event.type === "text_delta")
    .map((event) => (event as { text: string }).text)
    .join("");
  assert.equal(text, "I will read it.\n");
  const finish = events.at(-1) as { usage: { inputTokens: number; outputTokens: number } };
  assert.deepEqual([finish.usage.inputTokens, finish.usage.outputTokens], [20, 10]);

  const generated = fakeExecutor([
    '<tool_call>{"name": "Nope", "arguments": {}}</tool_call>',
    '<tool_call>{"name": "Read", "arguments": {"file_path": "/a"}}</tool_call>',
  ]);
  const result = await withTextToolCalls(generated.executor).generateText(BASE_REQUEST);
  assert.deepEqual([result.usage?.inputTokens, result.usage?.outputTokens], [20, 10]);
});

test("tool-call ids are at most 40 characters and unique", () => {
  const ids = new Set(Array.from({ length: 1_000 }, () => textToolCallId()));
  assert.equal(ids.size, 1_000);
  for (const id of ids) assert.ok(id.length <= 40, id);
});

test("a request without tools is never parsed for calls, but its history is sent as text", async () => {
  const fake = fakeExecutor(['Summary: the user ran <tool_call>{"name": "Read", "arguments": {}}</tool_call>']);
  const request = {
    messages: [
      { role: "system", content: "S" },
      {
        role: "assistant",
        content: "",
        toolCalls: [{ id: "1", name: "Read", input: { file_path: "/a" } }],
      },
      { role: "tool", content: "one", toolCallId: "1", toolName: "Read" },
      { role: "user", content: "Summarize." },
    ] as ModelInputMessage[],
    tools: [],
  };
  const result = await withTextToolCalls(fake.executor).generateText(request);
  assert.equal(result.toolCalls, undefined);
  assert.equal(result.finishReason, "stop");
  const sent = fake.requests[0]!;
  assert.equal(sent.tools, undefined);
  assert.equal(sent.messages[0]!.content, "S");
  assert.ok(sent.messages.every((message) => message.role !== "tool" && !message.toolCalls));
});

test("a call of a tool that was not offered never becomes a tool call (specs/tool-approvals.md)", async () => {
  // Agent is a real tool, but this request offered only Read and TodoWrite.
  const unoffered = '<tool_call>{"name": "Agent", "arguments": {"prompt": "x"}}</tool_call>';
  const fake = fakeExecutor(Array.from({ length: TEXT_TOOL_CALL_MAX_CORRECTIONS + 1 }, () => unoffered));
  const events = await collect(withTextToolCalls(fake.executor).streamText(BASE_REQUEST));
  assert.equal(events.filter((event) => event.type === "tool_call").length, 0);
  assert.match(fake.requests[1]!.messages.at(-1)!.content as string, /no tool named "Agent"/u);
  const result = await withTextToolCalls(fakeExecutor([unoffered, unoffered, unoffered]).executor).generateText(BASE_REQUEST);
  assert.equal(result.toolCalls?.length ?? 0, 0);
});
