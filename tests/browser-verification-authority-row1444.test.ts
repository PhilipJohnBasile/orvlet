import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { BrowserVerificationAuthority } from "../packages/desktop/src/main/browserView/browserVerificationAuthority.js";
import {
  browserCommandSchema,
  browserCommandResultSchema,
} from "../packages/shared/src/browser-use/index.js";
import type { BrowserVerificationReceipt } from "../packages/shared/src/browser-use/index.js";

const receipt: BrowserVerificationReceipt = {
  verificationId: "ea5017db-29e2-4ef8-860a-dc3184492469",
  label: "Checkout works",
  checkedUrl: "http://localhost:4000/app",
  checkedAt: 1000,
  outcome: "passed",
  workspaceKey: "remote:app",
  remoteSessionId: "remote-1",
  sessionId: "task-1",
  turnId: "run-1",
  browserId: "iab:test",
  browserGeneration: 1,
  tabId: "tab-1",
};
const resource = {
  windowId: 3,
  guestId: 301,
  guestGeneration: 1,
  documentGeneration: 1,
  capabilityGeneration: 1,
};

test("capabilities reject tampered receipt fields, resource changes and process restart", () => {
  const authority = new BrowserVerificationAuthority();
  const issued = authority.issue(receipt, resource);
  assert.equal(Object.isFrozen(issued), true);
  assert.equal(authority.validate({ ...issued }, resource), true);
  for (const field of Object.keys(receipt)) {
    const value = receipt[field as keyof BrowserVerificationReceipt];
    const changed = typeof value === "number" ? value + 1 : `${value}-changed`;
    assert.equal(authority.validate({ ...issued, [field]: changed }, resource), false, field);
  }
  for (const field of Object.keys(resource)) {
    assert.equal(
      authority.validate(issued, {
        ...resource,
        [field]: resource[field as keyof typeof resource] + 1,
      }),
      false,
      field,
    );
  }
  assert.equal(new BrowserVerificationAuthority().validate(issued, resource), false);
  for (const outcome of ["stale", "cancelled"] as const) {
    assert.equal(authority.issue({ ...receipt, outcome }, resource).revealToken, undefined);
    assert.equal(authority.validate({ ...issued, outcome }, resource), false);
  }
});

test("labeled evaluate and receipt protocols validate bounded input", () => {
  assert.equal(
    browserCommandSchema.safeParse({
      method: "evaluate",
      expression: "true",
      verificationLabel: "Check",
    }).success,
    true,
  );
  for (const verificationLabel of ["", " ", "a".repeat(201)]) {
    assert.equal(
      browserCommandSchema.safeParse({ method: "evaluate", expression: "true", verificationLabel })
        .success,
      false,
    );
  }
  assert.equal(
    browserCommandResultSchema.safeParse({ ok: true, elapsedMs: 0, verification: receipt }).success,
    true,
  );
});

const guests = new Map<number, FakeGuest>();
type Listener = (...args: unknown[]) => void;
class FakeGuest {
  attached = false;
  destroyed = false;
  url = receipt.checkedUrl;
  value: unknown = true;
  beforeEvaluate?: () => Promise<void> | void;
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
      (this.listeners.get(event) ?? []).filter((item) => item !== listener),
    );
  }
  emit(event: string, ...args: unknown[]) {
    for (const listener of this.listeners.get(event) ?? []) listener(...args);
  }
  getType() {
    return "webview";
  }
  isDestroyed() {
    return this.destroyed;
  }
  getZoomFactor() {
    return 1;
  }
  setZoomFactor() {}
  getURL() {
    return this.url;
  }
  getTitle() {
    return "App";
  }
  once() {}
  stop() {}
  close() {}
  async executeJavaScript(script: string) {
    if (!script.includes("var __v=")) return { width: 1200, height: 800 };
    await this.beforeEvaluate?.();
    return { ok: true, kind: "json", data: JSON.stringify(this.value) };
  }
}
mock.module("electron", {
  namedExports: { webContents: { fromId: (id: number) => guests.get(id) } },
});
const { BrowserGuestManager } =
  await import("../packages/desktop/src/main/browserView/browserGuestManager.js");
