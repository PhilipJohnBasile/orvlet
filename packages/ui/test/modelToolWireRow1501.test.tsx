// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/modelToolWireRow1501.test.tsx
// specs/model-capability-lifecycle.md (ledger row 1501, v292/v296/v297 cases): the model editor's
// native tool declaration and trial/credit access end date persist through the real provider
// runtime and survive a restart; the "On this provider" tool line follows the declaration; the
// availability check reads the provider's model list on demand and changes nothing; the model row
// shows ended access; the last model request names tools sent in a native or grammar form.
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test, { after, type TestContext } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import React, { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { parseProviderConfig } from "@orvlet/provider";
import type { RequestControlsReport } from "@orvlet/shared/last-model-request";
import type { IServiceAccessor } from "@orvlet/services";
import { createProviderRuntime } from "@orvlet/services/node";
import { ServiceProvider } from "../src/hooks/useServices.js";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { projectProviderSettingsViewToFormProviders } from "../src/lib/providerSettingsFormProjection.js";
import {
  createProviderModelDraftValues,
  resolveProviderModelDraftCommit,
  type ProviderModelDraftValues,
  type ProviderModelLifecycleDraft,
} from "../src/settings/model-provider-section/ProviderModelMetadata.js";
import { ProviderModelMetadataDialog } from "../src/settings/model-provider-section/ProviderModelMetadataDialog.js";
import { modelRowLifecycle } from "../src/settings/model-provider-section/ProviderFormControls.js";
import {
  availabilityCheckLine,
  ProviderModelAvailabilityFields,
} from "../src/settings/model-provider-section/ProviderModelAvailabilityFields.js";
import type { ProviderModelRequestContext } from "../src/settings/model-provider-section/ProviderModelControlsFields.js";
import { requestSettingsLines } from "../src/session-diagnostics/RequestSettings.js";

after(() => testDom.window.close());
testDom.window.HTMLElement.prototype.scrollIntoView = () => {};

const RESPONSES: ProviderModelRequestContext = { providerId: "cloud", apiType: "openai-responses", baseUrl: "https://api.example.invalid/v1" };
const BEDROCK: ProviderModelRequestContext = {
  apiType: "anthropic-messages",
  credentialSourceType: "aws",
  baseUrl: "https://bedrock-runtime.us-east-1.amazonaws.com",
};

async function providerRuntime(t: TestContext) {
  const home = await mkdtemp(join(tmpdir(), "orvlet-row1501-wire-"));
  const options = {
    orvletBuiltinFilePath: fileURLToPath(new URL("../../../config/provider/orvlet-builtin.json", import.meta.url)),
    orvletBuiltinActiveFilePath: join(home, "builtin-active.json"),
    personalFilePath: join(home, "provider-config.json"),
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
      assert.ok(model);
      return { model, revision: view.revision };
    },
  };
}

const click = (element: Element) => element.dispatchEvent(new testDom.window.MouseEvent("click", { bubbles: true }));

test("native tools and an access end date save, survive a restart and keep other values", async (t) => {
  const fixture = await providerRuntime(t);
  const { providerId } = await fixture.runtime.providerSettings.createPersonalProvider({
    providerName: "Cloud",
    initialConfig: parseProviderConfig({ api: { type: "openai-responses", baseUrl: "https://api.example.invalid/v1" } }),
  });
  await fixture.runtime.providerSettings.addPersonalModel(providerId, "m-native", { properties: { contextWindow: 64_000, price: { inputPerMillion: 2 } } }, true);
  const { model, revision } = await fixture.model(providerId, "m-native");
  const commit = resolveProviderModelDraftCommit({
    currentModel: model,
    draft: {
      ...createProviderModelDraftValues(model),
      requestControlsValue: { nativeTools: ["apply_patch", "shell"], customTools: true },
      lifecycleValue: [
        { surface: "api", stage: "current", date: "", restricted: false, source: "", note: "Startup credits", accessEnds: "2026-09-30" },
      ],
    },
  });
  assert.equal(commit.status, "commit");
  if (commit.status !== "commit") return;
  await fixture.runtime.providerSettings.savePersonalModelDraft({
    providerId,
    originalModelId: "m-native",
    nextModelId: "m-native",
    personalConfig: commit.model.personalConfig,
    basedOnRevision: revision,
    useRecommendedConfig: commit.model.useRecommendedConfig !== false,
  });
  await fixture.restart();
  const { model: saved } = await fixture.model(providerId, "m-native");
  assert.deepEqual(saved.config.properties?.requestControls, { nativeTools: ["apply_patch", "shell"], customTools: true });
  assert.deepEqual(saved.config.properties?.lifecycle, [{ surface: "api", stage: "current", note: "Startup credits", accessEnds: "2026-09-30" }]);
  assert.deepEqual(saved.config.properties?.price, { inputPerMillion: 2 });
  assert.notEqual(saved.config.enabled, false, "ended access never disables the model");
  assert.match(modelRowLifecycle(saved, RESPONSES)?.badge ?? "", /^Access ended Sep 30, 2026$/u);
  // An impossible access end date is refused.
  const invalid = resolveProviderModelDraftCommit({
    currentModel: saved,
    draft: {
      ...createProviderModelDraftValues(saved),
      lifecycleValue: [{ surface: "api", stage: "current", date: "", restricted: false, source: "", note: "", accessEnds: "2026-02-31" }],
    },
  });
  assert.deepEqual(invalid, { status: "invalid", field: "lifecycle" });
});

