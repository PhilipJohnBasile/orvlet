import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { IServiceAccessor } from "@orvlet/services";
import type { IPlatformService } from "@orvlet/shared";
import type { OrvletEngineBufferCacheClear, OrvletEngineWarmReceipt } from "@orvlet/shared/orvlet-engine";
import type { OrvletEngineMonitorSnapshot } from "@orvlet/shared/orvlet-engine-monitor";
import { ServiceProvider } from "../src/hooks/useServices.js";
import { PlatformProvider } from "../src/hooks/usePlatform.js";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { EngineMemoryControlsView } from "../src/settings/model-library/EngineMemoryControls.js";
import { EngineCacheWarm } from "../src/settings/model-library/EngineCacheWarm.js";
import { EngineCacheActions } from "../src/settings/model-library/EngineCacheActions.js";
import { useConfirmDialogStore } from "../src/store/confirmDialogStore.js";
import { EngineCacheCards } from "../src/settings/model-library/EngineCacheCards.js";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((accept, refuse) => { resolve = accept; reject = refuse; });
  return { promise, resolve, reject };
}
const container = () => testDom.window.document.getElementById("root")!;
const button = (text: string) => [...container().querySelectorAll("button")].find(item => item.textContent === text)!;
const clearResult = { deferred: false, status: {} } as OrvletEngineBufferCacheClear;
const receipt = { object: "orvlet.cache_warm", model: "test-model", partition: "old-partition", prompt_tokens: 4, cached_tokens: 0, kept_tokens: 4, output_tokens: 0 } as OrvletEngineWarmReceipt;
function input(element: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const prototype = element instanceof testDom.window.HTMLTextAreaElement ? testDom.window.HTMLTextAreaElement.prototype : testDom.window.HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(prototype, "value")!.set!.call(element, value);
  element.dispatchEvent(new testDom.window.Event("input", { bubbles: true }));
}

for (const completion of ["success", "failure"] as const) test(`memory clear drops ${completion} after its owner is replaced`, async () => {
  const first = deferred<OrvletEngineBufferCacheClear>(), second = deferred<OrvletEngineBufferCacheClear>();
  const root = createRoot(container());
  let changes = 0, firstCalls = 0;
  const render = (owner: object, clear: () => Promise<OrvletEngineBufferCacheClear>) => root.render(<EngineMemoryControlsView operationOwner={owner} saved={{}} ready running save={async () => {}} clear={clear} onChanged={() => { changes++; }} />);
  try {
    const owner = {};
    await act(async () => render(owner, async () => { firstCalls++; return first.promise; }));
    await act(async () => { button("Clear MLX buffer cache").click(); button("Clear MLX buffer cache").click(); });
    assert.equal(firstCalls, 1, "one pending action, even before React commits disabled state");
    await act(async () => render({}, async () => second.promise));
    await act(async () => button("Clear MLX buffer cache").click());
    await act(async () => { if (completion === "success") first.resolve(clearResult); else first.reject(Error("retired memory error")); });
    assert.equal(changes, 0);
    assert.match(container().textContent ?? "", /Waiting for the memory operation/u);
    assert.doesNotMatch(container().textContent ?? "", /Reusable MLX buffers cleared|retired memory error/u);
    await act(async () => second.resolve(clearResult));
    assert.equal(changes, 1);
    assert.match(container().textContent ?? "", /Reusable MLX buffers cleared/u);
  } finally { await act(async () => root.unmount()); }
});