let sequence = 0;
async function fixture() {
  const guest = new FakeGuest(++sequence + 300);
  const context = {
    requestId: `create-${sequence}`,
    windowId: 3,
    browserId: "iab:test",
    browserGeneration: 1,
    workspaceKey: "remote:app",
    remoteSessionId: "remote-1",
    sessionId: "task-1",
    turnId: "run-1",
    clientMode: "desktop-continuous" as const,
  };
  const events: Array<{ intent?: string; verificationId?: string }> = [];
  let manager: InstanceType<typeof BrowserGuestManager>;
  manager = new BrowserGuestManager(
    undefined,
    1000,
    undefined,
    (tabId) => {
      queueMicrotask(() => manager.attachGuest(tabId, guest.id, { ...context, active: true }));
    },
    (_visible, _owner, _tabId, intent, verificationId) => events.push({ intent, verificationId }),
    undefined,
    undefined,
    undefined,
    {},
    undefined,
    50,
  );
  const created = await manager.execute(context, { method: "newTab" });
  assert.equal(created.ok, true, JSON.stringify(created));
  const tabId = created.tab!.tabId;
  async function evaluate(signal?: AbortSignal) {
    return manager.execute(
      { ...context, requestId: `check-${++sequence}` },
      { method: "evaluate", expression: "true", verificationLabel: "Checkout works", tabId },
      signal,
    );
  }
  function reveal(verification: BrowserVerificationReceipt, overrides = {}) {
    return manager.revealVerificationFromRenderer({ verification, ...context, ...overrides });
  }
  return { guest, manager, context, tabId, events, evaluate, reveal };
}

test("manager records actual boolean outcomes and only validated human reveal emits human intent", async () => {
  const f = await fixture();
  try {
    for (const [value, outcome] of [
      [true, "passed"],
      [false, "failed"],
      ["true", "error"],
      [null, "error"],
    ]) {
      f.guest.value = value;
      const result = await f.evaluate();
      assert.equal(result.verification?.outcome, outcome, JSON.stringify(result));
      assert.equal(result.verification?.checkedUrl, f.guest.url);
      assert.equal(
        f.events.some((event) => event.intent === "human-reveal"),
        false,
      );
    }
    const checked = (await f.evaluate()).verification!;
    const before = f.events.length;
    for (const overrides of [
      { windowId: 4 },
      { workspaceKey: "local:app" },
      { remoteSessionId: "remote-2" },
      { sessionId: "task-2" },
      { turnId: "run-2" },
    ]) {
      assert.equal(f.reveal(checked, overrides).revealed, false);
    }
    assert.equal(f.reveal({ ...checked, label: "Fabricated" }).revealed, false);
    assert.equal(f.reveal({ ...checked, browserGeneration: 2 }).revealed, false);
    assert.equal(f.events.length, before);
    assert.equal(f.reveal(checked).revealed, true);
    assert.deepEqual(f.events.at(-1), {
      intent: "human-reveal",
      verificationId: checked.verificationId,
    });
    f.guest.emit("did-start-navigation", {}, f.guest.url, false, true);
    assert.equal(f.reveal(checked).revealed, false, "same-URL navigation invalidates the document");
    const refreshed = (await f.evaluate()).verification!;
    await f.manager.execute({ ...f.context, requestId: `finish-${sequence}` }, { method: "turnEnded", turnId: "run-1" });
    assert.equal(f.reveal(refreshed).revealed, true, "completed checks remain human-revealable after normal cleanup");
  } finally {
    f.manager.disposeAll();
  }
});

test("manager records navigation during evaluation as stale and cancellation honestly", async () => {
  const f = await fixture();
  try {
    f.guest.beforeEvaluate = () => {
      f.guest.emit("did-start-navigation", {}, f.guest.url, false, true);
    };
    const stale = await f.evaluate();
    assert.equal(stale.verification?.outcome, "stale");
    assert.equal(stale.verification?.revealToken, undefined);
    const controller = new AbortController();
    f.guest.beforeEvaluate = () => {
      controller.abort();
    };
    const cancelled = await f.evaluate(controller.signal);
    assert.equal(cancelled.verification?.outcome, "cancelled");
    assert.equal(cancelled.verification?.revealToken, undefined);
    f.guest.beforeEvaluate = () => {
      throw new Error("Page script failed");
    };
    assert.equal((await f.evaluate()).verification?.outcome, "error");
    const admitted = await f.manager.execute(
      { ...f.context, requestId: "missing" },
      { method: "evaluate", tabId: "missing", expression: "true", verificationLabel: "Missing" },
    );
    assert.equal(admitted.verification?.outcome, "error");
    assert.equal(admitted.verification?.revealToken, undefined);
    assert.equal(admitted.verification?.checkedUrl, "");
  } finally {
    f.manager.disposeAll();
  }
});

