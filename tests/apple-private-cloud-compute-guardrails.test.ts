// Run with: pnpm exec tsx --test tests/apple-private-cloud-compute-guardrails.test.ts
// Regression suite for Apple Private Cloud Compute (32K) discovery, reasoning mapping,
// Work offline refusal (catalog + adapter execution), and cloud locality classification.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { parseOrvletBuiltinModelConfigRules } from "../packages/provider/src/index.ts";
import { servingContextWindowConfig } from "../packages/services/src/model-provider/providerModelDiscoveryService.ts";
import {
  createModelCatalogPort,
  OFFLINE_MODEL_UNAVAILABLE_REASON,
} from "../apps/orvlet-cli/packages/bootstrap/src/app/model-catalog-port.ts";
import { applyCloudBridgeOfflineGuard } from "../apps/orvlet-cli/packages/adapters/src/model/runner-request-policy.ts";
import { installNodeOfflineGuard } from "../packages/shared/src/node/offline-guard.ts";
import { OFFLINE_ERROR_CODE } from "../packages/shared/src/offline-mode.ts";

const catalog = JSON.parse(
  await readFile(new URL("../config/provider/orvlet-builtin.json", import.meta.url), "utf8"),
);
const rules = parseOrvletBuiltinModelConfigRules(catalog.config.modelConfigRules);

test("PCC keeps enabled=false and raw contextWindow=undefined while mapping reasoningLevel enabled to medium", () => {
  const rawCloudRule = catalog.config.modelConfigRules.modelRules.find(
    (entry: { modelMatch?: string }) => entry.modelMatch?.includes("apple-private-cloud-compute"),
  );
  assert.equal(rawCloudRule?.config?.enabled, false);
  assert.equal(rawCloudRule?.config?.properties?.contextWindow, undefined);

  const cloud = rules.resolve({
    providerId: "apple-foundation-models",
    modelId: "apple-private-cloud-compute",
    templateId: "apple-foundation-models",
    apiType: "openai-chat-completions",
    baseUrl: "http://127.0.0.1:18090/v1",
  });
  assert.equal(cloud.enabled, false);
  assert.deepEqual(cloud.optionSpecs?.reasoningLevel?.values, ["disabled", "enabled"]);
  assert.match(cloud.optionSpecs?.reasoningLevel?.map ?? "", /"reasoning_effort"\s*:\s*"medium"/u);
});

test("servingContextWindowConfig persists discovered 32K window for PCC both when inherited and when contextWindow is undefined", () => {
  const cloud = rules.resolve({
    providerId: "apple-foundation-models",
    modelId: "apple-private-cloud-compute",
    templateId: "apple-foundation-models",
    apiType: "openai-chat-completions",
    baseUrl: "http://127.0.0.1:18090/v1",
  });

  // Case 1: resolved effective config (inherits 200K fallback from generic rule) -> shrinks to 32,768
  const refreshedResolved = servingContextWindowConfig(
    { effectiveConfig: cloud as never, personalExactConfig: undefined },
    32_768,
  );
  assert.ok(refreshedResolved, "expected discovered 32,768 window to be persisted");
  assert.equal((refreshedResolved as { properties?: { contextWindow?: number } }).properties?.contextWindow, 32_768);
  assert.equal(
    (refreshedResolved as { optionSpecs?: { maxOutputTokens?: { max?: number } } }).optionSpecs?.maxOutputTokens?.max,
    16_384,
  );
  assert.equal((refreshedResolved as { enabled?: boolean }).enabled, false, "must stay opt-in (enabled=false)");

  // Case 2: effective config with no configured contextWindow at all -> persists 32,768 cleanly
  const withoutWindow = structuredClone(cloud) as Record<string, unknown> & {
    properties?: Record<string, unknown>;
  };
  if (withoutWindow.properties) delete withoutWindow.properties.contextWindow;
  const refreshedUnset = servingContextWindowConfig(
    { effectiveConfig: withoutWindow as never, personalExactConfig: undefined },
    32_768,
  );
  assert.ok(refreshedUnset, "expected discovered 32,768 window to be persisted even when configured is undefined");
  assert.equal((refreshedUnset as { properties?: { contextWindow?: number } }).properties?.contextWindow, 32_768);
});