test("the editor's tool line follows the native tool declaration and the API format", async (t) => {
  const fixture = await providerRuntime(t);
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const model = {
    kind: "candidate" as const,
    modelId: "m-tools",
    builtin: false,
    personalConfig: {},
    config: { properties: { contextWindow: 8_192, supportsToolCall: true }, optionSpecs: { maxOutputTokens: { max: 1024, map: "{}" } } },
    hasPersonalConfig: false,
    executable: true,
    selectable: true,
  };
  let latest: ProviderModelDraftValues | undefined;
  const services = { providerSettingsService: fixture.runtime.providerSettings } as unknown as IServiceAccessor;
  function Harness({ context }: { context: ProviderModelRequestContext }) {
    const [draft, setDraft] = useState<ProviderModelDraftValues>(() => createProviderModelDraftValues(model as never));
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
            requestContext={context}
          />
        </OrvletIntlProvider>
      </ServiceProvider>
    );
  }
  try {
    await act(async () => root.render(<Harness context={RESPONSES} />));
    const document = testDom.window.document;
    const toolLine = () => document.querySelector('[data-model-request-control-line="tools"]');
    assert.equal(toolLine()?.getAttribute("data-status"), "info");
    const option = (label: string) =>
      [...document.querySelectorAll<HTMLButtonElement>('[data-model-control="nativeTools"] [data-model-boolean-option]')].find((button) =>
        button.textContent?.includes(label),
      );
    await act(async () => click(option("apply_patch")!));
    await act(async () => click(option("shell")!));
    assert.deepEqual(latest?.requestControlsValue, { nativeTools: ["apply_patch", "shell"] });
    assert.equal(toolLine()?.getAttribute("data-status"), "sent");
    assert.match(toolLine()?.textContent ?? "", /ApplyPatch is sent as the native apply_patch tool.*Bash is sent as the native shell tool/u);
    await act(async () => click(option("shell")!));
    assert.deepEqual(latest?.requestControlsValue, { nativeTools: ["apply_patch"] });
    await act(async () => click(option("apply_patch")!));
    assert.equal(latest?.requestControlsValue, null, "an empty declaration is none");
    // The same declaration on Bedrock is not sent, and the line says why.
    await act(async () => root.render(<Harness context={BEDROCK} />));
    await act(async () => click(option("apply_patch")!));
    assert.equal(toolLine()?.getAttribute("data-status"), "not-sent");
    assert.match(toolLine()?.textContent ?? "", /Not sent: Anthropic Messages on Bedrock has no native apply_patch tool/u);
  } finally {
    await act(async () => root.unmount());
    container.replaceChildren();
  }
});

test("the availability check reads the provider's model list on demand and changes nothing", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const calls: string[] = [];
  let listed = ["m-check", "other"];
  const services = {
    providerSettingsService: {
      discoverModels: async (providerId: string) => {
        calls.push(providerId);
        return { ok: true, runtime: "openai", models: listed.map((modelId) => ({ modelId })), notes: [], existingModelIds: [] };
      },
    },
  } as unknown as IServiceAccessor;
  const records: ProviderModelLifecycleDraft[] = [
    { surface: "chatgpt", stage: "retired", date: "2026-02-13", restricted: false, source: "", note: "" },
  ];
  let changed = 0;
  try {
    await act(async () =>
      root.render(
        <ServiceProvider services={services}>
          <ProviderModelAvailabilityFields records={records} modelId="m-check" context={RESPONSES} onChange={() => (changed += 1)} />
        </ServiceProvider>,
      ),
    );
    const document = testDom.window.document;
    const button = document.querySelector("[data-model-availability-check] button")!;
    assert.equal(calls.length, 0, "nothing is fetched until the user asks");
    await act(async () => click(button));
    const result = () => document.querySelector("[data-model-availability-check-result]")?.textContent ?? "";
    assert.match(result(), /^Listed by this provider on \d{4}-\d{2}-\d{2}\. A listing is not an entitlement/u);
    listed = ["other"];
    await act(async () => click(button));
    assert.match(result(), /^Not in this provider's model list on \d{4}-\d{2}-\d{2}\. .*nothing was changed\.$/u);
    assert.deepEqual(calls, ["cloud", "cloud"]);
    assert.equal(changed, 0, "a check never edits the records");
    assert.match(document.querySelector("[data-model-availability-summary]")?.textContent ?? "", /Elsewhere, not applied here: Retired on the ChatGPT app/u);
  } finally {
    await act(async () => root.unmount());
    container.replaceChildren();
  }
  assert.equal(availabilityCheckLine({ modelId: "m", error: "Set the provider's base URL", today: "2026-10-11" }), "Could not check on 2026-10-11: Set the provider's base URL");
});

test("the last model request names tools sent in a native or grammar form", () => {
  const report: RequestControlsReport = {
    effort: [],
    applied: [],
    kept: [],
    skipped: [],
    notSent: [{ option: "tools", label: "Tools", message: "Not used: the grammar form of ApplyPatch, because this model also accepts the native apply_patch tool." }],
    tools: [
      { tool: "ApplyPatch", wire: "native apply_patch tool" },
      { tool: "Bash", wire: "native shell tool" },
    ],
  };
  assert.deepEqual(requestSettingsLines(report).map((line) => [line.kind, line.text]), [
    ["tool", "Sent: ApplyPatch as a native apply_patch tool"],
    ["tool", "Sent: Bash as a native shell tool"],
    ["not-sent", "Tools: Not used: the grammar form of ApplyPatch, because this model also accepts the native apply_patch tool."],
  ]);
});
