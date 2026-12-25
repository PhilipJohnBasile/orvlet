// Row 3085: engine-wide default thinking budget with always-on thinking-token accounting
// (specs/reasoning-early-close-loop-guard-rows3083-3085.md).
import assert from "node:assert/strict";
import test from "node:test";
import {
  ReasoningBudgetLoopController,
  resolveEffectiveThinkingBudget,
} from "../packages/shared/src/engine-reasoning-budget-loop-guard.ts";
import { orvletEngineOptionsSchema } from "../packages/shared/src/orvlet-engine.ts";
import { buildOrvletEngineOptions } from "../packages/shared/src/orvlet-engine-options.ts";
import { appSettingsPatchSchema, appSettingsSchema } from "../packages/shared/src/validationAppSettings.ts";

const config = {
  maxTokens: 50,
  thinkStartTokenIds: [100],
  thinkEndTokenIds: [101],
  forcedCloseTokenIds: [101, 102],
};

test("row 3085: the default applies only when the request states no budget and starts in thinking mode", () => {
  assert.equal(resolveEffectiveThinkingBudget({ defaultThinkingBudget: 8, startsInThinkingMode: true }), 8);
  assert.equal(resolveEffectiveThinkingBudget({ thinkingBudget: 3, defaultThinkingBudget: 8, startsInThinkingMode: true }), 3);
  assert.equal(resolveEffectiveThinkingBudget({ defaultThinkingBudget: 8, startsInThinkingMode: false }), undefined);
  assert.equal(resolveEffectiveThinkingBudget({ startsInThinkingMode: true }), undefined);

  // A thinking request with no budget of its own is closed by the default.
  const defaulted = new ReasoningBudgetLoopController({ ...config, defaultThinkingBudget: 4, startsInsideThinking: true });
  for (let i = 0; i < 4; i += 1) defaulted.observeToken(200 + i);
  assert.equal(defaulted.beforeNextToken().action, "force_token");
  defaulted.observeToken(101);
  defaulted.observeToken(102);
  const defaultedSummary = defaulted.summary();
  assert.equal(defaultedSummary.closedBy, "thinking_budget");
  assert.equal(defaultedSummary.defaultThinkingBudgetApplied, true);
  assert.equal(defaultedSummary.effectiveThinkingBudget, 4);
  // Forced closing tokens are not model-origin thinking tokens.
  assert.equal(defaultedSummary.modelThinkingTokens, 4);

  // A per-request budget wins over the default.
  const own = new ReasoningBudgetLoopController({ ...config, thinkingBudget: 2, defaultThinkingBudget: 9, startsInsideThinking: true });
  own.observeToken(200);
  own.observeToken(201);
  assert.equal(own.beforeNextToken().action, "force_token");
  assert.equal(own.summary().defaultThinkingBudgetApplied, false);
  assert.equal(own.summary().modelThinkingTokens, 2);

  // A non-thinking request receives no cap from the default.
  const plain = new ReasoningBudgetLoopController({ ...config, defaultThinkingBudget: 2, startsInsideThinking: false });
  for (let i = 0; i < 6; i += 1) plain.observeToken(300 + i);
  assert.equal(plain.beforeNextToken().action, "continue");
  assert.equal(plain.summary().modelThinkingTokens, 0);
  assert.equal(plain.summary().defaultThinkingBudgetApplied, false);
});

test("row 3085: thinking tokens are always counted, with or without a budget", () => {
  const counted = new ReasoningBudgetLoopController({ ...config, startsInsideThinking: true });
  counted.observeToken(200);
  counted.observeToken(201);
  counted.observeToken(202);
  counted.observeToken(101); // the model's own closing delimiter is not a thinking token
  assert.equal(counted.summary().closedBy, "model");
  assert.equal(counted.summary().modelThinkingTokens, 3);
  assert.throws(
    () => new ReasoningBudgetLoopController({ ...config, defaultThinkingBudget: 0, startsInsideThinking: true }),
    /positive integer/,
  );
});

test("row 3085: the hello option is built only from a valid stored setting and resets nothing else", () => {
  const build = (settings: Parameters<typeof buildOrvletEngineOptions>[0]) => buildOrvletEngineOptions(settings, "/data", "/home/u");
  assert.equal(build({}).defaultThinkingBudget, undefined);
  assert.equal(build({ orvletEngineDefaultThinkingBudget: 512 }).defaultThinkingBudget, 512);
  for (const bad of [0, -1, 1_048_577, 12.5, Number.NaN]) {
    assert.equal(build({ orvletEngineDefaultThinkingBudget: bad }).defaultThinkingBudget, undefined, `ignored: ${bad}`);
  }
  assert.ok(orvletEngineOptionsSchema.safeParse(build({ orvletEngineDefaultThinkingBudget: 512 })).success);
  assert.equal(orvletEngineOptionsSchema.safeParse({ ...build({}), defaultThinkingBudget: 0 }).success, false);

  const stored = (extra: Record<string, unknown>) => appSettingsSchema.parse(extra);
  assert.equal(stored({ orvletEngineDefaultThinkingBudget: 256 }).orvletEngineDefaultThinkingBudget, 256);
  assert.equal(stored({ orvletEngineDefaultThinkingBudget: -4 }).orvletEngineDefaultThinkingBudget, undefined);
  assert.equal(stored({ orvletEngineDefaultThinkingBudget: "many" }).orvletEngineDefaultThinkingBudget, undefined);
  assert.ok(appSettingsPatchSchema.safeParse({ orvletEngineDefaultThinkingBudget: 1024 }).success);
  assert.equal(appSettingsPatchSchema.safeParse({ orvletEngineDefaultThinkingBudget: 0 }).success, false);
});
