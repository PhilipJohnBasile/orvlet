// Row 3129: Settings → Diagnostics → OpenTelemetry export is off by default and only contacts the
// Host service on Test or Send. Run with:
// pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/otlpExportSettings.row3129.test.tsx
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { IServiceAccessor } from "@orvlet/services";
import type { OtlpExportSettingsView } from "@orvlet/shared/otlp-export";
import { ServiceProvider } from "../src/hooks/useServices.js";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { OtlpExportSettings } from "../src/settings/OtlpExportSettings.js";

const pause = () => new Promise((resolve) => setTimeout(resolve, 0));

async function click(container: HTMLElement, testId: string) {
  const button = container.querySelector<HTMLButtonElement>(`[data-testid="${testId}"]`);
  assert.ok(button, `missing ${testId}`);
  assert.equal(button.disabled, false, `${testId} is enabled`);
  await act(async () => {
    button.click();
    await pause();
    await pause();
  });
}

async function type(container: HTMLElement, testId: string, value: string) {
  const input = container.querySelector<HTMLInputElement>(`[data-testid="${testId}"]`);
  assert.ok(input, `missing ${testId}`);
  await act(async () => {
    Object.getOwnPropertyDescriptor(testDom.window.HTMLInputElement.prototype, "value")!.set!.call(
      input,
      value,
    );
    input.dispatchEvent(new testDom.window.Event("input", { bubbles: true }));
    await pause();
  });
}

function render() {
  const calls: Array<{ name: string; args: unknown[] }> = [];
  let view: OtlpExportSettingsView = {
    enabled: false,
    endpoints: [],
    settingsPath: "/tmp/orvlet/otlp-export.json",
  };
  let nextId = 0;
  const usage = { range: "30d" };
  const systemService = {
    getOtlpExportSettings: async () => {
      calls.push({ name: "get", args: [] });
      return view;
    },
    saveOtlpExportSettings: async (update: {
      enabled: boolean;
      endpoints: Array<{
        id?: string;
        signal: "traces" | "metrics";
        url: string;
        headers: Array<{ name: string; value?: string | null }>;
      }>;
    }) => {
      calls.push({ name: "save", args: [update] });
      const existing = new Map(view.endpoints.map((endpoint) => [endpoint.id, endpoint]));
      view = {
        enabled: update.enabled,
        endpoints: update.endpoints.map((endpoint) => {
          const id = endpoint.id ?? `endpoint-${(nextId += 1)}`;
          const saved = existing.get(id);
          return {
            id,
            signal: endpoint.signal,
            url:
              endpoint.url.endsWith("/v1/traces") || endpoint.url.endsWith("/v1/metrics")
                ? endpoint.url
                : `${endpoint.url}/v1/${endpoint.signal}`,
            headers: endpoint.headers.map((header) => ({
              name: header.name,
              hasValue:
                Boolean(header.value) ||
                saved?.headers.some((candidate) => candidate.name === header.name) === true,
            })),
          };
        }),
        settingsPath: view.settingsPath,
      };
      return view;
    },
    testOtlpExportEndpoint: async (request: { endpointId: string }) => {
      calls.push({ name: "test", args: [request] });
      return { status: "ok" as const, signal: "traces" as const };
    },
    exportOtlpDiagnostics: async (request: { usage: unknown }) => {
      calls.push({ name: "export", args: [request] });
      return {
        ok: true,
        endpoints: [{ endpointId: "endpoint-1", signal: "traces" as const, ok: true }],
        spanCount: 1,
        metricCount: 7,
      };
    },
  };
  const usageStatsService = {
    getAppUsageSnapshot: async (request: { range: string }) => {
      calls.push({ name: "usage", args: [request] });
      return usage;
    },
  };
  const services = { systemService, usageStatsService } as unknown as IServiceAccessor;
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  return {
    container,
    calls,
    render: async () => {
      await act(async () => {
        root.render(
          <OrvletIntlProvider>
            <ServiceProvider services={services}>
              <OtlpExportSettings />
            </ServiceProvider>
          </OrvletIntlProvider>,
        );
        await pause();
        await pause();
      });
    },
    unmount: () => act(async () => root.unmount()),
  };
}

