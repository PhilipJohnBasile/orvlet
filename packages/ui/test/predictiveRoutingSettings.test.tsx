// specs/predictive-router-and-harness-rows1594-1596.md "Settings control". Run:
// pnpm exec tsx --tsconfig <abs>/packages/ui/tsconfig.json --test packages/ui/test/predictiveRoutingSettings.test.tsx
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
// The test runner compiles JSX with the classic runtime.
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { IModelSelectionService, PredictiveRoutingPolicy } from "@orvlet/services";
import { PredictiveRoutingSettings } from "../src/settings/model-provider-section/PredictiveRoutingSettings.js";

const flush = () => act(async () => { await new Promise((done) => setTimeout(done, 0)); });

function fakeService(initial: PredictiveRoutingPolicy, failSave = false) {
  const saved: PredictiveRoutingPolicy[] = [];
  let stored = initial;
  const service = {
    getPredictiveRouting: async () => stored,
    setPredictiveRouting: async (policy: PredictiveRoutingPolicy) => {
      if (failSave) throw new Error("Disk is full");
      saved.push(policy);
      stored = policy;
      return stored;
    },
  } as unknown as IModelSelectionService;
  return { service, saved };
}

async function mount(service: IModelSelectionService | null) {
  const element = testDom.window.document.createElement("div");
  testDom.window.document.body.append(element);
  const root = createRoot(element);
  await act(async () => root.render(<PredictiveRoutingSettings service={service} />));
  await flush();
  return { element, unmount: () => act(async () => root.unmount()) };
}
const byId = (element: Element, id: string) => element.querySelector<HTMLElement>(`[data-testid="${id}"]`);

test("shows the stored policy and saves the enable and local-only switches through the service", async () => {
  const { service, saved } = fakeService({ enabled: false, strategy: "cost_saving", localOnly: false });
  const { element, unmount } = await mount(service);
  try {
    assert.equal(byId(element, "predictive-routing-enabled")?.getAttribute("aria-checked"), "false");
    assert.match(byId(element, "predictive-routing-policy")?.textContent ?? "", /Lowest cost/);
    await act(async () => byId(element, "predictive-routing-enabled")!.click());
    await flush();
    assert.deepEqual(saved.at(-1), { enabled: true, strategy: "cost_saving", localOnly: false });
    await act(async () => byId(element, "predictive-routing-local-only")!.click());
    await flush();
    assert.deepEqual(saved.at(-1), { enabled: true, strategy: "cost_saving", localOnly: true });
    assert.equal(byId(element, "predictive-routing-enabled")?.getAttribute("aria-checked"), "true");
  } finally {
    await unmount();
  }
});

test("a failed save is shown and the switch keeps the stored value", async () => {
  const { service } = fakeService({ enabled: false, strategy: "balanced", localOnly: false }, true);
  const { element, unmount } = await mount(service);
  try {
    await act(async () => byId(element, "predictive-routing-enabled")!.click());
    await flush();
    assert.match(byId(element, "predictive-routing-error")?.textContent ?? "", /Disk is full/);
    assert.equal(byId(element, "predictive-routing-enabled")?.getAttribute("aria-checked"), "false");
  } finally {
    await unmount();
  }
});

test("without a Host connection the section says so instead of loading forever", async () => {
  const { element, unmount } = await mount(null);
  try {
    assert.match(element.textContent ?? "", /not available until the local Host is connected/);
  } finally {
    await unmount();
  }
});
