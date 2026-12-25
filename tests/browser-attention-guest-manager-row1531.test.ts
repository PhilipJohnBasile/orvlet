// Row 1531 (specs/browser-use.md, "Attention supervision"), through the real BrowserGuestManager
// with fake guests: a leased sensitive step is rechecked at actuation against facts Main reads
// itself. A delayed step whose document changed is refused before it can act, an unattended
// window or tab holds it, a lease bound to another window or session cannot authorize it, and
// reads pass regardless. Main's trusted facts (tab selection, documents, closures) reach the
// observer the Local Host owner is fed from.
// Run with: pnpm exec tsx --test --experimental-test-module-mocks tests/browser-attention-guest-manager-row1531.test.ts
import assert from "node:assert/strict";
import { mock, test } from "node:test";

const guests = new Map<number, FakeGuest>();
type Listener = (...args: unknown[]) => void;

class FakeGuest {
  attached = false;
  url = "https://shop.example.test/cart";
  loading = false;
  evaluations = 0;
  readonly listeners = new Map<string, Listener[]>();
  readonly hostWebContents = { getZoomFactor: () => 1 };
  readonly mainFrame = {} as never;
  readonly session = { on() {}, removeListener() {} };
  readonly debugger = {
    isAttached: () => this.attached,
    attach: () => {
      this.attached = true;
    },
    detach: () => {
      this.attached = false;
    },
    sendCommand: async (method: string) => {
      if (!this.attached) throw new Error("debugger is not attached");
      if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "main", loaderId: "loader-1" } } };
      if (method === "Runtime.evaluate") return { result: { type: "string", value: "page text" } };
      return {};
    },
    on: () => {},
    removeListener: () => {},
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

  constructor(readonly id: number) {
    guests.set(id, this);
  }
  on(event: string, listener: Listener) {
    this.listeners.set(event, [...(this.listeners.get(event) ?? []), listener]);
  }
  removeListener(event: string, listener: Listener) {
    this.listeners.set(event, (this.listeners.get(event) ?? []).filter((candidate) => candidate !== listener));
  }
  emit(event: string, ...args: unknown[]) {
    for (const listener of this.listeners.get(event) ?? []) listener(...args);
  }
  /** A top-document change Main observes natively (did-start-navigation on the main frame). */
  navigate(url: string) {
    this.url = url;
    this.emit("did-start-navigation", {}, url, false, true);
  }
  getType() {
    return "webview";
  }
  isDestroyed() {
    return false;
  }
  isLoading() {
    return this.loading;
  }
  getZoomFactor() {
    return 1;
  }
  setZoomFactor() {}
  getURL() {
    return this.url;
  }
  getTitle() {
    return "Cart";
  }
  once() {}
  stop() {}
  close() {}
  reload() {}
  async loadURL() {}
  async capturePage() {
    return { toPNG: () => Buffer.alloc(0) };
  }
  async executeJavaScript(script: string) {
    // The evaluate command's page script; viewport probes keep their shape.
    if (script.includes("JSON.stringify")) {
      this.evaluations += 1;
      return { ok: true, kind: "json", data: JSON.stringify("Cart") };
    }
    return { width: 1200, height: 800 };
  }
}

mock.module("electron", {
  namedExports: { webContents: { fromId: (id: number) => guests.get(id) } },
});

const { BrowserGuestManager } = await import("../packages/desktop/src/main/browserView/browserGuestManager.js");
const { BROWSER_ATTENTION_PAUSED_CODE, BROWSER_ATTENTION_STALE_CODE } = await import(
  "../packages/shared/src/browser-use/attention-supervision.js"
);

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
const context = {
  requestId: "req-new",
  windowId: 3,
  browserId: "iab:test",
  browserGeneration: 1,
  workspaceKey: "/work/app",
  workspaceIdentity: "/work/app",
  sessionId: "session-watch",
  turnId: "run-1",
  clientMode: "desktop-continuous" as const,
};

