import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import test from "node:test";
import { AiSdkModelAdapter } from "../apps/orvlet-cli/packages/adapters/src/model/runner.ts";
import {
  ApiKeyAccessConfig,
  ProviderApiConfig,
  ProviderConfig,
  createRegistryProviderConfig,
} from "../packages/provider/src/index.ts";

// Stop must end a run promptly whatever the model server does. These servers model a local
// llama.cpp server with one slot: it accepts the request and then never answers, or streams very slowly.

const STOP_BUDGET_MS = 2_000;

async function startServer(
  handler: (request: IncomingMessage, response: ServerResponse) => void | Promise<void>,
) {
  const server = createServer((request, response) => {
    void handler(request, response);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return {
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    close: () => {
      server.closeAllConnections();
      server.close();
    },
    openConnections: () =>
      new Promise<number>((resolve, reject) =>
        server.getConnections((error, count) => (error ? reject(error) : resolve(count))),
      ),
  };
}

function createModel(baseUrl: string) {
  const config = createRegistryProviderConfig(
    new ProviderConfig({
      group: "standard-personal",
      access: new ApiKeyAccessConfig(),
      api: new ProviderApiConfig({ type: "openai-chat-completions", baseUrl }),
    }),
  );
  if (!config.ok) throw new Error(JSON.stringify(config.issues));
  const adapter = new AiSdkModelAdapter({
    env: {},
    streamIdleTimeoutMs: 600_000,
  });
  return adapter.createModel({
    providerId: "hung-local",
    modelId: "hung-model",
    providerConfig: config.config,
    modelConfig: {
      enabled: true,
      properties: {
        contextWindow: 8192,
        requiresMfjsToolSchema: false,
        inputFormat: { supportsText: true },
        outputFormat: { supportsText: true },
        supportsToolCall: false,
        supportsJsonSchemaOutput: false,
        supportsNativeWebSearch: false,
        supportsMidConversationSystem: true,
      },
      optionSpecs: {
        maxOutputTokens: { max: 128, map: "{}" },
        reasoningLevel: { values: ["default"], map: "{}" },
      },
    } as never,
    options: { maxOutputTokens: 64, reasoningLevel: "default" },
  });
}

async function drainUntilStopped(
  baseUrl: string,
  stopAfterMs: number,
): Promise<{ stopToEndMs: number; events: unknown[]; threw: unknown }> {
  const model = createModel(baseUrl);
  const controller = new AbortController();
  let stoppedAt = 0;
  const timer = setTimeout(() => {
    stoppedAt = Date.now();
    controller.abort(new Error("stopped by user"));
  }, stopAfterMs);
  const events: unknown[] = [];
  let threw: unknown;
  try {
    for await (const event of model.streamText({
      messages: [{ role: "user", content: "Hello" }],
      abortSignal: controller.signal,
    } as never)) {
      events.push(event);
    }
  } catch (error) {
    threw = error;
  } finally {
    clearTimeout(timer);
  }
  assert.ok(stoppedAt > 0, "the stream must not end before Stop");
  return { stopToEndMs: Date.now() - stoppedAt, events, threw };
}

test(
  "Stop ends a model request whose server accepted the request and never answers",
  { timeout: 15_000 },
  async () => {
    const server = await startServer(async (request) => {
      for await (const _chunk of request) {
        /* Drain the body, then never answer: one busy llama.cpp slot. */
      }
    });
    try {
      const result = await drainUntilStopped(server.baseUrl, 500);
      assert.ok(
        result.stopToEndMs < STOP_BUDGET_MS,
        `stream ended ${result.stopToEndMs}ms after Stop`,
      );
      await new Promise((resolve) => setTimeout(resolve, 100));
      assert.equal(await server.openConnections(), 0, "the hung request connection is closed");
    } finally {
      server.close();
    }
  },
);

test(
  "Stop ends a model request that sent headers but no body bytes",
  { timeout: 15_000 },
  async () => {
    const server = await startServer(async (request, response) => {
      for await (const _chunk of request) {
        /* Drain the request body. */
      }
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.flushHeaders();
    });
    try {
      const result = await drainUntilStopped(server.baseUrl, 500);
      assert.ok(
        result.stopToEndMs < STOP_BUDGET_MS,
        `stream ended ${result.stopToEndMs}ms after Stop`,
      );
      await new Promise((resolve) => setTimeout(resolve, 100));
      assert.equal(await server.openConnections(), 0, "the hung request connection is closed");
    } finally {
      server.close();
    }
  },
);

test("Stop ends a model stream that produces tokens very slowly", { timeout: 15_000 }, async () => {
  const server = await startServer(async (request, response) => {
    for await (const _chunk of request) {
      /* Drain the request body. */
    }
    response.writeHead(200, { "content-type": "text/event-stream" });
    const base = { id: "slow", model: "slow", created: 1, object: "chat.completion.chunk" };
    for (let index = 0; index < 1_000 && !response.destroyed; index += 1) {
      response.write(
        `data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { content: `t${index} ` }, finish_reason: null }] })}\n\n`,
      );
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
    response.end("data: [DONE]\n\n");
  });
  try {
    const result = await drainUntilStopped(server.baseUrl, 1_000);
    assert.ok(
      result.stopToEndMs < STOP_BUDGET_MS,
      `stream ended ${result.stopToEndMs}ms after Stop`,
    );
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(await server.openConnections(), 0, "the streaming connection is closed");
  } finally {
    server.close();
  }
});
