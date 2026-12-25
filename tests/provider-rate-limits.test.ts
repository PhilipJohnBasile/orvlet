// Run with: pnpm exec tsx --test tests/provider-rate-limits.test.ts
// specs/rate-limits-and-reset.md: the header parser, and the real model adapter (built adapters,
// as the agent runs them) against local HTTP servers that answer with the OpenAI-style and
// Anthropic-style rate-limit header sets those providers document. The store is read back through
// the agent's `session/providerRateLimits` query. Nothing contacts a real provider.
// Needs the CLI packages built (`pnpm --dir apps/orvlet-cli --filter "@orvlet/cli..." build`).
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, type OutgoingHttpHeaders } from "node:http";
import test from "node:test";
import {
  ModelRetryBudget,
  runWithModelInvocationContext,
} from "../apps/orvlet-cli/packages/contracts/dist/index.js";
import {
  AiSdkModelAdapter,
  clearProviderRateLimits,
} from "../apps/orvlet-cli/packages/adapters/dist/model/index.js";
import { queryProviderRateLimits } from "../apps/orvlet-cli/packages/bootstrap/src/orvlet-protocol/last-model-request.ts";
import {
  ApiKeyAccessConfig,
  createRegistryProviderConfig,
  ProviderApiConfig,
  ProviderConfig,
  type ProviderApiType,
} from "../packages/provider/src/index.ts";
import {
  formatProviderRateLimitLines,
  parseProviderRateLimitHeaders,
  parseRateLimitDurationMs,
  PROVIDER_RATE_LIMIT_MAX_WINDOWS,
  providerRateLimitsResultSchema,
} from "../packages/shared/src/provider-rate-limits.ts";

const NOW = Date.parse("2026-09-30T12:00:00.000Z");
const utcTime = (iso: string) => iso.slice(11, 19);

test("OpenAI-style headers: durations become absolute reset times", () => {
  const snapshot = parseProviderRateLimitHeaders({
    providerId: "openai",
    httpStatus: 200,
    nowMs: NOW,
    headers: {
      "x-ratelimit-limit-requests": "5000",
      "x-ratelimit-remaining-requests": "4999",
      "x-ratelimit-reset-requests": "12ms",
      "X-RateLimit-Limit-Tokens": "150000",
      "x-ratelimit-remaining-tokens": "149984",
      "x-ratelimit-reset-tokens": "6m0s",
      "content-type": "text/event-stream",
    },
  });
  assert.ok(snapshot);
  assert.deepEqual(snapshot.windows, [
    {
      name: "requests",
      limit: 5000,
      remaining: 4999,
      resetAt: "2026-09-30T12:00:00.012Z",
      reset: "12ms",
    },
    {
      name: "tokens",
      limit: 150000,
      remaining: 149984,
      resetAt: "2026-09-30T12:06:00.000Z",
      reset: "6m0s",
    },
  ]);
  assert.equal(parseRateLimitDurationMs("1h2m3.5s"), 3_723_500);
  assert.equal(parseRateLimitDurationMs("20"), undefined, "a bare number is not a duration");
  assert.equal(parseRateLimitDurationMs("soon"), undefined);
});

test("Anthropic-style headers: RFC 3339 and Unix-second resets, four windows", () => {
  const snapshot = parseProviderRateLimitHeaders({
    providerId: "anthropic",
    httpStatus: 200,
    nowMs: NOW,
    headers: [
      ["anthropic-ratelimit-requests-limit", "50"],
      ["anthropic-ratelimit-requests-remaining", "49"],
      ["anthropic-ratelimit-requests-reset", "2026-09-30T12:00:01Z"],
      ["anthropic-ratelimit-input-tokens-limit", "40000"],
      ["anthropic-ratelimit-input-tokens-remaining", "39000"],
      ["anthropic-ratelimit-input-tokens-reset", "2026-09-30T12:00:02Z"],
      ["anthropic-ratelimit-output-tokens-limit", "8000"],
      ["anthropic-ratelimit-output-tokens-remaining", "7900"],
      [
        "anthropic-ratelimit-output-tokens-reset",
        String(Date.parse("2026-09-30T12:00:03Z") / 1000),
      ],
      ["anthropic-ratelimit-tokens-limit", "48000"],
      ["anthropic-ratelimit-tokens-remaining", "46900"],
    ],
  });
  assert.ok(snapshot);
  const byName = new Map(snapshot.windows.map((window) => [window.name, window]));
  assert.deepEqual([...byName.keys()].sort(), [
    "input-tokens",
    "output-tokens",
    "requests",
    "tokens",
  ]);
  assert.equal(byName.get("requests")?.resetAt, "2026-09-30T12:00:01.000Z");
  assert.equal(byName.get("output-tokens")?.resetAt, "2026-09-30T12:00:03.000Z");
  assert.equal(byName.get("tokens")?.resetAt, undefined);
  assert.equal(byName.get("tokens")?.remaining, 46900);
});

