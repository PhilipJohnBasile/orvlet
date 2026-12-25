// Row 2483 (specs/orvlet-engine-memory-budget-row2483.md): the Maximum memory choice fits the context to the limit or refuses.
import assert from "node:assert/strict";
import test from "node:test";
import { fitContextToMemoryBudget, ORVLET_ENGINE_OVERHEAD_BYTES } from "../packages/shared/src/local-model-fit.ts";
import { engineLoadRequestWithBudget } from "../packages/ui/src/settings/local-models/engineMemoryBudget.ts";
import { DEFAULT_ENGINE_LOAD_CHOICES } from "../packages/ui/src/settings/local-models/engineRuntimeShared.ts";
import type { OrvletEngineModel } from "../packages/shared/src/orvlet-engine.ts";

const GIB = 1024 ** 3;
const model = { id: "m", name: "m", source: "orvlet", format: "mlx", path: "/m", sizeBytes: 1 * GIB, kind: "chat", readiness: "ready", contextTokens: 32_768, kvBytesPerToken: 100_000 } as unknown as OrvletEngineModel;

test("the fitted context is the longest whole 256 that stays within the limit, capped at the model's window", () => {
  const base = { weightsBytes: 1 * GIB, kvCacheBytesPerToken: 100_000, overheadBytes: ORVLET_ENGINE_OVERHEAD_BYTES };
  const tight = fitContextToMemoryBudget({ ...base, budgetBytes: 4.5 * GIB, maxContextTokens: 32_768 });
  assert.ok(tight.ok && tight.limitedBy === "budget" && tight.contextTokens! % 256 === 0);
  assert.ok(tight.ok && tight.requiredBytes <= 4.5 * GIB && tight.requiredBytes + 256 * 100_000 > 4.5 * GIB, "one more step would not fit");
  const roomy = fitContextToMemoryBudget({ ...base, budgetBytes: 64 * GIB, maxContextTokens: 8192 });
  assert.ok(roomy.ok && roomy.contextTokens === 8192 && roomy.limitedBy === "model");
  const refused = fitContextToMemoryBudget({ ...base, budgetBytes: 4 * GIB });
  assert.ok(!refused.ok && /512-token context needs about/u.test(refused.reason));
  const unknown = fitContextToMemoryBudget({ weightsBytes: 1 * GIB, overheadBytes: ORVLET_ENGINE_OVERHEAD_BYTES, budgetBytes: 8 * GIB });
  assert.ok(unknown.ok && unknown.contextTokens === undefined && unknown.limitedBy === "unknown-kv");
});

test("Load fits the chosen context to the limit, passes it through unchanged without a limit, and refuses a limit that cannot hold the model", () => {
  const none = engineLoadRequestWithBudget(model, DEFAULT_ENGINE_LOAD_CHOICES);
  assert.equal(none.refusal, undefined);
  assert.equal(none.contextTokens, undefined);
  const fitted = engineLoadRequestWithBudget(model, { ...DEFAULT_ENGINE_LOAD_CHOICES, maxMemoryGiB: "4.5" });
  assert.ok(fitted.contextTokens && fitted.contextTokens < 32_768 && fitted.contextTokens % 256 === 0, `${fitted.contextTokens}`);
  assert.match(fitted.note ?? "", /Context fitted to .* tokens by the 4.5 GB limit/u);
  const smaller = engineLoadRequestWithBudget(model, { ...DEFAULT_ENGINE_LOAD_CHOICES, context: "4096", maxMemoryGiB: "64" });
  assert.equal(smaller.contextTokens, 4096, "a limit that leaves room keeps the chosen context");
  assert.match(engineLoadRequestWithBudget(model, { ...DEFAULT_ENGINE_LOAD_CHOICES, maxMemoryGiB: "2" }).refusal ?? "", /more than the 2\.0 GB limit|limit/u);
  assert.match(engineLoadRequestWithBudget(model, { ...DEFAULT_ENGINE_LOAD_CHOICES, maxMemoryGiB: "abc" }).refusal ?? "", /number of GB/u);
});
