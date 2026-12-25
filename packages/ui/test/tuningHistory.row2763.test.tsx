// Row 2763 (specs/self-tuning-engine-row2763.md): the Tune for this Mac panel lists adopted, rejected and
// rolled-back engine changes from the Engine's history, newest first, and calls only the Host facade.
// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test --experimental-test-module-mocks packages/ui/test/tuningHistory.row2763.test.tsx
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test, { mock } from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";

Object.assign(globalThis, { React, localStorage: testDom.window.localStorage });
mock.module(new URL("../src/hooks/useSettingService.ts", import.meta.url), {
  namedExports: { useSettings: () => ({ settings: {}, update: async () => {} }) },
});
const { ModelTuningPanel } = await import("../src/settings/local-models/ModelTuningPanel.js");
const { TuningHistoryList } = await import("../src/settings/local-models/TuningHistoryList.js");
const { ServiceProvider } = await import("../src/hooks/useServices.js");
const { OrvletIntlProvider } = await import("../src/i18n/IntlProvider.js");

const entry = (id: string, verdict: "adopted" | "rejected" | "rolledBack", extra: Record<string, unknown> = {}) => ({
  id, at: `2026-10-3${id}T10:00:00Z`, knobs: { prefillChunk: 512 }, verdict, reason: `reason ${id}`,
  noisePercent: 1.5, currentHash: "a", candidateHash: "b", promptSetID: "set", ...extra,
});

test("the list shows every verdict newest first with gain, noise and reason", async () => {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  try {
    await act(async () => {
      root.render(<TuningHistoryList history={[entry("1", "adopted", { gainPercent: 12.5 }), entry("2", "rejected"), entry("3", "rolledBack")]} />);
    });
    const items = [...container.querySelectorAll("li")].map((li) => li.textContent ?? "");
    assert.equal(items.length, 3);
    assert.match(items[0]!, /^Rolled back: .*reason 3/);
    assert.match(items[1]!, /^Rejected: /);
    assert.match(items[2]!, /^Adopted: .*\+12\.5% speed \(noise 1\.5%\).*reason 1/);
    await act(async () => {
      root.render(
        <TuningHistoryList
          history={[
            entry("1", "adopted", { gainPercent: 14.2, knobs: {}, learnedResidencyPlan: "9f00a1b2c3d4e5f6" }),
            entry("2", "rolledBack", { knobs: {}, learnedResidencyPlan: "9f00a1b2c3d4e5f6" }),
          ]}
        />,
      );
    });
    const residencyItems = [...container.querySelectorAll("li")].map((li) => li.textContent ?? "");
    assert.match(residencyItems[0]!, /^Rolled back: learned expert residency \(9f00a1b2c3d4e5f6\)/);
    assert.match(residencyItems[1]!, /^Adopted: learned expert residency \(9f00a1b2c3d4e5f6\), \+14\.2% speed/);
    await act(async () => { root.render(<TuningHistoryList history={[]} />); });
    assert.equal(container.querySelector("[data-testid='orvlet-engine-tuning-history']"), null);
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

test("the panel starts a judged A/B with the chosen candidate and re-checks the adopted setting", async () => {
  const requests: Array<Record<string, unknown>> = [];
  const service = {
    async orvletEngineTuning(request: Record<string, unknown>) {
      requests.push(request);
      if (request.action === "history") return { history: [] };
      if (request.action === "sampling") return { sampling: [] };
      return { progress: { phase: "done", index: 3, total: 3, candidates: [], current: "A/B: applied", stage: "ab" } };
    },
  };
  const busy: boolean[] = [];
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  try {
    await act(async () => {
      root.render(
        <ServiceProvider services={{ providerSettingsService: service } as never}>
          <OrvletIntlProvider>
            <ModelTuningPanel model="library/mlx/m" disabled={false} onBusy={(value) => busy.push(value)} onError={(message) => assert.fail(message)} />
          </OrvletIntlProvider>
        </ServiceProvider>,
      );
    });
    assert.ok(container.querySelector('[data-testid="orvlet-engine-ab-run"]'), "the A/B button is offered");
    assert.ok(container.querySelector('[data-testid="orvlet-engine-ab-canary"]'), "the canary button is offered");
    await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="orvlet-engine-ab-run"]')!.click());
    assert.deepEqual(requests.find((r) => r.action === "ab"), { action: "ab", model: "library/mlx/m", candidate: "prompt-lookup" });
    assert.ok(busy.includes(true), "the panel reports the model busy while the A/B runs");
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
    await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="orvlet-engine-ab-canary"]')!.click());
    assert.deepEqual(requests.find((r) => r.action === "canary"), { action: "canary", model: "library/mlx/m" });
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

test("the panel reads the history through the provider service and renders it", async () => {
  const requests: Array<Record<string, unknown>> = [];
  const service = {
    async orvletEngineTuning(request: Record<string, unknown>) {
      requests.push(request);
      if (request.action === "history") return { history: [entry("1", "adopted", { gainPercent: 8 }), entry("2", "rejected")] };
      if (request.action === "sampling") return { sampling: [] };
      return { progress: { phase: "idle", index: 0, total: 0, candidates: [], profile: null } };
    },
  };
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  try {
    await act(async () => {
      root.render(
        <ServiceProvider services={{ providerSettingsService: service } as never}>
          <OrvletIntlProvider>
            <ModelTuningPanel model="library/mlx/m" disabled={false} onBusy={() => {}} onError={(message) => assert.fail(message)} />
          </OrvletIntlProvider>
        </ServiceProvider>,
      );
    });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
    assert.ok(requests.some((r) => r.action === "history" && r.model === "library/mlx/m"));
    assert.equal(container.querySelectorAll("[data-testid='orvlet-engine-tuning-history'] li").length, 2);
    assert.ok(container.querySelector("[data-testid='orvlet-engine-tuning-history-rejected']"));
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});
