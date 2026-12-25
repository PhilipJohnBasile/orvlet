import assert from "node:assert/strict";
import test, { after } from "node:test";
import { act, createElement, StrictMode } from "react";
import type { IPlatformService } from "@orvlet/shared";
import type { ChronicleStatus } from "@orvlet/shared/chronicle";
import { testDom } from "./domGlobals.js";
import { PlatformProvider } from "../src/hooks/usePlatform.js";
import { useChronicleStatus } from "../src/settings/ChronicleSettings.js";

after(() => testDom.window.close());

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((done, refuse) => { resolve = done; reject = refuse; });
  return { promise, resolve, reject };
}

function owner(duringRead?: () => void) {
  const reads: Array<ReturnType<typeof deferred<ChronicleStatus>>> = [];
  const callbacks: Array<(status: ChronicleStatus) => void> = [];
  const listeners = new Set<(status: ChronicleStatus) => void>();
  let unsubscribeCount = 0;
  const chronicle: NonNullable<IPlatformService["chronicle"]> = {
    getStatus() {
      const pending = deferred<ChronicleStatus>();
      reads.push(pending);
      duringRead?.();
      return pending.promise;
    },
    onStatusChanged(callback) {
      callbacks.push(callback);
      listeners.add(callback);
      return () => { unsubscribeCount++; listeners.delete(callback); };
    },
    async deleteAll() {},
  };
  return {
    chronicle, reads, callbacks,
    emit(status: ChronicleStatus) { for (const callback of listeners) callback(status); },
    get activeSubscriptions() { return listeners.size; },
    get unsubscribeCount() { return unsubscribeCount; },
  };
}

async function mount(chronicle?: IPlatformService["chronicle"], strict = false) {
  const { createRoot } = await import("react-dom/client");
  const container = testDom.window.document.createElement("div");
  testDom.window.document.body.append(container);
  const root = createRoot(container);
  function Consumer() {
    const status = useChronicleStatus();
    return createElement("output", null, JSON.stringify(status));
  }
  async function replace(next?: IPlatformService["chronicle"]) {
    const platform = { chronicle: next } as IPlatformService;
    const content = createElement(PlatformProvider, { platform, children: createElement(Consumer) });
    await act(async () => root.render(strict ? createElement(StrictMode, null, content) : content));
  }
  await replace(chronicle);
  return {
    replace,
    get status(): ChronicleStatus | null {
      return JSON.parse(container.querySelector("output")!.textContent!);
    },
    async close() { await act(async () => root.unmount()); container.remove(); },
  };
}

test("a platform without Chronicle starts unknown and can acquire a current provider", async () => {
  const source = owner();
  const view = await mount();
  try {
    assert.equal(view.status, null);
    await view.replace(source.chronicle);
    await act(async () => source.reads[0]!.resolve({ state: "off" }));
    assert.deepEqual(view.status, { state: "off" });
  } finally { await view.close(); }
});

test("recording event wins over a delayed initial off snapshot", async () => {
  const source = owner();
  const view = await mount(source.chronicle);
  try {
    await act(async () => source.emit({ state: "on", entriesToday: 1 }));
    assert.deepEqual(view.status, { state: "on", entriesToday: 1 });
    await act(async () => source.reads[0]!.resolve({ state: "off" }));
    assert.deepEqual(view.status, { state: "on", entriesToday: 1 });
  } finally { await view.close(); }
});

test("pause and permission events cannot be replaced by an old recording snapshot", async () => {
  for (const latest of [{ state: "off" }, { state: "permission-missing" }] as const) {
    const source = owner();
    const view = await mount(source.chronicle);
    try {
      await act(async () => source.emit(latest));
      await act(async () => source.reads[0]!.resolve({ state: "on", entriesToday: 2 }));
      assert.deepEqual(view.status, latest);
    } finally { await view.close(); }
  }
});

test("subscribe before requesting the snapshot so an event during the read is retained", async () => {
  const source = owner(() => source.emit({ state: "on", entriesToday: 3 }));
  const view = await mount(source.chronicle);
  try {
    await act(async () => source.reads[0]!.resolve({ state: "off" }));
    assert.deepEqual(view.status, { state: "on", entriesToday: 3 });
  } finally { await view.close(); }
});

