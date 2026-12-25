import "./domGlobals.js";
import assert from "node:assert/strict";
import test, { mock } from "node:test";
import { createRequire } from "node:module";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { testDom } from "./domGlobals.js";
const contract = await import("../../shared/src/orvlet-engine.ts");
const sharedOrigin = createRequire(new URL("../package.json", import.meta.url)).resolve("@orvlet/shared/orvlet-engine");
mock.module(sharedOrigin, { namedExports: { ...contract } });
const { EngineMemoryControlsView, parseEngineMemoryDraft } = await import("../src/settings/model-library/EngineMemoryControls.js");
const empty = { orvletEngineMemoryLimitBytes: "", orvletEngineCacheLimitBytes: "", orvletEngineWiredLimitBytes: "" };
const button = (container: HTMLElement, text: string) => [...container.querySelectorAll("button")].find(b => b.textContent === text)!;

test("draft parser preserves explicit zero, blank removal and rejects fractional or out-of-range input", () => {
  assert.deepEqual(parseEngineMemoryDraft({ ...empty, orvletEngineCacheLimitBytes: "0" }), { orvletEngineMemoryLimitBytes: null, orvletEngineCacheLimitBytes: 0, orvletEngineWiredLimitBytes: null });
  for (const text of ["-1", "1.5", "invalid", "1048577"]) assert.throws(() => parseEngineMemoryDraft({ ...empty, orvletEngineCacheLimitBytes: text }));
  assert.throws(() => parseEngineMemoryDraft({ ...empty, orvletEngineMemoryLimitBytes: "255" }));
});

test("mounted controls save only explicitly, retain failed requests and show actual deferred disposition", async () => {
  const container = testDom.window.document.createElement("div");
  testDom.window.document.body.append(container);
  const root = createRoot(container);
  const saved: unknown[] = [];
  let clears = 0, refreshes = 0;
  const props = { saved: {}, ready: true, running: true, save: async (patch: unknown) => { saved.push(patch); throw Error("Rejected by Engine"); }, clear: async () => { clears++; return { deferred: true, status: {} as never }; }, onChanged: () => { refreshes++; } };
  try {
    await act(async () => root.render(<EngineMemoryControlsView {...props} />));
    assert.equal(button(container, "Save memory limits").disabled, true);
    const input = container.querySelector('input[aria-label="MLX buffer-cache limit (MiB)"]') as HTMLInputElement;
    await act(async () => {
      Object.getOwnPropertyDescriptor(testDom.window.HTMLInputElement.prototype, "value")!.set!.call(input, "0");
      input.dispatchEvent(new testDom.window.Event("input", { bubbles: true }));
      input.dispatchEvent(new testDom.window.Event("change", { bubbles: true }));
    });
    assert.equal(saved.length, 0);
    assert.equal(button(container, "Save memory limits").disabled, false);
    await act(async () => button(container, "Save memory limits").click());
    assert.equal(saved.length, 1);
    assert.equal((saved[0] as { orvletEngineCacheLimitBytes: number }).orvletEngineCacheLimitBytes, 0);
    assert.match(container.textContent!, /Rejected by Engine/);
    assert.equal(input.value, "0");
    assert.equal(refreshes, 0);
    await act(async () => button(container, "Clear MLX buffer cache").click());
    assert.equal(clears, 1);
    assert.equal(refreshes, 1);
    assert.match(container.textContent!, /deferred until the last resident MLX model/);
    await act(async () => root.render(<EngineMemoryControlsView {...props} running={false} />));
    assert.equal(button(container, "Clear MLX buffer cache").disabled, true);
    await act(async () => button(container, "Clear MLX buffer cache").click());
    assert.equal(clears, 1);
  } finally { await act(async () => root.unmount()); container.remove(); }
});


test("mounted edit preserves non-MiB saved caps exactly and sends only JSON-safe changed resets", async () => {
  const container = testDom.window.document.createElement("div");
  testDom.window.document.body.append(container);
  const root = createRoot(container);
  const prior = { orvletEngineMemoryLimitBytes: 268435457, orvletEngineCacheLimitBytes: 1, orvletEngineWiredLimitBytes: 268435459 };
  const patches: unknown[] = [];
  try {
    await act(async () => root.render(<EngineMemoryControlsView saved={prior} ready running={false}
      save={async patch => { patches.push(patch); }} clear={async () => { throw Error("No clear"); }} onChanged={() => {}} />));
    assert.equal(button(container, "Save memory limits").disabled, true);
    assert.equal(container.querySelector('[role="alert"]'), null);
    const input = container.querySelector('input[aria-label="MLX buffer-cache limit (MiB)"]') as HTMLInputElement;
    await act(async () => {
      Object.getOwnPropertyDescriptor(testDom.window.HTMLInputElement.prototype, "value")!.set!.call(input, "");
      input.dispatchEvent(new testDom.window.Event("input", { bubbles: true }));
      input.dispatchEvent(new testDom.window.Event("change", { bubbles: true }));
    });
    assert.equal(button(container, "Save memory limits").disabled, false);
    await act(async () => button(container, "Save memory limits").click());
    assert.deepEqual(patches, [{ orvletEngineCacheLimitBytes: null }]);
    const drafts = { orvletEngineMemoryLimitBytes: String(prior.orvletEngineMemoryLimitBytes / 1024 ** 2), orvletEngineCacheLimitBytes: "0", orvletEngineWiredLimitBytes: String(prior.orvletEngineWiredLimitBytes / 1024 ** 2) };
    const parsed = parseEngineMemoryDraft(drafts, prior);
    assert.equal(parsed.orvletEngineMemoryLimitBytes, prior.orvletEngineMemoryLimitBytes);
    assert.equal(parsed.orvletEngineWiredLimitBytes, prior.orvletEngineWiredLimitBytes);
    assert.equal(parsed.orvletEngineCacheLimitBytes, 0);
  } finally { await act(async () => root.unmount()); container.remove(); }
});
