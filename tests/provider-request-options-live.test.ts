// Opt-in live check (specs/cloud-provider-credentials.md, "Request options"): the real model adapter
// sends answer length and reasoning summary to a real OpenAI-compatible server (LM Studio on this
// Mac), through a loopback recorder that forwards every byte unchanged and keeps the request body.
//
// Run with LM Studio's server on and a model downloaded (nothing is downloaded by this test):
//   ORVLET_LIVE_LMSTUDIO_BASE_URL=http://127.0.0.1:1234/v1 ORVLET_LIVE_LMSTUDIO_MODEL=qwen3-0.6b \
//     pnpm exec tsx --test tests/provider-request-options-live.test.ts
// Without both variables those tests are skipped and nothing contacts a cloud provider.
//
// Owner check (a cloud provider that writes reasoning summaries and honours answer length; the key
// is read from the environment, forwarded only to that provider and never printed):
//   ORVLET_LIVE_OPENAI_API_KEY=<key> ORVLET_LIVE_OPENAI_MODEL=<reasoning model, e.g. gpt-5-mini> \
//     [ORVLET_LIVE_OPENAI_BASE_URL=https://api.openai.com/v1] \
//     pnpm exec tsx --test tests/provider-request-options-live.test.ts
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, request as httpRequest, type IncomingHttpHeaders } from "node:http";
import { request as httpsRequest } from "node:https";
import test from "node:test";
import { runWithModelInvocationContext } from "../apps/orvlet-cli/packages/contracts/dist/index.js";
import { AiSdkModelAdapter } from "../apps/orvlet-cli/packages/adapters/src/model/runner.ts";
import {
  ApiKeyAccessConfig,
  createRegistryProviderConfig,
  ProviderApiConfig,
  ProviderConfig,
  type ProviderApiType,
  type ProviderRequestOptions,
} from "../packages/provider/src/index.ts";

const BASE_URL = process.env.ORVLET_LIVE_LMSTUDIO_BASE_URL?.trim();
const MODEL = process.env.ORVLET_LIVE_LMSTUDIO_MODEL?.trim();
const skip = BASE_URL && MODEL ? false : "set ORVLET_LIVE_LMSTUDIO_BASE_URL and ORVLET_LIVE_LMSTUDIO_MODEL";
const CLOUD_KEY = process.env.ORVLET_LIVE_OPENAI_API_KEY?.trim();
const CLOUD_MODEL = process.env.ORVLET_LIVE_OPENAI_MODEL?.trim();
const CLOUD_BASE_URL = process.env.ORVLET_LIVE_OPENAI_BASE_URL?.trim() || "https://api.openai.com/v1";
const skipCloud = CLOUD_KEY && CLOUD_MODEL ? false : "optional conformance: set ORVLET_LIVE_OPENAI_API_KEY and ORVLET_LIVE_OPENAI_MODEL";

interface Exchange {
  readonly path: string;
  readonly body: Record<string, unknown>;
  status: number;
  responseText: string;
}