test("generic and IETF headers: epoch milliseconds, epoch seconds and seconds from now", () => {
  const read = (reset: string, name = "x-ratelimit-reset") =>
    parseProviderRateLimitHeaders({
      providerId: "p",
      httpStatus: 200,
      nowMs: NOW,
      headers: { "x-ratelimit-limit": "20", "x-ratelimit-remaining": "3", [name]: reset },
    })?.windows[0];
  assert.equal(read(String(NOW + 90_000))?.resetAt, "2026-09-30T12:01:30.000Z");
  assert.equal(read(String((NOW + 60_000) / 1000))?.resetAt, "2026-09-30T12:01:00.000Z");
  assert.equal(read("30")?.resetAt, "2026-09-30T12:00:30.000Z");
  assert.equal(read("2s")?.resetAt, "2026-09-30T12:00:02.000Z");
  assert.equal(read("Wed, 30 Sep 2026 12:05:00 GMT")?.resetAt, "2026-09-30T12:05:00.000Z");
  const unparsed = read("whenever");
  assert.equal(unparsed?.resetAt, undefined);
  assert.equal(unparsed?.reset, "whenever");
  const ietf = parseProviderRateLimitHeaders({
    providerId: "p",
    httpStatus: 200,
    nowMs: NOW,
    headers: { "ratelimit-limit": "100", "ratelimit-remaining": "0", "ratelimit-reset": "45" },
  });
  assert.deepEqual(ietf?.windows, [
    { name: "general", limit: 100, remaining: 0, resetAt: "2026-09-30T12:00:45.000Z", reset: "45" },
  ]);
  const draft = parseProviderRateLimitHeaders({
    providerId: "p",
    httpStatus: 200,
    nowMs: NOW,
    headers: {
      "ratelimit-policy": '"default";q=100;qu="requests";w=60',
      ratelimit: '"default";r=50;t=30',
    },
  });
  assert.deepEqual(draft?.windows, [
    {
      name: "default",
      unit: "requests",
      limit: 100,
      remaining: 50,
      policyWindowSeconds: 60,
      effectiveWindowSeconds: 30,
    },
  ]);
  assert.equal(
    draft?.windows[0]?.resetAt,
    undefined,
    "the effective window is not an exact reset time",
  );
  assert.match(
    formatProviderRateLimitLines(draft!, { nowMs: NOW })[1]!,
    /^Default \(requests\): 50 of 100 left · effective window 30 s · policy window 1 min$/u,
  );
});

