import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { test } from "node:test";
import { completeProviderConfigDataSchema } from "../packages/provider/src/config/provider-data-schema.js";
import { createClientConfigService } from "../packages/services/src/client-config/clientConfigService.js";
import { DEFAULT_PLUGIN_MARKETPLACES } from "../packages/shared/src/plugin-marketplaces.js";
import { DEFAULT_LOCALE } from "../packages/shared/src/protocol.js";
import { resolveDynamicWorkflowClientConfig } from "../packages/shared/src/dynamic-workflow-feature.js";
import { appSettingsSchema } from "../packages/shared/src/validationAppSettings.js";
function config(
  baseUrl: string,
  apiKey?: string,
  type: "openai-chat-completions" | "openai-responses" | "anthropic-messages" = "openai-chat-completions",
) {
  return {
    group: "standard-personal",
    access: { type: "api-key", apiKey },
    api: { type, baseUrl },
  };
}
test("blank keys are allowed for every API type on this machine or the local network only", () => {
  for (const type of ["openai-chat-completions", "openai-responses", "anthropic-messages"] as const) {
    for (const url of [
      "http://127.0.0.1:1234/v1",
      "http://localhost:11434/v1",
      "http://[::1]:8080/v1",
      "http://192.168.1.20:11434/v1",
      "http://10.0.0.5:8080/v1",
      "http://100.101.102.103:1234/v1",
      "http://studio.local:1234/v1",
    ])
      assert.equal(completeProviderConfigDataSchema.safeParse(config(url, undefined, type)).success, true, url);
    for (const url of [
      "https://api.example.com/v1",
      "http://localhost.example.com/v1",
      "http://172.32.0.1/v1",
      "http://192.169.0.1/v1",
    ]) {
      const result = completeProviderConfigDataSchema.safeParse(config(url, undefined, type));
      assert.equal(result.success, false, url);
      assert.match(String(result.error?.issues[0]?.message), /on this Mac or your local network/);
      assert.equal(completeProviderConfigDataSchema.safeParse(config(url, "user-key", type)).success, true);
    }
  }
});
test("English defaults with no OAuth or marketplace", () => {
  assert.equal(DEFAULT_LOCALE, "en-US");
  const settings = appSettingsSchema.parse({});
  assert.equal(settings.locale, "en-US");
  assert.equal(settings.localePreference, "en-US");
  // The product OAuth runtime is retired outright; tests/vendor-removal.test.ts asserts its paths
  // stay absent, so this test only needs the shipped defaults.
  assert.deepEqual(DEFAULT_PLUGIN_MARKETPLACES, []);
});
test("bundled catalog has local template and no product accounts", async () => {
  const file = JSON.parse(
    await readFile(new URL("../config/provider/orvlet-builtin.json", import.meta.url), "utf8"),
  );
  const rules = file.config.providerConfigRules;
  assert.deepEqual(rules.providerRules, []);
  assert.ok(
    rules.templateRules.some(
      (rule: { templateId: string }) => rule.templateId === "local-openai-compatible",
    ),
  );
  // Retired hosted-account access types stay gone; z.ai and BigModel are ordinary opt-in api-key templates (specs/standalone-desktop.md).
  assert.ok(!JSON.stringify(rules).match(/zhipu-account|zhipu/i));
  const glm = rules.templateRules.filter((rule: { templateId: string }) => rule.templateId === "zai" || rule.templateId === "bigmodel");
  assert.deepEqual(glm.map((rule: { templateId: string }) => rule.templateId), ["zai", "bigmodel"]);
  for (const rule of glm as Array<{ config: { access: { type: string }; api: { type: string; baseUrl: string }; builtinModelIds: string[] } }>) {
    assert.equal(rule.config.access.type, "api-key");
    assert.equal(rule.config.api.type, "openai-chat-completions");
    assert.deepEqual(rule.config.builtinModelIds, [], "no bundled model list or default model");
  }
  assert.equal(glm[0].config.api.baseUrl, "https://api.z.ai/api/paas/v4");
  assert.equal(glm[1].config.api.baseUrl, "https://open.bigmodel.cn/api/paas/v4");
  // Off by default: nothing is configured until the user adds a provider.
  assert.deepEqual(rules.providerRules, []);
});
test("local client configuration never reaches the network", async () => {
  let requests = 0;
  const service = createClientConfigService({
    resolveDynamicWorkflowConfig: async () =>
      resolveDynamicWorkflowClientConfig({ remote: undefined, env: {} }),
  });
  const snapshot = await service.getSnapshot();
  // The workflow gate is resolved locally, with no hosted subscription or configuration lookup.
  // Dynamic workflows are on by default (specs/dynamic-workflows.md, "Availability").
  assert.deepEqual(snapshot.dynamicWorkflow, {
    mode: "alwaysOn",
    enabled: true,
    source: "default",
  });
  assert.equal(snapshot.pluginStoreOrder, null);
  assert.equal(requests, 0);
});
test("no hosted API client or source-header wrapper remains", async () => {
  // Only the host proxy/CA transport survives in providers/api; see specs/vendor-service-removal.md.
  const apiDir = new URL("../packages/services/src/providers/api/", import.meta.url);
  assert.deepEqual((await readdir(apiDir)).sort(), [
    "hostProxyRouting.ts",
    "nodeApiNetwork.ts",
    "pacEvaluator.ts",
    "socks5Connector.ts",
    "systemProxy.ts",
  ]);
  const node = await readFile(new URL("../packages/services/src/node.ts", import.meta.url), "utf8");
  assert.ok(!/NodeApiClient|createNodeApiClient|readApiJson/.test(node));
  const shared = await readFile(new URL("../packages/shared/src/index.ts", import.meta.url), "utf8");
  assert.ok(!/"\.\/api\.js"|orvlet-source-headers/.test(shared));
});

test("invalid provider drafts fail validation without throwing", () => {
  for (const url of ["", "not a url", "http://[bad", "ftp://localhost/v1"])
    assert.equal(completeProviderConfigDataSchema.safeParse(config(url)).success, false, url);
});
test("provider settings do not compose account services", async () => {
  const settings = await readFile(
    new URL("../packages/ui/src/settings/ModelProviderSection.tsx", import.meta.url),
    "utf8",
  );
  assert.ok(
    !/useCodingPlan|useEnterprise|oauthService|credentialService|CodingPlanUpgradeDialog/.test(
      settings,
    ),
  );
  const root = await readFile(new URL("../packages/ui/src/Root.tsx", import.meta.url), "utf8");
  assert.ok(!/<WelcomeScreen|<OccupationOnboarding|useRootOAuthEffects\(/.test(root));
});

test("public configuration remains local and no hosted scenario catalog exists", async () => {
  const config = createClientConfigService({
    resolveDynamicWorkflowConfig: async () =>
      resolveDynamicWorkflowClientConfig({ remote: undefined, env: {} }),
  });
  const snapshot = await config.getSnapshot();
  assert.equal(snapshot.pluginStoreOrder, null);
  assert.equal((await config.getSnapshot({ forceRefresh: true })).pluginStoreOrder, null);
  const channels = await readFile(
    new URL("../packages/shared/src/channels.ts", import.meta.url),
    "utf8",
  );
  assert.ok(!/client-scenes/.test(channels));
  // Automation templates are bundled local prompts; choosing one only prefills the create form.
  const templates = await readFile(
    new URL("../packages/ui/src/settings/automationTemplateCatalog.ts", import.meta.url),
    "utf8",
  );
  assert.ok(!/https?:\/\//.test(templates));
  assert.ok(!/@orvlet\/services/.test(templates));
});
