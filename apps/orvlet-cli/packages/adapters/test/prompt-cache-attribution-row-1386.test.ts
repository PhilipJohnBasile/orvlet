// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/adapters/test/prompt-cache-attribution-row-1386.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import {
  PromptCacheUsageObserver,
  PROMPT_CACHE_MISS_CAUSE,
  promptCacheVendor,
  providerPromptCacheProjection,
} from "../src/model/prompt-cache-attribution-row-1386.ts";

const HOUR_MS = 60 * 60 * 1_000;
const DAY_MS = 24 * HOUR_MS;
const FIVE_MINUTES_MS = 5 * 60 * 1_000;
const BASE = {
  querySource: "main_turn",
  providerId: "anthropic-provider",
  providerKind: "anthropic",
  providerBaseUrl: "https://api.anthropic.com/v1",
  requestedCacheTtlMs: HOUR_MS,
  modelId: "claude-model",
  messages: [{ role: "system", content: "Stable task instructions" }],
  tools: [{ name: "read", description: "Read a file", inputSchema: { type: "object" } }],
};

let nextSession = 0;

function newObserver() {
  const sessionId = `row-1386-test-${++nextSession}`;
  const observer = new PromptCacheUsageObserver();
  return (overrides: Record<string, unknown> = {}) =>
    observer.observe({
      ...BASE,
      sessionId,
      startedAt: 10_000,
      usage: { inputTokens: 1_000, cacheReadTokens: 0, cacheWriteTokens: 1_000 },
      ...overrides,
    } as never);
}

test("attributes a cache miss to a model change before other likely causes", () => {
  const observe = newObserver();
  assert.equal(observe(), undefined, "the first cache write establishes a baseline");
  assert.equal(
    observe({ modelId: "claude-next", startedAt: 11_000 }),
    PROMPT_CACHE_MISS_CAUSE.modelChanged,
  );
});

test("attributes changed system instructions or tools without retaining their text", () => {
  const observe = newObserver();
  assert.equal(observe(), undefined);
  assert.equal(
    observe({
      startedAt: 11_000,
      messages: [{ role: "system", content: "Changed task instructions" }],
    }),
    PROMPT_CACHE_MISS_CAUSE.systemOrToolsChanged,
  );
});

test("does not mistake changing conversation messages for a system or tool change", () => {
  const observe = newObserver();
  assert.equal(
    observe({
      messages: [
        { role: "system", content: "Stable task instructions" },
        { role: "user", content: "First question" },
      ],
    }),
    undefined,
  );
  assert.equal(
    observe({
      startedAt: 11_000,
      messages: [
        { role: "system", content: "Stable task instructions" },
        { role: "user", content: "Second question" },
      ],
    }),
    PROMPT_CACHE_MISS_CAUSE.other,
  );
});

test("reports Anthropic expiry only after the TTL the previous request asked for", () => {
  const observe = newObserver();
  assert.equal(observe(), undefined);
  assert.equal(observe({ startedAt: 10_000 + HOUR_MS }), PROMPT_CACHE_MISS_CAUSE.other, "exactly the one-hour TTL");
  const fresh = newObserver();
  assert.equal(fresh(), undefined);
  assert.equal(fresh({ startedAt: 10_000 + HOUR_MS + 1 }), PROMPT_CACHE_MISS_CAUSE.likelyExpired);
});

test("detects the ordinary five-minute expiry when Orvlet requested the default TTL", () => {
  const observe = newObserver();
  assert.equal(observe({ requestedCacheTtlMs: FIVE_MINUTES_MS }), undefined);
  assert.equal(observe({ requestedCacheTtlMs: FIVE_MINUTES_MS, startedAt: 10_000 + FIVE_MINUTES_MS }),
    PROMPT_CACHE_MISS_CAUSE.other);
  const later = newObserver();
  assert.equal(later({ requestedCacheTtlMs: FIVE_MINUTES_MS }), undefined);
  assert.equal(later({ requestedCacheTtlMs: FIVE_MINUTES_MS, startedAt: 10_000 + FIVE_MINUTES_MS + 1 }),
    PROMPT_CACHE_MISS_CAUSE.likelyExpired);
});

test("makes no Anthropic expiry claim without a requested cache mark", () => {
  const observe = newObserver();
  assert.equal(observe({ requestedCacheTtlMs: undefined }), undefined);
  assert.equal(observe({ requestedCacheTtlMs: undefined, startedAt: 10_000 + 3 * DAY_MS }), PROMPT_CACHE_MISS_CAUSE.other);
});

test("keeps an OpenAI cache miss as other until the 24-hour retention passes", () => {
  const openai = { providerId: "openai-provider", providerKind: "openai", providerBaseUrl: "https://api.openai.com/v1", requestedCacheTtlMs: undefined };
  const observe = newObserver();
  assert.equal(observe(openai), undefined);
  const miss = { inputTokens: 1_000, cacheReadTokens: 0, cacheWriteTokens: 0 };
  assert.equal(observe({ ...openai, startedAt: 10_000 + FIVE_MINUTES_MS + 1, usage: miss }), PROMPT_CACHE_MISS_CAUSE.other,
    "ordinary OpenAI eviction is not requested by Orvlet and stays other");
  assert.equal(observe({ ...openai, startedAt: 10_000 + DAY_MS, usage: miss }), PROMPT_CACHE_MISS_CAUSE.other);
  const fresh = newObserver();
  assert.equal(fresh(openai), undefined);
  assert.equal(fresh({ ...openai, startedAt: 10_000 + DAY_MS + 1, usage: miss }), PROMPT_CACHE_MISS_CAUSE.likelyExpired);
});

