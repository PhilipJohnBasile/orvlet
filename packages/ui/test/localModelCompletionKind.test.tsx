// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/localModelCompletionKind.test.tsx
// Verifies ASTRA-16 / CARBON-04 UI presentation for `kind: "completion"` (FIM-only) models:
// - LocalModelRow displays a FIM badge and does NOT render "Use in chat".
// - ProviderModelDiscoveryDialog displays a FIM completion badge and keeps completion models
//   selectable for editor autocomplete while keeping embedding models disabled.
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type {
  DiscoveredModel,
  IServiceAccessor,
  LocalRuntimeModel,
  LocalRuntimeStatus,
  ProviderModelDiscoveryResponse,
} from "@orvlet/services";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { ServiceProvider } from "../src/hooks/useServices.js";
import { LocalModelRow } from "../src/settings/local-models/LocalModelRow.js";
import { ProviderModelDiscoveryDialog } from "../src/settings/model-provider-section/ProviderModelDiscoveryDialog.js";

const doc = testDom.window.document;
if (typeof (globalThis as { CSS?: unknown }).CSS === "undefined") {
  (globalThis as { CSS?: { escape(value: string): string } }).CSS = { escape: (value: string) => value };
}

test("LocalModelRow displays FIM badge and omits Use in chat for kind: completion models", async (t) => {
  const fimModel: LocalRuntimeModel = {
    modelId: "Wisp-2.1-1.5B-Pro-MLX",
    kind: "completion",
    loaded: true,
  };
  const runtime: LocalRuntimeStatus = {
    templateId: "wisp-fim",
    name: "Wisp FIM",
    baseUrl: "http://127.0.0.1:8092/v1",
    apiType: "openai-chat-completions",
    runtime: "wisp-fim",
    modelIds: [],
    models: [fimModel],
    notes: [],
    manageable: false,
    management: {
      pull: false,
      cancelPull: false,
      load: false,
      loadKeepAlive: false,
      unload: false,
      delete: false,
      contextCopy: false,
    },
  };
  const services = { providerSettingsService: {} } as unknown as IServiceAccessor;
  const container = doc.createElement("div");
  doc.body.append(container);
  const root = createRoot(container);
  t.after(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  await act(async () =>
    root.render(
      <ServiceProvider services={services}>
        <LocalModelRow
          runtime={runtime}
          model={fimModel}
          memoryTotalBytes={32 * 1024 ** 3}
          onUseInChat={() => {}}
          onChanged={() => {}}
        />
      </ServiceProvider>,
    ),
  );

  const row = container.querySelector('[data-testid="local-model-row"]')!;
  assert.ok(row);
  assert.equal(row.querySelector('[data-testid="local-model-use-in-chat"]'), null, "FIM model must not offer Use in chat");
  const badges = [...row.querySelectorAll('[data-slot="badge"]')].map((el) => el.textContent?.trim());
  assert.ok(badges.includes("FIM"), `expected FIM badge, got: ${JSON.stringify(badges)}`);
});

async function showDiscovery(
  t: import("node:test").TestContext,
  models: DiscoveredModel[],
  runtime: "wisp-fim" | "ollama",
) {
  const response: ProviderModelDiscoveryResponse = {
    ok: true,
    runtime,
    models,
    notes: [],
    existingModelIds: [],
    loopbackEndpoint: true,
  };
  const services = {
    providerSettingsService: {
      discoverModels: async () => response,
      getLocalMachineMemory: async () => ({ totalBytes: 32 * 1024 ** 3 }),
    },
  } as unknown as IServiceAccessor;

  const container = doc.createElement("div");
  doc.body.append(container);
  const root = createRoot(container);
  t.after(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  await act(async () => {
    root.render(
      <OrvletIntlProvider>
        <ServiceProvider services={services}>
          <ProviderModelDiscoveryDialog
            providerId={runtime}
            providerName={runtime}
            open={true}
            onOpenChange={() => {}}
            onAddModels={async () => {}}
          />
        </ServiceProvider>
      </OrvletIntlProvider>,
    );
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 10));
  });
}

test("Fetch models separates Ollama VRAM, total memory and remote serving", async (t) => {
  await showDiscovery(t, [
    { modelId: "local", kind: "chat", loaded: true, vramBytes: 2 ** 29, modelMemoryBytes: 33 * 1024 ** 3 },
    { modelId: "cpu", kind: "chat", loaded: true, vramBytes: 0 },
    { modelId: "unreported", kind: "chat", loaded: true, modelMemoryBytes: 2 ** 30 },
    { modelId: "peer", kind: "chat", loaded: false, modelMemoryBytes: 2 ** 30, remoteHost: "peer.test", remoteModel: "other" },
  ], "ollama");
  const badge = (name: string) => doc.getElementById("discovered-model-" + name)?.closest("li")
    ?.querySelector("[data-discovery-vram-bytes]");
  assert.equal(badge("local")?.textContent, "512 MiB VRAM");
  assert.equal(badge("cpu")?.textContent, "0 MiB VRAM");
  assert.equal(badge("unreported"), null);
  assert.equal(badge("peer"), null);
  const peer = doc.querySelector('[data-discovery-remote-served="peer.test"]');
  assert.match(peer?.textContent ?? "", /peer\.test/u);
  const fit = (name: string) => doc.getElementById("discovered-model-" + name)?.closest("li")
    ?.querySelector('[data-testid="model-fit-badge"]');
  assert.equal(fit("local")?.getAttribute("data-fit"), "too-large");
  assert.equal(fit("unreported")?.getAttribute("data-fit"), "fits");
  assert.equal(fit("peer"), null);
});

test("ProviderModelDiscoveryDialog renders FIM completion badge and keeps wisp-fim completion models selectable", async (t) => {
  const models: DiscoveredModel[] = [
    { modelId: "Wisp-2.1-1.5B-Pro-MLX", kind: "completion" },
    { modelId: "nomic-embed-text", kind: "embedding" },
  ];
  await showDiscovery(t, models, "wisp-fim");
  const fimCheckbox = doc.getElementById("discovered-model-Wisp-2.1-1.5B-Pro-MLX") as HTMLButtonElement | null;
  const embedCheckbox = doc.getElementById("discovered-model-nomic-embed-text") as HTMLButtonElement | null;
  assert.ok(fimCheckbox, "completion model checkbox rendered");
  assert.ok(embedCheckbox, "embedding model checkbox rendered");
  assert.equal(fimCheckbox.disabled, false, "FIM completion model stays selectable for editor completions");
  assert.equal(fimCheckbox.getAttribute("data-state"), "checked", "wisp-fim completion model is preselected");
  assert.equal(embedCheckbox.disabled, true, "embedding model stays disabled");
  assert.match(doc.body.textContent ?? "", /FIM completion/u);
});
