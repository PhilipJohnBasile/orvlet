// specs/browser-use.md: unchanged locator actionability requires an owned composed surface.
// These controlled ports qualify Main ordering/lifetime; real Electron frames remain a separate gate.
import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import type { BrowserCommand, BrowserCommandResult } from "@orvlet/shared";
import type {
  BrowserScreenshotSurfaceCoordinator,
  BrowserScreenshotSurfaceLease,
} from "../packages/desktop/src/main/browserView/browserScreenshotSurfaceContracts.js";

const guests = new Map<number, FakeGuest>();
const executions: Array<{ command: BrowserCommand; composed: boolean }> = [];
let execute: (command: BrowserCommand, signal?: AbortSignal) => Promise<BrowserCommandResult>;
let composed = false;
mock.module("electron", {
  namedExports: { webContents: { fromId: (id: number) => guests.get(id) } },
});
mock.module("../packages/desktop/src/main/browserView/browserCommandExecutor.js", {
  namedExports: {
    executeBrowserCommandOnView: async (_view: unknown, command: BrowserCommand, options: { signal?: AbortSignal }) => {
      executions.push({ command, composed });
      return execute(command, options.signal);
    },
  },
});
const { BrowserGuestManager } =
  await import("../packages/desktop/src/main/browserView/browserGuestManager.js");

type Listener = (...args: unknown[]) => void;
class FakeGuest {
  attached = false;
  readonly listeners = new Map<string, Listener[]>();
  readonly hostWebContents = { getZoomFactor: () => 1 };
  readonly mainFrame = {} as never;
  readonly debugger = {
    isAttached: () => this.attached,
    attach: () => { this.attached = true; },
    detach: () => { this.attached = false; },
    sendCommand: async () => ({}),
    on: () => undefined,
    removeListener: () => undefined,
  };
  constructor(readonly id: number) { guests.set(id, this); }
  getType() { return "webview"; }
  isDestroyed() { return false; }
  getZoomFactor() { return 1; }
  setZoomFactor() {}
  getURL() { return "http://fixture.test/"; }
  getTitle() { return "Owned fixture"; }
  on(event: string, listener: Listener) {
    this.listeners.set(event, [...(this.listeners.get(event) ?? []), listener]);
  }
  once() {}
  removeListener(event: string, listener: Listener) {
    this.listeners.set(event, (this.listeners.get(event) ?? []).filter((value) => value !== listener));
  }
  emit(event: string, ...args: unknown[]) {
    for (const listener of this.listeners.get(event) ?? []) listener(...args);
  }
  stop() {}
  close() {}
  async executeJavaScript() { return { width: 1280, height: 720 }; }
}
let sequence = 0;
async function fixture(human = false) {
  executions.length = 0;
  composed = false;
  execute = async () => ({ ok: true, elapsedMs: 0 });
  const guest = new FakeGuest(++sequence + 100);
  const context = {
    requestId: `create-${sequence}`, windowId: 7, browserId: "iab:owned",
    browserGeneration: 2, workspaceKey: "workspace", sessionId: "task", turnId: "turn",
    clientMode: "desktop-continuous" as const,
  };
  let releaseCount = 0;
  const inputs: Array<Parameters<BrowserScreenshotSurfaceCoordinator["prepare"]>[0]> = [];
  const invalidation = new AbortController();
  const lease = (): BrowserScreenshotSurfaceLease => {
    composed = true;
    return { webContentsId: guest.id, viewport: { width: 1280, height: 720 }, surfaceScale: 1,
      invalidated: invalidation.signal,
      release: () => { ++releaseCount; composed = false; },
    };
  };
  let prepare = async (_input: Parameters<BrowserScreenshotSurfaceCoordinator["prepare"]>[0]) => lease();
  const coordinator: BrowserScreenshotSurfaceCoordinator = {
    prepare: (input) => { inputs.push(input); return prepare(input); },
  };
  const events: unknown[] = [];
  let manager: InstanceType<typeof BrowserGuestManager>;
  manager = new BrowserGuestManager(undefined, 1000, undefined,
    (tabId) => queueMicrotask(() => manager.attachGuest(tabId, guest.id, { ...context, active: false })),
    (...args) => events.push(args), undefined, undefined, coordinator, {}, undefined, 50);
  if (human) {
    manager.attachGuest(`browser:human-${sequence}`, guest.id, {
      windowId: context.windowId, workspaceKey: context.workspaceKey, sessionId: context.sessionId, active: false,
    });
  }
  const created = await manager.execute(context, human
    ? { method: "claimTab", tabId: `browser:human-${sequence}` } : { method: "newTab" });
  assert.equal(created.ok, true, JSON.stringify(created));
  const tabId = created.tab!.tabId;
  const pointer = (signal?: AbortSignal, timeoutMs = 3000, operation: "click" | "dblclick" | "setChecked" = "click") =>
    manager.execute({ ...context, requestId: `pointer-${++sequence}` }, {
      method: "playwright", tabId,
      action: { name: "locator", selector: "button", operation, timeoutMs,
        ...(operation === "setChecked" ? { checked: true } : {}) },
    }, signal);
  return { guest, manager, context, tabId, pointer, inputs, events, invalidation,
    setPrepare: (value: typeof prepare) => { prepare = value; }, lease,
    releaseCount: () => releaseCount,
  };
}

