import assert from "node:assert/strict";
import test from "node:test";
import { registerHooks } from "node:module";
import { readFile } from "node:fs/promises";
import {
  activateMainWindow, createPrimaryWindowCoordinator, revealMainWindow,
} from "../packages/desktop/src/main/primaryWindowCoordinator.ts";
import { resolveDesktopBackgroundAcceptance } from "../packages/desktop/scripts/desktop-runtime-identity.mjs";

const envFor = (id: string): Record<string, string> => {
  const home = `/tmp/orvlet-background-tests/${id}`;
  return {
    ORVLET_DESKTOP_BACKGROUND_ACCEPTANCE: "1", ORVLET_DESKTOP_APPLICATION_NAME: `Orvlet acceptance ${id}`,
    HOME: home, USERPROFILE: home, ORVLET_DATA_BASE_DIR: home, ORVLET_DESKTOP_HOME_DIR: home,
    ORVLET_DESKTOP_USER_DATA_DIR: `${home}/profile`, ORVLET_DESKTOP_SESSION_DATA_DIR: `${home}/session`,
    ORVLET_STORAGE_DIR: `${home}/.orvlet`, ORVLET_HOME: `${home}/.orvlet`,
    ORVLET_SESSION_DB_PATH: `${home}/.orvlet/sessions.db`,
    ORVLET_PERSONAL_PROVIDER_CONFIG_FILE: `${home}/.orvlet/v2/provider_config.json`,
  };
};

test("normal launch stays normal and invalid opt-in values fail closed", () => {
  assert.equal(resolveDesktopBackgroundAcceptance({}), false);
  for (const value of ["", " ", "0"]) assert.equal(resolveDesktopBackgroundAcceptance({ ORVLET_DESKTOP_BACKGROUND_ACCEPTANCE: value }), false);
  for (const value of ["true", "yes", "2", "false"]) assert.throws(() => resolveDesktopBackgroundAcceptance({ ...envFor("A"), ORVLET_DESKTOP_BACKGROUND_ACCEPTANCE: value }), /must be 0 or 1/);
  assert.equal(resolveDesktopBackgroundAcceptance({ ...envFor("A"), ORVLET_DESKTOP_BACKGROUND_ACCEPTANCE: " 1 " }), true);
});

test("background launch refuses missing, default, shared and escaped identity/data configuration", () => {
  const good = envFor("A");
  for (const key of Object.keys(good).filter(key => key !== "ORVLET_DESKTOP_BACKGROUND_ACCEPTANCE")) {
    const missing = { ...good }; delete missing[key];
    assert.throws(() => resolveDesktopBackgroundAcceptance(missing), /Background acceptance/, key);
  }
  for (const name of ["Orvlet", "Orvlet Dev", "Orvlet Preview"]) assert.throws(() => resolveDesktopBackgroundAcceptance({ ...good, ORVLET_DESKTOP_APPLICATION_NAME: name }), /distinct explicit/);
  for (const path of ["relative", "/tmp/orvlet-background-tests/A/../other/profile", good.HOME]) assert.throws(() => resolveDesktopBackgroundAcceptance({ ...good, ORVLET_DESKTOP_USER_DATA_DIR: path }), /beneath/, path);
  assert.throws(() => resolveDesktopBackgroundAcceptance({ ...good, HOME: "/Users/personal" }), /HOME/);
  assert.throws(() => resolveDesktopBackgroundAcceptance({ ...good, ORVLET_DESKTOP_SESSION_DATA_DIR: good.ORVLET_DESKTOP_USER_DATA_DIR }), /distinct Electron/);
  assert.throws(() => resolveDesktopBackgroundAcceptance({ ...good, ORVLET_DESKTOP_USE_ELECTRON_DEFAULT_USER_DATA: "1" }), /default userData/);
});

test("two explicit profiles have distinct process identities and every mutable path", () => {
  const a = envFor("A"), b = envFor("B");
  assert.equal(resolveDesktopBackgroundAcceptance(a), true);
  assert.equal(resolveDesktopBackgroundAcceptance(b), true);
  for (const key of Object.keys(a).filter(key => key !== "ORVLET_DESKTOP_BACKGROUND_ACCEPTANCE")) assert.notEqual(a[key], b[key], key);
});

