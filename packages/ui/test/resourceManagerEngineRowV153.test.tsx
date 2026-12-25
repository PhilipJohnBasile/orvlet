// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/resourceManagerEngineRowV153.test.tsx
// Source-level coverage for specs/resource-manager-engine-row-2026-09-30-v153.md. This DOM fixture
// checks the renderer contract only; it is not a real Electron acceptance receipt.
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { JSDOM } from "jsdom";
import type { ResourceUsageSnapshot } from "@orvlet/shared";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { ResourceManagerApp } from "../src/resource-manager/ResourceManagerApp.js";

const GiB = 1024 ** 3;

const engineSnapshot: ResourceUsageSnapshot = {
  sampledAt: 1,
  logicalCpuCount: 10,
  system: { cpuPercent: 18, memoryTotalBytes: 16 * GiB, memoryUsedBytes: 8 * GiB },
  app: { cpuPercent: 5, memoryBytes: 400 * 1024 ** 2 },
  gpuMemory: {
    status: "available",
    sampledAt: 1,
    source: "macos-agx-ioregistry-best-effort",
    sharedSystemCapacityBytes: 16 * GiB,
    unavailableReason: null,
    devices: [
      {
        status: "available",
        deviceId: "macos-agx:gpu%2Ct6041:Apple%20M4:16",
        model: "Apple M4",
        coreCount: 16,
        activeBytes: GiB,
        allocatedBytes: 2 * GiB,
        unavailableReason: null,
      },
    ],
  },
  processes: [
    {
      pid: 4321,
      name: "Orvlet Engine",
      category: "base",
      groupKey: "engine",
      groupLabel: "engine",
      cpuPercent: 37.5,
      memoryBytes: 5 * GiB,
      sampled: true,
    },
  ],
};

test("Resource Manager renders the Engine on CPU and Memory and stops Host sampling on unmount", async () => {
  const dom = new JSDOM(
    "<!doctype html><html lang='en'><body><div id='root'></div></body></html>",
    {
      url: "http://localhost",
      pretendToBeVisual: true,
    },
  );
  const names = ["window", "document", "navigator", "HTMLElement", "IS_REACT_ACT_ENVIRONMENT"];
  const prior = new Map(
    names.map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]),
  );
  for (const name of names) {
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
  let snapshotReads = 0;
  const getSnapshot = async () => {
    snapshotReads += 1;
    return engineSnapshot;
  };
  const row = () =>
    dom.window.document.querySelector<HTMLElement>('[data-process-name="Orvlet Engine"]');

  try {
    await act(async () => {
      root.render(
        <OrvletIntlProvider>
          <ResourceManagerApp
            getSnapshot={getSnapshot}
            setSamplingActive={(active) => samplingStates.push(active)}
            refreshIntervalMs={60_000}
          />
        </OrvletIntlProvider>,
      );
    });
    assert.ok(snapshotReads > 0, "Resource Manager must request snapshots through its bridge prop");
    assert.ok(
      samplingStates.includes(true),
      `sampling should start on mount: ${JSON.stringify(samplingStates)}`,
    );

    const cpuRow = row();
    assert.ok(cpuRow, "the Engine must be present in the CPU process list");
    assert.equal(cpuRow.children[0]?.textContent?.trim(), "Orvlet Engine");
    assert.equal(cpuRow.children[1]?.textContent?.trim(), "4321");
    assert.equal(cpuRow.children[2]?.textContent?.trim(), "37.5%");
    assert.ok(dom.window.document.querySelector('[data-testid="resource-manager-group-base"]'));

    const memoryTab = [
      ...dom.window.document.querySelectorAll<HTMLButtonElement>('[role="tab"]'),
    ].find((button) => button.textContent?.trim() === "Memory");
    assert.ok(memoryTab, "the production Resource Manager must expose its Memory tab");
    await act(async () => {
      memoryTab.dispatchEvent(new dom.window.MouseEvent("mousedown", { bubbles: true, button: 0 }));
      memoryTab.click();
    });

    const memoryRow = row();
    assert.ok(memoryRow, "the Engine must remain in the Memory process list");
    assert.equal(memoryRow.children[2]?.textContent?.trim(), "5.0 GB");

    const gpuTab = [
      ...dom.window.document.querySelectorAll<HTMLButtonElement>('[role="tab"]'),
    ].find((button) => button.textContent?.trim() === "GPU");
    assert.ok(gpuTab, "the production Resource Manager must expose its GPU tab");
    await act(async () => {
      gpuTab.dispatchEvent(new dom.window.MouseEvent("mousedown", { bubbles: true, button: 0 }));
      gpuTab.click();
    });
    assert.equal(
      dom.window.document
        .querySelector<HTMLElement>('[data-testid="resource-manager-gpu-active-bytes"]')
        ?.getAttribute("data-value-bytes"),
      String(GiB),
      "the same Resource Manager snapshot carries GPU data with the Engine process metrics",
    );
  } finally {
    await act(async () => root.unmount());
    assert.ok(
      samplingStates.includes(false),
      `sampling should stop on unmount: ${JSON.stringify(samplingStates)}`,
    );
    dom.window.close();
    for (const name of names) {
      const descriptor = prior.get(name);
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else Reflect.deleteProperty(globalThis, name);
    }
  }
});
