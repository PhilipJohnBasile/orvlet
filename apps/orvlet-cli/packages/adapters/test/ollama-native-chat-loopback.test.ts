// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/adapters/test/ollama-native-chat-loopback.test.ts
// Real HTTP over loopback against a scripted Ollama-protocol server (never the user's Ollama).
// The scripted /api/ps only echoes the num_ctx it received; it says nothing about a real Ollama's
// serving context (specs/ollama-per-request-context.md, "Scripted loopback verification").
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { generateText, streamText } from "ai";
import {
  ApiKeyAccessConfig,
  ProviderApiConfig,
  ProviderConfig,
  createRegistryProviderConfig,
} from "../../../../../packages/provider/src/index.ts";
import { AiSdkModelExecution } from "../src/model/model-execution.ts";

interface Seen {
  method: string;
  path: string;
  authorization?: string;
  body?: Record<string, unknown>;
}

async function readBody(req: IncomingMessage): Promise<Record<string, unknown> | undefined> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return chunks.length === 0 ? undefined : (JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>);
}

async function startScriptedOllama(): Promise<{ server: Server; baseUrl: string; seen: Seen[]; servingContext: () => number | null }> {
  const seen: Seen[] = [];
  let context: number | null = null;
  const server = createServer(async (req, res) => {
    const body = await readBody(req);
    seen.push({ method: req.method ?? "", path: req.url ?? "", ...(req.headers.authorization ? { authorization: req.headers.authorization } : {}), ...(body ? { body } : {}) });
    if (req.url === "/api/chat" && req.method === "POST" && body) {
      const options = (body.options ?? {}) as Record<string, unknown>;
      if (typeof options.num_ctx === "number") context = options.num_ctx;
      if (body.stream === true) {
        res.writeHead(200, { "content-type": "application/x-ndjson" });
        res.write(JSON.stringify({ model: "m", message: { role: "assistant", content: "Hel" }, done: false }) + "\n");
        res.write(JSON.stringify({ model: "m", message: { role: "assistant", content: "lo" }, done: false }) + "\n");
        res.end(JSON.stringify({ model: "m", message: { role: "assistant", content: "" }, done: true, done_reason: "stop", prompt_eval_count: 5, eval_count: 2 }) + "\n");
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ model: "m", message: { role: "assistant", content: "Hello" }, done: true, done_reason: "stop", prompt_eval_count: 5, eval_count: 2 }));
      return;
    }
    if (req.url === "/api/ps") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ models: [{ name: "m", context_length: context }] }));
      return;
    }
    if (req.url === "/v1/chat/completions" && req.method === "POST") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "c", object: "chat.completion", created: 1, model: "m", choices: [{ index: 0, message: { role: "assistant", content: "compat" }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }));
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  return { server, baseUrl: `http://127.0.0.1:${port}/v1`, seen, servingContext: () => context };
}

function bind(baseUrl: string, ollamaNumCtx?: number) {
  const result = createRegistryProviderConfig(
    new ProviderConfig({
      group: "standard-personal",
      access: new ApiKeyAccessConfig({ apiKey: "loopback-test-key" }),
      api: new ProviderApiConfig({ type: "openai-chat-completions", baseUrl }),
    }),
  );
  if (!result.ok) throw new Error(JSON.stringify(result.issues));
  return new AiSdkModelExecution({ env: {} }, {})
    .bindModel({
      providerId: "fixture",
      providerTemplateId: "ollama",
      modelId: "m",
      providerConfig: result.config,
      ...(ollamaNumCtx === undefined ? {} : { ollamaNumCtx }),
      supportsJsonSchemaOutput: true,
      optionSpecs: { reasoningLevel: { map: "{}" }, maxOutputTokens: { map: "{}" } },
    })
    .resolveRequest({ options: { reasoningLevel: "off", maxOutputTokens: 32 } }).model;
}

test("real HTTP: num_ctx is on the wire for single and streamed requests", async () => {
  const fake = await startScriptedOllama();
  try {
    const single = await generateText({ model: bind(fake.baseUrl, 6144), prompt: "hi", maxRetries: 0 });
    assert.equal(single.text, "Hello");
    const chat1 = fake.seen.find((s) => s.path === "/api/chat");
    assert.deepEqual((chat1!.body!.options as Record<string, unknown>).num_ctx, 6144);
    assert.equal(chat1?.authorization, "Bearer loopback-test-key");
    assert.equal(fake.servingContext(), 6144);

    const streamed = streamText({ model: bind(fake.baseUrl, 2048), prompt: "hi", maxRetries: 0 });
    assert.equal(await streamed.text, "Hello");
    const usage = await streamed.usage;
    assert.deepEqual([usage.inputTokens, usage.outputTokens], [5, 2]);
    const chats = fake.seen.filter((s) => s.path === "/api/chat");
    assert.equal(chats.length, 2);
    assert.equal(chats[1]?.body?.stream, true);
    assert.equal((chats[1]!.body!.options as Record<string, unknown>).num_ctx, 2048);

    const ps = await (await fetch(`${fake.baseUrl.replace("/v1", "")}/api/ps`)).json() as { models: { context_length: number }[] };
    assert.equal(ps.models[0]?.context_length, 2048);
  } finally {
    fake.server.close();
  }
});

test("real HTTP: unset num_ctx keeps the OpenAI-compatible route and never sends options.num_ctx", async () => {
  const fake = await startScriptedOllama();
  try {
    const result = await generateText({ model: bind(fake.baseUrl), prompt: "hi", maxRetries: 0 });
    assert.equal(result.text, "compat");
    assert.deepEqual(fake.seen.map((s) => s.path), ["/v1/chat/completions"]);
    assert.equal(fake.servingContext(), null);
  } finally {
    fake.server.close();
  }
});
