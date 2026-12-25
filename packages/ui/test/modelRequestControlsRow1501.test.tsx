// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/modelRequestControlsRow1501.test.tsx
// specs/model-capability-lifecycle.md (ledger row 1501): the model editor's request controls and
// availability records persist through the real provider runtime and keep unrelated values; the
// model row, the model picker and the composer's task speeds follow the provider's own surface and
// the model's declaration; the last model request shows the request's applied and ignored settings.
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test, { after, type TestContext } from "node:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import React, { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { parseProviderConfig, type ModelSelectionView } from "@orvlet/provider";
import type { RequestControlsReport } from "@orvlet/shared/last-model-request";
import type { IServiceAccessor } from "@orvlet/services";
import { createProviderRuntime } from "@orvlet/services/node";
import { ServiceProvider } from "../src/hooks/useServices.js";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { projectProviderSettingsViewToFormProviders } from "../src/lib/providerSettingsFormProjection.js";
import { buildRegistryModelSelectGroups } from "../src/lib/modelSelectionGroups.js";
import {
  createProviderModelDraftValues,
  resolveProviderModelDraftCommit,
  type ProviderModelDraftValues,
} from "../src/settings/model-provider-section/ProviderModelMetadata.js";
import { ProviderModelMetadataDialog } from "../src/settings/model-provider-section/ProviderModelMetadataDialog.js";
import { modelRowLifecycle } from "../src/settings/model-provider-section/ProviderFormControls.js";
import {
  modelAvailabilityLines,
  withRequestControl,
  type ProviderModelRequestContext,
} from "../src/settings/model-provider-section/ProviderModelControlsFields.js";
import { supportedTaskServiceTierChoices } from "../src/settings/model-provider-section/ProviderRequestOptionsField.js";
import { RequestSettings, requestSettingsLines } from "../src/session-diagnostics/RequestSettings.js";

after(() => testDom.window.close());
testDom.window.HTMLElement.prototype.scrollIntoView = () => {};

const CLOUD: ProviderModelRequestContext = {
  apiType: "openai-responses",
  baseUrl: "https://api.example.invalid/v1",
  requestOptions: { serviceTier: "priority", verbosity: "low", imageDetail: "high" },
};
const LOCAL: ProviderModelRequestContext = { apiType: "openai-chat-completions", baseUrl: "http://127.0.0.1:11434/v1" };

async function providerRuntime(t: TestContext) {
  const home = await mkdtemp(join(tmpdir(), "orvlet-row1501-"));
  const personalFilePath = join(home, "provider-config.json");
  const options = {
    orvletBuiltinFilePath: fileURLToPath(new URL("../../../config/provider/orvlet-builtin.json", import.meta.url)),
    orvletBuiltinActiveFilePath: join(home, "builtin-active.json"),
    personalFilePath,
    personalPollingIntervalMs: false as const,
    watch: false,
    discovery: { fetchImpl: (() => { throw new Error("Network access is outside this test."); }) as typeof fetch },
  };
  let runtime = createProviderRuntime(options);
  t.after(async () => {
    runtime.dispose();
    await rm(home, { recursive: true, force: true });
  });
  await runtime.start();
  return {
    personalFilePath,
    get runtime() { return runtime; },
    async restart() {
      runtime.dispose();
      runtime = createProviderRuntime(options);
      await runtime.start();
    },
    async model(providerId: string, modelId: string) {
      const view = await runtime.providerSettings.getView();
      const provider = projectProviderSettingsViewToFormProviders(view).find((item) => item.providerId === providerId);
      const model = provider?.models.find((item) => item.modelId === modelId);
      assert.ok(model, `${providerId}/${modelId} is listed`);
      return { model, revision: view.revision };
    },
  };
}

