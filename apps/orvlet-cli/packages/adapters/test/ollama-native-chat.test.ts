// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/adapters/test/ollama-native-chat.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import { generateText, streamText } from "ai";
import {
  ApiKeyAccessConfig,
  ProviderApiConfig,
  ProviderConfig,
  createRegistryProviderConfig,
} from "../../../../../packages/provider/src/index.ts";
import { AiSdkModelExecution } from "../src/model/model-execution.ts";
import { modelPropertiesDataSchema } from "../../../../../packages/shared/src/model-config.ts";
import { convertOpenAIChatRequest, isLocalOllamaEndpoint } from "../src/model/ollama-native-chat-request.ts";
import {
  createOllamaNativeChatFetch,
  effectiveOllamaContextWindow,
} from "../src/model/ollama-native-chat.ts";
import { convertNativeChatResponse } from "../src/model/ollama-native-chat-response.ts";

const optionSpecs = {
  reasoningLevel: { map: "{}" },
  maxOutputTokens: { map: "{}" },
};

test("Ollama request context is an optional positive safe integer model property", () => {
  assert.equal(modelPropertiesDataSchema.safeParse({}).success, true);
  assert.equal(modelPropertiesDataSchema.safeParse({ ollamaNumCtx: 4096 }).success, true);
  for (const ollamaNumCtx of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    assert.equal(modelPropertiesDataSchema.safeParse({ ollamaNumCtx }).success, false);
  }
});

function provider(
  baseUrl = "http://127.0.0.1:11434/v1",
  apiType: "openai-chat-completions" | "openai-responses" = "openai-chat-completions",
) {
  const result = createRegistryProviderConfig(
    new ProviderConfig({
      group: "standard-personal",
      access: new ApiKeyAccessConfig({ apiKey: "test-key" }),
      api: new ProviderApiConfig({
        type: apiType,
        baseUrl,
        headers: { "x-fixture-header": "preserved" },
      }),
    }),
  );
  if (!result.ok) throw new Error(JSON.stringify(result.issues));
  return result.config;
}

function model(transport: typeof fetch, input: {
  baseUrl?: string;
  providerTemplateId?: string | null;
  ollamaNumCtx?: number;
  apiType?: "openai-chat-completions" | "openai-responses";
} = {}) {
  return new AiSdkModelExecution({ env: {} }, { transport })
    .bindModel({
      providerId: "fixture",
      ...(input.providerTemplateId === undefined ? {} : { providerTemplateId: input.providerTemplateId }),
      modelId: "fixture-model",
      providerConfig: provider(input.baseUrl, input.apiType),
      ...(input.ollamaNumCtx === undefined ? {} : { ollamaNumCtx: input.ollamaNumCtx }),
      supportsJsonSchemaOutput: true,
      optionSpecs,
    })
    .resolveRequest({ options: { reasoningLevel: "off", maxOutputTokens: 32 } }).model;
}

test("configured local Ollama context is sent on the native request and preserves headers", async () => {
  let actualUrl = "";
  let actualHeaders: Headers | undefined;
  let actualBody: Record<string, unknown> | undefined;
  const transport: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    actualUrl = request.url;
    actualHeaders = request.headers;
    actualBody = await request.json() as Record<string, unknown>;
    return Response.json({
      model: "fixture-model",
      created_at: "2026-09-30T12:00:00Z",
      message: { role: "assistant", content: "Ollama reply" },
      done: true,
      done_reason: "stop",
      prompt_eval_count: 12,
      eval_count: 4,
    });
  };

  const result = await generateText({
    model: model(transport, { providerTemplateId: "ollama", ollamaNumCtx: 8192 }),
    prompt: "hello",
    maxOutputTokens: 32,
    maxRetries: 0,
  });

  assert.equal(result.text, "Ollama reply");
  assert.equal(new URL(actualUrl).pathname, "/api/chat");
  assert.equal(actualHeaders?.get("x-fixture-header"), "preserved");
  assert.equal(actualHeaders?.get("authorization"), "Bearer test-key");
  assert.deepEqual(actualBody?.options, { num_ctx: 8192, num_predict: 32 });
  assert.equal(actualBody?.stream, false);
});

