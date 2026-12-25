// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/engineResourceHudRow1164.test.tsx
// This renderer fixture covers the Engine HUD's measured values and user controls only; it is not
// an Electron always-on-top or real-model acceptance receipt.
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { JSDOM } from "jsdom";
import type { IServiceAccessor, OrvletEngineMonitorView } from "@orvlet/services";
import { ServiceProvider } from "../src/hooks/useServices.js";
import {
  EngineResourceHudHost,
  EngineResourceHudPanel,
  chipProfileLabel,
  gpuUtilizationLabel,
  TEMPERATURE_UNAVAILABLE_LABEL,
} from "../src/settings/model-library/EngineResourceHud.js";
import { EngineResourceHudToggle } from "../src/settings/model-library/EngineResourceHudToggle.js";
import {
  closeEngineResourceHud,
  getEngineResourceHudState,
  openEngineResourceHud,
  subscribeEngineResourceHud,
  updateEngineResourceHud,
} from "../src/settings/model-library/engineResourceHudState.js";

const GiB = 1024 ** 3;

const view = {
  state: { process: "running", generation: 1 },
  snapshot: {
    status: {
      model: { name: "Fixture model" },
      memory: { processFootprintBytes: 4 * GiB },
      conditions: { thermalState: 2 },
    },
    metrics: { live: { generating: true, tokensPerSecond: 23.5, outputTokens: 12 } },
    system: {
      physicalBytes: 16 * GiB,
      availableBytes: 9 * GiB,
      metalAllocatedBytes: 5 * GiB,
      metalRecommendedWorkingSetBytes: 12 * GiB,
    },
  },
} as unknown as OrvletEngineMonitorView;

function valueFor(dom: JSDOM, label: string): string | undefined {
  const term = [...dom.window.document.querySelectorAll("dt")].find(
    (node) => node.textContent === label,
  );
  return term?.parentElement?.querySelector("dd")?.textContent ?? undefined;
}

function installDom(dom: JSDOM) {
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
  return () => {
    for (const name of names) {
      const descriptor = prior.get(name);
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else Reflect.deleteProperty(globalThis, name);
    }
  };
}

test("Engine resource HUD renders measured RAM, Metal allocation, generation rate, and thermal state", async () => {
  const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", {
    url: "http://localhost",
    pretendToBeVisual: true,
  });
  const restore = installDom(dom);
  const root = createRoot(dom.window.document.getElementById("root")!);
  try {
    await act(async () => {
      root.render(<EngineResourceHudPanel view={view} onRetry={() => {}} onClose={() => {}} />);
    });
    assert.ok(dom.window.document.querySelector('[aria-label="Orvlet Engine resource HUD"]'));
    assert.equal(valueFor(dom, "Generation rate"), "23.5 tok/s");
    // No row 1289 sample in this view: GPU is not reported; degrees are never shown.
    assert.equal(valueFor(dom, "GPU utilization"), "Not reported");
    assert.equal(valueFor(dom, "Temperature"), "Not available on macOS (see thermal state)");
    assert.equal(valueFor(dom, "Thermal state"), "Serious");
    assert.equal(valueFor(dom, "Physical RAM"), "16.0 GB");
    assert.equal(valueFor(dom, "Available RAM"), "9.0 GB");
    assert.equal(valueFor(dom, "Engine footprint"), "4.0 GB");
    assert.equal(valueFor(dom, "Metal memory"), "5.0 GB");
    assert.equal(valueFor(dom, "Metal working set"), "12.0 GB");
    assert.match(
      dom.window.document.querySelector("[data-testid='engine-resource-hud']")?.textContent ?? "",
      /not a dedicated VRAM reading/u,
    );
  } finally {
    await act(async () => root.unmount());
    dom.window.close();
    restore();
  }
});

