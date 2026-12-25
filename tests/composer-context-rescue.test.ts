// Run with: pnpm exec tsx --test tests/composer-context-rescue.test.ts
// specs/turn-tool-withholding.md: actionable Composer Context Rescue (cross-provider larger-window
// escalation respecting Work offline, inline Apple PCC 32K opt-in, and wildcard "*" per-turn
// tool-schema withholding).
import assert from "node:assert/strict";
import test from "node:test";
import {
  resolveInlinePccOptInTarget,
  resolveLargerWindowUpgradeTarget,
} from "../packages/ui/src/v4/composer/composerContextUsageModel.ts";
import { parseWithholdCommand } from "../packages/ui/src/v4/composer/turnToolWithholdingStore.ts";
import {
  filterDisallowedToolNames,
  isToolNameDisallowed,
} from "../apps/orvlet-cli/packages/core/src/tool/tool-visibility.ts";

const PROVIDERS = [
  {
    providerId: "apple",
    providerName: "Apple Foundation Models",
    templateId: "apple-foundation-models",
    api: { baseUrl: "http://127.0.0.1:18090/v1" },
    models: [
      {
        modelId: "apple-foundation-model",
        config: { enabled: true, properties: { contextWindow: 8192 } },
      },
      {
        modelId: "apple-private-cloud-compute",
        config: { enabled: true, properties: { contextWindow: 32768 } },
      },
    ],
  },
  {
    providerId: "orvlet-engine",
    providerName: "Orvlet Engine",
    templateId: "orvlet-engine",
    api: { baseUrl: "http://127.0.0.1:0/v1" },
    models: [
      {
        modelId: "gemma-4-12b-it-q4",
        config: { enabled: true, properties: { contextWindow: 32768 } },
      },
    ],
  },
  {
    providerId: "openai",
    providerName: "OpenAI",
    api: { baseUrl: "https://api.openai.com/v1" },
    models: [
      {
        modelId: "gpt-5",
        config: { enabled: true, properties: { contextWindow: 128000 } },
      },
    ],
  },
];

test("resolveLargerWindowUpgradeTarget prefers same-provider sibling online, falls back to local cross-provider offline", () => {
  const online = resolveLargerWindowUpgradeTarget({
    activeProviderId: "apple",
    activeModelId: "apple-foundation-model",
    currentMaxTokens: 8192,
    offlineMode: false,
    percent: 67,
    providers: PROVIDERS,
  });
  assert.equal(online?.providerId, "apple");
  assert.equal(online?.modelId, "apple-private-cloud-compute");
  assert.equal(online?.label, "Use 32K");
  assert.equal(online?.isCrossProvider, false);
  assert.equal(online?.isLocal, false);

  // While Work offline is active, PCC 32K (cloud) and OpenAI (cloud) are excluded,
  // but the local Orvlet Engine 32K model IS offered!
  const offline = resolveLargerWindowUpgradeTarget({
    activeProviderId: "apple",
    activeModelId: "apple-foundation-model",
    currentMaxTokens: 8192,
    offlineMode: true,
    percent: 67,
    providers: PROVIDERS,
  });
  assert.equal(offline?.providerId, "orvlet-engine");
  assert.equal(offline?.modelId, "gemma-4-12b-it-q4");
  assert.equal(offline?.label, "Use 32K local");
  assert.equal(offline?.isCrossProvider, true);
  assert.equal(offline?.isLocal, true);
});

test("resolveLargerWindowUpgradeTarget crosses to cloud provider online when no local larger model exists", () => {
  const cloudOnly = resolveLargerWindowUpgradeTarget({
    activeProviderId: "apple",
    activeModelId: "apple-foundation-model",
    currentMaxTokens: 8192,
    offlineMode: false,
    percent: 70,
    providers: [
      {
        ...PROVIDERS[0]!,
        models: [PROVIDERS[0]!.models[0]!],
      },
      PROVIDERS[2]!,
    ],
  });
  assert.equal(cloudOnly?.providerId, "openai");
  assert.equal(cloudOnly?.modelId, "gpt-5");
  assert.equal(cloudOnly?.isCrossProvider, true);
  assert.equal(cloudOnly?.isLocal, false);

  // Offline with only cloud fallback -> null.
  const offlineNone = resolveLargerWindowUpgradeTarget({
    activeProviderId: "apple",
    activeModelId: "apple-foundation-model",
    currentMaxTokens: 8192,
    offlineMode: true,
    percent: 70,
    providers: [
      {
        ...PROVIDERS[0]!,
        models: [PROVIDERS[0]!.models[0]!],
      },
      PROVIDERS[2]!,
    ],
  });
  assert.equal(offlineNone, null);
});

test("resolveInlinePccOptInTarget offers inline PCC enablement only when disabled and online", () => {
  const providersWithDisabledPcc = [
    {
      ...PROVIDERS[0]!,
      models: [
        PROVIDERS[0]!.models[0]!,
        { modelId: "apple-private-cloud-compute", config: { enabled: false, properties: { contextWindow: 32768 } } },
      ],
    },
  ];
  const target = resolveInlinePccOptInTarget({
    activeProviderId: "apple",
    activeModelId: "apple-foundation-model",
    currentMaxTokens: 8192,
    offlineMode: false,
    providers: providersWithDisabledPcc,
  });
  assert.deepEqual(target, {
    providerId: "apple",
    modelId: "apple-private-cloud-compute",
    label: "Enable Apple PCC (32K)",
  });

  // ModelSelectionView omits disabled models from provider.models; inline opt-in must still appear.
  const targetWhenOmitted = resolveInlinePccOptInTarget({
    activeProviderId: "apple",
    activeModelId: "apple-foundation-model",
    currentMaxTokens: 8192,
    offlineMode: false,
    providers: [{ ...PROVIDERS[0]!, models: [PROVIDERS[0]!.models[0]!] }],
  });
  assert.deepEqual(targetWhenOmitted, {
    providerId: "apple",
    modelId: "apple-private-cloud-compute",
    label: "Enable Apple PCC (32K)",
  });

  // Hidden when offline or already enabled.
  assert.equal(
    resolveInlinePccOptInTarget({
      activeProviderId: "apple",
      activeModelId: "apple-foundation-model",
      currentMaxTokens: 8192,
      offlineMode: true,
      providers: providersWithDisabledPcc,
    }),
    null,
  );
  assert.equal(
    resolveInlinePccOptInTarget({
      activeProviderId: "apple",
      activeModelId: "apple-foundation-model",
      currentMaxTokens: 8192,
      offlineMode: false,
      providers: PROVIDERS,
    }),
    null,
  );
});

test("wildcard '*' tool withholding matches all tools in runtime visibility and parses in /withhold", () => {
  assert.deepEqual(parseWithholdCommand("/withhold *"), { tools: ["*"] });
  assert.equal(isToolNameDisallowed("Read", ["*"]), true);
  assert.equal(isToolNameDisallowed("Bash", ["*"]), true);
  assert.deepEqual(filterDisallowedToolNames(["Read", "Bash", "Edit"], ["*"]), []);
  assert.deepEqual(filterDisallowedToolNames(["Read", "Bash", "Edit"], ["Bash"]), ["Read", "Edit"]);
});