test("manager rejects old runs, destroyed/closed guests, replacement and current loading", async () => {
  const f = await fixture();
  try {
    const checked = (await f.evaluate()).verification!;
    f.guest.emit("did-start-loading");
    assert.equal(f.reveal(checked).revealed, false);
    f.guest.emit("did-stop-loading");
    f.guest.emit("did-navigate-in-page", {}, f.guest.url, false);
    assert.equal(
      f.reveal(checked).revealed,
      true,
      "subframe navigation does not change the checked document",
    );
    f.guest.emit("did-navigate-in-page", {}, f.guest.url, true);
    assert.equal(
      f.reveal(checked).revealed,
      false,
      "main-frame same-document navigation changes the checked document",
    );
    const refreshed = (await f.evaluate()).verification!;
    await f.manager.execute(
      { ...f.context, requestId: "new-run", turnId: "run-2" },
      { method: "list" },
    );
    assert.equal(f.reveal(refreshed).revealed, false);
    const latest = (await f.evaluate()).verification!;
    f.guest.destroyed = true;
    assert.equal(f.reveal(latest).revealed, false);
    f.guest.destroyed = false;
    const replacement = new FakeGuest(++sequence + 400);
    f.manager.attachGuest(f.tabId, replacement.id, { ...f.context, active: true });
    assert.equal(f.reveal(latest).revealed, false);
    await f.manager.execute(
      { ...f.context, requestId: "close" },
      { method: "close", tabId: f.tabId },
    );
    assert.equal(f.reveal(latest).revealed, false);
    assert.equal(f.events.filter((event) => event.intent === "human-reveal").length, 1);
  } finally {
    f.manager.disposeAll();
  }
});

test("ordinary agent visibility cannot emit human intent, and unlabeled evaluate is unchanged", async () => {
  const f = await fixture();
  try {
    await f.manager.execute(
      { ...f.context, requestId: "visible" },
      { method: "browserVisibilitySet", visible: true },
    );
    assert.equal(f.events.at(-1)?.intent, "agent");
    const ordinary = await f.manager.execute(
      { ...f.context, requestId: "ordinary" },
      { method: "evaluate", tabId: f.tabId, expression: "true" },
    );
    assert.equal(ordinary.ok, true);
    assert.equal(ordinary.value, true);
    assert.equal(ordinary.verification, undefined);
    const unscoped = await f.manager.execute(
      { ...f.context, requestId: "unscoped", turnId: undefined },
      { method: "evaluate", expression: "true", tabId: f.tabId, verificationLabel: "Check" },
    );
    assert.equal(unscoped.ok, false);
    assert.equal(unscoped.error?.sideEffect, "none");
  } finally {
    f.manager.disposeAll();
  }
});


