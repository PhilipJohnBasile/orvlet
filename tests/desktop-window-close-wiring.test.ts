// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test tests/desktop-window-close-wiring.test.ts
// specs/desktop-windows.md §2 (keep running after the window closes): `createWindow` wires the close
// lifecycle to its own Host. Electron, the window chrome and the startup helpers are replaced by fakes
// (module hooks), so the real createWindow runs without a window or a Host process.
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";

type Listener = (event?: { preventDefault(): void }) => void;
interface FakeWindow {
  id: number;
  visible: boolean;
  listeners: Map<string, Listener>;
  webContents: { id: number };
}
const fakes = {
  created: [] as FakeWindow[],
  all: [] as FakeWindow[],
};
(globalThis as Record<string, unknown>).__orvletCloseWiringFakes = fakes;

const STUBS: Record<string, string> = {
  "stub:electron": `
    const fakes = globalThis.__orvletCloseWiringFakes;
    export const app = { show() {}, setBadgeCount() {} };
    export const BrowserWindow = { getAllWindows: () => fakes.all, fromId: () => null };
    export class MessageChannelMain { constructor() { this.port1 = { close() {} }; this.port2 = { close() {} }; } }
    export const ipcMain = { on() {}, handle() {}, removeHandler() {} };
    export default { app, BrowserWindow, MessageChannelMain, ipcMain };`,
  "stub:chrome": `
    const fakes = globalThis.__orvletCloseWiringFakes;
    export function createBrowserWindow() {
      const id = fakes.created.length + 1;
      const listeners = new Map();
      const win = {
        id, visible: true, listeners,
        webContents: { id, on() {}, once() {}, postMessage() {} },
        on(event, listener) { listeners.set(event, listener); return win; },
        once() { return win; },
        isFullScreen: () => false,
        setFullScreen() {},
        hide() { win.visible = false; },
        isVisible: () => win.visible,
        isDestroyed: () => false,
      };
      fakes.created.push(win);
      return win;
    }
    export function revealDesktopWindow() { return true; }`,
  "stub:startup": `
    export function attachStartupWindowReveal() {}
    export async function spawnHostWhenRuntimeEnvironmentReady(options) { options.spawn({}); }`,
  "stub:relay": `export function getDatabaseStartupPortPayload() { return undefined; }`,
};

registerHooks({
  resolve(specifier, context, nextResolve) {
    const fromLifecycle = context.parentURL?.includes("/desktopWindowLifecycle.") ?? false;
    if (specifier === "electron") return { url: "stub:electron", shortCircuit: true };
    if (fromLifecycle && specifier === "./desktopWindowChrome.js") return { url: "stub:chrome", shortCircuit: true };
    if (fromLifecycle && specifier === "./desktopWindowStartup.js") return { url: "stub:startup", shortCircuit: true };
    if (fromLifecycle && specifier === "./databaseStartupRelay.js") return { url: "stub:relay", shortCircuit: true };
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    const source = STUBS[url];
    if (source !== undefined) return { format: "module", source, shortCircuit: true };
    return nextLoad(url, context);
  },
});

const silent = { info: () => undefined, warn: () => undefined };

async function openWindow(forceQuitRef: { current: boolean }, hosts: Map<number, unknown>, events: string[]) {
  const { createWindow } = await import("../packages/desktop/src/main/desktopWindowLifecycle.ts");
  createWindow({
    iconPath: "/icon.png",
    preloadPath: "/preload.js",
    logger: silent,
    forceQuitRef,
    windowHostProcessMap: hosts as never,
    spawnHostProcess: (_win, label) => {
      events.push(`spawn ${label}`);
      return { pid: 1, label } as never;
    },
    disposeHostProcess: (child, reason) => {
      events.push(`dispose ${(child as unknown as { label: string }).label} ${reason}`);
    },
    disposeRemoteWorkspaceSessionsForWindow: (windowId) => {
      events.push(`dispose-remote ${windowId}`);
    },
    reattachRemoteWorkspaceSessionsForWindow: () => undefined,
    agentSpawnFallbackCwd: "/tmp",
    runtimeProcessEnvFallbackPatch: {},
  });
  await new Promise((resolve) => setImmediate(resolve));
  return fakes.created.at(-1)!;
}

/** Electron emits "closed" only when "close" was not prevented. */
function userClose(win: FakeWindow): boolean {
  let prevented = false;
  win.listeners.get("close")!({ preventDefault: () => (prevented = true) });
  if (!prevented) win.listeners.get("closed")!();
  return prevented;
}

test(
  "createWindow: the last window hides and keeps its Host; a real close or a quit disposes it",
  { skip: process.platform !== "darwin" && "macOS close behavior" },
  async () => {
    const events: string[] = [];
    const hosts = new Map<number, unknown>();
    const forceQuitRef = { current: false };
    const first = await openWindow(forceQuitRef, hosts, events);
    assert.deepEqual(events, ["spawn local-1"], "the window's Host starts with it");
    assert.equal(hosts.has(1), true);

    // The only window: hidden, not closed; its Host keeps running so tasks continue.
    assert.equal(userClose(first), true);
    assert.equal(first.visible, false);
    assert.equal(hosts.has(1), true);
    assert.deepEqual(events, ["spawn local-1"]);

    // A second visible window: closing the first one now really closes it and disposes its Host.
    first.visible = true;
    const second = await openWindow(forceQuitRef, hosts, events);
    fakes.all = [first, second];
    assert.equal(userClose(first), false);
    assert.deepEqual(events.slice(2), ["dispose local-1 local-1:window-closed", "dispose-remote 1"]);
    assert.equal(hosts.has(1), false);
    assert.equal(hosts.has(2), true);

    // Quitting closes even the last window.
    fakes.all = [second];
    forceQuitRef.current = true;
    assert.equal(userClose(second), false);
    assert.deepEqual(events.slice(4), ["dispose local-2 local-2:window-closed", "dispose-remote 2"]);
    assert.equal(hosts.size, 0);
  },
);