test("native NDJSON streaming preserves text, reasoning, finish reason, and usage", async () => {
  let actualUrl = "";
  let actualBody: Record<string, unknown> | undefined;
  const transport: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    actualUrl = request.url;
    actualBody = await request.json() as Record<string, unknown>;
    return new Response(
      [
        JSON.stringify({ model: "fixture-model", message: { role: "assistant", thinking: "plan " }, done: false }),
        JSON.stringify({ model: "fixture-model", message: { role: "assistant", thinking: "now", content: "Hello" }, done: false }),
        JSON.stringify({
          model: "fixture-model",
          message: { role: "assistant", content: "" },
          done: true,
          done_reason: "stop",
          prompt_eval_count: 7,
          eval_count: 3,
        }),
      ].join("\n") + "\n",
      { status: 200, headers: { "content-type": "application/x-ndjson" } },
    );
  };

  const result = streamText({
    model: model(transport, { providerTemplateId: "ollama", ollamaNumCtx: 4096 }),
    prompt: "hello",
    maxOutputTokens: 32,
    maxRetries: 0,
  });

  assert.equal(await result.text, "Hello");
  assert.equal(await result.reasoningText, "plan now");
  const usage = await result.usage;
  assert.deepEqual([usage.inputTokens, usage.outputTokens, usage.totalTokens], [7, 3, 10]);
  assert.equal(new URL(actualUrl).pathname, "/api/chat");
  assert.equal(actualBody?.stream, true);
  assert.deepEqual(actualBody?.options, { num_ctx: 4096, num_predict: 32 });
});

test("remote or non-Ollama providers keep the OpenAI-compatible route", async () => {
  for (const input of [
    { baseUrl: "https://api.example.test/v1", providerTemplateId: "ollama", ollamaNumCtx: 2048 },
    { baseUrl: "http://127.0.0.1:1234/v1", providerTemplateId: "generic", ollamaNumCtx: 2048 },
  ]) {
    let actualUrl = "";
    let actualBody: Record<string, unknown> | undefined;
    const transport: typeof fetch = async (request, init) => {
      const sent = new Request(request, init);
      actualUrl = sent.url;
      actualBody = await sent.json() as Record<string, unknown>;
      return Response.json({
        id: "openai-fixture",
        created: 1,
        model: "fixture-model",
        object: "chat.completion",
        choices: [{ index: 0, message: { role: "assistant", content: "OpenAI route" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      });
    };
    const result = await generateText({
      model: model(transport, input),
      prompt: "hello",
      maxRetries: 0,
    });
    assert.equal(result.text, "OpenAI route");
    assert.equal(new URL(actualUrl).pathname, "/v1/chat/completions");
    assert.equal(actualBody?.options, undefined);
    assert.equal(actualBody?.num_ctx, undefined);
  }
});

test("configured local Ollama context rejects an incompatible provider API type", () => {
  assert.throws(
    () =>
      model(async () => Response.json({}), {
        providerTemplateId: "ollama",
        ollamaNumCtx: 2048,
        apiType: "openai-responses",
      }),
    /requires the OpenAI-compatible chat endpoint/u,
  );
});

test("native adapter fails transparently for named tool choice and makes no request", async () => {
  let requestCount = 0;
  const transport: typeof fetch = async () => {
    requestCount += 1;
    return Response.json({});
  };
  const nativeFetch = createOllamaNativeChatFetch(transport, {
    baseURL: "http://127.0.0.1:11434/v1",
    modelId: "fixture-model",
    numCtx: 1024,
    providerTemplateId: "ollama",
    toolCallNames: new Map(),
  });
  const response = await nativeFetch(
    new Request("http://127.0.0.1:11434/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "fixture-model",
        messages: [{ role: "user", content: "call ping" }],
        tools: [{ type: "function", function: { name: "ping", parameters: { type: "object" } } }],
        tool_choice: { type: "function", function: { name: "ping" } },
        stream: false,
      }),
    }),
  );
  assert.equal(response.status, 400);
  assert.match(await response.text(), /does not support required or named tool choice/u);
  assert.equal(requestCount, 0);
});