test("without an event the initial snapshot loads, then later events continue updating", async () => {
  const source = owner();
  const view = await mount(source.chronicle);
  try {
    assert.equal(view.status, null);
    await act(async () => source.reads[0]!.resolve({ state: "off" }));
    assert.deepEqual(view.status, { state: "off" });
    await act(async () => source.emit({ state: "on", entriesToday: 4, lastCaptureAt: 123 }));
    assert.deepEqual(view.status, { state: "on", entriesToday: 4, lastCaptureAt: 123 });
    await act(async () => source.emit({ state: "off" }));
    assert.deepEqual(view.status, { state: "off" });
  } finally { await view.close(); }
});

test("failed initial snapshot stays unknown and still accepts a later live status", async () => {
  const source = owner();
  const view = await mount(source.chronicle);
  try {
    await act(async () => source.reads[0]!.reject(new Error("Status unavailable")));
    assert.equal(view.status, null);
    await act(async () => source.emit({ state: "permission-missing" }));
    assert.deepEqual(view.status, { state: "permission-missing" });
  } finally { await view.close(); }
});

test("platform replacement clears old display and fences its pending snapshot and queued callback", async () => {
  const previous = owner(), current = owner();
  const view = await mount(previous.chronicle);
  try {
    await act(async () => previous.emit({ state: "on", entriesToday: 5 }));
    await view.replace(current.chronicle);
    assert.equal(previous.unsubscribeCount, 1);
    assert.equal(previous.activeSubscriptions, 0);
    assert.equal(view.status, null);
    await act(async () => current.reads[0]!.resolve({ state: "permission-missing" }));
    await act(async () => {
      previous.reads[0]!.resolve({ state: "off" });
      previous.callbacks[0]!({ state: "on", entriesToday: 99 });
    });
    assert.deepEqual(view.status, { state: "permission-missing" });
    assert.equal(current.activeSubscriptions, 1);
  } finally { await view.close(); }
  assert.equal(current.unsubscribeCount, 1);
});

test("removing Chronicle clears its display and old callbacks cannot restore it", async () => {
  const source = owner();
  const view = await mount(source.chronicle);
  try {
    await act(async () => source.emit({ state: "on", entriesToday: 6 }));
    await view.replace();
    assert.equal(view.status, null);
    assert.equal(source.activeSubscriptions, 0);
    await act(async () => {
      source.reads[0]!.resolve({ state: "off" });
      source.callbacks[0]!({ state: "on", entriesToday: 99 });
    });
    assert.equal(view.status, null);
  } finally { await view.close(); }
  assert.equal(source.unsubscribeCount, 1);
});

test("StrictMode replay leaves one subscription and rejects the disposed lifetime's deliveries", async () => {
  const source = owner();
  const view = await mount(source.chronicle, true);
  try {
    assert.equal(source.reads.length, 2);
    assert.equal(source.callbacks.length, 2);
    assert.equal(source.unsubscribeCount, 1);
    assert.equal(source.activeSubscriptions, 1);
    await act(async () => source.emit({ state: "on", entriesToday: 7 }));
    await act(async () => {
      source.callbacks[0]!({ state: "off" });
      source.reads[0]!.resolve({ state: "off" });
      source.reads[1]!.resolve({ state: "off" });
    });
    assert.deepEqual(view.status, { state: "on", entriesToday: 7 });
  } finally { await view.close(); }
  assert.equal(source.activeSubscriptions, 0);
  assert.equal(source.unsubscribeCount, 2);
});

test("reusing a removed provider starts unknown and does not revive its old display or callbacks", async () => {
  const source = owner();
  const view = await mount(source.chronicle);
  try {
    await act(async () => source.emit({ state: "on", entriesToday: 8 }));
    await view.replace();
    await view.replace(source.chronicle);
    assert.equal(view.status, null);
    await act(async () => source.callbacks[0]!({ state: "on", entriesToday: 99 }));
    assert.equal(view.status, null);
    await act(async () => source.reads[1]!.resolve({ state: "off" }));
    assert.deepEqual(view.status, { state: "off" });
    assert.equal(source.activeSubscriptions, 1);
  } finally { await view.close(); }
  assert.equal(source.unsubscribeCount, 2);
});