test("attached user claim publishes binding before visibility and human Reveal selects its existing shell", async () => {
  const { applyBrowserUseSidePaneEvent, applyBrowserUseSidePaneVisibilityEvent } = await import("../packages/ui/src/lib/workspaceSidePane.js");
  const guest = new FakeGuest(++sequence + 300);
  const tabId = "ordinary-user-tab";
  const context = { requestId: `claim-${sequence}`, windowId: 3, browserId: "iab:test", browserGeneration: 1,
    workspaceKey: "remote:app", remoteSessionId: "remote-1", sessionId: "task-1", turnId: "run-1", clientMode: "desktop-continuous" as const };
  const scope = { workspaceKey: context.workspaceKey, remoteSessionId: context.remoteSessionId, ownerTaskId: context.sessionId };
  let state: import("../packages/ui/src/lib/workspaceSidePane.js").WorkspaceSidePaneState = { activeTabId: "git", tabs: [
    { id: "git", type: "git", workspaceKey: context.workspaceKey, ownerTaskId: context.sessionId },
    { id: tabId, type: "browser", workspaceKey: context.workspaceKey, ownerTaskId: context.sessionId, remoteSessionId: context.remoteSessionId }] };
  const events: string[] = [];
  const manager = new BrowserGuestManager(undefined, 1000, undefined,
    (id, owner) => { events.push("ready"); state = applyBrowserUseSidePaneEvent(state, { ...owner, tabId: id }, scope, { reveal: false }).state; },
    (_visible, owner, id, intent) => { events.push(intent ?? "legacy"); if (id) state = applyBrowserUseSidePaneVisibilityEvent(state, { ...owner, tabId: id, intent }, scope).state!; },
    undefined, undefined, undefined, {}, undefined, 50);
  try {
    assert.equal(manager.attachGuest(tabId, guest.id, { ...context, active: false }).ok, true);
    events.length = 0;
    const claimed = await manager.execute(context, { method: "claimTab", tabId });
    assert.equal(claimed.ok, true, JSON.stringify(claimed));
    assert.deepEqual(events.slice(0, 2), ["ready", "agent"]);
    assert.equal(state.activeTabId, "git");
    assert.equal(state.tabs.length, 2);
    const checked = await manager.execute({ ...context, requestId: `check-user-${sequence}` }, { method: "evaluate", tabId, expression: "true", verificationLabel: "User check" });
    assert.equal(checked.verification?.outcome, "passed");
    await manager.execute({ ...context, requestId: `finish-user-${sequence}` }, { method: "turnEnded", turnId: context.turnId });
    assert.equal(state.activeTabId, "git");
    const controlledAfterCompletion = await manager.execute({ ...context, requestId: `list-user-${sequence}` }, { method: "list" });
    assert.equal(controlledAfterCompletion.tabs?.length, 0, "normal completion releases claimed user tab agent ownership");
    const agentAttempt = await manager.execute({ ...context, requestId: `agent-after-completion-${sequence}` }, { method: "evaluate", tabId, expression: "true" });
    assert.equal(agentAttempt.ok, false, "human Reveal must not retain agent command admission");
    assert.equal(manager.revealVerificationFromRenderer({ ...context, verification: checked.verification! }).revealed, true);
    assert.equal(state.activeTabId, tabId);
    assert.equal(state.tabs.find(tab => tab.id === tabId)?.type, "browser");
    assert.equal(state.tabs.length, 2);
    const reclaimed = await manager.execute({ ...context, requestId: `reclaim-user-${sequence}` }, { method: "claimTab", tabId });
    assert.equal(reclaimed.ok, true);
    assert.equal(manager.revealVerificationFromRenderer({ ...context, verification: checked.verification! }).revealed, false, "fresh claim invalidates the earlier human capability");
  } finally { manager.closeSession(context); }
});


test("released deliverable remains human-revealable after completion without agent ownership", async () => {
  const f = await fixture();
  try {
    const checked = (await f.evaluate()).verification!;
    await f.manager.execute({ ...f.context, requestId: `deliver-${sequence}` }, { method: "finalizeTabs", keep: [{ tabId: f.tabId, status: "deliverable" }] });
    await f.manager.execute({ ...f.context, requestId: `complete-deliver-${sequence}` }, { method: "turnEnded", turnId: f.context.turnId });
    const listed = await f.manager.execute({ ...f.context, requestId: `list-deliver-${sequence}` }, { method: "list" });
    assert.equal(listed.tabs?.length, 0);
    assert.equal(f.reveal(checked).revealed, true);
    assert.equal(f.reveal(checked, { sessionId: "foreign-task" }).revealed, false);
    assert.equal(f.reveal({ ...checked, browserGeneration: 2 }).revealed, false);
    f.guest.emit("did-start-navigation", {}, f.guest.url, false, true);
    assert.equal(f.reveal(checked).revealed, false, "post-completion same-URL navigation invalidates authority");
  } finally { f.manager.disposeAll(); }
});

test("turn cleanup aborts an unfinished check and cannot mint human Reveal authority", async () => {
  const f = await fixture();
  let settle: () => void = () => {};
  let entered: () => void = () => {};
  const enteredPromise = new Promise<void>(resolve => { entered = resolve; });
  f.guest.beforeEvaluate = async () => { entered(); await new Promise<void>(resolve => { settle = resolve; }); };
  try {
    const pending = f.evaluate();
    await enteredPromise;
    await f.manager.execute({ ...f.context, requestId: `stop-pending-${sequence}` }, { method: "turnEnded", turnId: f.context.turnId });
    const result = await pending;
    assert.equal(result.verification?.outcome, "cancelled");
    assert.equal(result.verification?.revealToken, undefined);
    assert.equal(f.reveal(result.verification!).revealed, false);
  } finally { settle(); f.manager.disposeAll(); }
});
