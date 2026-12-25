// Pure-CPU verification for `specs/qwen-execution-hardening.md` adapter & catalog upgrades
// (Items #1b, #2b, #3, #5b, #6, #8a, #9).
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { streamText } from "ai";
import { readIncompleteRepairedToolInput } from "@orvlet/contracts";
import { compileModelOptionMaps } from "@orvlet/model-option-map";
import {
  ApiKeyAccessConfig,
  ProviderApiConfig,
  ProviderConfig,
  createRegistryProviderConfig,
} from "../../../../../packages/provider/src/index.ts";
import {
  DASHSCOPE_QWEN_REASONING_MAP,
  qwenReasoningSpecForEndpoint,
} from "../../../../../packages/services/src/model-provider/providerModelDiscoveryReasoning.ts";
import { withForcedToolChoiceFallback } from "../src/model/forced-tool-choice.ts";
import { AiSdkModelExecution } from "../src/model/model-execution.ts";
import {
  applyPreservedThinking,
  createModelOptionMapFetch,
} from "../src/model/model-option-map-fetch.ts";
import { convertOpenAIChatRequest } from "../src/model/ollama-native-chat-request.ts";
import { describeWireCacheControls } from "../src/model/provider-cache-controls-row-1500.ts";
import {
  applyDashScopeCacheControl,
  createQwenWireCompatFetch,
  mirrorQwenAssistantReasoning,
  normalizeLocalQwenThinkingKwargs,
} from "../src/model/qwen-wire-compat.ts";
import { StreamingToolCallAssembler } from "../src/model/streaming-tool-call-assembler.ts";
import { parseJsonTolerant, parseTextToolCalls } from "../src/model/text-tool-call-parser.ts";
import { thinkTagReasoningMiddleware } from "../src/model/think-tag-reasoning.ts";
import { normalizeModelToolInput } from "../src/model/tool-input-normalization.ts";
import { relaxOpenAiCompatibleToolSchema } from "../src/model/tool-transform.ts";
import { toAiSdkMessages } from "../src/model/transform.ts";
import {
  decodeXmlEntities,
  recoverQwenXmlToolCalls,
  stripDelimitingNewlines,
} from "../src/model/xml-tool-call-recovery.ts";

test("#1b mirrors assistant reasoning_content <-> reasoning for Qwen OpenAI-compatible replay", () => {
  const body = mirrorQwenAssistantReasoning({
    model: "qwen/qwen3.5-35b-a3b",
    messages: [
      { role: "user", content: "Check src/app.ts" },
      { role: "assistant", content: "", reasoning_content: "Read first" },
      { role: "assistant", content: "Done", reasoning: "Verified" },
    ],
  });
  const messages = body.messages as Array<Record<string, unknown>>;
  assert.equal(messages[1]?.reasoning, "Read first");
  assert.equal(messages[1]?.reasoning_content, "Read first");
  assert.equal(messages[2]?.reasoning_content, "Verified");
  assert.equal(messages[2]?.reasoning, "Verified");

  // Non-Qwen model stays untouched.
  const other = mirrorQwenAssistantReasoning({
    model: "gpt-5",
    messages: [{ role: "assistant", content: "", reasoning_content: "keep" }],
  });
  assert.equal((other.messages as Array<Record<string, unknown>>)[0]?.reasoning, undefined);

  // Transform layer also attaches openaiCompatible reasoning mirror for Qwen.
  const sdkMessages = toAiSdkMessages(
    [{ role: "assistant", content: [{ type: "reasoning", text: "step 1" }, { type: "text", text: "ok" }] }],
    { providerKind: "openai-compatible", modelId: "qwen3.5-27b" },
  );
  const assistantParts = sdkMessages[0]?.content as Array<{
    type: string;
    providerOptions?: { openaiCompatible?: Record<string, unknown> };
  }>;
  assert.equal(assistantParts[0]?.providerOptions?.openaiCompatible?.reasoning, "step 1");
  assert.equal(assistantParts[0]?.providerOptions?.openaiCompatible?.reasoning_content, "step 1");
});