test("request conversion maps image, structured output, and no-tool choice; rejects unknown fields", () => {
  const options = {
    baseURL: "http://127.0.0.1:11434/v1",
    modelId: "fixture-model",
    numCtx: 512,
    providerTemplateId: "ollama",
    toolCallNames: new Map<string, string>(),
  };
  const converted = convertOpenAIChatRequest(
    {
      model: "fixture-model",
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "Describe this" },
            { type: "image_url", image_url: { url: "data:image/png;base64,aGVsbG8=" } },
          ],
        },
      ],
      tools: [{ type: "function", function: { name: "ping", parameters: { type: "object" } } }],
      tool_choice: "none",
      response_format: { type: "json_schema", json_schema: { name: "reply", schema: { type: "object" } } },
      stream: false,
    },
    options,
  );
  assert.deepEqual(converted.messages, [{ role: "user", content: "Describe this", images: ["aGVsbG8="] }]);
  assert.equal(converted.tools, undefined);
  assert.deepEqual(converted.format, { type: "object" });
  assert.deepEqual(converted.options, { num_ctx: 512 });
  assert.throws(
    () => convertOpenAIChatRequest({ model: "fixture-model", messages: [{ role: "user", content: "x" }], logprobs: true }, options),
    /cannot represent the request field `logprobs`/u,
  );
});

test("native tool-call IDs map back to tool names in the next request", async () => {
  const options = {
    baseURL: "http://127.0.0.1:11434/v1",
    modelId: "fixture-model",
    numCtx: 512,
    providerTemplateId: "ollama",
    toolCallNames: new Map<string, string>(),
  };
  const response = await convertNativeChatResponse(
    Response.json({
      model: "fixture-model",
      created_at: "2026-09-30T12:00:00Z",
      message: {
        role: "assistant",
        content: null,
        tool_calls: [{ function: { name: "lookup", arguments: { query: "local" } } }],
      },
      done: true,
      done_reason: "tool_calls",
    }),
    options,
  );
  const normalized = await response.json() as {
    choices: Array<{ message: { tool_calls: Array<{ id: string; function: { name: string; arguments: string } }> } }>;
  };
  const call = normalized.choices[0]!.message.tool_calls[0]!;
  assert.equal(call.function.name, "lookup");
  assert.deepEqual(JSON.parse(call.function.arguments), { query: "local" });

  const next = convertOpenAIChatRequest(
    {
      model: "fixture-model",
      stream: false,
      messages: [
        {
          role: "assistant",
          content: null,
          tool_calls: [{ id: call.id, type: "function", function: { name: "lookup", arguments: call.function.arguments } }],
        },
        { role: "tool", tool_call_id: call.id, content: "{\"value\":1}" },
      ],
    },
    options,
  );
  assert.deepEqual(next.messages, [
    { role: "assistant", content: "", tool_calls: [{ function: { name: "lookup", arguments: { query: "local" } } }] },
    { role: "tool", tool_name: "lookup", content: "{\"value\":1}" },
  ]);
});

