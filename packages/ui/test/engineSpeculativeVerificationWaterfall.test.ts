// The Engine's verified speculative request counters are request-level, not a guessed step history.
import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { orvletEngineStatusSchema } from "@orvlet/shared/orvlet-engine";
import {
  EngineSpeculativeVerificationCard,
  speculativeVerificationSteps,
  type SpeculativeVerificationSummary,
} from "../src/settings/model-library/EngineSpeculativeVerificationCard.js";

const verification: SpeculativeVerificationSummary = {
  roundCount: 2,
  draftTokenCount: 5,
  acceptedDraftTokenCount: 3,
  rejectedDraftTokenCount: 2,
  targetModelCallCount: 2,
  draftModelCallCount: 5,
  targetVerifiedTokenCount: 7,
  emittedTokenCount: 6,
};

function engineStatus(model: Record<string, unknown> | null) {
  return orvletEngineStatusSchema.parse({
    state: "ready",
    model: model
      ? {
          id: "mlx/qwen3-8b",
          name: "Qwen3 8B",
          format: "mlx",
          contextTokens: 32768,
          weightsBytes: 4_000_000_000,
          loadedAt: 1,
          loadSeconds: 2,
          supportsTools: true,
          ...model,
        }
      : null,
    memory: {
      budgetBytes: 1,
      availableBytes: 1,
      reservedBytes: 1,
      mlxActiveBytes: 1,
      mlxCacheBytes: 1,
      mlxPeakBytes: 1,
      physicalBytes: 1,
    },
    conditions: { memoryPressure: 0, thermalState: 0, lowPowerMode: false },
    requestsServed: 0,
    requestsWaiting: 0,
    promptReuse: true,
    retainedPromptTokens: 0,
    lastReusedPromptTokens: 0,
    idleUnloadSeconds: 900,
    lastError: null,
  });
}

test("status schema preserves the bounded verification counters and rejects invalid counts", () => {
  const parsed = engineStatus({ draftModel: "mlx/qwen3-0.6b", speculativeVerification: verification });
  assert.deepEqual(
    (parsed.model as unknown as { speculativeVerification?: SpeculativeVerificationSummary }).speculativeVerification,
    verification,
  );
  assert.equal(
    (engineStatus({ draftModel: "mlx/qwen3-0.6b" }).model as unknown as { speculativeVerification?: unknown })
      .speculativeVerification,
    undefined,
  );

  assert.throws(() =>
    engineStatus({
      draftModel: "mlx/qwen3-0.6b",
      speculativeVerification: { ...verification, acceptedDraftTokenCount: -1 },
    }),
  );
});

test("the same waterfall accepts the loaded MTP depth as its model label", () => {
  const html = renderToStaticMarkup(
    createElement(EngineSpeculativeVerificationCard, {
      modelLabel: "Native MTP · depth 1",
      verification,
    }),
  );
  assert.match(html, /Native MTP · depth 1 · 2 rounds/);
  assert.match(html, /Target verification/);
});

test("waterfall presents the latest decode's real counts in verifier order", () => {
  assert.deepEqual(speculativeVerificationSteps(verification), [
    { label: "Draft proposals", value: "5", detail: "2 rounds · 5 draft calls" },
    { label: "Target verification", value: "7", detail: "2 target calls" },
    { label: "Verifier decision", value: "3 accepted · 2 rejected", detail: "draft tokens" },
    { label: "Emitted output", value: "6", detail: "tokens" },
  ]);

  const html = renderToStaticMarkup(
    createElement(EngineSpeculativeVerificationCard, {
      modelLabel: "mlx/qwen3-0.6b",
      verification,
    }),
  );
  assert.match(html, /data-testid="engine-monitor-verification-waterfall"/);
  assert.match(html, /mlx\/qwen3-0\.6b · 2 rounds/);
  assert.match(html, /Draft proposals/);
  assert.match(html, /5 draft calls/);
  assert.match(html, /Target verification/);
  assert.match(html, /3 accepted · 2 rejected/);
  assert.match(html, />6<\/p>/);
  assert.match(html, />tokens<\/p>/);
  assert.match(html, /latest completed speculative decode across its rounds; they do not show a per-step history/);
});

test("verification is absent without a loaded draft and explained before the first request", () => {
  assert.equal(
    renderToStaticMarkup(createElement(EngineSpeculativeVerificationCard, { modelLabel: null, verification })),
    "",
  );
  const html = renderToStaticMarkup(
    createElement(EngineSpeculativeVerificationCard, { modelLabel: "mlx/qwen3-0.6b", verification: null }),
  );
  assert.match(html, /No completed speculative decode yet\./);
});
