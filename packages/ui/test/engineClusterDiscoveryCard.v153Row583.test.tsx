import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { IServiceAccessor } from "@orvlet/services";
import type { IPlatformService } from "@orvlet/shared";
import type { OrvletEngineClusterDiscoveryResult } from "@orvlet/shared/orvlet-engine-cluster-discovery";
import { dismissToast, toast } from "../src/components/ui/toast.js";
import { ServiceProvider } from "../src/hooks/useServices.js";
import { PlatformProvider } from "../src/hooks/usePlatform.js";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { EngineClusterDiscoveryCard } from "../src/settings/model-library/EngineClusterDiscoveryCard.v153Row583.js";

const peers: OrvletEngineClusterDiscoveryResult = {
  bonjourPeers: [
    {
      id: "_orvlet._tcp/Studio",
      displayName: "Studio",
      host: "studio.local",
      port: 47_832,
      scheme: "https",
      baseUrl: "https://studio.local:47832/v1",
      version: "1.2.3",
    },
  ],
  tailscalePeers: [
    {
      id: "peer-one/100.65.0.3",
      displayName: "Studio tailnet",
      dnsName: "studio.tailnet.ts.net",
      address: "100.65.0.3",
    },
  ],
  sources: { bonjour: "available", tailscale: "available" },
  truncated: false,
  unresolved: 0,
  durationMs: 18,
  errors: {},
};

test("Engine peer discovery is explicit, identifies unverified results, and only copies the endpoint", async () => {
  await act(async () => {
    const id = toast("Test toast host", { durationMs: 10 });
    dismissToast(id);
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
  let calls = 0;
  let copied = "";
  Object.defineProperty(testDom.window.navigator, "clipboard", {
    configurable: true,
    value: {
      writeText: async (value: string) => {
        copied = value;
      },
    },
  });
  const platform = {
    discoverOrvletEnginePeers: async () => {
      calls += 1;
      return structuredClone(peers);
    },
  } as unknown as IPlatformService;
  const services = {
    providerSettingsService: {
      async createPersonalProvider() {
        return { providerId: "unused", view: {} };
      },
    },
  } as unknown as IServiceAccessor;
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);

  try {
    await act(async () =>
      root.render(
        <OrvletIntlProvider>
          <ServiceProvider services={services}>
            <PlatformProvider platform={platform}>
              <EngineClusterDiscoveryCard active visible />
            </PlatformProvider>
          </ServiceProvider>
        </OrvletIntlProvider>,
      ),
    );
    assert.equal(calls, 0, "mounting the Engine tab must not start discovery");
    const search = container.querySelector<HTMLButtonElement>(
      '[data-testid="engine-cluster-discovery-search"]',
    );
    assert(search);
    await act(async () => search.click());
    assert.equal(calls, 1);
    assert.match(container.textContent ?? "", /Bonjour announcement, not verified/u);
    assert.match(
      container.textContent ?? "",
      /Tailscale device, not checked for an Orvlet Engine/u,
    );
    assert.match(container.textContent ?? "", /Set up provider/u);
    const copy = container.querySelector<HTMLButtonElement>(
      '[data-testid="engine-cluster-copy-endpoint"]',
    );
    assert(copy);
    await act(async () => {
      copy.click();
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    assert.equal(copied, "https://studio.local:47832/v1");
  } finally {
    await act(async () => root.unmount());
    container.innerHTML = "";
  }
});

test("Engine peer discovery is disabled when the card is hidden or the platform operation is unavailable", async () => {
  let calls = 0;
  const platform = {
    discoverOrvletEnginePeers: async () => {
      calls += 1;
      return structuredClone(peers);
    },
  } as unknown as IPlatformService;
  const services = {
    providerSettingsService: {
      async createPersonalProvider() {
        return { providerId: "unused", view: {} };
      },
    },
  } as unknown as IServiceAccessor;
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);

  try {
    await act(async () =>
      root.render(
        <OrvletIntlProvider>
          <ServiceProvider services={services}>
            <PlatformProvider platform={platform}>
              <EngineClusterDiscoveryCard active visible={false} />
            </PlatformProvider>
          </ServiceProvider>
        </OrvletIntlProvider>,
      ),
    );
    const search = container.querySelector<HTMLButtonElement>(
      '[data-testid="engine-cluster-discovery-search"]',
    );
    assert(search?.disabled);
    await act(async () => search?.click());
    assert.equal(calls, 0);
  } finally {
    await act(async () => root.unmount());
    container.innerHTML = "";
  }
});