test("stream cancellation cancels the Ollama reader and carries the request signal", async () => {
  let upstreamCanceled = false;
  let receivedSignal: AbortSignal | undefined;
  const encoder = new TextEncoder();
  const transport: typeof fetch = async (input) => {
    receivedSignal = input instanceof Request ? input.signal : undefined;
    return new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(
            encoder.encode(`${JSON.stringify({ model: "fixture-model", message: { role: "assistant", content: "partial" }, done: false })}\n`),
          );
        },
        cancel() {
          upstreamCanceled = true;
        },
      }),
      { headers: { "content-type": "application/x-ndjson" } },
    );
  };
  const abortController = new AbortController();
  const nativeFetch = createOllamaNativeChatFetch(transport, {
    baseURL: "http://127.0.0.1:11434/v1",
    modelId: "fixture-model",
    numCtx: 1024,
    providerTemplateId: "ollama",
    toolCallNames: new Map(),
  });
  const response = await nativeFetch(
    new Request("http://127.0.0.1:11434/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "fixture-model", messages: [{ role: "user", content: "hi" }], stream: true }),
      signal: abortController.signal,
    }),
  );
  const reader = response.body!.getReader();
  const first = await reader.read();
  assert.equal(first.done, false);
  assert.match(new TextDecoder().decode(first.value), /partial/u);
  assert.ok(receivedSignal);
  abortController.abort();
  assert.equal(receivedSignal.aborted, true);
  await reader.cancel();
  assert.equal(upstreamCanceled, true);
});

test("Ollama eligibility is limited to a local template or its local default port", () => {
  assert.equal(isLocalOllamaEndpoint("ollama", "http://192.168.1.4:8080/v1"), true);
  assert.equal(isLocalOllamaEndpoint("generic", "http://127.0.0.1:11434/v1"), true);
  assert.equal(isLocalOllamaEndpoint("ollama", "https://api.example.test/v1"), false);
  assert.equal(isLocalOllamaEndpoint("generic", "http://127.0.0.1:1234/v1"), false);
});

test("Ollama request context bounds prompt construction only on eligible local endpoints", () => {
  assert.equal(
    effectiveOllamaContextWindow({
      contextWindow: 32768,
      numCtx: 8192,
      providerTemplateId: "ollama",
      baseURL: "http://192.168.1.4:8080/v1",
    }),
    8192,
  );
  assert.equal(
    effectiveOllamaContextWindow({
      contextWindow: 4096,
      numCtx: 8192,
      providerTemplateId: "ollama",
      baseURL: "http://127.0.0.1:11434/v1",
    }),
    4096,
  );
  assert.equal(
    effectiveOllamaContextWindow({
      contextWindow: 32768,
      numCtx: 8192,
      providerTemplateId: "generic",
      baseURL: "https://api.example.test/v1",
    }),
    32768,
  );
});

test("native request conversion accepts catalog max_completion_tokens and rejects conflicting token caps", () => {
  const options = {
    baseURL: "http://127.0.0.1:11434/v1",
    modelId: "qwen4-35b-a3b:q4_k_m",
    numCtx: 32768,
    providerTemplateId: "ollama",
    toolCallNames: new Map<string, string>(),
  };
  const fromCompletionTokens = convertOpenAIChatRequest(
    {
      model: "qwen4-35b-a3b:q4_k_m",
      messages: [{ role: "user", content: "hi" }],
      max_completion_tokens: 1024,
      reasoning_effort: "off",
      stream: false,
    },
    options,
  );
  assert.deepEqual(fromCompletionTokens.options, { num_ctx: 32768, num_predict: 1024 });
  assert.equal(fromCompletionTokens.think, false);

  const matchingCaps = convertOpenAIChatRequest(
    {
      model: "qwen4-35b-a3b:q4_k_m",
      messages: [{ role: "user", content: "hi" }],
      max_tokens: 512,
      max_completion_tokens: 512,
      reasoning_effort: "low",
      stream: false,
    },
    options,
  );
  assert.deepEqual(matchingCaps.options, { num_ctx: 32768, num_predict: 512 });
  assert.equal(matchingCaps.think, "low");

  assert.throws(
    () =>
      convertOpenAIChatRequest(
        {
          model: "qwen4-35b-a3b:q4_k_m",
          messages: [{ role: "user", content: "hi" }],
          max_tokens: 256,
          max_completion_tokens: 512,
          stream: false,
        },
        options,
      ),
    /conflicting `max_tokens` and `max_completion_tokens`/u,
  );
});