test("all ordinary pointer operations acquire exact scope then dispatch and restore without reveal", async () => {
  const f = await fixture();
  try {
    const events = f.events.length;
    for (const operation of ["click", "dblclick", "setChecked"] as const) {
      const result = await f.pointer(undefined, 3000, operation);
      assert.equal(result.ok, true, JSON.stringify(result));
      assert.equal(executions.at(-1)?.composed, true);
      const input = f.inputs.at(-1)!;
      for (const key of ["windowId", "workspaceKey", "sessionId", "browserId", "browserGeneration"] as const)
        assert.equal(input[key], f.context[key]);
      assert.equal(input.tabId, f.tabId);
      assert.equal(input.webContentsId, f.guest.id);
      assert.equal(input.viewportMode, "emulated", "agent-owned tab retains its existing fallback metrics");
      assert.equal(composed, false);
    }
    assert.equal(f.releaseCount(), 3);
    assert.equal(f.events.length, events, "composition must not select/reveal a pane");
  } finally { f.manager.disposeAll(); }
});

test("preparation time reduces the unchanged locator budget", async () => {
  const f = await fixture();
  try {
    f.setPrepare(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); return f.lease(); });
    assert.equal((await f.pointer(undefined, 150)).ok, true);
    const command = executions.at(-1)!.command;
    assert.equal(command.method, "playwright");
    if (command.method !== "playwright" || command.action.name !== "locator") assert.fail();
    assert.ok(command.action.timeoutMs! > 0 && command.action.timeoutMs! < 140);
  } finally { f.manager.disposeAll(); }
});

test("pending composition cancellation and deadline refuse before input", async () => {
  const f = await fixture();
  try {
    f.setPrepare((input) => new Promise((_resolve, reject) => {
      input.signal.addEventListener("abort", () => reject(new Error("controlled acquisition aborted")), { once: true });
    }));
    const controller = new AbortController();
    const cancelled = f.pointer(controller.signal);
    await nextTurn(); controller.abort();
    assert.equal((await cancelled).error?.code, "cancelled");
    assert.equal((await f.pointer(undefined, 15)).error?.code, "timeout");
    assert.equal(executions.length, 0);
    assert.equal(f.releaseCount(), 0);
  } finally { f.manager.disposeAll(); }
});

test("same-URL navigation during composition and mismatched lease refuse before input", async () => {
  const f = await fixture();
  try {
    f.setPrepare(async () => {
      const lease = f.lease();
      f.guest.emit("did-start-navigation", {}, f.guest.getURL(), false, true);
      return lease;
    });
    assert.equal((await f.pointer()).ok, false);
    assert.equal(executions.length, 0);
    assert.equal(f.releaseCount(), 1);
    f.setPrepare(async () => ({ ...f.lease(), webContentsId: f.guest.id + 1 }));
    assert.equal((await f.pointer()).ok, false);
    assert.equal(executions.length, 0);
    assert.equal(f.releaseCount(), 2);
  } finally { f.manager.disposeAll(); }
});

test("invalidation before dispatch refuses and still restores", async () => {
  const f = await fixture();
  try {
    f.setPrepare(async () => { const lease = f.lease(); f.invalidation.abort(); return lease; });
    assert.equal((await f.pointer()).ok, false);
    assert.equal(executions.length, 0);
    assert.equal(f.releaseCount(), 1);
  } finally { f.manager.disposeAll(); }
});

test("post-dispatch cancellation retains composition until the ordinary executor settles", async () => {
  const f = await fixture();
  try {
    let settle!: (result: BrowserCommandResult) => void;
    execute = async () => new Promise((resolve) => { settle = resolve; });
    const controller = new AbortController();
    const action = f.pointer(controller.signal);
    await nextTurn();
    assert.equal(composed, true);
    controller.abort();
    assert.equal((await action).error?.code, "cancelled");
    assert.equal(f.inputs[0].signal.aborted, false, "acquired surface is not released by caller race");
    assert.equal(f.releaseCount(), 0);
    settle({ ok: false, error: { code: "cancelled", message: "ordinary executor cancelled" }, elapsedMs: 0 });
    await nextTurn();
    assert.equal(f.releaseCount(), 1);
    assert.equal(composed, false);
  } finally { f.manager.disposeAll(); }
});