/** A loopback recorder in front of the real server: forwards the request and the response unchanged. */
async function startRecorder(upstream: URL) {
  const exchanges: Exchange[] = [];
  const server = createServer(async (incoming, outgoing) => {
    const chunks: Buffer[] = [];
    for await (const chunk of incoming) chunks.push(Buffer.from(chunk));
    const raw = Buffer.concat(chunks);
    const exchange: Exchange = {
      path: incoming.url ?? "",
      body: raw.length > 0 ? (JSON.parse(raw.toString("utf8")) as Record<string, unknown>) : {},
      status: 0,
      responseText: "",
    };
    exchanges.push(exchange);
    const headers: IncomingHttpHeaders = { ...incoming.headers, host: upstream.host };
    const send = upstream.protocol === "https:" ? httpsRequest : httpRequest;
    const forwarded = send(
      {
        hostname: upstream.hostname,
        port: upstream.port,
        method: incoming.method,
        path: `${upstream.pathname.replace(/\/$/u, "")}${(incoming.url ?? "").replace(/^\/v1/u, "")}`,
        headers,
      },
      (response) => {
        exchange.status = response.statusCode ?? 0;
        outgoing.writeHead(response.statusCode ?? 502, response.headers);
        response.on("data", (chunk: Buffer) => {
          if (exchange.responseText.length < 200_000) exchange.responseText += chunk.toString("utf8");
          outgoing.write(chunk);
        });
        response.on("end", () => outgoing.end());
      },
    );
    forwarded.on("error", (error) => {
      exchange.status = 599;
      outgoing.writeHead(502);
      outgoing.end(String(error));
    });
    forwarded.end(raw);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return {
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    exchanges,
    close: () => {
      server.closeAllConnections();
      server.close();
    },
  };
}

async function runLive(input: {
  apiType: ProviderApiType;
  requestOptions: ProviderRequestOptions;
  reasoningLevel?: "low" | "medium" | "high";
  baseUrl?: string;
  model?: string;
  apiKey?: string;
  prompt?: string;
}) {
  const upstream = new URL(input.baseUrl ?? BASE_URL!);
  const recorder = await startRecorder(upstream);
  try {
    const created = createRegistryProviderConfig(
      new ProviderConfig({
        group: "standard-personal",
        access: new ApiKeyAccessConfig(input.apiKey ? { apiKey: input.apiKey } : {}),
        api: new ProviderApiConfig({ type: input.apiType, baseUrl: recorder.baseUrl, requestOptions: input.requestOptions }),
      }),
    );
    if (!created.ok) throw new Error(JSON.stringify(created.issues));
    const lines: string[] = [];
    const record = (message: string, context?: unknown) => lines.push(`${message} ${JSON.stringify(context ?? {})}`);
    const logger = { debug: record, info: record, warn: record, error: record, child: () => undefined } as never;
    const adapter = new AiSdkModelAdapter({ env: {}, logger, retry: { maxAttempts: 1, baseDelayMs: 1, maxDelayMs: 1, jitter: false } });
    const reasoning = input.reasoningLevel !== undefined;
    const model = adapter.createModel({
      providerId: `live-${input.apiType}`,
      modelId: input.model ?? MODEL!,
      providerConfig: created.config,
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
          maxOutputTokens: { max: 2048, map: "{}" },
          reasoningLevel: reasoning
            ? { values: ["low", "medium", "high"], map: '{ "reasoning": { "effort": reasoningLevel } }' }
            : { values: ["default"], map: "{}" },
        },
      } as never,
      options: { maxOutputTokens: 1024, reasoningLevel: input.reasoningLevel ?? "default" },
    });
    let text = "";
    let reasoningText = "";
    let error: unknown;
    const kinds = new Set<string>();
    await runWithModelInvocationContext({} as never, async () => {
      try {
        for await (const event of model.streamText({
          messages: [{ role: "user", content: input.prompt ?? "Reply with one short sentence that contains the word ready." }],
        } as never) as AsyncIterable<{ type: string; text?: string }>) {
          kinds.add(event.type);
          if (event.type === "text_delta") text += event.text ?? "";
          if (event.type === "reasoning_delta") reasoningText += event.text ?? "";
        }
      } catch (caught) {
        error = caught;
      }
    });
    return { exchanges: recorder.exchanges, text, reasoningText, error, kinds, lines };
  } finally {
    recorder.close();
  }
}

function describe(result: Awaited<ReturnType<typeof runLive>>): string {
  const last = result.exchanges.at(-1);
  return `status ${last?.status}; error ${String(result.error)}; events ${[...result.kinds].join(",")}; response ${last?.responseText.slice(0, 400)}`;
}

test("live Responses API: answer length and reasoning summary are sent and the real server answers", { skip, timeout: 240_000 }, async (t) => {
  for (const [verbosity, reasoningSummary] of [
    ["low", "detailed"],
    ["high", "concise"],
    ["medium", "auto"],
  ] as const) {
    const result = await runLive({ apiType: "openai-responses", requestOptions: { verbosity, reasoningSummary }, reasoningLevel: "low" });
    const exchange = result.exchanges.find((item) => item.path.endsWith("/responses"));
    assert.ok(exchange, "the adapter called /v1/responses");
    assert.deepEqual(exchange.body.reasoning, { effort: "low", summary: reasoningSummary });
    const textField = exchange.body.text as { verbosity?: string; format?: { type?: string } };
    assert.equal(textField.verbosity, verbosity);
    assert.equal(textField.format?.type, "text", "the documented default output format is sent with the answer length");
    assert.equal(exchange.status, 200, describe(result));
    assert.equal(result.error, undefined, describe(result));
    // The real server echoes the requested summary level in the completed response.
    assert.match(exchange.responseText, new RegExp(`"summary":\\s*"${reasoningSummary}"`, "u"));
    assert.ok(result.text.trim().length > 0, `an answer streamed back (${describe(result)})`);
    t.diagnostic(`verbosity ${verbosity}, summary ${reasoningSummary}: answer ${result.text.length} chars, reasoning shown ${result.reasoningText.length} chars, events ${[...result.kinds].join(",")}`);
  }
});