test("retry-after, invalid numbers, the window bound and responses without headers", () => {
  const limited = parseProviderRateLimitHeaders({
    providerId: "p",
    httpStatus: 429,
    nowMs: NOW,
    headers: { "retry-after": "20" },
  });
  assert.deepEqual(limited, {
    providerId: "p",
    observedAt: "2026-09-30T12:00:00.000Z",
    httpStatus: 429,
    windows: [],
    retryAfterAt: "2026-09-30T12:00:20.000Z",
  });
  assert.equal(
    parseProviderRateLimitHeaders({
      providerId: "p",
      httpStatus: 429,
      nowMs: NOW,
      headers: { "retry-after-ms": "1500" },
    })?.retryAfterAt,
    "2026-09-30T12:00:01.500Z",
  );
  assert.equal(
    parseProviderRateLimitHeaders({
      providerId: "p",
      httpStatus: 429,
      nowMs: NOW,
      headers: { "retry-after": "Wed, 30 Sep 2026 12:10:00 GMT" },
    })?.retryAfterAt,
    "2026-09-30T12:10:00.000Z",
  );
  // A retry time alone on a successful response is not a rate-limit record.
  assert.equal(
    parseProviderRateLimitHeaders({
      providerId: "p",
      httpStatus: 200,
      nowMs: NOW,
      headers: { "retry-after": "5" },
    }),
    null,
  );
  assert.equal(
    parseProviderRateLimitHeaders({
      providerId: "p",
      httpStatus: 200,
      nowMs: NOW,
      headers: { "content-type": "x" },
    }),
    null,
  );
  const invalid = parseProviderRateLimitHeaders({
    providerId: "p",
    httpStatus: 200,
    nowMs: NOW,
    headers: {
      "x-ratelimit-limit-requests": "-4",
      "x-ratelimit-remaining-requests": "many",
      "x-ratelimit-reset-requests": "1s",
    },
  });
  assert.deepEqual(invalid?.windows, [
    { name: "requests", resetAt: "2026-09-30T12:00:01.000Z", reset: "1s" },
  ]);
  const many: Record<string, string> = {};
  for (let index = 0; index < 30; index += 1)
    many[`x-ratelimit-remaining-w${String(index).padStart(2, "0")}`] = "1";
  assert.equal(
    parseProviderRateLimitHeaders({ providerId: "p", httpStatus: 200, nowMs: NOW, headers: many })
      ?.windows.length,
    PROVIDER_RATE_LIMIT_MAX_WINDOWS,
  );
});

test("wording: remaining of limit, reset in, passed resets, missing parts and retry time", () => {
  const lines = formatProviderRateLimitLines(
    {
      providerId: "openai",
      observedAt: "2026-09-30T12:00:00.000Z",
      httpStatus: 429,
      windows: [
        {
          name: "requests",
          limit: 5000,
          remaining: 4999,
          resetAt: "2026-09-30T12:00:12.000Z",
          reset: "12s",
        },
        { name: "tokens", remaining: 10, resetAt: "2026-09-30T11:59:00.000Z", reset: "1s" },
        { name: "output-tokens", limit: 8000 },
        { name: "requests-day", reset: "later" },
      ],
      retryAfterAt: "2026-09-30T12:07:00.000Z",
    },
    { nowMs: NOW, formatTime: utcTime },
  );
  assert.deepEqual(lines, [
    "openai · reported 12:00:00 · HTTP 429",
    "Requests: 4,999 of 5,000 left · resets 12:00:12 (in 12 s)",
    "Tokens: 10 left · reset at 11:59:00 (passed; the next response shows current values)",
    "Output tokens: limit 8,000",
    'Requests day: resets "later"',
    "Retry after 12:07:00 (in 7 min)",
  ]);
});

// ---- The real model adapter against local servers ----