test("#2b recovers Qwen XML tool calls with XML entity decoding (&amp; last), newline strip, and anatomy guards", () => {
  assert.equal(decodeXmlEntities("a &lt; b &amp;&amp; c &gt; d"), "a < b && c > d");
  assert.equal(decodeXmlEntities("&amp;lt;tag&amp;gt;"), "&lt;tag&gt;");
  assert.equal(stripDelimitingNewlines("\n  indented\n\n"), "  indented\n");

  const wrapped = `<tool_call>\n<function=Edit>\n<parameter=file_path>\nsrc/app.ts\n</parameter>\n<parameter=old_string>\nif (a &lt; b &amp;&amp; c &gt; 0) { return &amp;lt;ok&amp;gt;; }\n</parameter>\n<parameter=replace_all>\nfalse\n</parameter>\n</function>\n</tool_call>`;
  const parsed = parseTextToolCalls(wrapped, ["Edit", "Read"]);
  assert.equal(parsed.kind, "calls");
  if (parsed.kind === "calls") {
    assert.equal(parsed.calls.length, 1);
    assert.equal(parsed.calls[0]?.name, "Edit");
    assert.deepEqual(parsed.calls[0]?.input, {
      file_path: "src/app.ts",
      old_string: "if (a < b && c > 0) { return &lt;ok&gt;; }",
      replace_all: false,
    });
  }

  // False-positive anatomy guards: Markdown fences, HTML comments, <example>, indented blocks, and >80% prose veto.
  const fenced = "Here is docs:\n```xml\n<function=Read><parameter=file_path>a.ts</parameter></function>\n```";
  assert.equal(recoverQwenXmlToolCalls(fenced, ["Read"]).kind, "none");

  const commented = "<!-- <function=Read><parameter=file_path>a.ts</parameter></function> -->";
  assert.equal(recoverQwenXmlToolCalls(commented, ["Read"]).kind, "none");

  const example = "<example><function=Read><parameter=file_path>a.ts</parameter></function></example>";
  assert.equal(recoverQwenXmlToolCalls(example, ["Read"]).kind, "none");

  const proseHeavy = `${"Explaining how the XML syntax works in detail. ".repeat(12)}<function=Read><parameter=file_path>a.ts</parameter></function>`;
  assert.equal(recoverQwenXmlToolCalls(proseHeavy, ["Read"]).kind, "none");

  // StreamingToolCallAssembler fallback recovery for OpenAI-compatible XML text emission.
  const assembler = new StreamingToolCallAssembler({ xmlRecoveryToolNames: ["Read"] });
  assembler.handle({ type: "text_delta", id: "t0", text: "<function=Read><parameter=file_path>\nsrc/index.ts\n</parameter></function>" });
  const finishEvents = assembler.handle({ type: "finish", finishReason: "stop" });
  const recoveredToolEvent = finishEvents.find((event) => event.type === "tool_call");
  assert.ok(recoveredToolEvent && recoveredToolEvent.type === "tool_call");
  assert.equal(recoveredToolEvent.toolCall.name, "Read");
  assert.deepEqual(recoveredToolEvent.toolCall.input, { file_path: "src/index.ts" });
  const finishEvent = finishEvents.find((event) => event.type === "finish");
  assert.equal(finishEvent?.type === "finish" ? finishEvent.finishReason : undefined, "tool-calls");
});

