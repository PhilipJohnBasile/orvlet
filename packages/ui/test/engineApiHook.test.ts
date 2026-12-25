import assert from "node:assert/strict";
import test from "node:test";
import { createElement, act } from "react";
import { JSDOM } from "jsdom";
import { setTimeout as delay } from "node:timers/promises";
import type { OrvletEngineApiRunning, OrvletEngineApiKey } from "@orvlet/shared/orvlet-engine-api";
import { useEngineApi } from "../src/settings/engine-api/useEngineApi.js";

const view: OrvletEngineApiRunning = { process: "running", epoch: "00000000-0000-4000-8000-000000000001", generation: 1,
  origin: "http://127.0.0.1:43123", version: "test", protocols: ["openai"], health: true,
  capabilities: ["openai-chat"], models: [{ id: "chat", capabilities: ["chat"] }] };
const key = (epoch = view.epoch): OrvletEngineApiKey => ({ epoch, token: "a".repeat(64) });
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>((done) => { resolve = done; }); return { promise, resolve }; }
type Service = Parameters<typeof useEngineApi>[0];

async function harness(service: Service, write = async (_text: string) => {}) {
  const dom = new JSDOM("<div id='root'></div>", { url: "http://localhost", pretendToBeVisual: true });
  const names = ["window", "document", "navigator", "HTMLElement", "IS_REACT_ACT_ENVIRONMENT"];
  const prior = new Map(names.map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
  for (const name of names) Object.defineProperty(globalThis, name, { configurable: true, writable: true,
    value: name === "IS_REACT_ACT_ENVIRONMENT" ? true : (dom.window as unknown as Record<string, unknown>)[name] });
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(dom.window.document.getElementById("root")!);
  let result!: ReturnType<typeof useEngineApi>;
  function Consumer({ owner }: { owner: Service }) { result = useEngineApi(owner, { writeClipboardText: write }); return null; }
  await act(async () => root.render(createElement(Consumer, { owner: service })));
  return {
    get current() { return result; },
    async replace(owner: Service) { await act(async () => root.render(createElement(Consumer, { owner }))); },
    async visibility(value: "hidden" | "visible") { await act(async () => {
      Object.defineProperty(dom.window.document, "visibilityState", { configurable: true, value });
      dom.window.document.dispatchEvent(new dom.window.Event("visibilitychange"));
    }); },
    async close() { await act(async () => root.unmount()); dom.window.close(); for (const name of names) {
      const descriptor = prior.get(name); if (descriptor) Object.defineProperty(globalThis, name, descriptor); else Reflect.deleteProperty(globalThis, name);
    } },
  };
}

test("rapid key actions admit once before rerender and visibility clears transient credentials", async () => {
  const pending = deferred<OrvletEngineApiKey>(); let reveals = 0; const copied: string[] = [];
  const h = await harness({ getOrvletEngineApiSnapshot: async () => view,
    revealOrvletEngineApiKey: async () => { reveals++; return pending.promise; } }, async (text) => { copied.push(text); });
  try {
    let first!: Promise<void>, second!: Promise<void>;
    await act(async () => { first = h.current.revealKey(false); second = h.current.revealKey(true); });
    assert.equal(reveals, 1); assert.equal(h.current.busy, true);
    await act(async () => { pending.resolve(key()); await Promise.all([first, second]); });
    assert.equal(h.current.secret, key().token); assert.deepEqual(copied, []); assert.equal(h.current.busy, false);
    await h.visibility("hidden"); assert.equal(h.current.secret, null); assert.equal(h.current.view, undefined);
    await h.visibility("visible"); assert.equal(h.current.view?.process, "running");
    await act(async () => h.current.copySnippet(() => "safe env example"));
    assert.deepEqual(copied, ["safe env example"]);
  } finally { await h.close(); }
});

test("late old-service key cannot reveal, copy or unlock a newer admitted action", async () => {
  const old = deferred<OrvletEngineApiKey>(), fresh = deferred<OrvletEngineApiKey>(); const copied: string[] = [];
  const nextView = { ...view, epoch: "00000000-0000-4000-8000-000000000002", generation: 2 };
  let nextReveals = 0;
  const h = await harness({ getOrvletEngineApiSnapshot: async () => view, revealOrvletEngineApiKey: () => old.promise }, async (text) => { copied.push(text); });
  try {
    let first!: Promise<void>, second!: Promise<void>;
    await act(async () => { first = h.current.revealKey(true); });
    await h.replace({ getOrvletEngineApiSnapshot: async () => nextView, revealOrvletEngineApiKey: () => { nextReveals++; return fresh.promise; } });
    await act(async () => { second = h.current.revealKey(false); });
    await act(async () => { old.resolve(key()); await first; });
    assert.equal(h.current.busy, true); assert.deepEqual(copied, []); assert.equal(h.current.secret, null);
    await act(async () => h.current.revealKey(true)); assert.equal(nextReveals, 1);
    await act(async () => { fresh.resolve(key(nextView.epoch)); await second; });
    assert.equal(h.current.secret, key().token); assert.equal(h.current.busy, false);
  } finally { await h.close(); }
});

test("hidden-page late key is discarded and epoch replacement never copies stale credentials", async () => {
  const pending = deferred<OrvletEngineApiKey>(); const copied: string[] = []; let snapshot = view;
  const h = await harness({ getOrvletEngineApiSnapshot: async () => snapshot, revealOrvletEngineApiKey: () => pending.promise }, async (text) => { copied.push(text); });
  try {
    let operation!: Promise<void>;
    await act(async () => { operation = h.current.revealKey(true); });
    await h.visibility("hidden");
    await act(async () => { pending.resolve(key()); await operation; });
    assert.deepEqual(copied, []); assert.equal(h.current.secret, null);
    await h.visibility("visible");
    snapshot = { ...view, epoch: "00000000-0000-4000-8000-000000000002" };
    await act(async () => h.current.revealKey(true));
    assert.deepEqual(copied, []); assert.equal(h.current.secret, null);
    assert.equal(h.current.view?.process === "running" && h.current.view.epoch, snapshot.epoch);
  } finally { await h.close(); }
});

test("poll and explicit action share one in-flight read; clipboard failure stops polling until Retry", async () => {
  let reads = 0; const pending = deferred<OrvletEngineApiRunning>(); let refuse = true;
  const h = await harness({ getOrvletEngineApiSnapshot: async () => { reads++; return reads === 2 ? pending.promise : view; },
    revealOrvletEngineApiKey: async () => key() }, async () => { if (refuse) throw new Error("Clipboard refused"); });
  try {
    await act(async () => delay(2_050)); assert.equal(reads, 2);
    let action!: Promise<void>;
    await act(async () => { action = h.current.copySnippet(() => "safe env example"); });
    assert.equal(reads, 2);
    await act(async () => { pending.resolve(view); await action; });
    assert.match(h.current.error ?? "", /Clipboard refused/); assert.equal(h.current.view, undefined);
    const before = reads;
    await act(async () => delay(2_050)); assert.equal(reads, before);
    refuse = false;
    await act(async () => h.current.retry()); assert.equal(h.current.error, null); assert.equal(h.current.view?.process, "running");
    await act(async () => h.current.copySnippet(() => "safe env example")); assert.equal(h.current.copied, "Example copied");
  } finally { await h.close(); }
});

test("a failed poll invalidates a pending key before React effect cleanup can run", async () => {
  let reads = 0; const pendingKey = deferred<OrvletEngineApiKey>(); const copied: string[] = [];
  let rejectPoll!: (failure: Error) => void;
  const blockedPoll = new Promise<OrvletEngineApiRunning>((_resolve, reject) => { rejectPoll = reject; });
  const h = await harness({ getOrvletEngineApiSnapshot: async () => { reads++; return reads === 3 ? blockedPoll : view; },
    revealOrvletEngineApiKey: () => pendingKey.promise }, async (text) => { copied.push(text); });
  try {
    let action!: Promise<void>;
    await act(async () => { action = h.current.revealKey(true); });
    assert.equal(reads, 2);
    await act(async () => delay(2_050)); assert.equal(reads, 3);
    await act(async () => {
      rejectPoll(new Error("Listener stopped"));
      // Keep both completions inside one React batch: failure must fence synchronously.
      await delay(0);
      pendingKey.resolve(key()); await action;
    });
    assert.equal(reads, 3); assert.deepEqual(copied, []);
    assert.match(h.current.error ?? "", /Listener stopped/); assert.equal(h.current.secret, null);
  } finally { await h.close(); }
});

test("rotation clears a revealed key immediately and refreshes the credential only against the new epoch", async () => {
  const pending = deferred<OrvletEngineApiRunning>();
  const next = { ...view, epoch: "00000000-0000-4000-8000-000000000002" };
  let running = view;
  let confirmed: string | undefined;
  const h = await harness({
    getOrvletEngineApiSnapshot: async () => running,
    revealOrvletEngineApiKey: async (epoch) => ({ epoch, token: (epoch === view.epoch ? "a" : "b").repeat(64) }),
    rotateOrvletEngineApiKey: (epoch) => { confirmed = epoch; return pending.promise; },
  });
  try {
    await act(async () => { await h.current.revealKey(false); });
    assert.equal(h.current.secret, "a".repeat(64));
    let rotation!: Promise<void>;
    await act(async () => { rotation = h.current.rotateKey(view.epoch); });
    assert.equal(confirmed, view.epoch);
    assert.equal(h.current.secret, null);
    await act(async () => { running = next; pending.resolve(next); await rotation; });
    assert.deepEqual(h.current.view, next);
    assert.equal(h.current.secret, "b".repeat(64));
    assert.equal(h.current.copied, "Loopback key rotated");
  } finally { await h.close(); }
});