test("never infers expiry from the wire format alone", () => {
  for (const endpoint of [
    { providerKind: "openai-compatible", providerBaseUrl: "http://127.0.0.1:1234/v1" },
    { providerKind: "anthropic", providerBaseUrl: "http://127.0.0.1:8080/v1" },
    { providerKind: "anthropic", providerBaseUrl: "https://gateway.example.test/anthropic/v1" },
    { providerKind: "anthropic", providerBaseUrl: "http://api.anthropic.com/v1" },
    { providerKind: "openai", providerBaseUrl: "https://openai-proxy.example.test/v1" },
    { providerKind: "anthropic", providerBaseUrl: undefined },
  ]) {
    const observe = newObserver();
    assert.equal(observe(endpoint), undefined);
    assert.equal(observe({ ...endpoint, startedAt: 10_000 + 3 * DAY_MS }), PROMPT_CACHE_MISS_CAUSE.other, JSON.stringify(endpoint));
  }
  assert.equal(promptCacheVendor("anthropic", "https://API.Anthropic.com/v1"), "anthropic");
  assert.equal(promptCacheVendor("openai", "https://api.openai.com/v1"), "openai");
  assert.equal(promptCacheVendor("openai-compatible", "https://api.openai.com/v1"), undefined);
});

test("the projection reads the TTL of the submitted cache marks", () => {
  const mark = (ttl?: string) => ({ providerOptions: { anthropic: { cacheControl: { type: "ephemeral", ...(ttl ? { ttl } : {}) } } } });
  assert.equal(providerPromptCacheProjection({ messages: [{ role: "system", content: "x" }] }).requestedCacheTtlMs, undefined);
  assert.equal(providerPromptCacheProjection({ messages: [{ role: "system", content: "x", ...mark() }] }).requestedCacheTtlMs, FIVE_MINUTES_MS);
  assert.equal(providerPromptCacheProjection({ messages: [
    { role: "system", content: "x", ...mark() },
    { role: "user", content: [{ type: "text", text: "y", ...mark("1h") }] },
  ] }).requestedCacheTtlMs, HOUR_MS);
});

test("does not label cache reuse above the existing 90 percent threshold as a miss", () => {
  const observe = newObserver();
  assert.equal(observe(), undefined);
  assert.equal(
    observe({ startedAt: 11_000, usage: { inputTokens: 1_000, cacheReadTokens: 900, cacheWriteTokens: 100 } }),
    undefined,
  );
});

test("only tracks main-turn requests with a task session id", () => {
  const observe = newObserver();
  assert.equal(observe({ querySource: "compact" }), undefined);
  assert.equal(observe({ sessionId: "   " }), undefined);
});
test("uses current cache activity as evidence when a provider first reports a cache miss", () => {
  const observe = newObserver();
  observe({ usage: { inputTokens: 1_000, cacheReadTokens: 0, cacheWriteTokens: 0 } });
  assert.equal(
    observe({ startedAt: 11_000 }),
    PROMPT_CACHE_MISS_CAUSE.other,
  );
});

test("older completions and unknown counts cannot replace a newer completed baseline", () => {
  const observe = newObserver();
  observe({ startedAt: 20_000 });
  assert.equal(observe({ startedAt: 15_000, modelId: "stale-model" }), undefined);
  assert.equal(observe({ startedAt: 21_000, modelId: "unknown-model", usage: { inputTokens: 1000 } }), undefined);
  assert.equal(observe({ startedAt: 22_000 }), PROMPT_CACHE_MISS_CAUSE.other);
});

test("a new adapter and a different session do not share comparison state", () => {
  const a = new PromptCacheUsageObserver();
  const b = new PromptCacheUsageObserver();
  const input = { ...BASE, sessionId: "shared-test-id", startedAt: 1,
    usage: { inputTokens: 1000, cacheReadTokens: 0, cacheWriteTokens: 1000 } };
  assert.equal(a.observe(input), undefined);
  assert.equal(b.observe({ ...input, modelId: "new", startedAt: 2 }), undefined);
  assert.equal(a.observe({ ...input, sessionId: "different", modelId: "new", startedAt: 3 }), undefined);
  assert.equal(a.observe({ ...input, modelId: "new", startedAt: 4 }), "model_changed");
});

test("oversized, deeply nested and cyclic definitions cannot assert a digest change", () => {
  const observe = newObserver();
  observe();
  const cyclic: { self?: unknown } = {}; cyclic.self = cyclic;
  let deep: unknown = {}; for (let index = 0; index < 40; index++) deep = { child: deep };
  for (const [index, input] of [cyclic, deep, "x".repeat(16 * 1024 * 1024 + 1)].entries()) {
    assert.equal(observe({ startedAt: 11_000 + index, tools: [input] }), "other");
  }
});