test("#8a guards cumulative SSE argument snapshots and stamps incomplete repaired JSON provenance", () => {
  const assembler = new StreamingToolCallAssembler();
  assembler.handle({ type: "tool_input_start", id: "c1", toolName: "Write" });
  const first = assembler.handle({ type: "tool_input_delta", id: "c1", delta: '{"file_path":' });
  const second = assembler.handle({ type: "tool_input_delta", id: "c1", delta: '{"file_path":"a.ts"' });
  const third = assembler.handle({ type: "tool_input_delta", id: "c1", delta: '{"file_path":"a.ts"}' });
  const duplicate = assembler.handle({ type: "tool_input_delta", id: "c1", delta: '{"file_path":"a.ts"}' });
  assert.equal(first[0]?.type === "tool_input_delta" ? first[0].delta : "", '{"file_path":');
  assert.equal(second[0]?.type === "tool_input_delta" ? second[0].delta : "", '"a.ts"');
  assert.equal(third[0]?.type === "tool_input_delta" ? third[0].delta : "", "}");
  assert.deepEqual(duplicate, []);

  const repairedAdapter = normalizeModelToolInput('{"file_path":"a.ts","content":"half-written', {
    source: "streamText",
    toolName: "Write",
  });
  assert.deepEqual(repairedAdapter, { file_path: "a.ts", content: "half-written" });
  const adapterMeta = readIncompleteRepairedToolInput(repairedAdapter);
  assert.equal(adapterMeta?.hadIncompleteArguments, true);
  assert.equal(adapterMeta?.closedUnterminatedString, true);

  const repairedText = parseJsonTolerant('{"file_path":"b.ts","content":"cut');
  assert.equal(readIncompleteRepairedToolInput(repairedText)?.hadIncompleteArguments, true);

  const clean = normalizeModelToolInput('{"file_path":"c.ts"}', { source: "streamText", toolName: "Write" });
  assert.equal(readIncompleteRepairedToolInput(clean), undefined);
});

