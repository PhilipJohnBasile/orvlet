// Claiming a user tab waits for Main to attach its renderer guest before reporting success.
import assert from "node:assert/strict";
import { mock, test } from "node:test";

type Listener = (...args: unknown[]) => void;

const guests = new Map<number, FakeGuest>();

class FakeGuest {
  attached = false;
  private readonly listeners = new Map<string, Listener[]>();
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
    goBack: () => undefined,
    goForward: () => undefined,
    getAllEntries: () => [],
    getActiveIndex: () => 0,
    restore: async () => undefined,
  };
  readonly session = { on: () => undefined, removeListener: () => undefined };

  constructor(readonly id: number) {
    guests.set(id, this);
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
    return "https://example.test/page";
  }
  getTitle() {
    return "Example";
  }
  on(event: string, listener: Listener) {
    this.listeners.set(event, [...(this.listeners.get(event) ?? []), listener]);
  }
  once(event: string, listener: Listener) {
    const onceListener: Listener = (...args) => {
      this.removeListener(event, onceListener);
      listener(...args);
    };
    this.on(event, onceListener);
  }
  removeListener(event: string, listener: Listener) {
    this.listeners.set(
      event,
      (this.listeners.get(event) ?? []).filter((candidate) => candidate !== listener),
    );
  }
  stop() {}
  close() {}
  reload() {}
  async loadURL() {}
  async executeJavaScript() {
    return { width: 1280, height: 800 };
  }
  async capturePage() {
    return { toPNG: () => Buffer.alloc(0) };
  }
}

mock.module("electron", {
  namedExports: {
    webContents: { fromId: (id: number) => guests.get(id) },
  },
});

const { BrowserGuestManager } =
  await import("../packages/desktop/src/main/browserView/browserGuestManager.js");

test("claimTab retries a failed guest recovery and waits for the replacement guest", async () => {
  const context = {
    requestId: "claim-readiness",
    windowId: 8,
    browserId: "iab:claim-readiness",
    browserGeneration: 4,
    workspaceKey: "/workspace/app",
    sessionId: "task-1",
    clientMode: "desktop-continuous" as const,
  };
  const userGuest = new FakeGuest(801);
  let manager: InstanceType<typeof BrowserGuestManager>;
  let attachRequested = false;
  const delayedAttaches: Array<ReturnType<typeof setTimeout>> = [];
  manager = new BrowserGuestManager(undefined, 1_000, undefined, (tabId, owner) => {
    assert.equal(owner.browserId, context.browserId);
    attachRequested = true;
    delayedAttaches.push(setTimeout(() => {
      new FakeGuest(802);
      manager.attachGuest(tabId, 802, {
        windowId: context.windowId,
        workspaceKey: context.workspaceKey,
        sessionId: context.sessionId,
        active: true,
      });
    }, 40));
  });

  try {
    const tabId = "browser:user-tab";
    assert.equal(
      manager.attachGuest(tabId, userGuest.id, {
        windowId: context.windowId,
        workspaceKey: context.workspaceKey,
        sessionId: context.sessionId,
      }).ok,
      true,
    );
    const internals = manager as unknown as {
      guestRecoveryFlights: Map<string, Promise<unknown>>;
    };
    let resolveRecovery!: (guest: null) => void;
    const failedRecovery = new Promise<null>((resolve) => {
      resolveRecovery = resolve;
    });
    internals.guestRecoveryFlights.set(tabId, failedRecovery);
    void failedRecovery.then(() => {
      if (internals.guestRecoveryFlights.get(tabId) === failedRecovery) {
        internals.guestRecoveryFlights.delete(tabId);
      }
    });

    const startedAt = Date.now();
    const resultPromise = manager.execute(context, { method: "claimTab", tabId });
    setTimeout(() => resolveRecovery(null), 20);
    const result = await resultPromise;

    assert.equal(attachRequested, true, "claim asked the renderer to attach the guest");
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.tab?.tabId, tabId);
    assert.ok(Date.now() - startedAt >= 35, "claim did not return before the delayed guest attach");
  } finally {
    // A renderer attach still scheduled must not recreate the tab after the manager is gone.
    for (const timer of delayedAttaches) clearTimeout(timer);
    manager.disposeAll();
  }
});