test("the panel is off by default, sends nothing on render, saves headers and tests/sends only on click", async () => {
  const view = render();
  try {
    await view.render();
    assert.deepEqual(
      view.calls.map((call) => call.name),
      ["get"],
      "opening the panel only reads settings",
    );
    assert.equal(
      view.container
        .querySelector('[data-testid="settings-otlp-enabled"]')
        ?.getAttribute("aria-checked"),
      "false",
    );
    assert.match(view.container.textContent ?? "", /No receiver endpoints yet/u);
    assert.equal(view.container.querySelector('[data-testid="settings-otlp-test"]'), null);
    assert.equal(
      view.container.querySelector('[data-testid="settings-otlp-empty"]')?.textContent,
      "No receiver endpoints yet.",
    );

    await click(view.container, "settings-otlp-enabled");
    assert.equal(
      view.container
        .querySelector('[data-testid="settings-otlp-enabled"]')
        ?.getAttribute("aria-checked"),
      "true",
    );
    await click(view.container, "settings-otlp-add-endpoint");
    await type(view.container, "settings-otlp-endpoint-url", "http://127.0.0.1:4318");
    await click(view.container, "settings-otlp-add-header");
    await type(view.container, "settings-otlp-header-name", "Authorization");
    await type(view.container, "settings-otlp-header-value", "Bearer header-secret-value");
    await click(view.container, "settings-otlp-save");

    const saved = view.calls.find((call) => call.name === "save")?.args[0] as {
      enabled: boolean;
      endpoints: Array<{ url: string; headers: Array<{ name: string; value?: string }> }>;
    };
    assert.equal(saved.enabled, true);
    assert.equal(saved.endpoints[0]?.url, "http://127.0.0.1:4318");
    assert.deepEqual(saved.endpoints[0]?.headers, [
      { name: "Authorization", value: "Bearer header-secret-value" },
    ]);
    assert.equal(
      (view.container.textContent ?? "").includes("header-secret-value"),
      false,
      "the header field is cleared",
    );
    assert.match(view.container.textContent ?? "", /Saved\./u);

    await click(view.container, "settings-otlp-test");
    assert.deepEqual(view.calls.find((call) => call.name === "test")?.args[0], {
      endpointId: "endpoint-1",
    });
    assert.match(
      view.container.textContent ?? "",
      /Test passed: the receiver accepted an empty traces export\./u,
    );

    await click(view.container, "settings-otlp-send");
    assert.deepEqual(view.calls.find((call) => call.name === "usage")?.args[0], { range: "30d" });
    assert.deepEqual(view.calls.find((call) => call.name === "export")?.args[0], {
      usage: { range: "30d" },
    });
    assert.match(
      view.container.textContent ?? "",
      /Sent 1 span and 7 metric points to 1 receiver\./u,
    );
  } finally {
    await view.unmount();
  }
});

test("Test stays disabled while the exporter is off", async () => {
  const view = render();
  try {
    await view.render();
    await click(view.container, "settings-otlp-add-endpoint");
    await type(view.container, "settings-otlp-endpoint-url", "http://127.0.0.1:4318");
    await click(view.container, "settings-otlp-save");
    const testButton = view.container.querySelector<HTMLButtonElement>(
      '[data-testid="settings-otlp-test"]',
    );
    assert.ok(testButton, "the saved endpoint has a Test button");
    assert.equal(testButton.disabled, true, "Test is disabled while the switch is off");
    assert.deepEqual(
      view.calls.filter((call) => call.name === "test"),
      [],
      "no test call while off",
    );

    await click(view.container, "settings-otlp-enabled");
    assert.equal(
      view.container.querySelector<HTMLButtonElement>('[data-testid="settings-otlp-test"]')
        ?.disabled,
      false,
      "Test is enabled after the switch is on",
    );
  } finally {
    await view.unmount();
  }
});
