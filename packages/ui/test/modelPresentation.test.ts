import assert from "node:assert/strict";
import test from "node:test";
import type { ModelConfigObject } from "@orvlet/provider";
import { formatContextWindowTokens } from "../src/lib/tokenNumberFormat.js";
import { listModelCapabilityChips, modelConfigCapabilityFacts } from "../src/lib/modelCapabilityChips.js";
import { shouldShowModelProviderLevel } from "../src/lib/modelSelectProviderLevel.js";
import { isLocalNetworkBaseUrl } from "../src/lib/localNetworkBaseUrl.js";
import { formatAppUsageDuration } from "../src/lib/appUsageDuration.js";

test("context windows use binary K and M units", () => {
  assert.equal(formatContextWindowTokens(262_144), "256K");
  assert.equal(formatContextWindowTokens(131_072), "128K");
  assert.equal(formatContextWindowTokens(8_192), "8K");
  assert.equal(formatContextWindowTokens(200_000), "195.3K");
  assert.equal(formatContextWindowTokens(1_048_576), "1M");
  assert.equal(formatContextWindowTokens(2_097_152), "2M");
  assert.equal(formatContextWindowTokens(1_572_864), "1.5M");
  assert.equal(formatContextWindowTokens(512), "512");
  assert.equal(formatContextWindowTokens(Number.NaN), "");
});

test("discovered facts and saved configuration produce identical chips", () => {
  const discovered = listModelCapabilityChips({
    contextWindow: 262_144,
    supportsToolCall: true,
    supportsImage: true,
    supportsReasoning: true,
  });
  const config = {
    properties: {
      contextWindow: 262_144,
      supportsToolCall: true,
      inputFormat: { supportsImage: true },
    },
    optionSpecs: { reasoningLevel: { values: ["disabled", "enabled"] } },
  } as unknown as ModelConfigObject;
  assert.deepEqual(listModelCapabilityChips(modelConfigCapabilityFacts(config)), discovered);
  assert.deepEqual(discovered, [
    { kind: "context", context: "256K" },
    { kind: "tools" },
    { kind: "vision" },
    { kind: "reasoning" },
  ]);
});

test("chips omit unknown capabilities and show a larger trained maximum", () => {
  assert.deepEqual(listModelCapabilityChips({}), []);
  assert.deepEqual(listModelCapabilityChips({ contextWindow: 0 }), []);
  assert.deepEqual(listModelCapabilityChips({ contextWindow: 32_768, maxContextWindow: 131_072 }), [
    { kind: "context", context: "32K", max: "128K" },
  ]);
  const noReasoning = {
    optionSpecs: { reasoningLevel: { values: ["default"] } },
  } as unknown as ModelConfigObject;
  assert.equal(modelConfigCapabilityFacts(noReasoning).supportsReasoning, false);
});

test("a small plain catalog lists its models without provider submenus", () => {
  assert.equal(shouldShowModelProviderLevel([]), false);
  assert.equal(shouldShowModelProviderLevel([{}]), false);
  assert.equal(shouldShowModelProviderLevel([{}, {}]), true);
  assert.equal(
    shouldShowModelProviderLevel([{ items: [{}] }, { items: [{}] }]),
    false,
    "a handful of models stays flat under provider headings",
  );
  assert.equal(
    shouldShowModelProviderLevel([{ items: Array.from({ length: 4 }, () => ({})) }, { items: Array.from({ length: 4 }, () => ({})) }]),
    true,
    "a larger catalog keeps provider submenus",
  );
  assert.equal(
    shouldShowModelProviderLevel([{ connectionOptions: [{} as never] }]),
    true,
    "an empty catalog with a connection choice keeps the provider level",
  );
  assert.equal(
    shouldShowModelProviderLevel([{ labelBadge: "Beta", items: [{}] }]),
    false,
    "a small catalog flattens even when the provider has a badge",
  );
});

test("local-network base URLs make the API key optional", () => {
  assert.equal(isLocalNetworkBaseUrl("http://127.0.0.1:11434/v1"), true);
  assert.equal(isLocalNetworkBaseUrl("http://192.168.1.20:8080/v1"), true);
  assert.equal(isLocalNetworkBaseUrl("https://api.example.com/v1"), false);
  assert.equal(isLocalNetworkBaseUrl("not a url"), false);
  assert.equal(isLocalNetworkBaseUrl(""), false);
});

test("usage durations are compact with attached units", () => {
  const units: Record<string, string> = {
    "settings.usage.duration.day": "d",
    "settings.usage.duration.hour": "h",
    "settings.usage.duration.minute": "m",
  };
  const format = ({ id }: { id: string }) => units[id] ?? id;
  assert.equal(formatAppUsageDuration(2 * 60_000 + 34_000, format), "2m");
  assert.equal(formatAppUsageDuration(0, format), "0m");
  assert.equal(formatAppUsageDuration(65 * 60_000, format), "1h 5m");
  assert.equal(formatAppUsageDuration((3 * 24 * 60 + 2 * 60) * 60_000, format), "3d 2h");
});
