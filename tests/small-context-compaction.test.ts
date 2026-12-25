import assert from "node:assert/strict";
import test from "node:test";
import {
  getAutoCompactOutputReserveTokens,
  getAutoCompactThreshold,
  getEffectiveContextWindowSize,
  shouldAutoCompact,
} from "../apps/orvlet-cli/packages/core/src/compact/policy.ts";

const messages = [
  { role: "user", content: "Write qa-result.txt and read it back." },
  { role: "assistant", content: "", toolCalls: [{ name: "Bash", input: { command: "printf QA_OK > qa-result.txt" } }] },
  { role: "tool", content: "Completed successfully." },
  { role: "assistant", content: "", toolCalls: [{ name: "Bash", input: { command: "cat qa-result.txt" } }] },
  { role: "tool", content: "QA_OK" },
];

test("an 8K model does not compact a short tool conversation because of oversized fixed reserves", () => {
  const decision = shouldAutoCompact({ messages, config: { contextWindow: 8192, maxOutputTokens: 32_000 } });
  assert.equal(decision.shouldCompact, false);
  assert.equal(decision.reason, "below_threshold");
  assert.equal(decision.contextWindow, 8192);
  assert.equal(decision.effectiveContextWindow, 6144);
  assert.equal(decision.outputReserveTokens, 2048);
  assert.equal(decision.threshold, 5120);
});

test("provider usage still triggers compaction exactly at the bounded small-model threshold", () => {
  const config = { contextWindow: 8192, maxOutputTokens: 8192 };
  for (const [tokenCount, shouldCompact] of [[5119, false], [5120, true], [8192, true]] as const) {
    const decision = shouldAutoCompact({ messages, config, tokenOverride: { source: "provider_usage", tokenCount } });
    assert.equal(decision.shouldCompact, shouldCompact);
    assert.equal(decision.tokenSource, "provider_usage");
    assert.equal(decision.tokenCount, tokenCount);
  }
});

test("the model's explicit smaller output maximum retains more input capacity", () => {
  const config = { contextWindow: 8192, maxOutputTokens: 1024 };
  assert.equal(getAutoCompactOutputReserveTokens(config), 1024);
  assert.equal(getEffectiveContextWindowSize(config), 7168);
  assert.equal(getAutoCompactThreshold(config), 6144);
  assert.equal(getAutoCompactThreshold({ ...config, bufferTokens: 256 }), 6912);
  assert.equal(getAutoCompactThreshold({ ...config, bufferTokens: 0 }), 7168);
});

test("valid positive windows cannot produce a zero threshold even with oversized reserve overrides", () => {
  for (const contextWindow of [1, 2, 3, 4, 7, 8, 512, 4096, 8192, 16_000, 32_000]) {
    const config = { contextWindow, maxOutputTokens: 1_000_000, bufferTokens: 1_000_000 };
    assert.ok(getAutoCompactThreshold(config) > 0, `positive threshold for ${contextWindow}`);
    assert.ok(getAutoCompactThreshold(config) <= contextWindow);
    assert.ok(getAutoCompactOutputReserveTokens(config) <= Math.floor(contextWindow / 4));
    assert.ok(getEffectiveContextWindowSize(config) > 0);
  }
});

test("large-model reserve budgets retain their existing thresholds", () => {
  for (const contextWindow of [128_000, 200_000, 256_000]) {
    assert.equal(getAutoCompactOutputReserveTokens({ contextWindow }), 21_000);
    assert.equal(getEffectiveContextWindowSize({ contextWindow }), contextWindow - 21_000);
    assert.equal(getAutoCompactThreshold({ contextWindow }), contextWindow - 34_000);
    assert.equal(getAutoCompactThreshold({ contextWindow, maxOutputTokens: 4096 }), contextWindow - 4096 - 13_000);
  }
  assert.equal(getAutoCompactThreshold(), 166_000);
});

test("invalid context windows use the established fallback rather than compacting every turn", () => {
  for (const contextWindow of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
    const decision = shouldAutoCompact({ messages, config: { contextWindow } });
    assert.equal(decision.contextWindow, 200_000);
    assert.equal(decision.threshold, 166_000);
    assert.equal(decision.shouldCompact, false);
  }
});

test("disabled, insufficient-history and repeated-failure guards still take precedence", () => {
  const input = {
    messages,
    config: { contextWindow: 8192 },
    tokenOverride: { source: "provider_usage" as const, tokenCount: 8192 },
  };
  assert.equal(shouldAutoCompact({ ...input, config: { ...input.config, enabled: false } }).reason, "disabled");
  assert.equal(shouldAutoCompact({ ...input, messages: [{ role: "user", content: "Hello" }] }).reason, "not_enough_messages");
  const failed = shouldAutoCompact({ ...input, consecutiveFailures: 3 });
  assert.equal(failed.shouldCompact, false);
  assert.equal(failed.reason, "circuit_breaker");
});

test("custom percentages use the safe budget and trigger exactly at its scaled boundary", () => {
  for (const contextWindow of [8192, 128_000, 200_000]) {
    const automatic = getAutoCompactThreshold({ contextWindow });
    for (const percent of [1, 25, 50, 75, 99, 100]) {
      const threshold = Math.max(1, Math.floor((automatic * percent) / 100));
      const config = { contextWindow, thresholdPercentOverride: percent };
      assert.equal(getAutoCompactThreshold(config), threshold);
      for (const tokenCount of [threshold - 1, threshold]) {
        const decision = shouldAutoCompact({ messages, config, tokenOverride: { source: "provider_usage", tokenCount } });
        assert.equal(decision.shouldCompact, tokenCount === threshold);
        assert.equal(decision.thresholdPercent, percent);
      }
    }
  }
  assert.equal(getAutoCompactThreshold({ contextWindow: 1, thresholdPercentOverride: 1 }), 1);
});

test("invalid internal overrides preserve default budgets instead of disabling protection", () => {
  for (const thresholdPercentOverride of [0, -10, 101, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.equal(getAutoCompactThreshold({ contextWindow: 8192, thresholdPercentOverride }), 5120);
  }
});
