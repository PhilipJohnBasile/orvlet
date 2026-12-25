// Temporary signed-out sessions leave no tab-recovery trace (specs/browser-use.md,
// "Temporary signed-out sessions"): a tab whose guest runs in a temporary partition is never
// persisted, so an abrupt restart starts fresh instead of resurrecting its URL elsewhere.
// Run with: pnpm exec tsx --experimental-test-module-mocks --test tests/browser-temporary-recovery.test.ts
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mock, test } from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";

const guests = new Map<number, FakeGuest>();
let guestId = 1200;
class FakeGuest extends EventEmitter {
  readonly id = guestId++;
  attached = false;
  destroyed = false;
  session: object = {
    on() {},
    removeListener() {},
  };
  readonly debugger = {
    isAttached: () => this.attached,
    attach: () => {
      this.attached = true;
    },
    detach: () => {
      this.attached = false;
    },
    sendCommand: async (): Promise<Record<string, unknown>> => ({}),
    on() {},
    removeListener() {},
  };
  readonly navigationHistory = {
    canGoBack: () => false,
    canGoForward: () => false,
    goBack() {},
    goForward() {},
    getAllEntries: () => [],
    getActiveIndex: () => 0,
    restore: async () => {},
  };
  constructor() {
    super();
    guests.set(this.id, this);
  }
  getType() {
    return "webview";
  }
  isDestroyed() {
    return this.destroyed;
  }
  getURL() {
    return "http://127.0.0.1:9/private-page";
  }
  getTitle() {
    return "Private page";
  }
  async loadURL() {}
  async executeJavaScript() {
    return null;
  }
  hostWebContents = { getZoomFactor: () => 1 };
}

mock.module("electron", {
  namedExports: { webContents: { fromId: (id: number) => guests.get(id) } },
});
const { BrowserGuestManager } = await import(
  "../packages/desktop/src/main/browserView/browserGuestManager.js"
);

const owner = {
  windowId: 7,
  workspaceKey: "/work/app",
  sessionId: "task-1",
  browserId: "iab:temporary-recovery",
  browserGeneration: 1,
  clientMode: "desktop-continuous" as const,
};

function harness() {
  const upserted: string[] = [];
  const removed: string[] = [];
  const pageStates: string[] = [];
  const temporarySessions = new Set<object>();
  let manager: InstanceType<typeof BrowserGuestManager>;
  let requests = 0;
  manager = new BrowserGuestManager(
    undefined,
    1_000,
    () => {},
    (tabId, scope) => {
      const guest = new FakeGuest();
      if (pendingTemporary) guest.session = temporaryMarker;
      queueMicrotask(() => manager.attachGuest(tabId, guest.id, { ...scope, active: false }));
    },
    undefined,
    undefined,
    undefined,
    {
      prepare: async (input: { webContentsId: number }) => ({
        webContentsId: input.webContentsId,
        viewport: { width: 800, height: 600 },
        surfaceScale: 1,
        release() {},
      }),
    } as never,
    {
      now: () => 100,
      recoveryStore: {
        upsert: async (record: { tabId: string }) => {
          upserted.push(record.tabId);
        },
        upsertPageState: async (record: { tabId: string }) => {
          pageStates.push(record.tabId);
        },
        getPageState: async () => undefined,
        removePageState: async () => {},
        remove: async (tabId: string) => {
          removed.push(tabId);
        },
        listShells: async () => [],
      },
      isTemporaryGuestSession: (session: object) => temporarySessions.has(session),
    },
  );
  const temporaryMarker: object = {
    on() {},
    removeListener() {},
  };
  let pendingTemporary = false;
  return {
    manager,
    upserted,
    removed,
    pageStates,
    temporarySessions,
    temporaryMarker,
    async open() {
      const result = await manager.execute(
        { ...owner, requestId: `open-${++requests}` },
        { method: "newTab" },
      );
      assert.equal(result.ok, true, JSON.stringify(result));
      assert.ok(result.tab);
      for (let turn = 0; turn < 20; turn += 1) await nextTurn();
      return result.tab.tabId;
    },
    openTemporaryNext() {
      temporarySessions.add(temporaryMarker);
      pendingTemporary = true;
    },
    openOrdinaryNext() {
      pendingTemporary = false;
    },
    dispose() {
      manager.disposeAll();
      guests.clear();
    },
  };
}

test("a temporary session tab is never persisted; an ordinary tab is", async () => {
  const state = harness();
  try {
    state.openTemporaryNext();
    const tempTab = await state.open();
    state.openOrdinaryNext();
    const ordinaryTab = await state.open();
    // Tab creation persists a shell before any guest attaches; attaching the temporary guest
    // drops it again, and no later persist (viewport report here) ever stores the temp tab.
    assert.ok(
      state.removed.includes(tempTab),
      "any shell written before the temp guest attached is dropped",
    );
    await state.manager.updateViewportFromRenderer(tempTab, null, owner.windowId);
    await state.manager.updateViewportFromRenderer(ordinaryTab, null, owner.windowId);
    for (let turn = 0; turn < 20; turn += 1) await nextTurn();
    assert.equal(
      state.upserted.filter((tabId) => tabId === tempTab).length,
      1,
      "the temp tab shell is stored only at creation, never with a URL",
    );
    assert.ok(
      state.upserted.filter((tabId) => tabId === ordinaryTab).length >= 2,
      "the ordinary tab keeps persisting",
    );
    assert.deepEqual(state.pageStates, [], "no temp page state is stored");
  } finally {
    state.dispose();
  }
});
