// Row 1198: one explicit provider setup action from a verified-shape, untrusted Bonjour result.
// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/engineDiscoveredProviderSetup.v153Row1198.test.tsx
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { IServiceAccessor } from "@orvlet/services";
import { ServiceProvider } from "../src/hooks/useServices.js";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { EngineDiscoveredProviderSetup } from "../src/settings/model-library/EngineDiscoveredProviderSetup.v153Row1198.js";

const PEER = {
  id: "_orvlet._tcp/Orvlet on Studio",
  displayName: "Orvlet on Studio",
  host: "studio.local",
  port: 47_832,
  scheme: "https",
  baseUrl: "https://studio.local:47832/v1",
  version: "1.2.3",
};

async function flush() {
  for (let index = 0; index < 4; index += 1)
    await act(async () => new Promise((resolve) => setTimeout(resolve, 5)));
}

test("provider setup requires a click, saves only the discovered endpoint, and opens provider settings", async () => {
  const calls: unknown[] = [];
  const services = {
    providerSettingsService: {
      async createPersonalProvider(input: unknown) {
        calls.push(input);
        return { providerId: "personal-peer-1", view: {} };
      },
    },
  } as unknown as IServiceAccessor;
  const events: Array<{ section: string; modelProviderId?: string }> = [];
  const listener = (event: Event) => {
    const detail = (event as CustomEvent<{ section: string; modelProviderId?: string }>).detail;
    events.push({
      section: detail.section,
      ...(detail.modelProviderId ? { modelProviderId: detail.modelProviderId } : {}),
    });
  };
  testDom.window.addEventListener("orvlet:settings-section-intent", listener);
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(
        <OrvletIntlProvider>
          <ServiceProvider services={services}>
            <EngineDiscoveredProviderSetup peer={PEER} />
          </ServiceProvider>
        </OrvletIntlProvider>,
      ),
    );
    assert.equal(calls.length, 0, "rendering a discovered peer creates nothing");
    assert.match(container.textContent ?? "", /announcement is not verified/u);
    assert.match(container.textContent ?? "", /Obtain its LAN key from the device owner/u);

    const button = container.querySelector<HTMLButtonElement>(
      "[data-testid='engine-peer-set-up-provider']",
    );
    assert.ok(button);
    await act(async () => button.click());
    await flush();

    assert.deepEqual(calls, [
      {
        templateId: "local-openai-compatible",
        providerName: "Orvlet on Studio",
        locale: "en-US",
        initialConfig: { api: { baseUrl: "https://studio.local:47832/v1" } },
      },
    ]);
    assert.deepEqual(events, [{ section: "modelProvider", modelProviderId: "personal-peer-1" }]);
    assert.equal(
      JSON.stringify(calls).includes("orvlet-lan-"),
      false,
      "discovery never supplies the separate LAN key",
    );
  } finally {
    testDom.window.removeEventListener("orvlet:settings-section-intent", listener);
    await act(async () => root.unmount());
  }
});

test("provider setup failures stay visible and do not navigate", async () => {
  const services = {
    providerSettingsService: {
      async createPersonalProvider() {
        throw new Error("fixture failure");
      },
    },
  } as unknown as IServiceAccessor;
  const events: Event[] = [];
  const listener = (event: Event) => events.push(event);
  testDom.window.addEventListener("orvlet:settings-section-intent", listener);
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(
        <OrvletIntlProvider>
          <ServiceProvider services={services}>
            <EngineDiscoveredProviderSetup peer={PEER} />
          </ServiceProvider>
        </OrvletIntlProvider>,
      ),
    );
    const button = container.querySelector<HTMLButtonElement>(
      "[data-testid='engine-peer-set-up-provider']",
    );
    assert.ok(button);
    await act(async () => button.click());
    await flush();
    assert.match(
      container.querySelector("[role='alert']")?.textContent ?? "",
      /could not prepare this provider/u,
    );
    assert.equal(events.length, 0);
  } finally {
    testDom.window.removeEventListener("orvlet:settings-section-intent", listener);
    await act(async () => root.unmount());
  }
});
