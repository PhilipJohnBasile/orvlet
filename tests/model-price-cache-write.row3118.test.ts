// Run with: pnpm exec tsx --test tests/model-price-cache-write.row3118.test.ts
// Row 3118: a model price may carry a cache write rate (default: the input rate) beside the cache read rate.
import assert from "node:assert/strict";
import test from "node:test";
import { computeUsageCostUsd, hasModelPrice } from "../packages/shared/src/model-cost.ts";
import { modelPriceDataSchema } from "../packages/shared/src/model-config.ts";
import { modelRequestCostUsd } from "../apps/orvlet-cli/packages/core/src/runtime/helpers/model-request-cost.ts";

const USAGE = { inputTokens: 1_000_000, cachedInputTokens: 300_000, cacheWriteInputTokens: 200_000, outputTokens: 100_000 };

test("cache write tokens use their own rate; read tokens theirs; the rest the input rate", () => {
  // 500k uncached at $3, 300k read at $0.3, 200k written at $3.75, 100k output at $15.
  const cost = computeUsageCostUsd(USAGE, { inputPerMillion: 3, outputPerMillion: 15, cachedInputPerMillion: 0.3, cacheWritePerMillion: 3.75 });
  assert.ok(Math.abs((cost ?? 0) - (0.5 * 3 + 0.3 * 0.3 + 0.2 * 3.75 + 0.1 * 15)) < 1e-9, String(cost));
});

test("without a cache write rate the write tokens cost the input rate (control)", () => {
  const withRate = computeUsageCostUsd(USAGE, { inputPerMillion: 3, outputPerMillion: 15, cachedInputPerMillion: 0.3, cacheWritePerMillion: 3 });
  const withoutRate = computeUsageCostUsd(USAGE, { inputPerMillion: 3, outputPerMillion: 15, cachedInputPerMillion: 0.3 });
  assert.equal(withoutRate, withRate);
  const dearer = computeUsageCostUsd(USAGE, { inputPerMillion: 3, outputPerMillion: 15, cachedInputPerMillion: 0.3, cacheWritePerMillion: 6 });
  assert.ok((dearer ?? 0) > (withoutRate ?? 0));
});

test("a price with only a cache write rate is a price; the schema accepts it and rejects negatives", () => {
  assert.equal(hasModelPrice({ cacheWritePerMillion: 1 }), true);
  assert.deepEqual(modelPriceDataSchema.parse({ cacheWritePerMillion: 1.25 }), { cacheWritePerMillion: 1.25 });
  assert.equal(modelPriceDataSchema.safeParse({ cacheWritePerMillion: -1 }).success, false);
});

test("the runtime prices a request with the model's cache write rate", () => {
  const model = { properties: { price: { inputPerMillion: 2, outputPerMillion: 8, cacheWritePerMillion: 4 } } } as never;
  const cost = modelRequestCostUsd(model, { inputTokens: 1_000_000, cacheWriteTokens: 500_000, outputTokens: 0 } as never);
  assert.ok(Math.abs((cost ?? 0) - (0.5 * 2 + 0.5 * 4)) < 1e-9, String(cost));
});
