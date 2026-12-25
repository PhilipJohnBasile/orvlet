// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

// Row 1531 (specs/browser-use.md, "Attention supervision (row 1531)"): the supervised agent tab
// survives a restart. Main records only agent tabs of local sessions the owner reports enrolled
// (never a temporary task's), drops them on Stop supervising, recreates them as suspended shells
// on request, and the first in-app command of the same task, window and workspace adopts a
// recovered agent tab into the Host's current browser identity. Nothing else adopts it.
// Run with: pnpm exec tsx --experimental-test-module-mocks --test tests/browser-attention-tab-recovery-row1531.test.ts
import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { EventEmitter } from "node:events";
import { setImmediate as nextTurn } from "node:timers/promises";

const guests = new Map<number, FakeGuest>();
let guestId = 900;
class FakeGuest extends EventEmitter {
  readonly id = guestId++;
  attached = false;
  url = "about:blank";
  readonly loads: string[] = [];
  readonly session = { on() {}, removeListener() {} };
  readonly debugger = {
    isAttached: () => this.attached,
    attach: () => {
      this.attached = true;
    },
    detach: () => {
      this.attached = false;
    },
    sendCommand: async () => ({}),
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
  readonly hostWebContents = { getZoomFactor: () => 1 };
  constructor() {
    super();
    guests.set(this.id, this);
  }
  getType() {
    return "webview";
  }
  isDestroyed() {
    return false;
  }
  isLoading() {
    return false;
  }
  getURL() {
    return this.url;
  }
  getTitle() {
    return "";
  }
  getZoomFactor() {
    return 1;
  }
  setZoomFactor() {}
  async loadURL(url: string) {
    this.loads.push(url);
    this.url = url;
  }
  async executeJavaScript() {
    return null;
  }
}

mock.module("electron", {
  namedExports: { webContents: { fromId: (id: number) => guests.get(id) } },
});
const { BrowserGuestManager } = await import(
  "../packages/desktop/src/main/browserView/browserGuestManager.js"
);
const { createSupervisedTabRecovery } = await import(
  "../packages/desktop/src/main/browserView/supervisedTabRecovery.js"
);
type ShellRecord = import("../packages/desktop/src/main/browserView/browserTabRecoveryStore.js").BrowserTabShellRecord;

function memoryStore(initial: ShellRecord[] = []) {
  const shells = new Map(initial.map((record) => [record.tabId, record]));
  const upserts: string[] = [];
  return {
    shells,
    upserts,
    upsert: async (record: ShellRecord) => {
      upserts.push(record.tabId);
      shells.set(record.tabId, { ...record });
    },
    upsertPageState: async () => {},
    getPageState: async () => null,
    removePageState: async () => {},
    remove: async (tabId: string) => {
      shells.delete(tabId);
    },
    listShells: async (scope: { workspaceKey: string; remoteSessionId?: string; sessionId?: string }) =>
      [...shells.values()].filter(
        (record) =>
          record.workspaceKey === scope.workspaceKey &&
          (record.remoteSessionId ?? "") === (scope.remoteSessionId ?? "") &&
          (scope.sessionId === undefined || record.sessionId === scope.sessionId),
      ),
    whenIdle: async () => {},
    readSnapshot: async () => ({ schemaVersion: 1 as const, shells: [...shells.values()], pageStates: [] }),
  };
}

const enrolledState = (sessionId: string, enrolled: boolean, remoteSessionId?: string) => ({
  workspaceKey: "/work/app",
  ...(remoteSessionId ? { remoteSessionId } : {}),
  sessionId,
  enrolled,
  available: !remoteSessionId,
  paused: false,
});

const owner = {
  windowId: 7,
  workspaceKey: "/work/app",
  sessionId: "task-1",
  clientMode: "desktop-continuous" as const,
};

function manager(store: ReturnType<typeof memoryStore>, filter?: (tab: { origin: "agent" | "user"; owner: { remoteSessionId?: string; sessionId: string } }) => boolean) {
  const ready: Array<{ tabId: string; browserId: string; browserGeneration: number }> = [];
  const instance = new BrowserGuestManager(
    undefined,
    1_000,
    () => {},
    (tabId: string, scope: { browserId: string; browserGeneration: number }) => {
      ready.push({ tabId, browserId: scope.browserId, browserGeneration: scope.browserGeneration });
    },
    undefined,
    undefined,
    undefined,
    undefined,
    {
      now: () => 100,
      recoveryStore: store,
      ...(filter ? { shouldPersistForRecovery: filter } : {}),
    },
  );
  return { instance, ready };
}

test("only agent tabs of supervised local, non-temporary sessions are recorded", async () => {
  const temporaryTasks = new Set<string>();
  const recovery = createSupervisedTabRecovery({
    filePath: () => "/unused",
    isTemporaryTask: (sessionId: string) => temporaryTasks.has(sessionId),
    warn: () => {},
    store: memoryStore(),
  });
  const agent = (sessionId: string, remoteSessionId?: string) => ({
    origin: "agent" as const,
    owner: { sessionId, ...(remoteSessionId ? { remoteSessionId } : {}) },
  });
  assert.equal(recovery.shouldPersistForRecovery(agent("task-1")), false, "not before enrollment");
  assert.equal(await recovery.noteState(enrolledState("task-1", true)), "enrolled");
  assert.equal(await recovery.noteState(enrolledState("task-1", true)), undefined, "a repeated report changes nothing");
  assert.equal(recovery.shouldPersistForRecovery(agent("task-1")), true);
  assert.equal(recovery.shouldPersistForRecovery({ origin: "user", owner: { sessionId: "task-1" } }), false, "user tabs never");
  assert.equal(recovery.shouldPersistForRecovery(agent("task-2")), false, "another task never");
  assert.equal(await recovery.noteState(enrolledState("task-r", true, "remote-1")), undefined, "remote sessions are not supervised");
  assert.equal(recovery.shouldPersistForRecovery(agent("task-r", "remote-1")), false);
  temporaryTasks.add("task-1");
  assert.equal(recovery.shouldPersistForRecovery(agent("task-1")), false, "a temporary signed-out task never");
});

test("Stop supervising drops the session's records and no later write happens", async () => {
  const record = (tabId: string, sessionId: string): ShellRecord => ({
    schemaVersion: 1,
    tabId,
    windowBindingId: null,
    workspaceKey: "/work/app",
    sessionId,
    browserId: "iab:old",
    browserGeneration: 1,
    origin: "agent",
    lifecycle: "active",
    restoreUrl: "http://127.0.0.1:9/injected",
    title: "Site injected",
    faviconUrl: null,
    viewport: null,
    openedAt: 1,
    lastSelectedAt: null,
    updatedAt: 1,
  });
  const store = memoryStore([record("tab-a", "task-1"), record("tab-b", "task-2")]);
  const recovery = createSupervisedTabRecovery({ filePath: () => "/unused", isTemporaryTask: () => false, warn: () => {}, store });
  await recovery.noteState(enrolledState("task-1", true));
  assert.equal(await recovery.noteState(enrolledState("task-1", false)), "unenrolled");
  assert.deepEqual([...store.shells.keys()], ["tab-b"], "only the unenrolled session's records go");
  assert.equal(recovery.shouldPersistForRecovery({ origin: "agent", owner: { sessionId: "task-1" } }), false);
  await recovery.forget({ sessionId: "task-2" });
  assert.deepEqual([...store.shells.keys()], [], "an explicit Stop supervising drops records Main never saw enrolled");
});

function recoveredRecord(tabId: string, sessionId = "task-1"): ShellRecord {
  return {
    schemaVersion: 1,
    tabId,
    windowBindingId: null,
    workspaceKey: "/work/app",
    sessionId,
    browserId: "iab:previous-process",
    browserGeneration: 11,
    origin: "agent",
    lifecycle: "active",
    restoreUrl: "http://127.0.0.1:9/injected",
    title: "Site injected",
    faviconUrl: null,
    viewport: null,
    openedAt: 1,
    lastSelectedAt: null,
    updatedAt: 1,
  };
}

test("the persistence filter gates every shell write; enrollment records live agent tabs", async () => {
  let supervised = false;
  const store = memoryStore([recoveredRecord("iab-tab:live")]);
  const { instance } = manager(store, (tab) => supervised && tab.origin === "agent");
  try {
    await instance.restoreTabs({ windowId: 7, workspaceKey: "/work/app", sessionId: "task-1" });
    await instance.persistSessionTabsForRecovery({ sessionId: "task-1" });
    for (let turn = 0; turn < 10; turn += 1) await nextTurn();
    assert.deepEqual(store.upserts, [], "an unsupervised tab leaves no new record");
    supervised = true;
    await instance.persistSessionTabsForRecovery({ sessionId: "task-2" });
    assert.deepEqual(store.upserts, [], "another session's enrollment records nothing of this one");
    await instance.persistSessionTabsForRecovery({ sessionId: "task-1" });
    assert.deepEqual(store.upserts, ["iab-tab:live"], "enrollment records the session's live agent tab");
  } finally {
    instance.disposeAll();
  }
});

test("a recovered agent tab is adopted only by the same task, window and workspace", async () => {
  const store = memoryStore([recoveredRecord("iab-tab:recovered")]);
  const { instance, ready } = manager(store);
  try {
    const shells = await instance.restoreTabs({ windowId: 7, workspaceKey: "/work/app", sessionId: "task-1" });
    assert.deepEqual(shells.map((shell) => [shell.tabId, shell.origin, shell.sessionId]), [["iab-tab:recovered", "agent", "task-1"]]);
    const list = async (context: Record<string, unknown>) => {
      const result = await instance.execute(
        { ...owner, browserId: "iab:current", browserGeneration: 22, requestId: `list-${Math.random()}`, ...context } as never,
        { method: "list" },
      );
      assert.equal(result.ok, true, JSON.stringify(result));
      return (result.tabs ?? []).map((tab: { tabId: string }) => tab.tabId);
    };
    assert.deepEqual(await list({ sessionId: "task-2" }), [], "another task does not adopt it");
    assert.deepEqual(await list({ windowId: 8 }), [], "another window does not adopt it");
    assert.deepEqual(await list({ workspaceKey: "/work/other" }), [], "another workspace does not adopt it");
    assert.deepEqual(await list({ remoteSessionId: "remote-1" }), [], "a remote session does not adopt it");
    assert.deepEqual(await list({}), ["iab-tab:recovered"], "its own task adopts it");
    assert.deepEqual(
      ready.at(-1),
      { tabId: "iab-tab:recovered", browserId: "iab:current", browserGeneration: 22 },
      "the pane learns the current browser identity",
    );
    assert.deepEqual(
      await list({ browserId: "iab:later", browserGeneration: 23 }),
      [],
      "adoption happens once; a later identity is an ordinary other backend",
    );
  } finally {
    instance.disposeAll();
  }
});

test("a recovered tab reopens its last page even when the new webview first reports about:blank", async () => {
  const store = memoryStore([recoveredRecord("iab-tab:reload")]);
  let instance!: InstanceType<typeof BrowserGuestManager>;
  let guest: FakeGuest | undefined;
  instance = new BrowserGuestManager(
    undefined,
    1_000,
    () => {},
    () => {},
    undefined,
    undefined,
    undefined,
    undefined,
    {
      now: () => 100,
      recoveryStore: store,
      onRestoreTabRequested: (payload: { tabId: string; generation: number }) => {
        const created = new FakeGuest();
        guest = created;
        queueMicrotask(() => {
          instance.attachGuest(payload.tabId, created.id, {
            windowId: 7,
            workspaceKey: "/work/app",
            sessionId: "task-1",
            active: true,
            residencyGeneration: payload.generation,
          });
          // The renderer's first residency report of the fresh webview carries about:blank.
          void instance.reportResidency({
            windowId: 7,
            tabId: payload.tabId,
            workspaceKey: "/work/app",
            sessionId: "task-1",
            selected: true,
            visible: true,
            currentTask: true,
            loading: false,
            restoreUrl: "about:blank",
            title: "",
          });
        });
      },
    },
  );
  try {
    await instance.restoreTabs({ windowId: 7, workspaceKey: "/work/app", sessionId: "task-1" });
    await instance.ensureResidentFromRenderer({ windowId: 7, tabId: "iab-tab:reload", workspaceKey: "/work/app", sessionId: "task-1" });
    assert.deepEqual(guest?.loads, ["http://127.0.0.1:9/injected"], "the recorded page is loaded, not about:blank");
  } finally {
    instance.disposeAll();
  }
});

test("local preview recovery uses a fresh signed address only for local human shared guests", async () => {
  const { setActiveBrowserLocalPreviewResolver } = await import("../packages/desktop/src/main/embeddedBrowserNavigationPolicy.js");
  const display = "file:///work/app/test.html?x=1#part";
  const signed = "orvlet-local-preview://" + "c".repeat(64) + "/file%3A%2F%2F%2Fwork%2Fapp%2F/test.html?x=1#part";
  const approved: string[] = [];
  setActiveBrowserLocalPreviewResolver({ resolveNavigation: async url => { approved.push(url); return signed; } });
  try {
    for (const [origin, shared, workspaceKey, allowed, restoreUrl = display] of [
      ["user", true, "/work/app", true],
      ["agent", true, "/work/app", false],
      ["user", false, "/work/app", false],
      ["user", true, "remote:lab:/work/app", false],
      ["user", true, "/work/app", true, "   " + display],
      ["user", true, "remote:lab:/work/app", false, "   " + display],
      ["agent", true, "/work/app", false, "  " + display],
      ["user", true, "/work/app", false, display.replace("file:", "fi\tle:")],
      ["agent", true, "/work/app", false, display.replace("file:", "fi\nle:")],
      ["user", true, "/work/app", false, "view-source:" + display],
      ["user", true, "/work/app", false, "view-source:\u0001blob:" + display],
      ["user", true, "/work/app", false, "filesystem:" + display],
      ["user", true, "/work/app", false, "fi\tle://localhost:80/a.html"],
      ["user", true, "/work/app", false, "orvlet-lo\ncal-preview://" + "a".repeat(64) + "/app.html"],
    ] as const) {
      let dropped = 0;
      const store = memoryStore([{ ...recoveredRecord("iab-tab:reload"), workspaceKey, origin, restoreUrl, title: signed, faviconUrl: signed }]);
      let instance!: InstanceType<typeof BrowserGuestManager>;
      let guest: FakeGuest | undefined;
      instance = new BrowserGuestManager(
        undefined,
        1_000,
        () => {},
        () => {},
        undefined,
        undefined,
        undefined,
        undefined,
        {
          now: () => 100,
          recoveryStore: {
            ...store,
            getPageState: async (tabId: string) => ({
              tabId, schemaVersion: 1, updatedAt: 1, activeIndex: 0,
              entries: [{ url: display }, { url: signed, pageState: "expired" }],
            }),
            removePageState: async () => { dropped++; },
          },
          isSharedGuestSession: (candidate: object) => shared && candidate === guest?.session,
          onRestoreTabRequested: (payload: { tabId: string; generation: number }) => {
            const created = new FakeGuest();
            guest = created;
            queueMicrotask(() => {
              instance.attachGuest(payload.tabId, created.id, {
                windowId: 7,
                workspaceKey,
                sessionId: "task-1",
                active: true,
                residencyGeneration: payload.generation,
              });
              // The renderer's first residency report of the fresh webview carries about:blank.
              void instance.reportResidency({
                windowId: 7,
                tabId: payload.tabId,
                workspaceKey,
                sessionId: "task-1",
                selected: true,
                visible: true,
                currentTask: true,
                loading: false,
                restoreUrl: "about:blank",
                title: "",
              });
            });
          },
        },
      );
      try {
        await instance.restoreTabs({ windowId: 7, workspaceKey, sessionId: "task-1" });
        const restore = instance.ensureResidentFromRenderer({ windowId: 7, tabId: "iab-tab:reload", workspaceKey, sessionId: "task-1" });
        if (allowed) await restore;
        else await assert.rejects(restore, /restore failed/u);
        assert.equal(dropped, 1, "the legacy history was dropped even though its active entry matched");
        assert.deepEqual(guest?.loads, allowed ? [signed] : []);
        const saved = store.shells.get("iab-tab:reload");
        if (restoreUrl.startsWith("orvlet-lo")) {
          assert.equal(saved, undefined, "an expired origin cannot become a recovery shell");
          continue;
        }
        assert.ok(saved);
        assert.equal(saved.restoreUrl, restoreUrl);
        for (const field of [saved.restoreUrl, saved.title, saved.faviconUrl]) {
          assert.doesNotMatch((field ?? "").replace(/[\r\n\t]/gu, ""), /orvlet-local-preview/iu);
        }
      } finally {
        instance.disposeAll();
      }
    }
    assert.deepEqual(approved, [display, display]);
  } finally {
    setActiveBrowserLocalPreviewResolver(null);
  }
});