test("#3 handles case-insensitive <thinking>, orphan </think>, and remote Qwen OpenAI-compatible streams", async () => {
  const mw = thinkTagReasoningMiddleware({ detectCloseOnly: false, stripLeadingOrphanCloseTag: true });
  const gen = await mw.wrapGenerate!({
    doGenerate: async () => ({
      content: [{ type: "text", text: "  </THINK>\n<Thinking>step A</Thinking>\nFinal answer." }],
      finishReason: { unified: "stop", raw: "stop" },
      usage: {
        inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
        outputTokens: { total: 1, text: 1, reasoning: 0 },
      },
      warnings: [],
    }),
  } as never);
  assert.deepEqual(gen.content, [
    { type: "reasoning", text: "step A" },
    { type: "text", text: "Final answer." },
  ]);

  // Remote Qwen endpoint extracts <think> without local-only gate.
  const encoder = new TextEncoder();
  const base = { id: "f1", created: 1, model: "qwen/qwen3.5-35b-a3b", object: "chat.completion.chunk" };
  const sse = (delta: Record<string, unknown>, finish: string | null = null) =>
    `data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
  const transport: typeof fetch = async () =>
    new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode(sse({ content: "</think>\n<think>remote plan</think>Remote answer" })));
          controller.enqueue(encoder.encode(sse({}, "stop")));
          controller.enqueue(encoder.encode("data: [DONE]\n\n"));
          controller.close();
        },
      }),
      { status: 200, headers: { "content-type": "text/event-stream" } },
    );
  const registry = createRegistryProviderConfig(
    new ProviderConfig({
      group: "standard-personal",
      access: new ApiKeyAccessConfig({ apiKey: "k" }),
      api: new ProviderApiConfig({ type: "openai-chat-completions", baseUrl: "https://openrouter.ai/api/v1" }),
    }),
  );
  assert.equal(registry.ok, true);
  if (!registry.ok) return;
  const { model } = new AiSdkModelExecution({ env: {} }, { transport })
    .bindModel({
      providerId: "openrouter",
      modelId: "qwen/qwen3.5-35b-a3b",
      providerConfig: registry.config,
      supportsJsonSchemaOutput: false,
      optionSpecs: { reasoningLevel: { map: "{}" }, maxOutputTokens: { map: "{}" } },
    })
    .resolveRequest({ options: { reasoningLevel: "enabled", maxOutputTokens: 64 } });
  const streamed = streamText({ model, prompt: "hi", maxRetries: 0 });
  assert.equal(await streamed.reasoningText, "remote plan");
  assert.equal(await streamed.text, "Remote answer");
});

test("#5b handles preservedThinking, Qwen forced-tool-choice 400 fallback, Ollama enable_thinking + presence_penalty, and catalog updates", async () => {
  // preservedThinking across GLM, DashScope Qwen, and vLLM/SGLang Qwen.
  assert.deepEqual(
    applyPreservedThinking({ enable_thinking: true }, "https://dashscope-intl.aliyuncs.com/compatible-mode/v1"),
    { enable_thinking: true, preserve_thinking: true },
  );
  assert.deepEqual(
    applyPreservedThinking({ chat_template_kwargs: { enable_thinking: true } }, "http://127.0.0.1:8000/v1"),
    { chat_template_kwargs: { enable_thinking: true, clear_thinking: false } },
  );

  // Local Qwen top-level enable_thinking mirrors into chat_template_kwargs.
  const localKwargs = normalizeLocalQwenThinkingKwargs(
    { model: "qwen3.5-27b", enable_thinking: true },
    "http://127.0.0.1:8000/v1/chat/completions",
  );
  assert.deepEqual(localKwargs.chat_template_kwargs, { enable_thinking: true });

  // Forced tool choice fallback on Qwen HTTP 400 in thinking mode.
  const seenChoices: unknown[] = [];
  const wrapped = withForcedToolChoiceFallback(
    {
      generateText: async (request) => {
        seenChoices.push(request.toolChoice);
        if (request.toolChoice === "required") {
          const err = new Error("HTTP 400 Bad Request: tool_choice is not supported in thinking mode") as Error & {
            statusCode: number;
          };
          err.statusCode = 400;
          throw err;
        }
        return {
          text: "",
          finishReason: "tool-calls",
          toolCalls: [{ id: "c1", name: "Read", input: { file_path: "a.ts" } }],
        };
      },
      streamText: async function* () {
        yield { type: "finish", finishReason: "stop" };
      },
    },
    { enabled: false, qwenThinkingFallback: true, modelLabel: "qwen3.5-plus" },
  );
  const res = await wrapped.generateText({
    messages: [{ role: "user", content: "read a.ts" }],
    tools: [{ name: "Read", description: "read", inputSchema: { type: "object" } }],
    toolChoice: "required",
    options: { reasoningLevel: "enabled", maxOutputTokens: 256 },
  });
  assert.deepEqual(seenChoices, ["required", "auto"]);
  assert.equal(res.toolCalls?.[0]?.name, "Read");

  // Ollama native chat: enable_thinking -> think, presence_penalty -> options.presence_penalty.
  const ollamaReq = convertOpenAIChatRequest(
    {
      model: "qwen3.5:35b",
      messages: [{ role: "user", content: "hi" }],
      enable_thinking: true,
      presence_penalty: 1.5,
      stream: false,
    },
    {
      baseURL: "http://127.0.0.1:11434/v1",
      modelId: "qwen3.5:35b",
      numCtx: 8192,
      providerTemplateId: "ollama",
      toolCallNames: new Map(),
    },
  );
  assert.equal(ollamaReq.think, true);
  assert.equal((ollamaReq.options as Record<string, unknown>).presence_penalty, 1.5);

  // DashScope & local discovery reasoning maps compile cleanly.
  const dsSpec = qwenReasoningSpecForEndpoint({
    baseUrl: "https://dashscope-intl.aliyuncs.com/compatible-mode/v1",
    localChatCompletions: false,
  });
  const compiled = compileModelOptionMaps({
    reasoningLevel: { map: dsSpec.map },
    maxOutputTokens: { map: "{}" },
  });
  assert.deepEqual({ ...compiled.apply({}, { reasoningLevel: "medium", maxOutputTokens: 1024 }) }, {
    enable_thinking: true,
    thinking_budget: 8192,
  });
  assert.ok(DASHSCOPE_QWEN_REASONING_MAP.includes("thinking_budget"));

  // Builtin catalog parses cleanly and includes new Qwen models.
  const builtinText = await readFile(
    new URL("../../../../../config/provider/orvlet-builtin.json", import.meta.url),
    "utf8",
  );
  assert.ok(JSON.parse(builtinText));
  for (const needle of ["qwen3-coder", "qwen3\\\\.5-", "qwen3\\\\.6-35b", "qwen4-max", "qwen3-vl", "qwen2\\\\.5-?vl"]) {
    assert.ok(builtinText.includes(needle), `expected ${needle} in orvlet-builtin.json`);
  }
});

test("#6 relaxes OpenAI-compatible tool JSON schemas with optional fields and open objects", () => {
  const relaxed = relaxOpenAiCompatibleToolSchema({
    type: "object",
    additionalProperties: false,
    required: ["todos"],
    properties: {
      todos: {
        type: "array",
        items: {
          type: "object",
          additionalProperties: false,
          required: ["content", "status"],
          properties: {
            content: { type: "string" },
            status: { type: "string" },
            note: { type: "string" },
          },
        },
      },
      extra: { type: "object" },
    },
  });
  // Root has optional property `extra`, so additionalProperties: false is removed.
  assert.equal("additionalProperties" in relaxed, false);
  const props = relaxed.properties as Record<string, Record<string, unknown>>;
  const itemSchema = (props.todos as { items: Record<string, unknown> }).items;
  assert.equal("additionalProperties" in itemSchema, false);
  assert.equal(props.extra?.additionalProperties, true);
});

test("#9 emits DashScope explicit cache_control breakpoints + header with zero fingerprinting headers", async () => {
  let sentHeaders: Headers | undefined;
  let sentBody: Record<string, unknown> | undefined;
  const wrappedFetch = createQwenWireCompatFetch({
    modelId: "qwen3.5-plus",
    enableDashScopeCacheControl: true,
    fetch: async (request, init) => {
      const req = new Request(request, init);
      sentHeaders = req.headers;
      sentBody = (await req.json()) as Record<string, unknown>;
      return Response.json({ ok: true });
    },
  });
  await wrappedFetch("https://dashscope-intl.aliyuncs.com/compatible-mode/v1/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: "qwen3.5-plus",
      messages: [
        { role: "system", content: "You are Orvlet." },
        { role: "user", content: "Earlier prompt" },
        { role: "assistant", content: "Earlier answer", reasoning_content: "thought" },
        { role: "user", content: "Current prompt" },
      ],
    }),
  });
  assert.equal(sentHeaders?.get("x-dashscope-cachecontrol"), "enable");
  assert.equal(sentHeaders?.get("x-dashscope-useragent"), null);
  assert.equal(sentHeaders?.get("x-dashscope-authtype"), null);

  const controls = describeWireCacheControls({
    providerId: "qwen-alibaba-model-studio-intl",
    url: "https://dashscope-intl.aliyuncs.com/compatible-mode/v1/chat/completions",
    headers: sentHeaders,
    body: sentBody,
  });
  assert.equal(controls?.breakpoints.state, "sent");
  assert.equal(controls?.breakpoints.count, 2);

  // Non-DashScope URL never gets DashScope cache headers or breakpoints.
  const otherHeaders = new Headers();
  const unchanged = applyDashScopeCacheControl(
    { messages: [{ role: "system", content: "sys" }] },
    otherHeaders,
    { url: "https://api.openai.com/v1/chat/completions", enabled: true },
  );
  assert.equal(otherHeaders.get("x-dashscope-cachecontrol"), null);
  assert.equal((unchanged.messages as Array<{ content: unknown }>)[0]?.content, "sys");

  // Also ensure createModelOptionMapFetch forwards DashScope preservedThinking.
  const optionMaps = compileModelOptionMaps({
    reasoningLevel: { map: '{"enable_thinking": reasoningLevel == "enabled"}' },
    maxOutputTokens: { map: "{}" },
  });
  let capturedOptionBody: Record<string, unknown> | undefined;
  const optFetch = createModelOptionMapFetch({
    maps: optionMaps,
    values: { reasoningLevel: "enabled", maxOutputTokens: 1024 },
    preservedThinking: true,
    fetch: async (_req, init) => {
      capturedOptionBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return Response.json({});
    },
  });
  await optFetch("https://dashscope-intl.aliyuncs.com/compatible-mode/v1/chat/completions", {
    method: "POST",
    body: JSON.stringify({ model: "qwen3.5-plus", messages: [] }),
  });
  assert.equal(capturedOptionBody?.preserve_thinking, true);
});