function windowPort(calls: string[], visible = false) {
  return { isDestroyed: () => false, isVisible: () => visible, isMinimized: () => true,
    restore: () => calls.push("restore"), show: () => calls.push("show"), focus: () => calls.push("focus") };
}

test("normal reveal and activation retain original show/restore/application/focus ordering", () => {
  let calls: string[] = [];
  assert.equal(revealMainWindow(windowPort(calls)), true); assert.deepEqual(calls, ["show"]);
  calls = []; assert.equal(revealMainWindow(windowPort(calls, true)), false); assert.deepEqual(calls, []);
  activateMainWindow(windowPort(calls), false, () => calls.push("app-show"));
  assert.deepEqual(calls, ["restore", "show", "app-show", "focus"]);
  calls = []; activateMainWindow(windowPort(calls, true)); assert.deepEqual(calls, ["restore", "focus"]);
});

test("background reveal, activation and second-instance activation never call native surface ports", () => {
  const calls: string[] = [], win = windowPort(calls);
  assert.equal(revealMainWindow(win, true), false);
  activateMainWindow(win, true, () => calls.push("app-show"));
  assert.deepEqual(calls, []);
});

test("background acceptance activation keeps the existing window hidden without restoring or focusing it", async () => {
  const calls: string[] = [];
  const coordinator = createPrimaryWindowCoordinator({
    backgroundAcceptance: true,
    listWindows: () => [{
      isDestroyed: () => false, isVisible: () => false, isMinimized: () => true,
      restore: () => calls.push("restore"), show: () => calls.push("show"), focus: () => calls.push("focus"),
    }],
    resolveStartupWindowBootstrap: async () => ({}),
    createWindow: () => calls.push("create"), logger: { info: () => undefined },
  });
  await coordinator.ensurePrimaryWindow("app-activate");
  assert.deepEqual(calls, []);
});

test("normal coordinator activation is unchanged and simultaneous activation creates one owner", async () => {
  const calls: string[] = [];
  const reused = createPrimaryWindowCoordinator({ listWindows: () => [windowPort(calls)], resolveStartupWindowBootstrap: async () => ({}), createWindow: () => calls.push("create"), logger: { info: () => undefined } });
  await reused.ensurePrimaryWindow("app-activate"); assert.deepEqual(calls, ["restore", "show", "focus"]);
  let finish!: (value: {}) => void, created = 0;
  const pending = new Promise<{}>(resolve => { finish = resolve; });
  const background = createPrimaryWindowCoordinator({ backgroundAcceptance: true, listWindows: () => [], resolveStartupWindowBootstrap: () => pending, createWindow: () => { created++; }, logger: { info: () => undefined } });
  const first = background.ensurePrimaryWindow("startup"), next = background.ensurePrimaryWindow("activate");
  finish({}); await Promise.all([first, next]); assert.equal(created, 1);
});

// Load the real timer/reveal wiring through its existing port, without importing Electron in Node.
const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (context.parentURL?.includes("/desktopWindowStartup.") && specifier === "./desktopWindowChrome.js") return { url: "stub:background-chrome", shortCircuit: true };
    return next(specifier, context);
  },
  load(url, context, next) {
    if (url === "stub:background-chrome") return { format: "module", shortCircuit: true,
      source: "export function revealDesktopWindow(win) { return globalThis.__backgroundReveal(win); }" };
    return next(url, context);
  },
});
test("ready-to-show, fallback, load failure and renderer crash obey the same reveal mode", async () => {
  const { attachStartupWindowReveal } = await import("../packages/desktop/src/main/desktopWindowStartup.ts");
  type TestGlobal = typeof globalThis & { __backgroundReveal?: (win: Parameters<typeof revealMainWindow>[0]) => boolean };
  const testGlobal = globalThis as TestGlobal;
  for (const background of [false, true]) {
    for (const event of ["ready-to-show", "fallback-timeout", "did-fail-load", "render-process-gone"]) {
      const calls: string[] = [], events = new Map<string, () => void>();
      const win = { ...windowPort(calls), once: (name: string, fn: () => void) => events.set(name, fn), webContents: { once: (name: string, fn: () => void) => events.set(name, fn) } };
      testGlobal.__backgroundReveal = target => revealMainWindow(target, background);
      attachStartupWindowReveal(win as unknown as import("electron").BrowserWindow, "fixture", { info: () => undefined, warn: () => undefined }, 5);
      if (event === "fallback-timeout") await new Promise(resolve => setTimeout(resolve, 15));
      else events.get(event)!();
      assert.deepEqual(calls, background ? [] : ["show"], `${background}:${event}`);
      events.get("closed")!();
    }
  }
  delete testGlobal.__backgroundReveal;
  hooks.deregister();
});