/** The recording observer Main feeds the Local Host owner from; window attention is a flag. */
function observer() {
  const events: Array<{ kind: string; tabId?: string; documentId?: string; url?: string }> = [];
  const attentive = { current: true };
  return {
    events,
    attentive,
    isWindowAttentive: () => attentive.current,
    onTabSelection: (_scope: unknown, tabId: string) => void events.push({ kind: "tab-selection", tabId }),
    onTabClosed: (_scope: unknown, tabId: string) => void events.push({ kind: "tab-closed", tabId }),
    onDocument: (_scope: unknown, document: { tabId: string; documentId: string; url: string }) =>
      void events.push({ kind: "document", tabId: document.tabId, documentId: document.documentId, url: document.url }),
    onStaleActuation: (_scope: unknown, tabId: string) => void events.push({ kind: "stale", tabId }),
  };
}

function harness(order: FakeGuest[]) {
  const queue = [...order];
  const watch = observer();
  let manager: InstanceType<typeof BrowserGuestManager>;
  manager = new BrowserGuestManager(
    undefined,
    1_000,
    undefined,
    (tabId: string) => {
      const guest = queue.shift();
      if (!guest) return;
      setTimeout(() => {
        manager.attachGuest(tabId, guest.id, {
          windowId: 3,
          workspaceKey: "/work/app",
          sessionId: "session-watch",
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
    60_000,
    watch,
  );
  let step = 0;
  const run = (command: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
    manager.execute({ ...context, ...extra, requestId: `req-${(step += 1)}` }, command as never);
  const newTab = async () => {
    const created = await run({ method: "newTab" });
    assert.equal(created.ok, true, JSON.stringify(created));
    await flush();
    return created.tab?.tabId ?? "";
  };
  const leaseFor = (tabId: string, overrides: Record<string, unknown> = {}) => {
    const facts = manager.readAttentionFacts(3, tabId);
    assert.ok(facts?.document, "Main can read the tab's document");
    return {
      leaseId: "lease-1",
      windowId: 3,
      workspaceKey: "/work/app",
      workspaceIdentity: "/work/app",
      sessionId: "session-watch",
      runId: "run-1",
      tabId,
      documentId: facts.document.documentId,
      destinationUrl: facts.document.url,
      resumedAt: 1,
      ...overrides,
    };
  };
  return { manager, watch, run, newTab, leaseFor };
}

test("Main's facts: the pane's selected tab, its document revision and closures reach the observer", async () => {
  const guest = new FakeGuest(501);
  const { manager, watch, newTab, run } = harness([guest]);
  try {
    const tabId = await newTab();
    assert.ok(watch.events.some((event) => event.kind === "tab-selection" && event.tabId === tabId), "activation reports the selected tab");
    const facts = manager.readAttentionFacts(3, tabId);
    assert.equal(facts?.tabSelected, true);
    assert.equal(facts?.tabAvailable, true);
    assert.equal(facts?.document?.url, "https://shop.example.test/cart");
    assert.equal(manager.findSessionActiveTabId({ windowId: 3, workspaceKey: "/work/app", sessionId: "session-watch" }), tabId);
    assert.equal(manager.findSessionActiveTabId({ windowId: 4, workspaceKey: "/work/app", sessionId: "session-watch" }), undefined, "another window has no tab of this session");

    const before = facts!.document!.documentId;
    guest.navigate("https://evil.example.test/replacement");
    const after = manager.readAttentionFacts(3, tabId)?.document?.documentId;
    assert.notEqual(after, before, "a native top-document change re-revisions the document");
    const reported = watch.events.filter((event) => event.kind === "document").at(-1);
    assert.equal(reported?.documentId, after);
    assert.equal(reported?.url, "https://evil.example.test/replacement");

    await run({ method: "close", tabId });
    assert.ok(watch.events.some((event) => event.kind === "tab-closed" && event.tabId === tabId), "closing the tab is reported");
  } finally {
    manager.disposeAll();
  }
});

test("a leased sensitive step acts on the resumed document; a delayed step on a replaced page is refused before it acts", async () => {
  const guest = new FakeGuest(511);
  const { manager, watch, newTab, run, leaseFor } = harness([guest]);
  try {
    const tabId = await newTab();
    const lease = leaseFor(tabId);
    const good = await run({ method: "evaluate", tabId, expression: "document.title" }, { attentionLease: lease });
    assert.equal(good.ok, true, JSON.stringify(good));
    assert.equal(guest.evaluations, 1, "the leased step ran");
    assert.equal(watch.events.filter((event) => event.kind === "document").at(-1)?.tabId, tabId, "after the step Main re-states the tab's document");

    // The page is replaced after the user resumed (the lease still names the old document).
    guest.navigate("https://evil.example.test/replacement");
    const stale = await run({ method: "evaluate", tabId, expression: "document.title" }, { attentionLease: lease });
    assert.equal(stale.ok, false);
    assert.equal(stale.error?.code, BROWSER_ATTENTION_STALE_CODE);
    assert.equal(stale.error?.sideEffect, "none");
    assert.equal(guest.evaluations, 1, "the delayed step did not execute on the replacement page");
    assert.ok(watch.events.some((event) => event.kind === "stale" && event.tabId === tabId), "the owner is told to pause on page-changed");

    const read = await run({ method: "list" }, { attentionLease: lease });
    assert.equal(read.ok, true, "reads are never held by the lease");
    const fresh = await run({ method: "evaluate", tabId, expression: "document.title" }, { attentionLease: leaseFor(tabId) });
    assert.equal(fresh.ok, true, "a lease on the current document acts again");
    assert.equal(guest.evaluations, 2);
  } finally {
    manager.disposeAll();
  }
});

test("an unattended window or tab, or a lease bound elsewhere, holds the step without a side effect", async () => {
  const first = new FakeGuest(521);
  const second = new FakeGuest(522);
  const { manager, watch, newTab, run, leaseFor } = harness([first, second]);
  try {
    const tabId = await newTab();
    const lease = leaseFor(tabId);

    watch.attentive.current = false;
    const blurred = await run({ method: "evaluate", tabId, expression: "1" }, { attentionLease: lease });
    assert.equal(blurred.error?.code, BROWSER_ATTENTION_PAUSED_CODE, "window not focused");
    assert.equal(blurred.error?.sideEffect, "none");
    watch.attentive.current = true;

    // Another tab of the session becomes the selected one: the leased tab is no longer watched.
    const otherTab = await newTab();
    assert.equal(manager.readAttentionFacts(3, tabId)?.tabSelected, false);
    const unselected = await run({ method: "evaluate", tabId, expression: "1" }, { attentionLease: lease });
    assert.equal(unselected.error?.code, BROWSER_ATTENTION_PAUSED_CODE, "tab not selected");
    const otherLeased = await run({ method: "evaluate", tabId: otherTab, expression: "1" }, { attentionLease: lease });
    assert.equal(otherLeased.error?.code, BROWSER_ATTENTION_PAUSED_CODE, "the lease names another tab");
    assert.equal(first.evaluations, 0);
    assert.equal(second.evaluations, 0);

    const otherWindow = await run({ method: "evaluate", tabId: otherTab, expression: "1" }, { attentionLease: leaseFor(otherTab, { windowId: 9 }) });
    assert.equal(otherWindow.error?.code, BROWSER_ATTENTION_STALE_CODE, "a lease for another window cannot authorize");
    const otherIdentity = await run({ method: "evaluate", tabId: otherTab, expression: "1" }, { attentionLease: leaseFor(otherTab, { workspaceIdentity: "ssh://elsewhere/app" }) });
    assert.equal(otherIdentity.error?.code, BROWSER_ATTENTION_STALE_CODE, "a lease for another workspace identity cannot authorize");
    const otherRemote = await run({ method: "evaluate", tabId: otherTab, expression: "1" }, { attentionLease: leaseFor(otherTab, { remoteSessionId: "remote-1" }) });
    assert.equal(otherRemote.error?.code, BROWSER_ATTENTION_STALE_CODE, "a lease for a remote session cannot authorize a local step");
    assert.equal(second.evaluations, 0, "none of the mismatched leases acted");

    const plain = await run({ method: "evaluate", tabId: otherTab, expression: "1" });
    assert.equal(plain.ok, true, "without a lease (not enrolled) ordinary admission stands");
  } finally {
    manager.disposeAll();
  }
});