test("Work offline marks apple-private-cloud-compute unavailable in catalog while keeping on-device available", () => {
  let offline = true;
  const registry = {
    getView: () => ({
      revision: 1,
      providers: [
        {
          providerId: "apple-foundation-models",
          templateId: "apple-foundation-models",
          providerName: "Apple Foundation Models",
          config: {
            api: { baseUrl: "http://127.0.0.1:18090/v1", type: "openai-chat-completions" },
            access: {},
            visibility: "visible",
          },
          models: [
            {
              modelId: "apple-foundation-model",
              config: {
                enabled: true,
                properties: { contextWindow: 8192, inputFormat: { supportsImage: false } },
                optionSpecs: { reasoningLevel: { values: ["disabled"] } },
              },
            },
            {
              modelId: "apple-private-cloud-compute",
              config: {
                enabled: true,
                properties: { contextWindow: 32768, inputFormat: { supportsImage: true } },
                optionSpecs: { reasoningLevel: { values: ["disabled", "enabled"] } },
              },
            },
          ],
        },
      ],
    }),
  };

  const port = createModelCatalogPort({
    registry: registry as never,
    currentSelection: () => undefined,
    isOffline: () => offline,
  });

  const offlineModels = port.listModels();
  const localModel = offlineModels.find((m) => m.modelId === "apple-foundation-model");
  const cloudModel = offlineModels.find((m) => m.modelId === "apple-private-cloud-compute");
  assert.equal(localModel?.disabledReason, undefined);
  assert.equal(cloudModel?.disabledReason, OFFLINE_MODEL_UNAVAILABLE_REASON);

  offline = false;
  const onlineModels = port.listModels();
  assert.equal(
    onlineModels.find((m) => m.modelId === "apple-private-cloud-compute")?.disabledReason,
    undefined,
  );
});

test("applyCloudBridgeOfflineGuard blocks PCC execution when Work offline is on and allows on-device", async () => {
  let generateCalls = 0;
  let streamCalls = 0;
  const baseExecutor = {
    async generateText() {
      generateCalls++;
      return { text: "ok" } as never;
    },
    streamText() {
      streamCalls++;
      return (async function* () {
        yield { type: "text_delta", text: "ok" } as never;
      })();
    },
  };

  let offline = true;
  installNodeOfflineGuard({
    state: {
      isOffline: () => offline,
      auditEnabled: () => false,
      refresh: async () => {},
      subscribe: () => () => {},
      close: () => {},
    },
    processLabel: "pcc-guardrail-test",
  });
  try {
    const guardedCloud = applyCloudBridgeOfflineGuard("apple-private-cloud-compute", baseExecutor);
    const guardedLocal = applyCloudBridgeOfflineGuard("apple-foundation-model", baseExecutor);

    await assert.rejects(
      guardedCloud.generateText({} as never),
      (err: unknown) => (err as { code?: string }).code === OFFLINE_ERROR_CODE,
    );
    await assert.rejects(async () => {
      for await (const _chunk of guardedCloud.streamText({} as never)) {
        // should throw before yielding
      }
    }, (err: unknown) => (err as { code?: string }).code === OFFLINE_ERROR_CODE);
    assert.equal(generateCalls, 0);
    assert.equal(streamCalls, 0);

    // On-device model still runs while offline
    await guardedLocal.generateText({} as never);
    assert.equal(generateCalls, 1);

    // Turning offline off allows PCC
    offline = false;
    await guardedCloud.generateText({} as never);
    assert.equal(generateCalls, 2);
  } finally {
    offline = false;
  }
});
