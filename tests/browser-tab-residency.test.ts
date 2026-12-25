import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mock, test } from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { BrowserTabResidencyCoordinator } from "../packages/desktop/src/main/browserView/browserTabResidencyCoordinator.js";
import { selectBrowserTabLimitVictim, type BrowserTabResidencyCandidate } from "../packages/desktop/src/main/browserView/browserTabResidencyPolicy.js";

import { DesktopBrowserScreenshotSurfaceCoordinator } from "../packages/desktop/src/main/browserView/browserScreenshotSurfaceCoordinator.js";
import type { BrowserScreenshotSurfaceCoordinator } from "../packages/desktop/src/main/browserView/browserScreenshotSurfaceContracts.js";

const guests = new Map<number, FakeGuest>();
let guestId = 900;
class FakeGuest extends EventEmitter {
  readonly id = guestId++;
  attached = false;
  destroyed = false;
  readonly mainFrame = {} as never;
  readonly hostWebContents = { getZoomFactor: () => 1 };
  readonly session = { on() {}, removeListener() {} };
  readonly debugger = {
    isAttached: () => this.attached,
    attach: () => { this.attached = true; },
    detach: () => { this.attached = false; },
    sendCommand: async (_method: string): Promise<Record<string, unknown>> => ({}), on() {}, removeListener() {},
  };
  readonly navigationHistory = {
    canGoBack: () => false, canGoForward: () => false,
    goBack() {}, goForward() {}, getAllEntries: () => [], getActiveIndex: () => 0,
    restore: async () => {},
  };
  capture: () => Promise<{ toPNG(): Buffer }> = async () => ({ toPNG: () => Buffer.from("pixels") });
  constructor() { super(); guests.set(this.id, this); }
  getType() { return "webview"; }
  isDestroyed() { return this.destroyed; }
  isBeingCaptured() { return true; } // Playwright focus emulation also raises Chromium's aggregate count.
  isCurrentlyAudible() { return false; }
  isLoading() { return false; }
  getZoomFactor() { return 1; }
  setZoomFactor() {}
  getURL() { return "about:blank"; }
  getTitle() { return "Synthetic page"; }
  async loadURL() {}
  async executeJavaScript() { return { width: 1280, height: 720 }; }
  capturePage() { return this.capture(); }
  stop() {}
  reload() {}
  close() { this.destroyed = true; }
}

mock.module("electron", { namedExports: { webContents: { fromId: (id: number) => guests.get(id) } } });
const { BrowserGuestManager } = await import("../packages/desktop/src/main/browserView/browserGuestManager.js");

const owner = { windowId: 7, workspaceKey: "remote:project", remoteSessionId: "remote-1", sessionId: "task-1",
  browserId: "iab:residency", browserGeneration: 3, clientMode: "desktop-continuous" as const };
function harness(tabLimit = 32, surfaceCoordinator?: BrowserScreenshotSurfaceCoordinator, activeOnAttach = false) {
  const closed: string[] = [];
  const tabGuests = new Map<string, FakeGuest>();
  let now = 100;
  let manager: InstanceType<typeof BrowserGuestManager>;
  manager = new BrowserGuestManager(undefined, 1_000, tabId => closed.push(tabId), (tabId, scope) => {
    const guest = new FakeGuest(); tabGuests.set(tabId, guest);
    queueMicrotask(() => manager.attachGuest(tabId, guest.id, { ...scope, active: activeOnAttach }));
  }, undefined, undefined, undefined, surfaceCoordinator ?? {
    prepare: async (input) => ({ webContentsId: input.webContentsId, viewport: input.viewport, surfaceScale: 1, release() {} }),
  }, { tabLimit, now: () => ++now });
  const records = (manager as unknown as { residencyCoordinator: BrowserTabResidencyCoordinator }).residencyCoordinator;
  let requests = 0;
  return { manager, records, closed, tabGuests,
    async open() {
      const result = await manager.execute({ ...owner, requestId: `open-${++requests}` }, { method: "newTab" });
      assert.equal(result.ok, true, JSON.stringify(result)); assert.ok(result.tab);
      await records.whenIdle();
      return result.tab.tabId;
    },
    report(tabId: string, selected = false, visible = false) {
      return manager.reportResidency({ ...owner, tabId, selected, visible, currentTask: true, loading: false });
    },
    dispose() { manager.disposeAll(); for (const guest of tabGuests.values()) guests.delete(guest.id); },
  };
}

test("native focus emulation alone does not protect an otherwise idle browser", async () => {
  const state = harness();
  try {
    const tabId = await state.open();
    await state.report(tabId);
    assert.equal(state.records.get(tabId)?.captureActive, false);
  } finally { state.dispose(); }
});

test("the 33rd tab evicts the oldest unprotected tab, keeping the visible tab and the new tab", async () => {
  const state = harness();
  try {
    const tabs: string[] = [];
    for (let index = 0; index < 32; index += 1) {
      const tabId = await state.open(); tabs.push(tabId); await state.report(tabId);
    }
    await state.report(tabs[0]!, true, true);
    const newest = await state.open();
    assert.deepEqual(state.closed, [tabs[1]]);
    assert.ok(state.records.get(newest));
    assert.equal(state.records.list().length, 32);
  } finally { state.dispose(); }
});

