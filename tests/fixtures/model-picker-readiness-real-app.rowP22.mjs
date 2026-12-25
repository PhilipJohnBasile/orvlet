// Row P2-2 (specs/model-picker-visibility.md "Readiness"): the composer's model picker lists ready providers first, sets a provider
// with no API key apart under a collapsed "Not ready" submenu, and ends with "Get more models…". Run via the fixture queue.
import { assert, runRealApp, waitFor, readFile, writeFile, join } from "./trd-real-app-common.mjs";

await runRealApp({
  name: "model-picker-readiness-rowP22",
  scope: "Source Electron app on a disposable profile: a cloud provider with a model but no key, next to the working fixture provider",
  beforeLaunch: async (fixture) => {
    const configPath = join(fixture.home, ".orvlet/v2/provider_config.json");
    const config = JSON.parse(await readFile(configPath, "utf8"));
    config.config.providerConfigRules.providerRules.unshift({
      providerId: "cloud-nokey", templateId: "local-openai-compatible", providerName: "Cloud (no key)", enabled: true,
      config: { group: "standard-personal", access: { type: "api-key" }, api: { type: "openai-chat-completions", baseUrl: "https://models.example.com/v1" }, personalModelIds: ["cloud-model"] },
    });
    // A cloud host gets no template defaults, so the model's own rule must be complete (enabled, formats, tool support, options).
    config.config.modelConfigRules.providerModelRules.push({
      providerId: "cloud-nokey", modelId: "cloud-model",
      config: {
        enabled: true,
        properties: {
          contextWindow: 8192, requiresMfjsToolSchema: false,
          inputFormat: { supportsText: true, supportsImage: false, supportsAudio: false, supportsVideo: false, supportsPdf: false },
          outputFormat: { supportsText: true }, supportsToolCall: true, supportsJsonSchemaOutput: false,
          supportsNativeWebSearch: false, supportsMidConversationSystem: true,
        },
        optionSpecs: { maxOutputTokens: { max: 1024, map: "{}" }, reasoningLevel: { values: ["off"], map: "{}" } },
      },
    });
    await writeFile(configPath, JSON.stringify(config));
  },
  async run({ page, check, shot }) {
    const trigger = page.getByTestId("chat-model-select-trigger");
    await trigger.waitFor({ timeout: 30_000 });
    await trigger.click();
    const notReady = page.getByTestId("model-picker-not-ready");
    await notReady.waitFor({ timeout: 20_000 });
    assert.match((await notReady.innerText()).trim(), /^Not ready \(1\)/u);
    // The working provider's model stays listed above the collapsed submenu.
    const readyModel = page.locator('[role="menu"]').getByText("fixture-model", { exact: true }).first();
    assert.ok(await readyModel.isVisible(), "the working provider's model is listed");
    const readyBox = await readyModel.boundingBox();
    const notReadyBox = await notReady.boundingBox();
    assert.ok(readyBox && notReadyBox && readyBox.y < notReadyBox.y, "the ready model is listed before the Not ready submenu");
    const providerLabels = [await readyModel.innerText()];
    await shot("1-picker");
    await notReady.hover();
    await page.getByTestId("model-picker-not-ready-item").waitFor({ timeout: 10_000 });
    const item = (await page.getByTestId("model-picker-not-ready-item").innerText()).trim();
    assert.match(item, /Cloud \(no key\)/u);
    assert.match(item, /Add an API key/u);
    await shot("2-not-ready");
    await check("The key-less provider sits under a collapsed Not ready (1) submenu with the reason; the working provider stays in the list", { providerLabels, item });
    const footer = await page.locator("[data-model-footer-action]").evaluateAll((nodes) => nodes.map((n) => n.getAttribute("data-model-footer-action")));
    assert.deepEqual(footer.slice(-2), ["get-more-models", "manage-models"], JSON.stringify(footer));
    await check("The picker ends with Get more models… and then Manage models", { footer });
    await page.locator('[data-model-footer-action="get-more-models"]').click();
    await waitFor(async () => (await page.getByTestId("settings-section-nav-modelLibrary").count()) > 0, "the Settings navigation", 30_000);
    await page.getByTestId("model-library-tabs").waitFor({ timeout: 30_000 }).catch(() => {});
    const active = await page.locator('[data-testid="settings-section-nav-modelLibrary"][aria-current], [data-testid="settings-section-nav-modelLibrary"][data-active="true"], [data-testid="settings-section-nav-modelLibrary"][aria-selected="true"]').count();
    await shot("3-model-library");
    await check("Get more models… opens Settings on the Model library", { activeNav: active });
  },
});
