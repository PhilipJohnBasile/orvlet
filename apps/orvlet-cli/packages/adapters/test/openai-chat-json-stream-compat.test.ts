// Pure-CPU verification for non-SSE OpenAI Chat Completions JSON translation in the normal agent
// runner (`specs/wisp-local-runtime-integration.md`, ASTRA-06 / CARBON-04).
// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/adapters/test/openai-chat-json-stream-compat.test.ts
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import test from "node:test";
import { runWithModelInvocationContext } from "../../contracts/src/index.ts";
import {
  ApiKeyAccessConfig,
  ProviderApiConfig,
  ProviderConfig,
  createRegistryProviderConfig,
  isLoopbackWispRook,
} from "../../../../../packages/provider/src/index.ts";
import {
  createOpenAICompatibleJsonStreamCompatFetch,
  translateChatCompletionJsonToSse,
  createWispRookChatFetch,
} from "../src/model/openai-chat-json-stream-compat.ts";
import { AiSdkModelAdapter } from "../src/model/runner.ts";

interface CapturedRequest {
  method: string;
  url: string;
  body: string;
}

async function withLoopbackServer(
  handler: (
    request: IncomingMessage,
    body: string,
    response: ServerResponse,
  ) => void,
  run: (origin: string, requests: CapturedRequest[]) => Promise<void>,
): Promise<void> {
  const requests: CapturedRequest[] = [];
  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    let body = "";
    request.on("data", (chunk: Buffer) => {
      body += chunk.toString("utf8");
    });
    request.on("end", () => {
      requests.push({ method: request.method ?? "", url: request.url ?? "", body });
      handler(request, body, response);
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const origin = `http://127.0.0.1:${address.port}`;
  try {
    await run(origin, requests);
  } finally {
    server.close();
    await once(server, "close");
  }
}

function createOpenAiCompatibleModel(baseUrl: string, modelId = "wisp-local-fast", maxAttempts = 1, providerTemplateId?: string) {
  const created = createRegistryProviderConfig(
    new ProviderConfig({
      group: "standard-personal",
      access: new ApiKeyAccessConfig({}),
      api: new ProviderApiConfig({ type: "openai-chat-completions", baseUrl }),
    }),
  );
  if (!created.ok) throw new Error(JSON.stringify(created.issues));
  const adapter = new AiSdkModelAdapter({
    env: {},
    retry: { maxAttempts, baseDelayMs: 1, maxDelayMs: 1, jitter: false },
  });
  return adapter.createModel({
    providerId: "wisp-gateway",
    providerTemplateId,
    modelId,
    providerConfig: created.config,
    modelConfig: {
      enabled: true,
      properties: {
        contextWindow: 131_072,
        requiresMfjsToolSchema: false,
        inputFormat: { supportsText: true },
        outputFormat: { supportsText: true },
        supportsToolCall: true,
        supportsJsonSchemaOutput: false,
        supportsNativeWebSearch: false,
        supportsMidConversationSystem: true,
      },
      optionSpecs: {
        maxOutputTokens: { max: 4096, map: "{}" },
        reasoningLevel: { values: ["default"], map: "{}" },
      },
    } as never,
    options: { maxOutputTokens: 256, reasoningLevel: "default" },
  });
}

test("translateChatCompletionJsonToSse emits reasoning, content, tool_calls, finish_reason, usage, timings and [DONE]", () => {
  const sse = translateChatCompletionJsonToSse({
    id: "chatcmpl-wisp-1",
    object: "chat.completion",
    created: 1700000000,
    model: "wisp-local-fast",
    choices: [
      {
        index: 0,
        message: {
          role: "assistant",
          reasoning_content: "Inspect the file first.",
          content: "Opening main.ts.",
          tool_calls: [
            {
              function: {
                name: "Read",
                arguments: { file_path: "/src/main.ts" },
              },
            },
          ],
        },
        finish_reason: "tool_calls",
      },
    ],
    usage: { prompt_tokens: 42, completion_tokens: 18, total_tokens: 60 },
    timings: { prompt_n: 42, prompt_ms: 12, predicted_n: 18, predicted_ms: 34 },
  });
  assert.ok(sse);
  assert.ok(sse.endsWith("data: [DONE]\n\n"));
  const frames = sse
    .split("\n\n")
    .filter((frame) => frame.startsWith("data: ") && frame !== "data: [DONE]")
    .map((frame) => JSON.parse(frame.slice("data: ".length)) as Record<string, unknown>);
  assert.equal(frames.length, 4);
  const choice0 = (frame: Record<string, unknown>) =>
    (frame.choices as Array<Record<string, unknown>>)[0]!;
  assert.equal((choice0(frames[0]!).delta as Record<string, unknown>).reasoning_content, "Inspect the file first.");
  assert.equal((choice0(frames[1]!).delta as Record<string, unknown>).content, "Opening main.ts.");
  const toolCalls = (choice0(frames[2]!).delta as Record<string, unknown>).tool_calls as Array<
    Record<string, unknown>
  >;
  assert.equal(toolCalls.length, 1);
  assert.equal(toolCalls[0]!.index, 0);
  assert.equal(typeof toolCalls[0]!.id, "string");
  assert.deepEqual(toolCalls[0]!.function, {
    name: "Read",
    arguments: '{"file_path":"/src/main.ts"}',
  });
  assert.equal(choice0(frames[3]!).finish_reason, "tool_calls");
  assert.deepEqual(frames[3]!.usage, { prompt_tokens: 42, completion_tokens: 18, total_tokens: 60 });
  assert.deepEqual(frames[3]!.timings, { prompt_n: 42, prompt_ms: 12, predicted_n: 18, predicted_ms: 34 });
});

test("createOpenAICompatibleJsonStreamCompatFetch leaves non-streaming requests and native SSE streams untouched", async () => {
  const jsonPayload = {
    id: "cmpl-1",
    object: "chat.completion",
    choices: [{ index: 0, message: { role: "assistant", content: "hi" }, finish_reason: "stop" }],
  };
  const wrapped = createOpenAICompatibleJsonStreamCompatFetch(async (_input, init) => {
    const body = JSON.parse(String(init?.body)) as { mode?: string };
    if (body.mode === "sse") {
      return new Response('data: {"choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n', {
        status: 200,
        headers: { "content-type": "text/event-stream; charset=utf-8" },
      });
    }
    return Response.json(jsonPayload);
  });

  // Non-streaming request (`stream: false`): application/json stays untouched.
  const nonStreaming = await wrapped("http://127.0.0.1:8090/v1/chat/completions", {
    method: "POST",
    body: JSON.stringify({ model: "wisp-auto", stream: false }),
  });
  assert.match(nonStreaming.headers.get("content-type") ?? "", /application\/json/u);
  assert.deepEqual(await nonStreaming.json(), jsonPayload);

  // Native SSE response: passed through untouched.
  const nativeSse = await wrapped("http://127.0.0.1:8090/v1/chat/completions", {
    method: "POST",
    body: JSON.stringify({ model: "wisp-auto", stream: true, mode: "sse" }),
  });
  assert.match(nativeSse.headers.get("content-type") ?? "", /text\/event-stream/u);
  assert.match(await nativeSse.text(), /"content":"ok"/u);
});

test("normal agent runner delivers reasoning, text, tool call, usage, and exact finish reason from non-SSE JSON /v1/chat/completions in one request", async () => {
  await withLoopbackServer(
    (_req, _body, res) => {
      res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
      res.end(
        JSON.stringify({
          id: "chatcmpl-wisp-json-1",
          object: "chat.completion",
          created: 1700000100,
          model: "wisp-local-fast",
          choices: [
            {
              index: 0,
              message: {
                role: "assistant",
                reasoning_content: "Let me check the file.",
                content: "I will read package.json.",
                tool_calls: [
                  {
                    id: "call_wisp_1",
                    type: "function",
                    function: {
                      name: "Read",
                      arguments: JSON.stringify({ file_path: "/repo/package.json" }),
                    },
                  },
                ],
              },
              finish_reason: "tool_calls",
            },
          ],
          usage: { prompt_tokens: 120, completion_tokens: 35, total_tokens: 155 },
        }),
      );
    },
    async (origin, requests) => {
      const model = createOpenAiCompatibleModel(`${origin}/v1`);
      const events: Array<Record<string, unknown>> = [];
      await runWithModelInvocationContext({ metadata: { sessionId: "wisp-json-compat" } } as never, async () => {
        for await (const event of model.streamText({
          messages: [
            { role: "system", content: "Be concise." },
            { role: "user", content: "Inspect package.json" },
          ],
          tools: [
            {
              name: "Read",
              description: "Reads a file.",
              inputSchema: {
                type: "object",
                properties: { file_path: { type: "string" } },
                required: ["file_path"],
              },
            },
          ],
        } as never)) {
          events.push(event as unknown as Record<string, unknown>);
        }
      });

      assert.equal(requests.length, 1, "must complete in a single upstream provider request");
      assert.equal(requests[0]!.url, "/v1/chat/completions");

      const reasoning = events
        .filter((event) => event.type === "reasoning_delta")
        .map((event) => String(event.text ?? ""))
        .join("");
      const text = events
        .filter((event) => event.type === "text_delta")
        .map((event) => String(event.text ?? ""))
        .join("");
      const toolCalls = events
        .filter((event) => event.type === "tool_call")
        .map((event) => event.toolCall as { id: string; name: string; input: unknown });
      const finish = events.find((event) => event.type === "finish") as
        | { finishReason?: string; usage?: { inputTokens?: number; outputTokens?: number } }
        | undefined;

      assert.equal(reasoning, "Let me check the file.");
      assert.equal(text, "I will read package.json.");
      assert.equal(toolCalls.length, 1);
      assert.equal(toolCalls[0]!.id, "call_wisp_1");
      assert.equal(toolCalls[0]!.name, "Read");
      assert.deepEqual(toolCalls[0]!.input, { file_path: "/repo/package.json" });
      assert.equal(finish?.finishReason, "tool-calls");
      assert.equal(finish?.usage?.inputTokens, 120);
      assert.equal(finish?.usage?.outputTokens, 35);
    },
  );
});

test("normal agent runner handles `reasoning` field and non-tool `finish_reason` on JSON replies, and leaves normal SSE streams incremental", async () => {
  // 1. JSON reply using `reasoning` (instead of `reasoning_content`) and finish_reason: "length".
  await withLoopbackServer(
    (_req, _body, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: "chatcmpl-wisp-json-2",
          object: "chat.completion",
          model: "wisp-local-deep",
          choices: [
            {
              index: 0,
              message: {
                role: "assistant",
                reasoning: "Deep step-by-step analysis.",
                content: "Truncated summary",
              },
              finish_reason: "length",
            },
          ],
          usage: { prompt_tokens: 80, completion_tokens: 256, total_tokens: 336 },
        }),
      );
    },
    async (origin, requests) => {
      const model = createOpenAiCompatibleModel(`${origin}/v1`, "wisp-local-deep");
      const events: Array<Record<string, unknown>> = [];
      await runWithModelInvocationContext({ metadata: { sessionId: "wisp-json-reasoning" } } as never, async () => {
        for await (const event of model.streamText({
          messages: [{ role: "user", content: "Summarize" }],
        } as never)) {
          events.push(event as unknown as Record<string, unknown>);
        }
      });
      assert.equal(requests.length, 1);
      assert.equal(
        events
          .filter((e) => e.type === "reasoning_delta")
          .map((e) => String(e.text ?? ""))
          .join(""),
        "Deep step-by-step analysis.",
      );
      assert.equal(
        events
          .filter((e) => e.type === "text_delta")
          .map((e) => String(e.text ?? ""))
          .join(""),
        "Truncated summary",
      );
      const finish = events.find((e) => e.type === "finish") as { finishReason?: string } | undefined;
      assert.equal(finish?.finishReason, "length");
    },
  );

  // 2. Normal SSE (`text/event-stream`) server passes through incrementally untouched.
  await withLoopbackServer(
    (_req, _body, res) => {
      res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache" });
      res.write(
        `data: ${JSON.stringify({
          id: "chatcmpl-sse-1",
          object: "chat.completion.chunk",
          model: "wisp-local-fast",
          choices: [{ index: 0, delta: { role: "assistant", reasoning_content: "Thinking... " }, finish_reason: null }],
        })}\n\n`,
      );
      res.write(
        `data: ${JSON.stringify({
          id: "chatcmpl-sse-1",
          object: "chat.completion.chunk",
          model: "wisp-local-fast",
          choices: [{ index: 0, delta: { content: "Hello " }, finish_reason: null }],
        })}\n\n`,
      );
      res.write(
        `data: ${JSON.stringify({
          id: "chatcmpl-sse-1",
          object: "chat.completion.chunk",
          model: "wisp-local-fast",
          choices: [{ index: 0, delta: { content: "world!" }, finish_reason: null }],
        })}\n\n`,
      );
      res.write(
        `data: ${JSON.stringify({
          id: "chatcmpl-sse-1",
          object: "chat.completion.chunk",
          model: "wisp-local-fast",
          choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
          usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 },
        })}\n\n`,
      );
      res.write("data: [DONE]\n\n");
      res.end();
    },
    async (origin, requests) => {
      const model = createOpenAiCompatibleModel(`${origin}/v1`);
      const events: Array<Record<string, unknown>> = [];
      await runWithModelInvocationContext({ metadata: { sessionId: "wisp-sse-passthrough" } } as never, async () => {
        for await (const event of model.streamText({
          messages: [{ role: "user", content: "Say hello" }],
        } as never)) {
          events.push(event as unknown as Record<string, unknown>);
        }
      });
      assert.equal(requests.length, 1);
      const textChunks = events.filter((e) => e.type === "text_delta").map((e) => String(e.text ?? ""));
      assert.equal(textChunks.join(""), "Hello world!");
      assert.equal(
        events
          .filter((e) => e.type === "reasoning_delta")
          .map((e) => String(e.text ?? ""))
          .join(""),
        "Thinking... ",
      );
      const finish = events.find((e) => e.type === "finish") as { finishReason?: string } | undefined;
      assert.equal(finish?.finishReason, "stop");
    },
  );
});

