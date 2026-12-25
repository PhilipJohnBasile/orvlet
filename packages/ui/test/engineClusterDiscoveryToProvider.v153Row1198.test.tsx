// Row 1198 production UI path: explicit Bonjour search → choose a peer → user-confirmed provider setup.
// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/engineClusterDiscoveryToProvider.v153Row1198.test.tsx
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { IPlatformService } from "@orvlet/shared";
import type { IServiceAccessor } from "@orvlet/services";
import { PlatformProvider } from "../src/hooks/usePlatform.js";
import { ServiceProvider } from "../src/hooks/useServices.js";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { EngineClusterDiscoveryCard } from "../src/settings/model-library/EngineClusterDiscoveryCard.v153Row583.js";

const RESULT = {
  bonjourPeers: [{
    id: "_orvlet._tcp/Orvlet on Studio",
    displayName: "Orvlet on Studio",
    host: "studio.local",
    port: 47_832,
    scheme: "https" as const,
    baseUrl: "https://studio.local:47832/v1",
    version: "1.2.3",
  }],
  tailscalePeers: [],
  sources: { bonjour: "available" as const, tailscale: "unavailable" as const },
  truncated: false,
  unresolved: 0,
  durationMs: 12,
  errors: { tailscale: "Tailscale peer status is not available on this Mac." },
};

async function flush() {
  for (let index = 0; index < 4; index += 1) await act(async () => new Promise((resolve) => setTimeout(resolve, 5)));
}

test("a user can take a discovered Orvlet Engine into provider setup without peer credentials or probing", async () => {
  const browses: number[] = [];
  const providerInputs: unknown[] = [];
  const platform = {
    async discoverOrvletEnginePeers() {
      browses.push(Date.now());
      return structuredClone(RESULT);
    },
  } as unknown as IPlatformService;
  const services = {
    providerSettingsService: {
      async createPersonalProvider(input: unknown) {
        providerInputs.push(input);
        return { providerId: "personal-peer-1", view: {} };
      },
    },
  } as unknown as IServiceAccessor;
  const navigationEvents: Array<{ section: string; modelProviderId?: string }> = [];
  const listener = (event: Event) => {
    const detail = (event as CustomEvent<{ section: string; modelProviderId?: string }>).detail;
    navigationEvents.push({ section: detail.section, ...(detail.modelProviderId ? { modelProviderId: detail.modelProviderId } : {}) });
  };
  testDom.window.addEventListener("orvlet:settings-section-intent", listener);
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  try {
    await act(async () => root.render(
      <OrvletIntlProvider>
        <PlatformProvider platform={platform}>
          <ServiceProvider services={services}>
            <EngineClusterDiscoveryCard active visible />
          </ServiceProvider>
        </PlatformProvider>
      </OrvletIntlProvider>,
    ));
    assert.equal(browses.length, 0, "mounting the card does not browse");
    assert.equal(providerInputs.length, 0);

    const search = container.querySelector<HTMLButtonElement>("[data-testid='engine-cluster-discovery-search']");
    assert.ok(search);
    await act(async () => search.click());
    await flush();
    assert.equal(browses.length, 1);
    assert.equal(providerInputs.length, 0, "discovery only lists the endpoint");
    assert.match(container.querySelector("[data-testid='engine-cluster-bonjour-peer']")?.textContent ?? "", /announcement, not verified/u);
    assert.match(container.textContent ?? "", /does not connect/u);

    const setUp = container.querySelector<HTMLButtonElement>("[data-testid='engine-peer-set-up-provider']");
    assert.ok(setUp, "a discovered node has a user-triggered provider setup action");
    await act(async () => setUp.click());
    await flush();
    assert.deepEqual(providerInputs, [{
      templateId: "local-openai-compatible",
      providerName: "Orvlet on Studio",
      locale: "en-US",
      initialConfig: { api: { baseUrl: "https://studio.local:47832/v1" } },
    }]);
    assert.deepEqual(navigationEvents, [{ section: "modelProvider", modelProviderId: "personal-peer-1" }]);
    assert.equal(JSON.stringify(providerInputs).includes("orvlet-lan-"), false);
  } finally {
    testDom.window.removeEventListener("orvlet:settings-section-intent", listener);
    await act(async () => root.unmount());
  }
});
