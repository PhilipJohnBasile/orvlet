// Production preload/Main execution with synthetic IPC and native-window ports; no Electron launch.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import * as shared from "../packages/shared/src/index.ts";

const root = fileURLToPath(new URL("../", import.meta.url));
const ownerRequire = createRequire(new URL("../packages/shared/package.json", import.meta.url));
const viewReady = "orvlet:task-window-view-ready";
const { DesktopWindowChannels: channels, PlatformChannels } = shared;
const tick = () => new Promise<void>((done) => setImmediate(done));
type View = shared.TaskWindowViewRequest;
type Bridge = Pick<shared.IPlatformService, "onTaskWindowViewRequested" | "acknowledgeTaskWindowViewApplied">;

export function createReadinessFixture() {
  const windows = new Map<number, FakeWindow>(), ipcMain = new EventEmitter();
  const deliveries: View[] = [], messages: Array<{ channel: string; installed: boolean }> = [];
  let nextId = 1, currentHost: FakeHost | undefined, member = true, ownerIsMain = true;
  let bridge: Bridge;
  const writes: shared.TaskWindowDescriptor[][] = [];
  class FakeContents extends EventEmitter {
    destroyed = false;
    receiver = new EventEmitter();
    constructor(readonly id: number) { super(); }
    isDestroyed() { return this.destroyed; }
    send(channel: string, payload?: unknown) {
      if (channel === channels.OpenTaskWindowView) deliveries.push(payload as View);
      this.receiver.emit(channel, {}, payload);
    }
    postMessage() {}
  }
  class FakeWindow extends EventEmitter {
    readonly id = nextId++;
    readonly webContents = new FakeContents(this.id + 100);
    destroyed = false;
    focused = 0;
    constructor() { super(); windows.set(this.id, this); }
    isDestroyed() { return this.destroyed; }
    isMinimized() { return false; }
    isMaximized() { return false; }
    getBounds() { return { width: 960, height: 760, x: 0, y: 0 }; }
    getNormalBounds() { return this.getBounds(); }
    restore() {}
    show() {}
    focus() { this.focused++; }
    close() { this.destroyed = true; this.webContents.destroyed = true; this.emit("closed"); }
  }
  class FakeHost extends EventEmitter {
    pid: number | undefined = 200;
    postMessage(raw: { type: string; requestId?: string }) {
      if (raw.type === shared.HostMessageTypes.TaskWindowLookup)
        queueMicrotask(() => this.emit("message", {
          type: "task-window-lookup-result", requestId: raw.requestId, status: "available",
        }));
    }
  }
  const owner = new FakeWindow(), host = new FakeHost(); currentHost = host;
  const electron = {
    BrowserWindow: {
      fromId: (id: number) => windows.get(id),
      fromWebContents: (sender: FakeContents) => windows.get(sender.id - 100),
    },
    dialog: { showMessageBox: async () => ({ response: 0 }) },
    MessageChannelMain: class { port1 = { close() {} }; port2 = {}; },
  };
  const cache = new Map<string, Record<string, unknown>>();
  function load(path: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
    const filename = resolve(root, path);
    if (cache.has(filename)) return cache.get(filename)!;
    const exports: Record<string, unknown> = {}; cache.set(filename, exports);
    const compiled = ts.transpileModule(readFileSync(filename, "utf8"), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    }).outputText;
    runInNewContext(compiled, {
      exports, console, Map, Set, WeakMap, queueMicrotask, setTimeout, clearTimeout, ...extra,
      require(name: string) {
        if (name === "electron") return { ...electron, ...extra.electron as object };
        if (name === "@orvlet/shared" || name.startsWith("@orvlet/shared/automation-") || name === "@orvlet/shared/workspace-key" || name === "@orvlet/shared/idle-time-tasks") return shared;
        if (name === "./desktopWindowChrome.js") return { createBrowserWindow: () => new FakeWindow() };
        if (name === "./desktopWindowStartup.js") return { attachStartupWindowReveal() {} };
        if (name === "./desktopWindowSize.js") return { attachDesktopWindowSizePersistence() {} };
        if (name === "./databaseStartupRelay.js") return {
          getLatestDatabaseStartupState: () => ({ phase: "ready" }),
          getDatabaseStartupPortPayload: () => ({ databaseStartupId: "synthetic" }),
        };
        if (name.startsWith("."))
          return load(resolve(dirname(filename), name.replace(/\.js$/, ".ts")));
        return ownerRequire(name);
      },
    }, { filename });
    return exports;
  }
  const production = load("packages/desktop/src/main/desktopTaskWindows.ts") as
    typeof import("../packages/desktop/src/main/desktopTaskWindows.ts");
  const manager = production.createTaskWindowManager({
    iconPath: "", preloadPath: "", logger: { info() {}, warn() {} },
    getWindowHost: () => currentHost as never,
    isMainWindow: (win) => ownerIsMain && win.id === owner.id,
    initialDesktopZoomLevel: () => 0, currentApplicationLocale: () => "en-US",
    conversationWorkspaceDir: () => "/conversation", initialDescriptors: [],
    persistDescriptors: async (items) => { writes.push(items); },
    localWorkspacePaths: () => new Set(member ? ["/project"] : []),
  });
  manager.register(ipcMain as never);
  function install(child: FakeWindow, receive: (view: View) => void) {
    const ipcRenderer = child.webContents.receiver;
    Object.assign(ipcRenderer, {
      send(channel: string, payload?: unknown) {
        messages.push({ channel, installed: ipcRenderer.listenerCount(channels.OpenTaskWindowView) > 0 });
        ipcMain.emit(channel, { sender: child.webContents }, payload);
      },
    });
    load("packages/desktop/src/preload/index.ts", {
      electron: {
        ipcRenderer, contextBridge: { exposeInMainWorld: (_name: string, api: Bridge) => { bridge = api; } },
        webFrame: { getZoomFactor: () => 1 }, webUtils: {},
      },
      window: { addEventListener() {}, postMessage() {} }, document: { title: "Task" },
      process: { title: "synthetic-preload" },
    });
    return bridge.onTaskWindowViewRequested!(receive);
  }
  async function openOrdinary() {
    ipcMain.emit(channels.OpenTaskWindow, { sender: owner.webContents }, {
      taskId: "task", workspacePath: "/project",
    });
    await tick();
    const child = [...windows.values()].find((win) => win !== owner)!;
    assert.ok(child, "the production open IPC must create the admitted ordinary task window");
    child.webContents.emit("dom-ready");
    return child;
  }
  async function requestDesign() {
    ipcMain.emit(channels.OpenTaskWindow, { sender: owner.webContents }, {
      taskId: "task", workspacePath: "/project", view: "design",
    });
    await tick();
  }
  return {
    owner, host, windows, deliveries, messages, openOrdinary, requestDesign, install, tick,
    signal(sender: FakeContents, channel = viewReady) { ipcMain.emit(channel, { sender }); },
    acknowledge(view: View) { bridge.acknowledgeTaskWindowViewApplied!(view); },
    replaceHost() { currentHost = new FakeHost(); },
    removeHost() { currentHost = undefined; },
    removeMembership() { member = false; },
    retireOwnerRole() { ownerIsMain = false; },
    replaceSender(id: number) { return new FakeContents(id); },
    replaceWindow(id: number) { const replacement = new FakeWindow(); windows.set(id, replacement); },
    async descriptors() { await manager.prepareQuit(); return writes.at(-1) ?? []; },
  };
}