test("Rook product adapter keeps streaming enabled on the wire", async () => {
  await withLoopbackServer((_req, raw, res) => {
    const { stream } = JSON.parse(raw);
    res.writeHead(stream === true ? 200 : 400, { "content-type": stream === true ? "text/event-stream" : "application/json" });
    if (stream !== true) return res.end(JSON.stringify({ error: { message: "Expected incremental chat" } }));
    const chunk = { id: "p", object: "chat.completion.chunk", created: 0, model: "wisp-rook",
      choices: [{ index: 0, delta: { content: "Ready" }, finish_reason: "stop" }] };
    res.end(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`);
  }, async (origin, requests) => {
    const model = createOpenAiCompatibleModel(origin + "/v1", "wisp-rook", 2, "wisp-rook-product");
    let content = "";
    for await (const event of model.streamText({ messages: [{ role: "user", content: "Hello" }], tools: [] })) {
      if (event.type === "text_delta") content += event.text;
    }
    assert.equal(content, "Ready");
    assert.equal(requests.length, 1);
  });
});

test("Wisp Rook streams a non-streaming tool response locally and replays the literal on the next turn", async () => {
  const literal = 'line one\n<think> "</tool_call>"';
  const tools = [{ name: "Echo", description: "Return the given value.", inputSchema: {
    type: "object" as const, properties: { value: { type: "string" } }, required: ["value"],
  } }];
  await withLoopbackServer((_req, raw, res) => {
    const body = JSON.parse(raw);
    const supported = ["model", "messages", "stream", "max_tokens", "tools", "tool_choice", "temperature", "seed", "reasoning_effort", "chat_template_kwargs", "cache_prompt"];
    if (body.stream === true || body.model !== "wisp-rook" || Object.keys(body).some(key => !supported.includes(key)) || body.max_tokens > 4096) {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "Unsupported Rook request fields" } }));
      return;
    }
    const replay = body.messages.at(-1).role === "tool";
    const message = replay ? { role: "assistant", content: "Received." } : {
      role: "assistant", content: null,
      tool_calls: [{ id: "rook-call", type: "function", function: { name: "Echo", arguments: JSON.stringify({ value: literal }) } }],
    };
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ model: "wisp-rook", choices: [{ index: 0, message, finish_reason: replay ? "stop" : "tool_calls" }] }));
  }, async (origin, requests) => {
    const model = createOpenAiCompatibleModel(origin + "/v1", "wisp-rook");
    const user = { role: "user" as const, content: "Echo the literal." };
    let call;
    for await (const event of model.streamText({ messages: [user], tools })) {
      if (event.type === "tool_call") call = event.toolCall;
    }
    assert.ok(call);
    assert.deepEqual(call.input, { value: literal });
    const result = await model.generateText({ tools, messages: [
      user, { role: "assistant", content: "", toolCalls: [call] },
      { role: "tool", content: literal, toolCallId: call.id, toolName: call.name },
    ] });
    assert.equal(result.text, "Received.");
    assert.deepEqual(requests.map(r => r.url), ["/v1/chat/completions", "/v1/chat/completions"]);
    const replay = JSON.parse(requests[1]!.body).messages;
    assert.equal(replay.at(-2).tool_calls[0].id, "rook-call");
    assert.equal(JSON.parse(replay.at(-2).tool_calls[0].function.arguments).value, literal);
    assert.equal(replay.at(-1).tool_call_id, "rook-call");
    assert.equal(replay.at(-1).content, literal);
  });
});

for (const [templateId, method] of [
  ["wisp-rook", "generateText"], ["wisp-rook", "streamText"],
  ["wisp-rook-product", "generateText"], ["wisp-rook-product", "streamText"],
] as const) {
  test(`${templateId} ${method} surfaces a failed request once and permits a fresh user request`, async () => {
    let failure: number | "disconnect" = 502;
    let attempts = 0;
    await withLoopbackServer((_req, _body, res) => {
      const first = ++attempts === 1;
      if (first && failure === "disconnect") {
        res.destroy();
        return;
      }
      res.writeHead(first && typeof failure === "number" ? failure : 200, { "content-type": "application/json" });
      res.end(JSON.stringify(first ? { error: "Scripted target failure" } : {
        model: "wisp-rook", choices: [{ index: 0, message: { role: "assistant", content: "Ready." }, finish_reason: "stop" }],
      }));
    }, async (origin) => {
      const model = createOpenAiCompatibleModel(origin + "/v1", "wisp-rook", 2, templateId);
      const request = { messages: [{ role: "user" as const, content: "Check the file." }] };
      const invoke = async () => {
        if (method === "generateText") return (await model.generateText(request)).text;
        let text = "";
        for await (const event of model.streamText(request)) {
          if (event.type === "text_delta") text += event.text;
          if (event.type === "error") throw event.error;
        }
        return text;
      };
      for (const scenario of [502, 503, 504, "disconnect"] as const) {
        failure = scenario;
        attempts = 0;
        await runWithModelInvocationContext({ modelRetryBudget: "unbounded" }, async () => {
          await assert.rejects(invoke);
          assert.equal(attempts, 1);
          assert.equal(await invoke(), "Ready.");
          assert.equal(attempts, 2);
        });
      }
    });
  });
}

test("another loopback model keeps its configured retry budget", async () => {
  let attempts = 0;
  await withLoopbackServer((_req, _body, res) => {
    if (++attempts === 1) {
      res.writeHead(502, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "Temporary failure" }));
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ model: "wisp-rook-preview", choices: [
      { index: 0, message: { role: "assistant", content: "Ready." }, finish_reason: "stop" },
    ] }));
  }, async (origin) => {
    const model = createOpenAiCompatibleModel(origin + "/v1", "wisp-rook-preview", 2);
    const result = await model.generateText({ messages: [{ role: "user", content: "Check the file." }] });
    assert.equal(result.text, "Ready.");
    assert.equal(attempts, 2);
  });
});

test("Rook compatibility is scoped to the selected loopback identity and preserves chat controls and cancellation", async () => {
  assert.equal(isLoopbackWispRook("wisp-rook", "http://127.0.0.1:8238/v1"), true);
  assert.equal(isLoopbackWispRook("wisp-rook", "https://rook.example/v1"), false);
  assert.equal(isLoopbackWispRook("wisp-rook-preview", "http://127.0.0.1:8238/v1"), false);
  const controller = new AbortController();
  const encoded = JSON.stringify({ model: "wisp-rook", messages: [], stream: true, stream_options: { include_usage: true },
    max_completion_tokens: 10_000, reasoning_effort: "high", response_format: { type: "json_object" } });
  const request = new Request("http://[::1]/v1/chat/completions", {
    method: "POST", signal: controller.signal, body: encoded,
    headers: { "content-type": "application/json", "content-length": String(Buffer.byteLength(encoded)) },
  });
  const wrapped = createWispRookChatFetch(async (url, init) => {
    const sent = new Request(url, init);
    assert.equal(sent.headers.has("content-length"), false);
    assert.deepEqual(await sent.json(), { model: "wisp-rook", messages: [], stream: false, max_tokens: 4096,
      reasoning_effort: "high", response_format: { type: "json_object" } });
    controller.abort();
    assert.equal(sent.signal.aborted, true);
    return new Response("unsupported response_format", { status: 400 });
  });
  const result = await wrapped(request);
  assert.equal(result.status, 400);
  assert.equal(await result.text(), "unsupported response_format");
});