test("live Responses API without a reasoning level: answer length is sent, no reasoning summary", { skip, timeout: 120_000 }, async (t) => {
  const result = await runLive({ apiType: "openai-responses", requestOptions: { verbosity: "low", reasoningSummary: "detailed" } });
  const exchange = result.exchanges.find((item) => item.path.endsWith("/responses"));
  assert.ok(exchange);
  assert.equal("reasoning" in exchange.body, false, "no reasoning object, so no summary");
  assert.deepEqual(exchange.body.text, { verbosity: "low", format: { type: "text" } }, "answer length goes with the default text format");
  assert.equal(exchange.status, 200, describe(result));
  assert.equal(result.error, undefined, describe(result));
  assert.ok(result.text.trim().length > 0, describe(result));
  t.diagnostic(`answer ${result.text.length} chars, reasoning shown ${result.reasoningText.length} chars, events ${[...result.kinds].join(",")}`);
});

test("live Chat Completions: answer length is sent, the reasoning summary is not, and the server answers", { skip, timeout: 120_000 }, async (t) => {
  const result = await runLive({ apiType: "openai-chat-completions", requestOptions: { verbosity: "high", reasoningSummary: "detailed" } });
  const exchange = result.exchanges.find((item) => item.path.endsWith("/chat/completions"));
  assert.ok(exchange);
  assert.equal(exchange.body.verbosity, "high");
  assert.equal(JSON.stringify(exchange.body).includes("summary"), false);
  assert.ok(result.lines.some((line) => line.includes("model.request_options.ignored") && line.includes("reasoningSummary")));
  assert.equal(exchange.status, 200, describe(result));
  assert.equal(result.error, undefined, describe(result));
  assert.ok(result.text.trim().length > 0, describe(result));
  t.diagnostic(`answer ${result.text.length} chars, reasoning shown ${result.reasoningText.length} chars, events ${[...result.kinds].join(",")}`);
});

test("optional conformance (owner key): a cloud Responses provider writes the requested reasoning summary and honours answer length", { skip: skipCloud, timeout: 300_000 }, async (t) => {
  const cloud = { baseUrl: CLOUD_BASE_URL, model: CLOUD_MODEL!, apiKey: CLOUD_KEY! };
  const prompt = "Explain how a hash table handles collisions.";
  const detailed = await runLive({ ...cloud, apiType: "openai-responses", requestOptions: { reasoningSummary: "detailed", verbosity: "low" }, reasoningLevel: "medium", prompt });
  const exchange = detailed.exchanges.find((item) => item.path.endsWith("/responses"));
  assert.ok(exchange);
  assert.equal(exchange.status, 200, describe(detailed));
  assert.deepEqual(exchange.body.reasoning, { effort: "medium", summary: "detailed" });
  assert.ok(detailed.reasoningText.trim().length > 0, "the provider wrote a reasoning summary that reached the stream");
  const long = await runLive({ ...cloud, apiType: "openai-responses", requestOptions: { verbosity: "high" }, reasoningLevel: "low", prompt });
  const short = await runLive({ ...cloud, apiType: "openai-responses", requestOptions: { verbosity: "low" }, reasoningLevel: "low", prompt });
  assert.equal(long.error, undefined, describe(long));
  assert.equal(short.error, undefined, describe(short));
  t.diagnostic(`summary ${detailed.reasoningText.length} chars; answer high ${long.text.length} chars, low ${short.text.length} chars`);
  assert.ok(short.text.length < long.text.length, "a Short answer is shorter than a Long one");
});
