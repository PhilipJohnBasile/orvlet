// Run with: pnpm exec tsx --test packages/ui/test/engineExtendedContext.row2200.test.ts
// Row 2200: a context above Flint's recommended 262,144 tokens is offered only up to the trained
// window and is sent with the user's explicit confirmation; a standard context never carries one.
import assert from "node:assert/strict";
import test from "node:test";
import type { OrvletEngineModel } from "@orvlet/shared/orvlet-engine";
import {
  ENGINE_EXTENDED_CONTEXT_CEILING_TOKENS,
  ENGINE_RECOMMENDED_CONTEXT_TOKENS,
  contextChoiceNeedsConfirmation,
  engineContextChoices,
  engineLoadRequest,
  loadOptionsFitInput,
} from "../src/settings/local-models/engineRuntimeShared.ts";

function model(contextTokens: number): OrvletEngineModel {
  return {
    id: "mlx-community/Flint-int4",
    name: "Flint",
    format: "safetensors",
    kind: "chat",
    contextTokens,
    sizeBytes: 20 * 1024 ** 3,
  } as OrvletEngineModel;
}

test("row 2200: extended choices appear only when the checkpoint reaches them", () => {
  const standard = engineContextChoices(model(131_072)).map((choice) => choice.value);
  assert.equal(standard.includes("262144"), false);
  assert.equal(standard.includes("524288"), false);

  const recommended = engineContextChoices(model(ENGINE_RECOMMENDED_CONTEXT_TOKENS)).map((choice) => choice.value);
  assert.equal(recommended.includes("262144"), true, "256K is exactly the recommended window");
  assert.equal(recommended.includes("524288"), false);

  const extended = engineContextChoices(model(ENGINE_EXTENDED_CONTEXT_CEILING_TOKENS)).map((choice) => choice.value);
  assert.equal(extended.includes("262144"), true);
  assert.equal(extended.includes("524288"), true);
});

test("row 2200: only a context above 262,144 asks for the confirmation", () => {
  assert.equal(contextChoiceNeedsConfirmation({ tokens: 131_072 }), false);
  assert.equal(contextChoiceNeedsConfirmation({ tokens: ENGINE_RECOMMENDED_CONTEXT_TOKENS }), false);
  assert.equal(contextChoiceNeedsConfirmation({ tokens: ENGINE_EXTENDED_CONTEXT_CEILING_TOKENS }), true);
  assert.equal(contextChoiceNeedsConfirmation(undefined), false);
});

test("row 2200: the confirmed load carries the acknowledgement to the engine", () => {
  const target = model(ENGINE_EXTENDED_CONTEXT_CEILING_TOKENS);
  const request = engineLoadRequest(target, {
    context: "524288",
    kvBits: 16,
    draftModel: "",
    draftTokens: 4,
    acknowledgeBeyondRecommendedContext: true,
  });
  assert.equal(request.contextTokens, ENGINE_EXTENDED_CONTEXT_CEILING_TOKENS);
  assert.equal(request.options.acknowledgeBeyondRecommendedContext, true);
});

test("row 2200: an unconfirmed or standard context never carries the acknowledgement", () => {
  const target = model(ENGINE_EXTENDED_CONTEXT_CEILING_TOKENS);
  const unconfirmed = engineLoadRequest(target, { context: "524288", kvBits: 16, draftModel: "", draftTokens: 4 });
  assert.equal(unconfirmed.contextTokens, ENGINE_EXTENDED_CONTEXT_CEILING_TOKENS);
  assert.equal(unconfirmed.options.acknowledgeBeyondRecommendedContext, undefined);

  const standard = engineLoadRequest(target, {
    context: "131072",
    kvBits: 16,
    draftModel: "",
    draftTokens: 4,
    acknowledgeBeyondRecommendedContext: true,
  });
  assert.equal(standard.options.acknowledgeBeyondRecommendedContext, undefined);
});

test("row 2200: exactly the recommended window never needs an acknowledgement", () => {
  const atLimit = engineLoadRequest(model(ENGINE_RECOMMENDED_CONTEXT_TOKENS), {
    context: "262144",
    kvBits: 16,
    draftModel: "",
    draftTokens: 4,
    acknowledgeBeyondRecommendedContext: true,
  });
  assert.equal(atLimit.contextTokens, ENGINE_RECOMMENDED_CONTEXT_TOKENS);
  assert.equal(atLimit.options.acknowledgeBeyondRecommendedContext, undefined);
});

// Actual Flint advertises its trained window separately from the native extension.
test("row 2200: a native extension is offered and priced only with explicit acknowledgement", () => {
  const target = { ...model(262_144), extendedContextTokens: 524_288, kvBytesPerToken: 16384 };
  assert.equal(engineContextChoices(target).some(choice => choice.tokens === 524_288), true);
  const choices = { context: "524288", kvBits: 16 as const, draftModel: "", draftTokens: 4 };
  const unconfirmed = engineLoadRequest(target, choices);
  assert.equal(unconfirmed.contextTokens, 262_144);
  assert.equal(unconfirmed.options.acknowledgeBeyondRecommendedContext, undefined);
  const confirmedChoices = { ...choices, acknowledgeBeyondRecommendedContext: true };
  const confirmed = engineLoadRequest(target, confirmedChoices);
  assert.equal(confirmed.contextTokens, 524_288);
  assert.equal(confirmed.options.acknowledgeBeyondRecommendedContext, true);
  assert.equal(loadOptionsFitInput(target, 128 * 1024 ** 3, confirmedChoices).contextTokens, 524_288);
  assert.equal(loadOptionsFitInput(target, 128 * 1024 ** 3, choices).contextTokens, 262_144);
});
