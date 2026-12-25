// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/resourceManagerGpuRow593.test.tsx
// Source-level coverage for specs/resource-manager-gpu-row-593.md; real Electron acceptance remains separate.
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { JSDOM } from "jsdom";
import type { ResourceUsageGpuMemorySnapshot, ResourceUsageSnapshot } from "@orvlet/shared";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { ResourceManagerApp } from "../src/resource-manager/ResourceManagerApp.js";

const GiB = 1024 ** 3;
const MiB = 1024 ** 2;

function resourceSnapshot(gpuMemory?: ResourceUsageGpuMemorySnapshot): ResourceUsageSnapshot {
  return {
    sampledAt: 1_000,
    logicalCpuCount: 10,
    system: { cpuPercent: 18, memoryTotalBytes: 64 * GiB, memoryUsedBytes: 8 * GiB },
    app: { cpuPercent: 5, memoryBytes: 400 * MiB },
    processes: [],
    gpuMemory,
  };
}

async function renderResourceManager(
  snapshot: ResourceUsageSnapshot,
  inspect: (document: Document, samplingStates: boolean[]) => void | Promise<void>,
) {
  const dom = new JSDOM(
    "<!doctype html><html lang='en'><body><div id='root'></div></body></html>",
    { url: "http://localhost", pretendToBeVisual: true },
  );
  const globalNames = [
    "window",
    "document",
    "navigator",
    "HTMLElement",
    "IS_REACT_ACT_ENVIRONMENT",
  ];
  const prior = new Map(
    globalNames.map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]),
  );
  for (const name of globalNames) {
    Object.defineProperty(globalThis, name, {
      configurable: true,
      writable: true,
      value:
        name === "IS_REACT_ACT_ENVIRONMENT"
          ? true
          : (dom.window as unknown as Record<string, unknown>)[name],
    });
  }

  const root = createRoot(dom.window.document.getElementById("root")!);
  const samplingStates: boolean[] = [];
  try {
    await act(async () => {
      root.render(
        <OrvletIntlProvider>
          <ResourceManagerApp
            getSnapshot={async () => snapshot}
            setSamplingActive={(active) => samplingStates.push(active)}
            initialTab="gpu"
            refreshIntervalMs={60_000}
          />
        </OrvletIntlProvider>,
      );
    });
    await inspect(dom.window.document, samplingStates);
  } finally {
    await act(async () => root.unmount());
    dom.window.close();
    for (const name of globalNames) {
      const descriptor = prior.get(name);
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else Reflect.deleteProperty(globalThis, name);
    }
  }
}

test("Resource Manager shows Apple GPU active, allocated, and shared-capacity readings separately", async () => {
  const gpuMemory: ResourceUsageGpuMemorySnapshot = {
    status: "available",
    sampledAt: 1_234,
    source: "macos-agx-ioregistry-best-effort",
    sharedSystemCapacityBytes: 64 * GiB,
    unavailableReason: null,
    devices: [
      {
        status: "available",
        deviceId: "macos-agx:gpu%2Ct6050:Apple%20M5%20Max:40",
        model: "Apple M5 Max",
        coreCount: 40,
        activeBytes: 1_500 * MiB,
        allocatedBytes: 5 * GiB,
        unavailableReason: null,
      },
    ],
  };

  await renderResourceManager(resourceSnapshot(gpuMemory), (document, samplingStates) => {
    const snapshot = document.querySelector<HTMLElement>(
      "[data-testid='resource-manager-gpu-snapshot']",
    );
    const device = document.querySelector<HTMLElement>(
      "[data-testid='resource-manager-gpu-device']",
    );
    assert.equal(snapshot?.dataset.status, "available");
    assert.equal(
      snapshot?.querySelector("[data-sampled-at]")?.getAttribute("data-sampled-at"),
      "1234",
    );
    assert.equal(device?.dataset.deviceId, gpuMemory.devices[0]?.deviceId);
    assert.equal(
      document.querySelector("[data-testid='resource-manager-gpu-model']")?.textContent,
      "Apple M5 Max",
    );
    assert.equal(
      document
        .querySelector("[data-testid='resource-manager-gpu-active-bytes']")
        ?.getAttribute("data-value-bytes"),
      String(1_500 * MiB),
    );
    assert.equal(
      document
        .querySelector("[data-testid='resource-manager-gpu-allocated-bytes']")
        ?.getAttribute("data-value-bytes"),
      String(5 * GiB),
    );
    assert.equal(
      document
        .querySelector("[data-testid='resource-manager-gpu-shared-capacity'] [data-value-bytes]")
        ?.getAttribute("data-value-bytes"),
      String(64 * GiB),
    );
    assert.match(document.body.textContent ?? "", /not dedicated VRAM/u);
    assert.match(document.body.textContent ?? "", /undocumented IORegistry/u);
    assert.ok(samplingStates.includes(true), "GPU tab starts Resource Manager sampling");
  });
});

test("Resource Manager shows unsupported GPU telemetry as unavailable without zero placeholders", async () => {
  const gpuMemory: ResourceUsageGpuMemorySnapshot = {
    status: "unavailable",
    sampledAt: 2_000,
    source: null,
    sharedSystemCapacityBytes: null,
    unavailableReason: "unsupported-platform",
    devices: [],
  };

  await renderResourceManager(resourceSnapshot(gpuMemory), (document) => {
    assert.equal(
      document.querySelector("[data-testid='resource-manager-gpu-unavailable']")?.textContent,
      "Per-device GPU memory readings are unavailable on this platform.",
    );
    assert.equal(document.querySelector("[data-testid='resource-manager-gpu-active-bytes']"), null);
    assert.equal(
      document.querySelector("[data-testid='resource-manager-gpu-allocated-bytes']"),
      null,
    );
    assert.equal(
      document.querySelector("[data-testid='resource-manager-gpu-shared-capacity']"),
      null,
    );
  });
});

test("Resource Manager shows a device whose GPU counters are missing without fabricating measurements", async () => {
  const gpuMemory: ResourceUsageGpuMemorySnapshot = {
    status: "unavailable",
    sampledAt: 3_000,
    source: "macos-agx-ioregistry-best-effort",
    sharedSystemCapacityBytes: 64 * GiB,
    unavailableReason: "metrics-unavailable",
    devices: [
      {
        status: "unavailable",
        deviceId: "macos-agx:gpu%2Ct6050:Apple%20M5%20Max:40",
        model: "Apple M5 Max",
        coreCount: 40,
        activeBytes: null,
        allocatedBytes: null,
        unavailableReason: "metrics-unavailable",
      },
    ],
  };

  await renderResourceManager(resourceSnapshot(gpuMemory), (document) => {
    assert.equal(
      document.querySelector("[data-testid='resource-manager-gpu-device-unavailable']")
        ?.textContent,
      "This GPU did not provide memory counters.",
    );
    assert.equal(document.querySelector("[data-testid='resource-manager-gpu-active-bytes']"), null);
    assert.equal(
      document.querySelector("[data-testid='resource-manager-gpu-allocated-bytes']"),
      null,
    );
    assert.equal(
      document
        .querySelector("[data-testid='resource-manager-gpu-shared-capacity'] [data-value-bytes]")
        ?.getAttribute("data-value-bytes"),
      String(64 * GiB),
    );
  });
});
