import assert from "node:assert/strict";
import test from "node:test";
import { createElement, act } from "react";
import { JSDOM } from "jsdom";
import { useTurnBrief, type TurnBriefDispatch } from "../src/v4/useTurnBrief.js";

function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>((done) => { resolve = done; }); return { promise, resolve }; }
async function harness(dispatch: TurnBriefDispatch) {
  const dom = new JSDOM("<div id='root'></div>", { url: "http://localhost" });
  const names = ["window", "document", "navigator", "HTMLElement", "IS_REACT_ACT_ENVIRONMENT"];
  const prior = new Map(names.map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
  for (const name of names) Object.defineProperty(globalThis, name, { configurable: true, writable: true, value: name === "IS_REACT_ACT_ENVIRONMENT" ? true : (dom.window as unknown as Record<string, unknown>)[name] });
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(document.getElementById("root")!);
  let result!: ReturnType<typeof useTurnBrief>;
  function Consumer({ owner, identity }: { owner: TurnBriefDispatch; identity: string }) { result = useTurnBrief(owner, identity); return null; }
  const render = async (owner: TurnBriefDispatch, identity: string) => { await act(async () => root.render(createElement(Consumer, { owner, identity }))); };
  await render(dispatch, "remote-A:/same/path:task");
  return { get current() { return result; }, render, async close() { await act(async () => root.unmount()); dom.window.close(); for (const name of names) { const original = prior.get(name); if (original) Object.defineProperty(globalThis, name, original); else Reflect.deleteProperty(globalThis, name); } } };
}

test("rapid actions admit once; changing remote identity fences old ACK and cannot unlock a new action", async () => {
  const old = deferred<any>(), fresh = deferred<any>();
  let oldCalls = 0, newCalls = 0;
  const first: TurnBriefDispatch = async () => { oldCalls++; return old.promise; };
  const second: TurnBriefDispatch = async () => { newCalls++; return fresh.promise; };
  const h = await harness(first);
  try {
    let a!: Promise<void>, b!: Promise<void>;
    await act(async () => { a = h.current.run("setTurnBriefs", { enabled: true }); void h.current.run("setTurnBriefs", { enabled: false }); });
    assert.equal(oldCalls, 1);
    await h.render(second, "remote-B:/same/path:task");
    await act(async () => { b = h.current.run("setTurnBriefs", { enabled: true }); });
    await act(async () => { old.resolve({ status: "rejected", message: "Old owner failed" }); await a; });
    assert.equal(h.current.busy, true);
    assert.equal(h.current.error, undefined);
    await act(async () => h.current.run("setTurnBriefs", { enabled: false }));
    assert.equal(newCalls, 1);
    await act(async () => { fresh.resolve({ status: "accepted" }); await b; });
    assert.equal(h.current.busy, false);
  } finally { await h.close(); }
});