test("the editor saves request controls and availability records, keeps other values, and survives a restart", async (t) => {
  const fixture = await providerRuntime(t);
  const { providerId } = await fixture.runtime.providerSettings.createPersonalProvider({
    providerName: "This Mac",
    initialConfig: parseProviderConfig({ api: { type: "openai-chat-completions", baseUrl: "http://127.0.0.1:1/v1" } }),
  });
  await fixture.runtime.providerSettings.addPersonalModel(providerId, "gpt-4o", { properties: { contextWindow: 32_000, price: { inputPerMillion: 1 } } }, true);
  const { model, revision } = await fixture.model(providerId, "gpt-4o");
  const draft: ProviderModelDraftValues = {
    ...createProviderModelDraftValues(model),
    requestControlsValue: { serviceTiers: ["default"], verbosity: false, customTools: true },
    lifecycleValue: [
      { surface: "chatgpt", stage: "retired", date: "2026-02-13", restricted: false, source: "https://openai.com/index/retiring-gpt-4o-and-older-models", note: "" },
      { surface: "local", stage: "preview", date: "", restricted: false, source: "", note: "Quantized test build" },
    ],
  };
  const commit = resolveProviderModelDraftCommit({ currentModel: model, draft });
  assert.equal(commit.status, "commit");
  if (commit.status !== "commit") return;
  await fixture.runtime.providerSettings.savePersonalModelDraft({
    providerId,
    originalModelId: "gpt-4o",
    nextModelId: "gpt-4o",
    personalConfig: commit.model.personalConfig,
    basedOnRevision: revision,
    useRecommendedConfig: commit.model.useRecommendedConfig !== false,
  });
  const file = await readFile(fixture.personalFilePath, "utf8");
  assert.match(file, /"requestControls"/);
  assert.match(file, /"lifecycle"/);
  await fixture.restart();
  const { model: saved } = await fixture.model(providerId, "gpt-4o");
  assert.deepEqual(saved.config.properties?.requestControls, { serviceTiers: ["default"], verbosity: false, customTools: true });
  assert.deepEqual(saved.config.properties?.lifecycle, [
    { surface: "chatgpt", stage: "retired", date: "2026-02-13", source: "https://openai.com/index/retiring-gpt-4o-and-older-models" },
    { surface: "local", stage: "preview", note: "Quantized test build" },
  ]);
  // Unrelated personal values and the model itself are retained.
  assert.deepEqual(saved.config.properties?.price, { inputPerMillion: 1 });
  assert.equal(saved.config.properties?.contextWindow, 32_000);
  assert.notEqual(saved.config.enabled, false);
  // On this Mac only the local record applies: Preview, never the ChatGPT retirement.
  assert.equal(modelRowLifecycle(saved, LOCAL)?.badge, "Preview");
  assert.equal(modelRowLifecycle(saved, CLOUD), undefined, "on an API provider neither record applies");

  // Impossible records are refused; removing every record clears them.
  const invalid = resolveProviderModelDraftCommit({
    currentModel: saved,
    draft: { ...createProviderModelDraftValues(saved), lifecycleValue: [{ surface: "api", stage: "retired", date: "2026-02-30", restricted: false, source: "", note: "" }] },
  });
  assert.deepEqual(invalid, { status: "invalid", field: "lifecycle" });
  const insecure = resolveProviderModelDraftCommit({
    currentModel: saved,
    draft: { ...createProviderModelDraftValues(saved), lifecycleValue: [{ surface: "api", stage: "retired", date: "", restricted: false, source: "http://example.com", note: "" }] },
  });
  assert.deepEqual(insecure, { status: "invalid", field: "lifecycle" });
  const cleared = resolveProviderModelDraftCommit({
    currentModel: saved,
    draft: { ...createProviderModelDraftValues(saved), lifecycleValue: [], requestControlsValue: null },
  });
  assert.equal(cleared.status, "commit");
  if (cleared.status !== "commit") return;
  assert.equal(cleared.model.personalConfig.properties?.lifecycle, undefined);
  assert.equal(cleared.model.personalConfig.properties?.requestControls, undefined);
  assert.deepEqual(cleared.model.personalConfig.properties?.price, { inputPerMillion: 1 });
});