test("row 3010 chip line names a simulated MacBook Neo", () => {
  assert.equal(
    chipProfileLabel({
      name: "Apple A18 Pro",
      simulated: true,
      isMacBookNeo: true,
      gpuCores: 5,
      memoryBytes: 8 * GiB,
    }),
    "Apple A18 Pro, 5-core GPU, 8 GB · MacBook Neo tuned (simulated)",
  );
  assert.equal(chipProfileLabel({ name: "Apple M5 Max", simulated: false, isMacBookNeo: false }), "Apple M5 Max");
  assert.equal(chipProfileLabel(null), "Not reported");
});

test("the HUD shows the row 1289 best-effort GPU sample only while generating, and never degrees", () => {
  const withSample = (generating: boolean) =>
    ({
      ...view,
      snapshot: {
        ...view.snapshot,
        metrics: { live: { ...view.snapshot!.metrics.live, generating } },
        resourceUtilization: {
          sampledAt: 1,
          cpuPercent: 8.2,
          gpuPercent: 97.4,
          gpuSource: "ioregistry-best-effort",
        },
      },
    }) as unknown as OrvletEngineMonitorView;
  assert.equal(gpuUtilizationLabel(withSample(true)), "97% (best effort)");
  assert.equal(gpuUtilizationLabel(withSample(false)), "Not reported");
  assert.equal(gpuUtilizationLabel(view), "Not reported");
  assert.equal(gpuUtilizationLabel(undefined), "Not reported");
  assert.doesNotMatch(TEMPERATURE_UNAVAILABLE_LABEL, /\d/u, "no temperature number");
});

test("the open HUD renders on the document body, outside an inert transparent workspace", async () => {
  closeEngineResourceHud();
  const dom = new JSDOM(
    "<!doctype html><html><body><div id='workspace' inert style='opacity:0'><div id='root'></div></div></body></html>",
    { url: "http://localhost", pretendToBeVisual: true },
  );
  const restore = installDom(dom);
  const root = createRoot(dom.window.document.getElementById("root")!);
  const services = {
    providerSettingsService: { getOrvletEngineMonitor: async () => view },
  } as unknown as IServiceAccessor;
  try {
    openEngineResourceHud(view);
    await act(async () => {
      root.render(
        <ServiceProvider services={services}>
          <EngineResourceHudHost />
        </ServiceProvider>,
      );
    });
    const hud = dom.window.document.querySelector("[data-testid='engine-resource-hud']");
    assert.ok(hud, "the HUD is rendered");
    assert.equal(hud.parentElement, dom.window.document.body);
    assert.equal(dom.window.document.getElementById("workspace")?.contains(hud), false);
  } finally {
    await act(async () => root.unmount());
    closeEngineResourceHud();
    dom.window.close();
    restore();
  }
});

test("Engine resource HUD surfaces read failure with a user-controlled retry", async () => {
  const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", {
    url: "http://localhost",
    pretendToBeVisual: true,
  });
  const restore = installDom(dom);
  const root = createRoot(dom.window.document.getElementById("root")!);
  let retryCount = 0;
  let closeCount = 0;
  try {
    await act(async () => {
      root.render(
        <EngineResourceHudPanel
          view={view}
          error="The monitor could not be read."
          onRetry={() => retryCount++}
          onClose={() => closeCount++}
        />,
      );
    });
    assert.match(
      dom.window.document.querySelector('[role="alert"]')?.textContent ?? "",
      /The monitor could not be read\./u,
    );
    await act(async () => {
      const retry = [...dom.window.document.querySelectorAll("button")].find((button) =>
        button.textContent?.includes("Retry"),
      );
      retry?.click();
    });
    assert.equal(retryCount, 1);
    await act(async () => {
      dom.window.document
        .querySelector<HTMLButtonElement>('[aria-label="Close resource HUD"]')
        ?.click();
    });
    assert.equal(closeCount, 1);
  } finally {
    await act(async () => root.unmount());
    dom.window.close();
    restore();
  }
});

