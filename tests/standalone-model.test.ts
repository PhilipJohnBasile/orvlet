import { generateText, streamText, tool } from "ai";
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { test } from "node:test";
import { z } from "zod";
import { AiSdkModelExecution } from "../apps/orvlet-cli/packages/adapters/src/model/model-execution.js";
import {
  ApiKeyAccessConfig,
  ProviderApiConfig,
  ProviderConfig,
  createRegistryProviderConfig,
} from "../packages/provider/src/index.js";

test(
  "the actual model adapter streams and calls tools against keyless loopback",
  { timeout: 15000 },
  async () => {
    const requests: { authorization?: string; path?: string; body: Record<string, unknown> }[] = [];
    const server = createServer(async (request, response) => {
      try {
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(Buffer.from(chunk));
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        requests.push({ authorization: request.headers.authorization, path: request.url, body });
        const base = { id: "local-fixture", created: 1, model: "local-fixture-model" };
        if (body.stream) {
          response.writeHead(200, { "content-type": "text/event-stream" });
          for (const content of ["Hello ", "offline"])
            response.write(
              `data: ${JSON.stringify({ ...base, object: "chat.completion.chunk", choices: [{ index: 0, delta: { content }, finish_reason: null }] })}\n\n`,
            );
          response.write(
            `data: ${JSON.stringify({ ...base, object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 } })}\n\n`,
          );
          response.end("data: [DONE]\n\n");
        } else {
          response.writeHead(200, { "content-type": "application/json" });
          response.end(
            JSON.stringify({
              ...base,
              object: "chat.completion",
              choices: [
                {
                  index: 0,
                  message: {
                    role: "assistant",
                    content: null,
                    tool_calls: [
                      {
                        id: "call_local",
                        type: "function",
                        function: { name: "echo", arguments: JSON.stringify({ text: "local" }) },
                      },
                    ],
                  },
                  finish_reason: "tool_calls",
                },
              ],
              usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
            }),
          );
        }
      } catch (error) {
        response.writeHead(500);
        response.end(String(error));
      }
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    try {
      const registry = createRegistryProviderConfig(
        new ProviderConfig({
          group: "standard-personal",
          access: new ApiKeyAccessConfig(),
          api: new ProviderApiConfig({
            type: "openai-chat-completions",
            baseUrl: `http://127.0.0.1:${address.port}/v1`,
          }),
        }),
      );
      assert.equal(registry.ok, true);
      if (!registry.ok) throw new Error(JSON.stringify(registry.issues));
      const execution = new AiSdkModelExecution({ env: {} });
      const binding = execution.bindModel({
        providerId: "local",
        modelId: "local-fixture-model",
        providerConfig: registry.config,
        supportsJsonSchemaOutput: false,
        optionSpecs: { reasoningLevel: { map: "{}" }, maxOutputTokens: { map: "{}" } },
      });
      const { model } = binding.resolveRequest({
        options: { reasoningLevel: "off", maxOutputTokens: 64 },
      });
      const streamed = streamText({ model, prompt: "Say hello", maxRetries: 0 });
      assert.equal(await streamed.text, "Hello offline");
      const called = await generateText({
        model,
        prompt: "Call echo",
        maxRetries: 0,
        tools: {
          echo: tool({
            description: "Echo a string",
            inputSchema: z.object({ text: z.string() }),
            execute: async ({ text }) => text,
          }),
        },
      });
      assert.equal(called.toolResults[0]?.output, "local");
      assert.equal(requests.length, 2);
      for (const request of requests) {
        assert.equal(request.authorization, undefined);
        assert.equal(request.path, "/v1/chat/completions");
      }
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    }
  },
);
