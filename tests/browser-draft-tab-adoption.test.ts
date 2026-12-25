// A Browser tab opened on the new-task page belongs to the draft; when the first message creates the
// task, the task adopts it once, so a later guest of that tab (after switching tasks and back) still
// attaches (specs/browser-use.md, "Side pane tabs opened before the task exists"). Uses Main's real
// BrowserGuestManager with fake guests. Run:
//   pnpm exec tsx --experimental-test-module-mocks --test tests/browser-draft-tab-adoption.test.ts
import assert from "node:assert/strict";
import { mock, test } from "node:test";

const guests = new Map<number, FakeGuest>();

class FakeGuest {
  readonly hostWebContents = { getZoomFactor: () => 1 };
  readonly mainFrame = {} as never;
  readonly debugger = {
    isAttached: () => false,
    attach: () => undefined,
    detach: () => undefined,
    sendCommand: async () => ({}),
    on: () => undefined,
    removeListener: () => undefined,
  };
  closed = false;
  constructor(readonly id: number) {
    guests.set(id, this);
  }
  getType() {
    return "webview";
  }
  isDestroyed() {
    return this.closed;
  }
  getZoomFactor() {
    return 1;
  }
  setZoomFactor() {}
  getURL() {
    return "http://127.0.0.1:4000/one";
  }
  getTitle() {
    return "Design review page";
  }
  once() {}
  stop() {}
  close() {
    this.closed = true;
  }
  async executeJavaScript() {
    return { width: 1200, height: 800 };
  }
}

mock.module("electron", {
  namedExports: {
    webContents: { fromId: (id: number) => guests.get(id) },
    shell: { openExternal: async () => undefined },
  },
});

const { BrowserGuestManager } = await import("../packages/desktop/src/main/browserView/browserGuestManager.ts");

function createManager() {
  return new BrowserGuestManager(undefined, 1_000, undefined, undefined, undefined, undefined, undefined, undefined, {}, undefined, 60_000);
}

const draft = { windowId: 1, workspaceKey: "/work/app", sessionId: "unscoped" };

test("the task adopts a draft Browser tab once; a new guest of the task then attaches", () => {
  const manager = createManager();
  try {
    new FakeGuest(401);
    assert.equal(manager.attachGuest("browser:draft", 401, { ...draft, active: true }).ok, true);
    // The first message created task-A; the same guest reports the new owner.
    assert.equal(manager.attachGuest("browser:draft", 401, { ...draft, sessionId: "task-A", active: true }).ok, true);
    // Switching away destroyed the guest; returning to task-A mounts a new one.
    guests.get(401)!.closed = true;
    const replacement = new FakeGuest(402);
    assert.equal(manager.attachGuest("browser:draft", 402, { ...draft, sessionId: "task-A", active: true }).ok, true);
    assert.equal(replacement.closed, false, "the new guest is kept");
    assert.equal(manager.isUserControlledGuest(402), true, "it is still the user's tab");
  } finally {
    manager.disposeAll();
  }
});

test("adoption is one-way and bound to the window, workspace and remote owner", () => {
  const manager = createManager();
  try {
    new FakeGuest(411);
    assert.equal(manager.attachGuest("browser:once", 411, draft).ok, true);
    assert.equal(manager.attachGuest("browser:once", 411, { ...draft, sessionId: "task-A" }).ok, true);
    const other = new FakeGuest(412);
    const toB = manager.attachGuest("browser:once", 412, { ...draft, sessionId: "task-B" });
    assert.equal(toB.ok, false);
    assert.equal(toB.ok ? "" : toB.reason, "session-mismatch", "an adopted tab never moves to another task");
    assert.equal(other.closed, true, "the refused guest is closed");
    const back = manager.attachGuest("browser:once", new FakeGuest(413).id, draft);
    assert.equal(back.ok ? "" : back.reason, "session-mismatch", "nor back to the draft");

    new FakeGuest(421);
    assert.equal(manager.attachGuest("browser:workspace", 421, draft).ok, true);
    const workspace = manager.attachGuest("browser:workspace", new FakeGuest(422).id, { ...draft, workspaceKey: "/work/other", sessionId: "task-A" });
    assert.equal(workspace.ok ? "" : workspace.reason, "workspace-mismatch");

    new FakeGuest(431);
    assert.equal(manager.attachGuest("browser:remote", 431, draft).ok, true);
    const remote = manager.attachGuest("browser:remote", new FakeGuest(432).id, { ...draft, remoteSessionId: "remote-1", sessionId: "task-A" });
    assert.equal(remote.ok, false, "a different remote owner is not adopted");

    new FakeGuest(441);
    assert.equal(manager.attachGuest("browser:window", 441, draft).ok, true);
    const window = manager.attachGuest("browser:window", new FakeGuest(442).id, { ...draft, windowId: 2, sessionId: "task-A" });
    assert.equal(window.ok ? "" : window.reason, "window-mismatch");

    // A tab that already belongs to a task is never re-owned by another task.
    new FakeGuest(451);
    assert.equal(manager.attachGuest("browser:task", 451, { ...draft, sessionId: "task-A" }).ok, true);
    const task = manager.attachGuest("browser:task", new FakeGuest(452).id, { ...draft, sessionId: "task-B" });
    assert.equal(task.ok ? "" : task.reason, "session-mismatch");
  } finally {
    manager.disposeAll();
  }
});
