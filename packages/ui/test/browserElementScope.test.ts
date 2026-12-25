import assert from "node:assert/strict";
import test from "node:test";
import { act, createElement } from "react";
import { JSDOM } from "jsdom";
import { useBrowserElementScope } from "../src/browser-use/useBrowserElementScope.js";
import { useLiveCssTweaks } from "../src/browser-use/useLiveCssTweaks.js";
import { useWebElementPicker, type PickedWebElement } from "../src/hooks/useWebElementPicker.js";
import { buildLiveCssApplyScript, buildPagePinsScript } from "../src/lib/liveCss.js";
import { captureWebElementCrop } from "../src/lib/browserElementCrop.js";

function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>((done) => { resolve = done; }); return { promise, resolve }; }
async function harness<P, R>(useHook: (props: P) => R, initial: P) {
  const dom = new JSDOM("<div id='root'></div>", { url: "http://localhost" });
  const names = ["window", "document", "navigator", "HTMLElement", "CustomEvent", "IS_REACT_ACT_ENVIRONMENT"];
  const prior = new Map(names.map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
  for (const name of names) Object.defineProperty(globalThis, name, { configurable: true, writable: true, value: name === "IS_REACT_ACT_ENVIRONMENT" ? true : (dom.window as unknown as Record<string, unknown>)[name] });
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(document.getElementById("root")!);
  let result!: R;
  function Consumer({ input }: { input: P }) { result = useHook(input); return null; }
  const render = async (input: P) => { await act(async () => root.render(createElement(Consumer, { input }))); };
  await render(initial);
  return { get current() { return result; }, render, async close() { await act(async () => root.unmount()); dom.window.close(); for (const name of names) { const value = prior.get(name); if (value) Object.defineProperty(globalThis, name, value); else Reflect.deleteProperty(globalThis, name); } } };
}
function page(url: string) { return new JSDOM("<style>#target{color:blue}</style><button id='target'>Action</button>", { url, runScripts: "outside-only", pretendToBeVisual: true }); }
function picked(url: string): PickedWebElement { return { payload: { workspacePath: "/same", workspaceIdentity: "remote-A", pageUrl: url, pageTitle: "Fixture", tagName: "button", selector: "#target", capturedAt: 1, computedStyles: { color: "rgb(0, 0, 255)" } } }; }

test("CSS edits are URL+selector scoped; current-page send/reset preserve another page's edits", async () => {
  const one = "http://fixture.test/one", two = "http://fixture.test/two";
  let target = page(one), url = one;
  const executeJs = async (script: string) => target.window.eval(script);
  const props = () => ({ executeJs, pickElement: async () => picked(url), cancelPicking: async () => {}, pickPurpose: null, isReady: true, pageLoadCount: 1, currentUrl: url });
  const h = await harness(useLiveCssTweaks, props());
  const sent: any[] = [];
  window.addEventListener("orvlet:web-element-context-add-to-chat", (event) => sent.push((event as CustomEvent).detail));
  const color = () => target.window.getComputedStyle(target.window.document.querySelector("#target")!).color;
  try {
    await act(async () => h.current.selectElement());
    await act(async () => h.current.setProperty("#target", "color", "green"));
    assert.equal(color(), "rgb(0, 128, 0)");
    const staleSet = h.current.setProperty;
    target.window.close(); target = page(two); url = two; await h.render(props());
    assert.equal(color(), "rgb(0, 0, 255)"); assert.equal(h.current.edits.length, 0);
    await act(async () => staleSet("#target", "color", "orange"));
    await act(async () => h.current.selectElement());
    await act(async () => h.current.setProperty("#target", "color", "red"));
    assert.equal(color(), "rgb(255, 0, 0)");
    target.window.close(); target = page(one); url = one; await h.render(props());
    assert.equal(color(), "rgb(0, 128, 0)");
    assert.equal(h.current.sendChanges(), 1); assert.equal(sent[0].pageUrl, one); assert.equal(sent[0].cssChanges[0].after, "green");
    await act(async () => h.current.reset()); assert.equal(color(), "rgb(0, 0, 255)");
    target.window.close(); target = page(two); url = two; await h.render(props());
    assert.equal(color(), "rgb(255, 0, 0)");
    url = `${two}#anchor`; target.reconfigure({ url }); await h.render(props());
    assert.equal(h.current.edits.length, 1, "fragment is the same page");
  } finally { await h.close(); target.window.close(); }
});

test("queued CSS and comment scripts refuse a replacement document before mutating it", () => {
  const target = page("http://fixture.test/two");
  try {
    target.window.eval(buildLiveCssApplyScript("#target { color: green !important; }", "http://fixture.test/one"));
    target.window.eval(buildPagePinsScript([{ number: 1, selector: "#target" }], "http://fixture.test/one"));
    assert.equal(target.window.document.querySelector("[data-orvlet-live-css]"), null);
    assert.equal(target.window.document.querySelector("[data-orvlet-page-pins]"), null);
    target.window.eval(buildLiveCssApplyScript("#target { color: red !important; }", "http://fixture.test/two#hash"));
    assert.equal(target.window.getComputedStyle(target.window.document.querySelector("#target")!).color, "rgb(255, 0, 0)");
    target.window.eval(buildLiveCssApplyScript("", "http://fixture.test/one"));
    assert.ok(target.window.document.querySelector("[data-orvlet-live-css]"), "old page cleanup cannot remove the new page's edits");
  } finally { target.window.close(); }
});

test("signed pages keep CSS, comments and picked context on the display URL only", async () => {
  const signed = "orvlet-local-preview://" + "d".repeat(64) + "/" + encodeURIComponent("file:///tmp/Test%20site/") + "/index.html?v=1#x";
  const file = "file:///tmp/Test%20site/index.html?v=1";
  const target = page(signed);
  const h = await harness(() => useWebElementPicker({
    workspacePath: "/same",
    enabled: true,
    executeJs: async () => ({ status: "selected", element: { ...picked(signed).payload, pageTitle: signed } }),
  }), {});
  try {
    target.window.eval(buildLiveCssApplyScript("#target { color: green !important; }", file));
    assert.ok(target.window.document.querySelector("[data-orvlet-live-css]"));
    // tsx adds a helper to named closures. The production renderer is built without keepNames.
    target.window.eval("globalThis.__name = (fn) => fn");
    target.window.eval(buildPagePinsScript([{ number: 1, selector: "#target" }], file));
    assert.ok(target.window.document.querySelector("[data-orvlet-page-pins]"));
    target.window.eval(buildLiveCssApplyScript("", file.replace("v=1", "v=2")));
    assert.ok(target.window.document.querySelector("[data-orvlet-live-css]"));
    let item: PickedWebElement | null = null;
    await act(async () => { item = await h.current.pickElement("context"); });
    const payload = (item as PickedWebElement | null)?.payload;
    assert.equal(payload?.pageUrl, file + "#x");
    assert.doesNotMatch(JSON.stringify(payload), /orvlet-local-preview|d{64}/u);
  } finally { await h.close(); target.window.close(); }
});

test("scope epochs reject returning identities, hidden views and late picker results", async () => {
  const pending = deferred<unknown>();
  let activeScript = false;
  const h = await harness(({ key, enabled }: { key: string; enabled: boolean }) => {
    const scope = useBrowserElementScope(key, enabled);
    const picker = useWebElementPicker({ workspacePath: "/same", workspaceIdentity: key, enabled, captureValidity: scope.captureValidity,
      executeJs: async (script) => { if (script.includes("const picker = window.__orvletWebElementPicker")) return { status: "cancelled" }; activeScript = true; return pending.promise; } });
    return { ...scope, ...picker };
  }, { key: "remote-A:task-1:tab:document-1", enabled: true });
  const contexts: unknown[] = [];
  window.addEventListener("orvlet:web-element-context-add-to-chat", (event) => contexts.push((event as CustomEvent).detail));
  let run!: Promise<void>;
  try {
    const old = h.current.captureValidity();
    await act(async () => { run = h.current.startPicking(); }); assert.equal(activeScript, true);
    await h.render({ key: "remote-B:task-2:tab:document-1", enabled: true });
    await h.render({ key: "remote-A:task-1:tab:document-1", enabled: true });
    assert.equal(old(), false, "same-path return does not revive old scope");
    await act(async () => { pending.resolve({ status: "selected", element: picked("http://fixture.test/one").payload }); await run; });
    assert.equal(contexts.length, 0);
    const selected = h.current.captureValidity();
    await h.render({ key: "remote-A:task-1:tab:document-1", enabled: false }); assert.equal(selected(), false);
    await h.render({ key: "remote-A:task-1:tab:document-1", enabled: true });
    const next = h.current.captureValidity(); h.current.invalidate(); assert.equal(next(), false);
  } finally { await h.close(); }
});

test("crop checks scope before requesting capture and after a delayed native capture", async () => {
  const h = await harness(() => null, undefined);
  const capture = deferred<any>();
  let current = true, calls = 0;
  const options = { webviewElement: document.getElementById("root")!, element: { x: 0, y: 0, width: 100, height: 50 }, viewport: { width: 200, height: 200 }, fileName: "Element.png", isCurrent: () => current, platform: { captureWindowScreenshot: async () => { calls++; return capture.promise; } } };
  try {
    const early = captureWebElementCrop(options); current = false;
    assert.equal(await early, null); assert.equal(calls, 0);
    current = true;
    const late = captureWebElementCrop(options);
    await new Promise((resolve) => setTimeout(resolve, 180)); assert.equal(calls, 1);
    current = false; capture.resolve({ contentType: "image/png", dataBase64: "not-decoded-when-stale" });
    assert.equal(await late, null);
  } finally { await h.close(); }
});

test("context consumer rechecks validity after the picker promise resolves", async () => {
  let checks = 0, crops = 0;
  const h = await harness(() => useWebElementPicker({ workspacePath: "/same", captureValidity: () => () => ++checks < 3,
    executeJs: async () => ({ status: "selected", element: picked("http://fixture.test/one").payload }),
    onContextPicked: () => { crops++; } }), undefined);
  const contexts: unknown[] = [];
  window.addEventListener("orvlet:web-element-context-add-to-chat", (event) => contexts.push((event as CustomEvent).detail));
  try {
    await act(async () => h.current.startPicking());
    assert.equal(checks, 3); assert.equal(contexts.length, 0); assert.equal(crops, 0);
  } finally { await h.close(); }
});
