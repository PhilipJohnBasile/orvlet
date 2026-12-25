// Row 2599: a pending JavaScript dialog holds the CDP session open. The command-level idle
// release must not detach while pendingDialogs holds the tab — detaching dismisses the dialog
// (confirm() reads false) before handleDialog can answer it. After the dialog is handled, the
// idle release works again.
// Run with: pnpm exec tsx --test --experimental-test-module-mocks tests/browser-dialog-idle-release.row2599.test.ts
import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

const guests = new Map<number, FakeGuest>();

type Listener = (...args: unknown[]) => void;

class FakeGuest {
  attached = false;
  detachCalls = 0;
  readonly listeners = new Map<string, Listener[]>();
  readonly cdpListeners: Array<(event: unknown, method: string, params: unknown) => void> = [];
  readonly sent: string[] = [];
  readonly hostWebContents = { getZoomFactor: () => 1 };
  readonly mainFrame = {} as never;
  readonly debugger = {
    isAttached: () => this.attached,
    attach: () => {
      this.attached = true;
    },
    detach: () => {
      this.detachCalls += 1;
      this.attached = false;
    },
    sendCommand: async (method: string) => {
      if (!this.attached) throw new Error("debugger is not attached");
      this.sent.push(method);
      return {};
    },
    on: (
      _event: "message",
      listener: (event: unknown, method: string, params: unknown) => void,
    ) => {
      this.cdpListeners.push(listener);
    },
    removeListener: (
      _event: "message",
      listener: (event: unknown, method: string, params: unknown) => void,
    ) => {
      const index = this.cdpListeners.indexOf(listener);
      if (index >= 0) this.cdpListeners.splice(index, 1);
    },
  };
  readonly navigationHistory = {
    canGoBack: () => false,
    canGoForward: () => false,
    goBack() {},
    goForward() {},
    getAllEntries: () => [],
    getActiveIndex: () => 0,
    restore: async () => undefined,
  };
  readonly session = { on() {}, removeListener() {} };

  constructor(readonly id: number) {
    guests.set(id, this);
  }
  on(event: string, listener: Listener) {
    this.listeners.set(event, [...(this.listeners.get(event) ?? []), listener]);
  }
  removeListener(event: string, listener: Listener) {
    this.listeners.set(
      event,
      (this.listeners.get(event) ?? []).filter((candidate) => candidate !== listener),
    );
  }
  emit(event: string, ...args: unknown[]) {
    for (const listener of this.listeners.get(event) ?? []) listener(...args);
  }
  cdp(method: string, params: unknown) {
    for (const listener of this.cdpListeners.slice()) listener({}, method, params);
  }
  getType() {
    return "webview";
  }
  isDestroyed() {
    return false;
  }
  getZoomFactor() {
    return 1;
  }
  setZoomFactor() {}
  getURL() {
    return "http://localhost:4000/app";
  }
  getTitle() {
    return "App";
  }
  once() {}
  stop() {}
  close() {}
  reload() {}
  async loadURL() {}
  async capturePage() {
    return { toPNG: () => Buffer.alloc(0) };
  }
  async executeJavaScript() {
    return { width: 1200, height: 800 };
  }
}

mock.module("electron", {
  namedExports: {
    webContents: { fromId: (id: number) => guests.get(id) },
  },
});

const { BrowserGuestManager } =
  await import("../packages/desktop/src/main/browserView/browserGuestManager.js");

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
const IDLE_MS = 200;

test("the CDP idle release is skipped while a JavaScript dialog pends, and resumes after it is handled", async () => {
  const guest = new FakeGuest(401);
  const context = {
    requestId: "req-new",
    windowId: 4,
    browserId: "iab:test",
    browserGeneration: 1,
    workspaceKey: "/work/app",
    sessionId: "session-dialog",
    clientMode: "desktop-continuous" as const,
  };
  let manager: InstanceType<typeof BrowserGuestManager>;
  manager = new BrowserGuestManager(
    undefined,
    1_000,
    undefined,
    (tabId: string) => {
      setTimeout(() => {
        manager.attachGuest(tabId, 401, {
          windowId: 4,
          workspaceKey: "/work/app",
          sessionId: "session-dialog",
          active: true,
        });
      }, 0);
    },
    undefined,
    undefined,
    undefined,
    undefined,
    {},
    undefined,
    IDLE_MS,
  );
  try {
    const created = await manager.execute(context, { method: "newTab" });
    assert.equal(created.ok, true, JSON.stringify(created));
    const tabId = created.tab?.tabId ?? "";
    await flush();
    assert.equal(guest.attached, true, "CDP is attached after the tab's first commands");

    // The page opens a confirm; Main's tracker records it as pending for this tab.
    guest.cdp("Page.javascriptDialogOpening", { type: "confirm", message: "Row 2599 confirm?" });
    const seen = await manager.execute(
      { ...context, requestId: "req-get-dialog" },
      { method: "getDialog", tabId },
    );
    assert.equal(seen.ok, true, JSON.stringify(seen));
    assert.equal(seen.dialog?.type, "confirm");

    // Well past the idle-release delay: the session must still be attached for the dialog.
    await delay(IDLE_MS * 3);
    assert.equal(guest.attached, true, "idle release must not detach while a dialog pends");
    assert.equal(guest.detachCalls, 0);

    const handled = await manager.execute(
      { ...context, requestId: "req-handle" },
      { method: "handleDialog", tabId, accept: true },
    );
    assert.equal(handled.ok, true, JSON.stringify(handled));
    assert.ok(guest.sent.includes("Page.handleJavaScriptDialog"));
    const after = await manager.execute(
      { ...context, requestId: "req-get-dialog-2" },
      { method: "getDialog", tabId },
    );
    assert.equal(after.dialog, null, "the handled dialog no longer pends");

    // With nothing pending, the idle release detaches again.
    await delay(IDLE_MS * 3);
    assert.equal(guest.attached, false, "idle release resumes once the dialog is handled");
  } finally {
    manager.disposeAll();
  }
});