test("the model editor shows what this model is sent on this provider and edits its declaration", async (t) => {
  const fixture = await providerRuntime(t);
  const services = { providerSettingsService: fixture.runtime.providerSettings } as unknown as IServiceAccessor;
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const model = {
    kind: "candidate" as const,
    modelId: "plain-model",
    builtin: false,
    personalConfig: {},
    config: {
      properties: { contextWindow: 8_192, supportsToolCall: true, inputFormat: { supportsText: true, supportsImage: true } },
      optionSpecs: { reasoningLevel: { values: ["low", "high"], map: "{}" }, maxOutputTokens: { max: 1024, map: "{}" } },
    },
    hasPersonalConfig: false,
    executable: true,
    selectable: true,
  };
  let latest: ProviderModelDraftValues | undefined;
  function Harness() {
    const [draft, setDraft] = useState<ProviderModelDraftValues>(() => ({
      ...createProviderModelDraftValues(model as never),
      requestControlsValue: { serviceTiers: ["default"] },
    }));
    latest = draft;
    return (
      <ServiceProvider services={services}>
      <OrvletIntlProvider>
        <ProviderModelMetadataDialog
          mode="edit"
          open
          draft={draft}
          draftErrorMessage={null}
          onOpenChange={() => {}}
          onDraftChange={(patch) => setDraft((current) => ({ ...current, ...patch }))}
          onCommit={() => true}
          providerId="cloud"
          requestContext={CLOUD}
        />
      </OrvletIntlProvider>
      </ServiceProvider>
    );
  }
  try {
    await act(async () => root.render(<Harness />));
    const document = testDom.window.document;
    const line = (control: string) => document.querySelector(`[data-model-request-control-line="${control}"]`)?.textContent ?? "";
    assert.match(line("serviceTier"), /Not sent: "plain-model" does not offer Fast speed on this provider \(model settings\)\./);
    assert.match(line("verbosity"), /Sent: text\.verbosity = low\./);
    assert.match(line("imageDetail"), /Sent on image inputs: each image part's detail = high\./);
    assert.match(line("reasoningLevel"), /Levels offered: low, high\./);
    assert.match(line("tools"), /ApplyPatch is sent as a JSON function tool\. Bash is sent as a JSON function tool\./);
    // Declare that the model does not accept an answer length: the line changes at once.
    const refuse = document.querySelector<HTMLButtonElement>('[data-model-control="verbosity"] [data-model-choice-option="refused"]');
    assert.ok(refuse);
    await act(async () => refuse.dispatchEvent(new testDom.window.MouseEvent("click", { bubbles: true })));
    assert.deepEqual(latest?.requestControlsValue, { serviceTiers: ["default"], verbosity: false });
    assert.match(line("verbosity"), /Not sent: "plain-model" does not accept an answer length/);
    // Offer Fast again.
    const fast = [...document.querySelectorAll<HTMLButtonElement>('[data-model-control="serviceTiers"] [data-model-boolean-option]')]
      .find((button) => button.textContent?.includes("Fast"));
    assert.ok(fast);
    await act(async () => fast.dispatchEvent(new testDom.window.MouseEvent("click", { bubbles: true })));
    assert.deepEqual(latest?.requestControlsValue?.serviceTiers, ["priority", "default"]);
    assert.match(line("serviceTier"), /Sent: service_tier = priority\./);
    // Add an availability record; it starts on the first free surface.
    const add = document.querySelector<HTMLButtonElement>("[data-model-availability-add]");
    assert.ok(add);
    await act(async () => add.dispatchEvent(new testDom.window.MouseEvent("click", { bubbles: true })));
    assert.deepEqual(latest?.lifecycleValue?.map((record) => [record.surface, record.stage]), [["api", "current"]]);
    assert.match(document.querySelector("[data-model-availability-summary]")?.textContent ?? "", /This provider's surface: API\. Available on the API\./);
  } finally {
    await act(async () => root.unmount());
    container.replaceChildren();
  }
});

test("availability lines name the provider's surface and list other surfaces as not applied", () => {
  const records = [
    { surface: "chatgpt" as const, stage: "retired" as const, date: "2026-02-13", restricted: false, source: "", note: "" },
    { surface: "api" as const, stage: "deprecated" as const, date: "2026-11-01", restricted: true, source: "", note: "" },
  ];
  assert.deepEqual(modelAvailabilityLines({ context: CLOUD, records, today: "2026-10-09" }), [
    "This provider's surface: API. Deprecated on the API; shuts down Nov 1, 2026. Access is restricted to entitled accounts.",
    "Elsewhere, not applied here: Retired on the ChatGPT app since Feb 13, 2026.",
    "Records never block requests, disable, hide or delete the model; the provider's answer decides.",
  ]);
  assert.deepEqual(modelAvailabilityLines({ context: LOCAL, records, today: "2026-10-09" })[0], "This provider's surface: This Mac or local network. No record for this surface.");
  assert.deepEqual(modelAvailabilityLines({ records: [{ ...records[0]!, date: "2026-13-01" }] }), ["Some records are incomplete; fix them to see how they apply."]);
  assert.deepEqual(withRequestControl({ verbosity: true }, "verbosity", undefined), null);
});

test("the model picker badges a model only on the surface its record names", () => {
  const config = (lifecycle: unknown) => ({ properties: { inputFormat: { supportsImage: false }, lifecycle } }) as never;
  const view = {
    revision: 1,
    providers: [
      {
        providerId: "cloud",
        providerName: "Cloud API",
        config: { api: { type: "openai-responses", baseUrl: "https://api.example.invalid/v1" } },
        models: [
          { modelId: "gpt-4o", config: config([{ surface: "chatgpt", stage: "retired" }]) },
          { modelId: "old-model", config: config([{ surface: "api", stage: "retired", date: "2025-01-01" }]) },
          { modelId: "next-model", config: config([{ surface: "api", stage: "preview", restricted: true }]) },
        ],
      },
      {
        providerId: "mac",
        providerName: "This Mac",
        config: { api: { type: "openai-chat-completions", baseUrl: "http://127.0.0.1:11434/v1" } },
        models: [{ modelId: "gpt-4o", config: config([{ surface: "chatgpt", stage: "retired" }, { surface: "api", stage: "retired" }]) }],
      },
    ],
  } as unknown as ModelSelectionView;
  const groups = buildRegistryModelSelectGroups("orvlet", view);
  const badges = groups.flatMap((group) => group.items.map((item) => [group.label, item.name, item.badgeLabel ?? null]));
  assert.deepEqual(badges, [
    ["Cloud API", "gpt-4o", null],
    ["Cloud API", "old-model", "Retired"],
    ["Cloud API", "next-model", "Preview · Restricted access"],
    ["This Mac", "gpt-4o", null],
  ]);
});

test("the composer offers only task speeds the endpoint maps and the model offers; the rest are shown unavailable", () => {
  const enabled = (choices: ReturnType<typeof supportedTaskServiceTierChoices>) => choices.filter((choice) => !choice.disabled).map((choice) => choice.value);
  const values = (modelControls?: { serviceTiers?: ("priority" | "default" | "flex" | "ultrafast")[] }) =>
    enabled(supportedTaskServiceTierChoices({ apiType: "openai-responses", baseUrl: "https://api.example.invalid/v1", ...(modelControls ? { modelControls } : {}) }));
  assert.deepEqual(values(), ["inherit", "priority", "default", "flex"]);
  assert.deepEqual(values({ serviceTiers: ["default"] }), ["inherit", "default"]);
  assert.deepEqual(values({ serviceTiers: [] }), ["inherit"]);
  const anthropic = supportedTaskServiceTierChoices({ apiType: "anthropic-messages", modelControls: { serviceTiers: ["flex", "priority"] } });
  assert.deepEqual(enabled(anthropic), ["inherit", "priority"]);
  // Unavailable speeds stay visible, disabled, with the reason.
  assert.deepEqual(
    anthropic.filter((choice) => choice.disabled).map((choice) => choice.label),
    ["Standard (not offered by this model)", "Economy (not on this provider's API)"],
  );
  // A model on this Mac is never promised a provider speed; a declared speed (a forwarding proxy) is.
  const local = supportedTaskServiceTierChoices({ apiType: "openai-chat-completions", baseUrl: "http://127.0.0.1:11434/v1" });
  assert.deepEqual(enabled(local), ["inherit"]);
  assert.deepEqual(local.filter((choice) => choice.disabled).map((choice) => choice.label), [
    "Priority (not a speed of a model on this Mac)",
    "Standard (not a speed of a model on this Mac)",
    "Economy (not a speed of a model on this Mac)",
  ]);
  assert.deepEqual(
    enabled(supportedTaskServiceTierChoices({ apiType: "openai-chat-completions", baseUrl: "http://127.0.0.1:4000/v1", modelControls: { serviceTiers: ["priority"] } })),
    ["inherit", "priority"],
  );
});

test("the last model request shows what was sent, kept, skipped and not sent", async () => {
  const report: RequestControlsReport = {
    reasoningLevel: "high",
    effort: [{ path: "reasoning.effort", value: "high" }],
    applied: [{ option: "verbosity", label: "Answer length Short", path: "text.verbosity", value: "low" }],
    kept: [{ option: "serviceTier", label: "Speed Fast", path: "service_tier", value: "flex" }],
    skipped: [{ option: "imageDetail", label: "Image detail High", reason: "The request has no image input." }],
    notSent: [{ option: "reasoningSummary", label: "Reasoning summary", message: "Not sent: the Chat Completions API has no reasoning summary setting." }],
  };
  assert.deepEqual(requestSettingsLines(report).map((line) => line.text), [
    "Reasoning level high: reasoning.effort = high",
    "Sent: Answer length Short (text.verbosity = low)",
    "Kept from the model's rules: service_tier = flex (instead of Speed Fast)",
    "Skipped: Image detail High. The request has no image input.",
    "Reasoning summary: Not sent: the Chat Completions API has no reasoning summary setting.",
  ]);
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  try {
    await act(async () => root.render(<RequestSettings report={report} />));
    assert.match(container.textContent ?? "", /Request settings/);
    assert.equal(container.querySelectorAll("[data-request-setting]").length, 5);
    await act(async () => root.render(<RequestSettings />));
    assert.equal(container.querySelector("[data-request-settings]"), null, "older agents show nothing");
  } finally {
    await act(async () => root.unmount());
    container.replaceChildren();
  }
});