test("Engine resource HUD visibility has one transient owner and discards updates after close", () => {
  let notifications = 0;
  const unsubscribe = subscribeEngineResourceHud(() => notifications++);
  try {
    openEngineResourceHud(view);
    assert.equal(getEngineResourceHudState().open, true);
    assert.equal(getEngineResourceHudState().view, view);
    updateEngineResourceHud(view);
    assert.equal(notifications, 1, "a duplicate reference does not publish a second state change");
    closeEngineResourceHud();
    updateEngineResourceHud(view);
    assert.deepEqual(getEngineResourceHudState(), { open: false });
    assert.equal(notifications, 2);
  } finally {
    closeEngineResourceHud();
    unsubscribe();
  }
});

test("Engine resource HUD toggle opens and closes the transient overlay", async () => {
  closeEngineResourceHud();
  const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", {
    url: "http://localhost",
    pretendToBeVisual: true,
  });
  const restore = installDom(dom);
  const root = createRoot(dom.window.document.getElementById("root")!);
  try {
    await act(async () => {
      root.render(<EngineResourceHudToggle view={view} />);
    });
    const toggle = () =>
      dom.window.document.querySelector<HTMLButtonElement>(
        "[data-testid='engine-resource-hud-toggle']",
      );
    assert.equal(toggle()?.textContent?.trim(), "Show floating HUD");
    await act(async () => toggle()?.click());
    assert.equal(getEngineResourceHudState().open, true);
    assert.equal(toggle()?.textContent?.trim(), "Hide floating HUD");
    await act(async () => toggle()?.click());
    assert.equal(getEngineResourceHudState().open, false);
    assert.equal(toggle()?.textContent?.trim(), "Show floating HUD");
  } finally {
    await act(async () => root.unmount());
    closeEngineResourceHud();
    dom.window.close();
    restore();
  }
});

test("Engine resource HUD reads the existing monitor only while open and the app window is visible", async () => {
  closeEngineResourceHud();
  const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", {
    url: "http://localhost",
    pretendToBeVisual: true,
  });
  const restore = installDom(dom);
  Object.defineProperty(dom.window.document, "visibilityState", {
    configurable: true,
    value: "hidden",
  });
  const root = createRoot(dom.window.document.getElementById("root")!);
  const readLimits: number[] = [];
  const services = {
    providerSettingsService: {
      getOrvletEngineMonitor: async (logLimit: number) => {
        readLimits.push(logLimit);
        const rate = readLimits.length === 1 ? 23.5 : 41.2;
        return {
          ...view,
          snapshot: {
            ...view.snapshot,
            metrics: {
              ...view.snapshot?.metrics,
              live: { ...view.snapshot?.metrics.live, tokensPerSecond: rate },
            },
          },
        } as OrvletEngineMonitorView;
      },
    },
  } as unknown as IServiceAccessor;
  try {
    openEngineResourceHud();
    await act(async () => {
      root.render(
        <ServiceProvider services={services}>
          <EngineResourceHudHost />
        </ServiceProvider>,
      );
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    assert.deepEqual(readLimits, [], "a hidden app window does not poll");

    await act(async () => {
      Object.defineProperty(dom.window.document, "visibilityState", {
        configurable: true,
        value: "visible",
      });
      dom.window.document.dispatchEvent(new dom.window.Event("visibilitychange"));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    assert.deepEqual(readLimits, [0], "the HUD requests monitor data only, without the log tail");
    assert.equal(valueFor(dom, "Generation rate"), "23.5 tok/s");

    await act(async () => new Promise((resolve) => setTimeout(resolve, 2_100)));
    assert.deepEqual(
      readLimits,
      [0, 0],
      "the visible HUD refreshes once after its two-second interval",
    );
    assert.equal(valueFor(dom, "Generation rate"), "41.2 tok/s");

    await act(async () => closeEngineResourceHud());
    await act(async () => new Promise((resolve) => setTimeout(resolve, 2_100)));
    assert.deepEqual(readLimits, [0, 0], "dismissing the HUD cancels its next read");
  } finally {
    await act(async () => root.unmount());
    closeEngineResourceHud();
    dom.window.close();
    restore();
  }
});
