// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/engineSpeculativeCard.test.ts
// The Engine page's speculative decoding card (specs/orvlet-engine.md, "Engine page"): shown only
// with a draft model, from the engine's own running acceptance total.
import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { OrvletEngineStatus } from "@orvlet/shared";
import { EngineSpeculativeCard, speculativeView } from "../src/settings/model-library/EngineSpeculativeCard.js";

function status(model: Record<string, unknown> | null): OrvletEngineStatus {
  return ({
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
  } as unknown) as OrvletEngineStatus;
}

test("no card without a draft model", () => {
  assert.equal(speculativeView(status({})), null);
  assert.equal(speculativeView(status(null)), null);
  assert.equal(speculativeView(undefined), null);
  assert.equal(renderToStaticMarkup(createElement(EngineSpeculativeCard, { status: status({}) })), "");
});

test("the card shows the draft, its tokens per step and the engine's acceptance", () => {
  const html = renderToStaticMarkup(
    createElement(EngineSpeculativeCard, { status: status({ draftModel: "mlx/qwen3-0.6b", draftTokens: 3, draftAcceptance: 0.614 }) }),
  );
  assert.match(html, /Draft mlx\/qwen3-0\.6b proposes 3 tokens per verification step/);
  assert.match(html, /data-testid="engine-monitor-acceptance"[^>]*>61%</);
  assert.match(html, /aria-valuenow="61"/);
  const before = renderToStaticMarkup(createElement(EngineSpeculativeCard, { status: status({ draftModel: "mlx/qwen3-0.6b", draftTokens: 1 }) }));
  assert.match(before, />—</);
  assert.match(before, /No speculative request yet/);
  assert.match(before, /proposes 1 token per/);
});

test("native MTP and GGUF self-speculation show their own proposer and acceptance (rows 1114, 1224)", () => {
  const mtp = renderToStaticMarkup(createElement(EngineSpeculativeCard,
    { status: status({ format: "gguf", mtpDepth: 2, mtpAcceptance: 0.5 }) }));
  assert.match(mtp, /Native MTP: the model&#x27;s own MTP head proposes up to 2 tokens per verification step/);
  assert.match(mtp, /data-testid="engine-monitor-acceptance"[^>]*>50%</);
  assert.match(mtp, /since the model was loaded/);
  const ngram = renderToStaticMarkup(createElement(EngineSpeculativeCard,
    { status: status({ format: "gguf", selfSpeculation: "ngram-mod", selfSpeculationAcceptance: 0.25 }) }));
  assert.match(ngram, /GGUF self-speculation ngram-mod proposes tokens already seen in the conversation/);
  assert.match(ngram, />25%</);
  assert.equal(speculativeView(status({ format: "gguf", mtpRequestedDepth: 1, mtpUnavailable: "no MTP layers" })), null,
    "a requested depth that did not load shows no speculation");
});

test("a DSpark draft shows its scheduled and accepted tokens per round and acceptance by position", async () => {
  const { orvletEngineStatusSchema } = await import("@orvlet/shared");
  const dspark = { requests: 3, rounds: 40, proposedTokens: 160, acceptedTokens: 64, acceptanceRate: 0.4,
    meanAcceptedLength: 1.6, meanScheduledLength: 4, meanPredictedAccepted: 1.9, tokensPerTargetCall: 2.55,
    positionAcceptance: [0.7, 0.45, 0.25, 0.1], blockSize: 7 };
  const value = status({ draftModel: "library/draft/_root", draftTokens: 7, draftAcceptance: 0.4, dspark });
  // Main keeps the field (the status schema validates it).
  const modelSchema = orvletEngineStatusSchema.shape.model.unwrap().unwrap();
  const parsed = modelSchema.shape.dspark.safeParse(dspark);
  assert.ok(parsed.success, JSON.stringify(parsed.error?.issues?.slice(0, 3)));
  assert.deepEqual(parsed.data, dspark);
  const html = renderToStaticMarkup(createElement(EngineSpeculativeCard, { status: value }));
  assert.match(html, /data-testid="engine-monitor-dspark"/);
  assert.match(html, /DSpark: 1\.60 of 4\.00 scheduled tokens accepted per round \(confidence predicted 1\.90\), 2\.55 tokens per verification; by position 70% \/ 45% \/ 25% \/ 10%\./);
  const none = renderToStaticMarkup(createElement(EngineSpeculativeCard, { status: status({ draftModel: "d", draftAcceptance: 0.4 }) }));
  assert.doesNotMatch(none, /engine-monitor-dspark/);
});