test("production and launcher wiring use the same mode without changing security or task ownership", async () => {
  const read = (path: string) => readFile(new URL(`../${path}`, import.meta.url), "utf8");
  const [main, chrome, deepLink, lifecycle, runtime, launcher, early, shortcuts] = await Promise.all([
    "packages/desktop/src/main/index.ts", "packages/desktop/src/main/desktopWindowChrome.ts",
    "packages/desktop/src/main/desktopDeepLink.ts", "packages/desktop/src/main/desktopWindowLifecycle.ts",
    "packages/desktop/src/main/desktopRuntimeEnv.ts", "tests/fixtures/desktop-acceptance-helpers.mjs",
    "packages/desktop/src/main/desktopDataBaseDirBootstrap.ts", "packages/desktop/src/main/shortcuts/shortcutsSpotlightMain.ts",
  ].map(read));
  assert.match(early, /if \(resolveDesktopBackgroundAcceptance\(process.env\)\) return null/);
  assert.match(shortcuts, /runtimeBackgroundAcceptance\s*\? Promise.resolve\(false\)/);
  assert.match(runtime, /runtimeBackgroundAcceptance = resolveDesktopBackgroundAcceptance\(process.env\)/);
  assert.match(chrome, /return revealMainWindow\(win, runtimeBackgroundAcceptance\)/);
  assert.match(chrome, /runtimeBackgroundAcceptance \? \{ focusable: false \} : \{\}/);
  assert.match(chrome, /runtimeBackgroundAcceptance \? \{ backgroundThrottling: false \} : \{\}/);
  assert.match(chrome, /sandbox: true/); assert.match(chrome, /contextIsolation: true/); assert.match(chrome, /webSecurity: true/);
  assert.match(main, /!app.isPackaged && !runtimeBackgroundAcceptance/);
  assert.match(main, /backgroundAcceptance: runtimeBackgroundAcceptance/);
  assert.match(main, /bootstrapSettings.dataBaseDir && !runtimeBackgroundAcceptance/);
  assert.match(main, /if \(win\) activateMainWindow\(win, runtimeBackgroundAcceptance\)/);
  assert.match(main, /setActivationPolicy\("accessory"\)/); assert.doesNotMatch(main, /setActivationPolicy\("prohibited"\)/);
  assert.match(main, /\[acceptance-mode\]/);
  assert.match(deepLink, /activateMainWindow\(targetWindow, runtimeBackgroundAcceptance, \(\) => app.show\(\)\)/);
  assert.match(deepLink, /rendererReadiness.route\(path, targetWebContentsId\)/);
  assert.match(lifecycle, /process.platform === "darwin" && !runtimeBackgroundAcceptance/);
  assert.match(lifecycle, /if \(!runtimeBackgroundAcceptance\) existingWin.focus\(\)/);
  assert.match(launcher, /ORVLET_DESKTOP_BACKGROUND_ACCEPTANCE: backgroundAcceptance \? "1" : "0"/);
  assert.match(launcher, /return \{ app, page, backgroundAcceptance \}/);
  // The page wait is assigned inside a try so a failed wait stops the app it never hands back.
  const pageWait = launcher.indexOf("page = await waitFor");
  assert.ok(pageWait > 0 && launcher.indexOf("onApp?.(app)") >= 0 && launcher.indexOf("onApp?.(app)") < pageWait, "The existing owner can retain an acquired app before renderer readiness fails");
});