async function withServer(
  headers: () => OutgoingHttpHeaders,
  status: () => number,
  run: (baseUrl: string) => Promise<void>,
): Promise<void> {
  const server = createServer(async (request, response) => {
    for await (const _chunk of request) {
      // Drain the request body.
    }
    const code = status();
    if (code !== 200) {
      response.writeHead(code, { "content-type": "application/json", ...headers() });
      response.end(
        JSON.stringify({ error: { message: "Rate limit reached", type: "rate_limit_error" } }),
      );
      return;
    }
    if (String(request.url).includes("/messages")) {
      response.writeHead(200, { "content-type": "text/event-stream", ...headers() });
      const event = (type: string, data: Record<string, unknown>) =>
        response.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
      event("message_start", {
        message: {
          id: "msg_1",
          type: "message",
          role: "assistant",
          model: "fixture-model",
          content: [],
          usage: { input_tokens: 1, output_tokens: 0 },
        },
      });
      event("content_block_start", { index: 0, content_block: { type: "text", text: "" } });
      event("content_block_delta", { index: 0, delta: { type: "text_delta", text: "ok" } });
      event("content_block_stop", { index: 0 });
      event("message_delta", { delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } });
      event("message_stop", {});
      response.end();
      return;
    }
    const base = {
      id: "chatcmpl-fixture",
      model: "fixture-model",
      created: 1,
      object: "chat.completion.chunk",
    };
    response.writeHead(200, { "content-type": "text/event-stream", ...headers() });
    response.write(
      `data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { content: "ok" }, finish_reason: null }] })}\n\n`,
    );
    response.write(
      `data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } })}\n\n`,
    );
    response.end("data: [DONE]\n\n");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  try {
    await run(`http://127.0.0.1:${address.port}${"/v1"}`);
  } finally {
    server.closeAllConnections();
    server.close();
  }
}

function createModel(providerId: string, apiType: ProviderApiType, baseUrl: string) {
  const registry = createRegistryProviderConfig(
    new ProviderConfig({
      group: "standard-personal",
      access: new ApiKeyAccessConfig({ hasApiKey: false }),
      api: new ProviderApiConfig({ type: apiType, baseUrl }),
    }),
  );
  if (!registry.ok) throw new Error(JSON.stringify(registry.issues));
  const adapter = new AiSdkModelAdapter({
    env: {},
    retry: { maxAttempts: 1, baseDelayMs: 1, maxDelayMs: 1, jitter: false },
  });
  return adapter.createModel({
    providerId,
    modelId: "fixture-model",
    providerConfig: registry.config,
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

async function drain(
  model: ReturnType<typeof createModel>,
  modelRetryBudget?: ModelRetryBudget,
): Promise<{ text: string; failed: boolean }> {
  let text = "";
  let failed = false;
  await runWithModelInvocationContext(
    { sessionId: "rate-limit-session", ...(modelRetryBudget ? { modelRetryBudget } : {}) } as never,
    async () => {
      try {
        for await (const event of model.streamText({
          messages: [{ role: "user", content: "Hi" }],
        } as never)) {
          const typed = event as { type?: string; text?: string; delta?: string };
          if (typed.type === "text_delta") text += typed.text ?? typed.delta ?? "";
          if (typed.type === "error") failed = true;
        }
      } catch {
        failed = true;
      }
    },
  );
  return { text, failed };
}

test(
  "the agent records each provider's latest headers and answers session/providerRateLimits",
  { timeout: 30_000 },
  async () => {
    clearProviderRateLimits();
    const before = Date.now();
    let openaiHeaders: OutgoingHttpHeaders = {
      "x-ratelimit-limit-requests": "5000",
      "x-ratelimit-remaining-requests": "4999",
      "x-ratelimit-reset-requests": "12ms",
      "x-ratelimit-limit-tokens": "150000",
      "x-ratelimit-remaining-tokens": "149984",
      "x-ratelimit-reset-tokens": "6m0s",
    };
    await withServer(
      () => openaiHeaders,
      () => 200,
      async (baseUrl) => {
        const first = await drain(createModel("openai-like", "openai-chat-completions", baseUrl));
        assert.equal(first.text, "ok", "the response still streams unchanged");
        // A later response without rate-limit headers leaves the record as it was.
        openaiHeaders = {};
        assert.equal(
          (await drain(createModel("openai-like", "openai-chat-completions", baseUrl))).text,
          "ok",
        );
      },
    );
    await withServer(
      () => ({
        "anthropic-ratelimit-requests-limit": "50",
        "anthropic-ratelimit-requests-remaining": "49",
        "anthropic-ratelimit-requests-reset": new Date(Date.now() + 60_000).toISOString(),
        "anthropic-ratelimit-output-tokens-limit": "8000",
        "anthropic-ratelimit-output-tokens-remaining": "7999",
        "anthropic-ratelimit-output-tokens-reset": new Date(Date.now() + 1_000).toISOString(),
      }),
      () => 200,
      async (baseUrl) => {
        assert.equal(
          (await drain(createModel("anthropic-like", "anthropic-messages", baseUrl))).text,
          "ok",
        );
      },
    );
    await withServer(
      () => ({
        "ratelimit-policy": '"request-window";q=100;qu="requests";w=60',
        ratelimit: '"request-window";r=80;t=30',
      }),
      () => 200,
      async (baseUrl) => {
        assert.equal(
          (await drain(createModel("draft-like", "openai-chat-completions", baseUrl))).text,
          "ok",
        );
      },
    );
    const result = providerRateLimitsResultSchema.parse(
      queryProviderRateLimits({ sessionId: "any-session" }),
    );
    assert.equal(result.sessionId, "any-session");
    assert.deepEqual(
      result.providers.map((provider) => provider.providerId),
      ["anthropic-like", "draft-like", "openai-like"],
    );
    const draft = result.providers[1]!;
    assert.deepEqual(draft.windows, [
      {
        name: "request-window",
        unit: "requests",
        limit: 100,
        remaining: 80,
        policyWindowSeconds: 60,
        effectiveWindowSeconds: 30,
      },
    ]);
    assert.equal(draft.windows[0]?.resetAt, undefined);
    const openai = result.providers[2]!;
    assert.equal(openai.httpStatus, 200);
    assert.deepEqual(
      openai.windows.map((window) => [window.name, window.limit, window.remaining, window.reset]),
      [
        ["requests", 5000, 4999, "12ms"],
        ["tokens", 150000, 149984, "6m0s"],
      ],
    );
    const tokenReset = Date.parse(openai.windows[1]!.resetAt!);
    assert.ok(
      tokenReset >= before + 360_000 && tokenReset <= Date.now() + 360_000,
      "reset = response time + 6 min",
    );
    const anthropic = result.providers[0]!;
    assert.deepEqual(
      anthropic.windows.map((window) => window.name),
      ["output-tokens", "requests"],
    );
    assert.ok(Date.parse(anthropic.windows[1]!.resetAt!) > Date.now());
    assert.throws(() => queryProviderRateLimits({ sessionId: "" }));
    assert.throws(() => queryProviderRateLimits({ sessionId: "s", extra: 1 }));
  },
);

test(
  "a 429 with retry-after records the retry time even though the request fails",
  { timeout: 30_000 },
  async () => {
    clearProviderRateLimits();
    await withServer(
      () => ({
        "retry-after": "30",
        "x-ratelimit-remaining-requests": "0",
        "x-ratelimit-limit-requests": "60",
      }),
      () => 429,
      async (baseUrl) => {
        // This fixture verifies recording on failure; an explicit single-attempt budget declines reset continuation.
        const outcome = await drain(
          createModel("limited", "openai-chat-completions", baseUrl),
          ModelRetryBudget.Single,
        );
        assert.equal(outcome.failed, true);
      },
    );
    const [limited] = queryProviderRateLimits({ sessionId: "s" }).providers;
    assert.equal(limited?.providerId, "limited");
    assert.equal(limited?.httpStatus, 429);
    assert.deepEqual(
      limited?.windows.map((window) => [window.name, window.remaining, window.limit]),
      [["requests", 0, 60]],
    );
    assert.ok(limited?.retryAfterAt && Date.parse(limited.retryAfterAt) > Date.now() + 25_000);
  },
);

test("each account of a provider keeps its own record; the CLI names it by its credential", async () => {
  const source =
    await import("../apps/orvlet-cli/packages/adapters/src/model/provider-rate-limits.ts");
  source.clearProviderRateLimits();
  const respond = (remaining: string) => async () =>
    new Response("{}", {
      status: 200,
      headers: { "x-ratelimit-remaining-requests": remaining, "x-ratelimit-limit-requests": "100" },
    });
  const refA = "provider:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const refB = "provider:bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  await source.createProviderRateLimitCaptureFetch(respond("90") as never, {
    providerId: "openai",
    credentialRef: refA,
  })("https://x");
  await source.createProviderRateLimitCaptureFetch(respond("10") as never, {
    providerId: "openai",
    credentialRef: refB,
  })("https://x");
  await source.createProviderRateLimitCaptureFetch(respond("80") as never, {
    providerId: "openai",
    credentialRef: refA,
  })("https://x");
  const records = source.getProviderRateLimits();
  assert.deepEqual(
    records.map((record) => [record.credentialRef, record.windows[0]?.remaining]),
    [
      [refA, 80],
      [refB, 10],
    ],
  );
  const [first] = formatProviderRateLimitLines(records[1]!, { nowMs: Date.now() });
  assert.match(first!, /^openai · credential …bbbbbbbb · reported /u);
  const [named] = formatProviderRateLimitLines(records[0]!, {
    nowMs: Date.now(),
    describeCredential: () => "account Work",
  });
  assert.match(named!, /^openai · account Work · reported /u);
});