test("executor actionability refusal is preserved and restored", async () => {
  const f = await fixture();
  try {
    for (const reason of ["covered", "not-stable"]) {
      execute = async () => ({ ok: false, error: { code: "timeout", message: reason }, elapsedMs: 0 });
      assert.equal((await f.pointer()).error?.message, reason);
      assert.equal(composed, false);
    }
    assert.equal(f.releaseCount(), 2);
  } finally { f.manager.disposeAll(); }
});


test("surface invalidation after acquisition cancels delayed input and retains lease until settlement", async () => {
  const f = await fixture();
  try {
    let continueAction!: () => void;
    let dispatched = 0;
    execute = async (_command, signal) => {
      await new Promise<void>((resolve) => { continueAction = resolve; });
      if (signal?.aborted) return { ok: false, error: { code: "cancelled", message: "ordinary executor refused" }, elapsedMs: 0 };
      ++dispatched;
      return { ok: true, elapsedMs: 0 };
    };
    const action = f.pointer();
    await nextTurn();
    f.invalidation.abort();
    assert.equal((await action).error?.code, "cancelled");
    assert.equal(f.releaseCount(), 0);
    continueAction(); await nextTurn();
    assert.equal(dispatched, 0);
    assert.equal(f.releaseCount(), 1);
  } finally { f.manager.disposeAll(); }
});

test("restoration fault retains both the primary action failure and cleanup failure", async () => {
  const f = await fixture();
  try {
    f.setPrepare(async () => {
      const lease = f.lease();
      return { ...lease, release: () => { lease.release(); throw new Error("controlled release fault"); } };
    });
    execute = async () => ({ ok: false, error: { code: "timeout", message: "covered target" }, elapsedMs: 0 });
    const result = await f.pointer();
    assert.equal(result.ok, false);
    assert.equal(result.error?.code, "timeout");
    assert.match(result.error!.message, /covered target; .*controlled release fault/);
    assert.equal(f.releaseCount(), 1);
  } finally { f.manager.disposeAll(); }
});


test("owner session release during acquisition refuses before any input", async () => {
  const f = await fixture();
  try {
    f.setPrepare((input) => new Promise((_resolve, reject) => {
      input.signal.addEventListener("abort", () => reject(new Error("owner released")), { once: true });
    }));
    const pointer = f.pointer();
    await nextTurn();
    await f.manager.execute({ ...f.context, requestId: "close-owner" }, { method: "closeSession" });
    assert.equal((await pointer).error?.code, "cancelled");
    assert.equal(executions.length, 0);
  } finally { f.manager.disposeAll(); }
});

test("queued actions restore each acquired surface before the next viewport mutation", async () => {
  const f = await fixture();
  try {
    let settleFirst!: (result: BrowserCommandResult) => void;
    let calls = 0;
    execute = async () => {
      assert.equal(composed, true);
      if (++calls === 1) return new Promise((resolve) => { settleFirst = resolve; });
      assert.equal(f.releaseCount(), 1, "the preceding queue entry restored before this dispatch");
      return { ok: true, elapsedMs: 0 };
    };
    const first = f.pointer();
    await nextTurn();
    const second = f.pointer();
    await nextTurn();
    assert.equal(f.inputs.length, 1);
    settleFirst({ ok: true, elapsedMs: 0 });
    assert.equal((await first).ok, true);
    assert.equal((await second).ok, true);
    assert.equal(f.inputs.length, 2);
    assert.equal(f.releaseCount(), 2);
  } finally { f.manager.disposeAll(); }
});


test("claimed existing human guest carries Main-derived shell owner separately through pointer acquisition", async () => {
  const f = await fixture(true);
  try {
    const result=await f.pointer(); assert.equal(result.ok,true,JSON.stringify(result));
    assert.equal(f.inputs[0].surfaceOwnerSessionId,f.context.sessionId);
    assert.equal(f.inputs[0].sessionId,f.context.sessionId);
    assert.equal(f.inputs[0].webContentsId,f.guest.id);
    assert.equal(executions.at(-1)?.composed,true);
    assert.equal(f.releaseCount(),1);
  } finally { f.manager.disposeAll(); }
});