for (const completion of ["success", "failure"] as const) test(`prompt warming drops ${completion} after provider replacement and admits once`, async () => {
  const first = deferred<OrvletEngineWarmReceipt>(), second = deferred<OrvletEngineWarmReceipt>();
  const root = createRoot(container());
  let changes = 0, firstCalls = 0;
  const servicesFor = (warm: () => Promise<OrvletEngineWarmReceipt>) => ({ providerSettingsService: { warmOrvletEngineCache: warm } }) as unknown as IServiceAccessor;
  const render = (services: IServiceAccessor) => root.render(<ServiceProvider services={services}><EngineCacheWarm model="test-model" running onChanged={() => { changes++; }} /></ServiceProvider>);
  try {
    await act(async () => render(servicesFor(async () => { firstCalls++; return first.promise; })));
    await act(async () => input(container().querySelector<HTMLTextAreaElement>('textarea[aria-label="Warm cache prompt"]')!, "user supplied prefix"));
    await act(async () => { button("Warm cache").click(); button("Warm cache").click(); });
    assert.equal(firstCalls, 1);
    await act(async () => render(servicesFor(async () => second.promise)));
    await act(async () => button("Warm cache").click());
    await act(async () => { if (completion === "success") first.resolve(receipt); else first.reject(Error("retired warm error")); });
    assert.equal(changes, 0);
    assert.ok(button("Warming…").disabled);
    assert.doesNotMatch(container().textContent ?? "", /old-partition|retired warm error/u);
    await act(async () => second.resolve({ ...receipt, partition: "current-partition" }));
    assert.equal(changes, 1);
    assert.match(container().textContent ?? "", /current-partition/u);
  } finally { await act(async () => root.unmount()); }
});

for (const action of ["clear", "persistence"] as const) test(`prompt-cache ${action} completion cannot update a replacement service`, async () => {
  const pending = deferred<void>();
  const root = createRoot(container());
  let changes = 0, calls = 0;
  const servicesFor = (old: boolean) => ({
    providerSettingsService: { clearOrvletEngineCache: async () => { if (old) { calls++; await pending.promise; } } },
    settingService: { get: async () => ({ orvletAutomaticPromptCachePersistence: false }), update: async () => { if (old) { calls++; await pending.promise; } } },
  }) as unknown as IServiceAccessor;
  const render = (services: IServiceAccessor) => root.render(<PlatformProvider platform={{} as IPlatformService}><ServiceProvider services={services}><OrvletIntlProvider><EngineCacheCards snapshot={{} as OrvletEngineMonitorSnapshot} running onChanged={() => { changes++; }} /></OrvletIntlProvider></ServiceProvider></PlatformProvider>);
  try {
    await act(async () => render(servicesFor(true)));
    const control = () => container().querySelector<HTMLButtonElement>(action === "clear" ? '[data-testid="engine-monitor-clear-cache"]' : '[data-testid="engine-automatic-prompt-cache-persistence"]')!;
    await act(async () => { control().click(); control().click(); });
    assert.equal(calls, 1);
    await act(async () => render(servicesFor(false)));
    await act(async () => pending.resolve());
    assert.equal(changes, 0);
    assert.equal(container().querySelector('[data-testid="engine-prompt-cache-notice"]') === null, true);
  } finally { await act(async () => root.unmount()); }
});

test("secure wipe awaits confirmation and cannot run from a retired Engine generation", async () => {
  const root = createRoot(container());
  const requests: unknown[] = [];
  const services = { providerSettingsService: {
    runOrvletEngineCacheAction: async (request: unknown) => {
      requests.push(request);
      return {
        object: "orvlet.cache_wipe",
        memory: { kept_entries_dropped: 1, zeroed_bytes: 128, skipped_shared: 0, skipped_noncontiguous: 0, skipped_in_use: 0, gguf_not_zeroed: 0 },
        disk: { verified_zero: 0, files: 1, shared: 0, failed: 1 },
      };
    },
  } } as unknown as IServiceAccessor;
  const render = (generation: number) => root.render(
    <ServiceProvider services={services}><EngineCacheActions generation={generation} onChanged={() => {}} /></ServiceProvider>,
  );
  const confirm = (value: boolean) => useConfirmDialogStore.getState().settleConfirmation(value);
  try {
    await act(async () => render(1));
    await act(async () => button("Secure wipe").click());
    assert.match(useConfirmDialogStore.getState().pendingRequest?.title ?? "", /Securely wipe/);
    assert.equal(requests.length, 0);
    await act(async () => render(2));
    await act(async () => confirm(true));
    assert.equal(requests.length, 0);
    await act(async () => button("Secure wipe").click());
    await act(async () => confirm(false));
    assert.equal(requests.length, 0);
    await act(async () => button("Secure wipe").click());
    await act(async () => confirm(true));
    assert.deepEqual(requests, [{ action: "wipe", generation: 2 }]);
    assert.match(container().querySelector('[role="alert"]')?.textContent ?? "", /Wipe incomplete/);
  } finally {
    await act(async () => { confirm(false); root.unmount(); });
  }
});