test("a repeated guest attach cannot overwrite a renderer's hidden residency report", async () => {
  const state = harness();
  try {
    const tabId = await state.open();
    await state.report(tabId, true, false);
    assert.equal(state.manager.attachGuest(tabId, state.tabGuests.get(tabId)!.id, { ...owner, active: true }).ok, true);
    assert.equal(state.records.get(tabId)?.visible, false);
    assert.equal(state.records.get(tabId)?.selected, true);
  } finally { state.dispose(); }
});

test("a hidden native PiP frame remains protected after its preview lease closes, until native settlement", async () => {
  const state = harness();
  let resolveFrame!: (value: { toPNG(): Buffer }) => void;
  let started = false;
  const controller = new AbortController();
  let pending: Promise<Buffer | null> | undefined;
  try {
    const tabId = await state.open(); await state.report(tabId, true, true);
    const source = state.manager.resolvePictureInPictureSource({ ...owner, tabId }); assert.ok(source);
    state.manager.acquirePictureInPictureResidency(source, "preview");
    state.tabGuests.get(tabId)!.capture = () => { started = true; return new Promise(resolve => { resolveFrame = resolve; }); };
    pending = state.manager.capturePictureInPictureFrame(source, controller.signal);
    for (let attempt = 0; !started && attempt < 30; attempt += 1) await nextTurn();
    assert.equal(started, true);
    await state.report(tabId);
    controller.abort(); state.manager.releasePictureInPictureResidency(source, "preview");
    assert.equal(state.records.get(tabId)?.captureActive, true, "uncancellable native work still owns protection");
    resolveFrame({ toPNG: () => Buffer.from("late pixels") });
    assert.equal(await pending, null, "cancelled preview discards native pixels");
    assert.equal(state.records.get(tabId)?.captureActive, false, "settlement releases protection despite aggregate capture flag");
  } finally {
    controller.abort(); resolveFrame?.({ toPNG: () => Buffer.alloc(0) }); await pending; state.dispose();
  }
});