if (process.env.ORVLET_ROW760_REVIEW_HELPERS_ONLY !== "1") {
  test("existing ordinary window retains pending design until the production preload listener is installed", async () => {
    const f = createReadinessFixture(), child = await f.openOrdinary();
    await f.requestDesign(); assert.equal(f.deliveries.length, 0);
    assert.equal((await f.descriptors())[0]?.view, "design", "queued view remains durably described");
    const stop = f.install(child, (view) => f.acknowledge(view)); await tick();
    assert.equal(f.deliveries.length, 1, "RUN03 regression: readiness must deliver the retained canvas request");
    assert.equal(child.focused, 1);
    assert.deepEqual(f.messages.filter((m) => m.channel === viewReady), [{ channel: viewReady, installed: true }]);
    f.signal(child.webContents); await tick(); assert.equal(f.deliveries.length, 1);
    assert.equal(f.messages.some((m) => m.channel === PlatformChannels.RendererReady), false);
    stop(); child.close();
  });

  test("listener-first arrival delivers a later request and reload re-registration redelivers only pending view", async () => {
    const f = createReadinessFixture(), child = await f.openOrdinary();
    const stop = f.install(child, () => {}); await tick();
    await f.requestDesign(); assert.equal(f.deliveries.length, 1);
    stop(); child.webContents.emit("did-start-loading");
    await f.requestDesign(); assert.equal(f.deliveries.length, 1);
    const resume = f.install(child, (view) => f.acknowledge(view)); await tick();
    assert.equal(f.deliveries.length, 2);
    assert.equal(f.deliveries[1]?.view, "design");
    resume(); child.close();
  });

  test("generic readiness and unregistered or retired same-ID senders cannot release pending view", async () => {
    const f = createReadinessFixture(), child = await f.openOrdinary(); await f.requestDesign();
    f.signal(child.webContents, PlatformChannels.RendererReady);
    f.signal(f.owner.webContents); f.signal(f.replaceSender(999));
    f.signal(f.replaceSender(child.webContents.id)); await tick();
    assert.equal(f.deliveries.length, 0);
    child.close(); f.signal(child.webContents); await tick(); assert.equal(f.deliveries.length, 0);
  });

  for (const change of ["host", "no-host", "host-pid", "workspace", "owner-role", "owner-close", "owner-contents", "window"] as const) {
    test(`task-only readiness checks current ${change} before delivery`, async () => {
      const f = createReadinessFixture(), child = await f.openOrdinary(); await f.requestDesign();
      if (change === "host") f.replaceHost();
      if (change === "no-host") f.removeHost();
      if (change === "host-pid") f.host.pid = undefined;
      if (change === "workspace") f.removeMembership();
      if (change === "owner-role") f.retireOwnerRole();
      if (change === "owner-close") f.owner.close();
      if (change === "owner-contents") f.owner.webContents.destroyed = true;
      if (change === "window") f.replaceWindow(child.id);
      f.signal(child.webContents); await tick(); assert.equal(f.deliveries.length, 0); child.close();
    });
  }

  test("readiness received before reload cannot release a later retained request without the new listener", async () => {
    const f = createReadinessFixture(), child = await f.openOrdinary();
    const stop = f.install(child, () => {});
    stop(); child.webContents.emit("did-start-loading");
    await f.requestDesign(); assert.equal(f.deliveries.length, 0, "old subscription cannot reopen the reload barrier");
    assert.equal((await f.descriptors())[0]?.view, "design");
    const resume = f.install(child, (view) => f.acknowledge(view)); await tick();
    assert.equal(f.deliveries.length, 1); resume(); child.close();
  });

  test("invalid view payload does not reach callback and exact ACK clears the retained request", async () => {
    const f = createReadinessFixture(), child = await f.openOrdinary();
    const stop = f.install(child, () => {}); await tick(); await f.requestDesign();
    const view = f.deliveries[0]!; assert.ok(view);
    f.acknowledge({ ...view, taskId: "other" }); f.signal(child.webContents); await tick();
    assert.equal(f.deliveries.length, 2);
    f.acknowledge(view); f.signal(child.webContents); await tick();
    assert.equal(f.deliveries.length, 2);
    let accepted = 0; stop(); const again = f.install(child, () => { accepted++; });
    child.webContents.send(channels.OpenTaskWindowView, { ...view, extra: true });
    assert.equal(accepted, 0); again(); child.close();
  });
}
