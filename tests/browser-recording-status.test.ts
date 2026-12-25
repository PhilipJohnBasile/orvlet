// Run with: pnpm exec tsx --test --experimental-test-module-mocks tests/browser-recording-status.test.ts
// In-app browser recording status (specs/browser-use.md, "Video recording status"): a recording
// that stops without the agent cancelling it says why. The browser guest manager runs for real;
// Electron's webContents is a fake guest and the screenshot surface coordinator is a stand-in that
// waits until it is aborted (the recording is still preparing when it is stopped). Also: a new tab
// is handed out only after its first document started, not while it has not begun loading.
import assert from "node:assert/strict";
import { mock, test } from "node:test";

type Listener = (...args: unknown[]) => void;
const guests = new Map<number, FakeGuest>();

class FakeGuest {
  attached = false;
  readonly listeners = new Map<string, Listener[]>();
  readonly hostWebContents = { getZoomFactor: () => 1 };
  readonly mainFrame = {} as never;
  readonly debugger = {
    isAttached: () => this.attached,
    attach: () => {
      this.attached = true;
    },
    detach: () => {
      this.attached = false;
    },
    sendCommand: async () => ({}),
    on: () => undefined,
    removeListener: () => undefined,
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
  removeListener() {}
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
  url = "http://localhost:4000/app";
  loading = false;
  getURL() {
    return this.url;
  }
  isLoading() {
    return this.loading;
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

const { BrowserGuestManager } = await import("../packages/desktop/src/main/browserView/browserGuestManager.js");

const flush = () => new Promise((resolve) => setTimeout(resolve, 10));

test("a recording stopped by the end of the turn reports why", async () => {
  new FakeGuest(401);
  const context = {
    requestId: "req-new",
    windowId: 4,
    browserId: "iab:recording",
    browserGeneration: 1,
    workspaceKey: "/work/app",
    sessionId: "session-recording",
    turnId: "turn-1",
    clientMode: "desktop-continuous" as const,
  };
  const prepared: string[] = [];
  // The surface stays "preparing" until the recording is aborted.
  const coordinator = {
    prepare: (input: { requestId: string; signal: AbortSignal }) => {
      prepared.push(input.requestId);
      return new Promise((_resolve, reject) => {
        input.signal.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
      });
    },
    handleReady() {},
    handleWindowDestroyed() {},
    dispose() {},
  };
  let manager: InstanceType<typeof BrowserGuestManager>;
  manager = new BrowserGuestManager(
    undefined,
    1_000,
    undefined,
    (tabId: string) => {
      setTimeout(() => {
        manager.attachGuest(tabId, 401, { windowId: 4, workspaceKey: "/work/app", sessionId: "session-recording", active: true });
      }, 0);
    },
    undefined,
    undefined,
    undefined,
    coordinator as never,
    { recording: { createRecorder: async () => ({ stop: async () => {}, cancel: async () => {} }) } } as never,
    undefined,
    60_000,
  );
  const created = await manager.execute(context, { method: "newTab" });
  assert.equal(created.ok, true, JSON.stringify(created));
  const tabId = created.tab?.tabId ?? "";
  const started = await manager.execute(
    { ...context, requestId: "req-rec" },
    { method: "recordingStart", tabId, options: { viewport: { width: 640, height: 360 }, fps: 10, maxDurationMs: 30_000, actions: [] } },
  );
  assert.equal(started.ok, true, JSON.stringify(started));
  const recordingId = started.recording?.id ?? "";
  for (let i = 0; i < 50 && prepared.length === 0; i += 1) await flush();
  assert.equal(prepared.length, 1, "the recording asked for a capture surface");
  const running = await manager.execute({ ...context, requestId: "req-s1" }, { method: "recordingStatus", tabId, recordingId });
  assert.equal(running.recording?.status, "running", JSON.stringify(running));

  manager.endTurn(context, "turn-1");
  await flush();
  const stopped = await manager.execute({ ...context, requestId: "req-s2" }, { method: "recordingStatus", tabId, recordingId });
  assert.equal(stopped.recording?.status, "cancelled", JSON.stringify(stopped));
  assert.equal(stopped.recording?.error, "turn ended", "the job says why it stopped");
  manager.disposeAll();
});

test("a new tab waits until its first document has started, not just until it is not loading", async () => {
  const guest = new FakeGuest(402);
  // Before about:blank starts, a guest has no URL and also reports that it is not loading.
  guest.url = "";
  guest.loading = false;
  const context = {
    requestId: "req-settle",
    windowId: 5,
    browserId: "iab:settle",
    browserGeneration: 1,
    workspaceKey: "/work/app",
    sessionId: "session-settle",
    turnId: "turn-1",
    clientMode: "desktop-continuous" as const,
  };
  let manager: InstanceType<typeof BrowserGuestManager>;
  manager = new BrowserGuestManager(undefined, 1_000, undefined, (tabId: string) => {
    setTimeout(() => {
      manager.attachGuest(tabId, 402, { windowId: 5, workspaceKey: "/work/app", sessionId: "session-settle", active: true });
    }, 0);
  });
  const started = Date.now();
  let startedLoadingAt = 0;
  setTimeout(() => {
    guest.url = "about:blank";
    guest.loading = true;
    startedLoadingAt = Date.now();
    setTimeout(() => {
      guest.loading = false;
    }, 100);
  }, 200);
  const created = await manager.execute(context, { method: "newTab" });
  assert.equal(created.ok, true, JSON.stringify(created));
  assert.ok(startedLoadingAt > 0, "newTab did not return before the first load began");
  assert.ok(Date.now() - startedLoadingAt >= 90, `newTab returned after that load finished (${Date.now() - started} ms)`);
  // Releases the tab's 60-second CDP idle timer, which would otherwise keep this file alive.
  manager.disposeAll();
});