test("real protection reasons and window scope still exclude eviction candidates", () => {
  const base: BrowserTabResidencyCandidate = { tabId: "old", windowId: 1, sessionId: "task", residency: "live-background",
    guestAttached: true, openedAt: 1, lastActivityAt: 1, lastSelectedAt: null, preferred: false,
    currentTask: false, selected: false, visible: false, operationActive: false, captureActive: false,
    audible: false, mediaActive: false, loading: false, downloadActive: false };
  for (const key of ["selected", "visible", "operationActive", "captureActive", "audible", "mediaActive", "loading", "downloadActive"] as const) {
    const protectedTab = { ...base, [key]: true };
    assert.equal(selectBrowserTabLimitVictim([protectedTab, { ...base, tabId: "new", openedAt: 2, lastActivityAt: 2 }], { windowId: 1, tabLimit: 1 })?.tabId, "new", key);
  }
  assert.equal(selectBrowserTabLimitVictim([base, { ...base, windowId: 2, tabId: "other" }], { windowId: 1, tabLimit: 1 }), null);
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(finish => { resolve = finish; });
  return { promise, resolve };
}

test("cancelled preparation keeps pending surface probes resident until actual drain, then evicts", async () => {
  const drain = deferred<void>();
  let activityReleased = false;
  let prepareSent = false;
  const coordinator = new DesktopBrowserScreenshotSurfaceCoordinator({
    acquireActivity: () => ({ drained: drain.promise, release() { activityReleased = true; } }),
    sendPrepare: () => { prepareSent = true; return true; }, sendRelease() {},
  });
  const state = harness(2, coordinator, true);
  const abort = new AbortController();
  let pending: Promise<Buffer | null> | undefined;
  try {
    const tabId = await state.open(); await state.report(tabId, true, true);
    const source = state.manager.resolvePictureInPictureSource({ ...owner, tabId }); assert.ok(source);
    pending = state.manager.capturePictureInPictureFrame(source, abort.signal);
    for (let attempt = 0; !prepareSent && attempt < 30; attempt += 1) await nextTurn();
    assert.equal(prepareSent, true);
    await state.report(tabId);
    abort.abort(); assert.equal(await pending, null);
    assert.equal(activityReleased, true);
    assert.equal(state.records.get(tabId)?.captureActive, true, "prepare rejected, but its original native probe still owns protection");
    const second = await state.open(); await state.report(second, true, true);
    const third = await state.open(); await state.report(third, true, true);
    assert.deepEqual(state.closed, [], "pending probe and visible tabs are all protected");
    drain.resolve(); await nextTurn(); await state.records.whenIdle();
    assert.deepEqual(state.closed, [tabId], "drain settlement immediately rechecks the tab limit");
  } finally { abort.abort(); drain.resolve(); await pending; coordinator.dispose(); state.dispose(); }
});

test("capture errors release owned work and stale drain events cannot cross owner scope", async () => {
  let emit!: Parameters<NonNullable<BrowserScreenshotSurfaceCoordinator["subscribeCaptureActivity"]>>[0];
  let unsubscribed = false;
  const state = harness(32, {
    prepare: async input => ({ webContentsId: input.webContentsId, viewport: input.viewport, surfaceScale: 1, release() {} }),
    subscribeCaptureActivity(listener) { emit = listener; return () => { unsubscribed = true; }; },
  });
  const first = deferred<void>(); const second = deferred<void>();
  try {
    const tabId = await state.open(); await state.report(tabId, true, true);
    const source = state.manager.resolvePictureInPictureSource({ ...owner, tabId }); assert.ok(source);
    state.tabGuests.get(tabId)!.capture = async () => { throw new Error("native capture rejected"); };
    assert.equal(await state.manager.capturePictureInPictureFrame(source), null);
    assert.equal(state.records.get(tabId)?.captureActive, false);
    const activity = { windowId: owner.windowId, drained: first.promise,
      payload: { ...owner, tabId, requestId: "probe", webContentsId: state.tabGuests.get(tabId)!.id,
        viewport: { width: 1280, height: 720 }, timeoutMs: 1_000 } };
    for (const delta of [{ workspaceKey: "other" }, { remoteSessionId: "other" }, { sessionId: "other" }, { browserGeneration: 2 }, { browserId: "other" }, { webContentsId: -1 }]) {
      emit({ ...activity, payload: { ...activity.payload, ...delta } });
      assert.equal(state.records.get(tabId)?.captureActive, false, JSON.stringify(delta));
    }
    emit({ ...activity, windowId: owner.windowId + 1 });
    assert.equal(state.records.get(tabId)?.captureActive, false);
    emit(activity); emit({ ...activity, drained: second.promise });
    assert.equal(state.records.get(tabId)?.captureActive, true);
    first.resolve(); await nextTurn();
    assert.equal(state.records.get(tabId)?.captureActive, true, "old settlement cannot release newer work");
    second.resolve(); await nextTurn();
    assert.equal(state.records.get(tabId)?.captureActive, false);
  } finally { first.resolve(); second.resolve(); state.dispose(); }
  assert.equal(unsubscribed, true);
});

test("window destruction removes residency while late native drain settles harmlessly", async () => {
  const drain = deferred<void>();
  let acquired = false;
  const coordinator = new DesktopBrowserScreenshotSurfaceCoordinator({
    acquireActivity: () => { acquired = true; return { drained: drain.promise, release() {} }; },
    sendPrepare: () => true, sendRelease() {},
  });
  const state = harness(32, coordinator);
  let pending: Promise<Buffer | null> | undefined;
  try {
    const tabId = await state.open(); await state.report(tabId, true, true);
    const source = state.manager.resolvePictureInPictureSource({ ...owner, tabId }); assert.ok(source);
    pending = state.manager.capturePictureInPictureFrame(source);
    for (let attempt = 0; !acquired && attempt < 30; attempt += 1) await nextTurn();
    assert.equal(acquired, true);
    coordinator.handleWindowDestroyed(owner.windowId); state.manager.closeWindow(owner.windowId);
    assert.equal(await pending, null); assert.equal(state.records.get(tabId), null);
    drain.resolve(); await nextTurn(); assert.deepEqual(state.records.list(), []);
  } finally { drain.resolve(); coordinator.dispose(); await pending; state.dispose(); }
});

test("cancelled screenshot releases its request but protects the original CDP capture until settlement", async () => {
  const state = harness(); const capture = deferred<Record<string, unknown>>();
  let started = false;
  let pending: ReturnType<InstanceType<typeof BrowserGuestManager>["execute"]> | undefined;
  const context = { ...owner, requestId: "screenshot-drain" };
  try {
    const tabId = await state.open(); await state.report(tabId);
    state.tabGuests.get(tabId)!.debugger.sendCommand = async method => {
      if (method === "Page.captureScreenshot") { started = true; return capture.promise; }
      return {};
    };
    pending = state.manager.execute(context, { method: "screenshot", tabId });
    for (let attempt = 0; !started && attempt < 30; attempt += 1) await nextTurn();
    assert.equal(started, true);
    state.manager.endTurn(context);
    const result = await pending;
    assert.equal(result.ok, false); assert.equal(result.error?.code, "cancelled");
    assert.equal(state.records.get(tabId)?.operationActive, false);
    assert.equal(state.records.get(tabId)?.captureActive, true, "backend screenshot outlives its cancelled request");
    capture.resolve({ data: Buffer.from("late screenshot").toString("base64") }); await nextTurn();
    assert.equal(state.records.get(tabId)?.captureActive, false, "backend settlement refreshes residency");
  } finally { capture.resolve({ data: "" }); await pending; state.dispose(); }
});
