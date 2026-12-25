import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";
import { DeepLinkRendererReadiness } from "../packages/desktop/src/main/deepLinkRendererReadiness.js";

const repo = (path: string) => readFileSync(resolve(import.meta.dirname, "..", path), "utf8");

test("a folder opened into a running window waits for that renderer, then is delivered", () => {
  const readiness = new DeepLinkRendererReadiness();
  // Window 1 is still restoring its tabs: hold the request.
  assert.equal(readiness.route("/work/alpha", 1), "queued");
  assert.deepEqual(readiness.markReady(2), [], "another window does not take a targeted request");
  assert.deepEqual(readiness.markReady(1), ["/work/alpha"]);
  // Once ready, later requests go straight through.
  assert.equal(readiness.route("/work/beta", 1), "send");
  assert.equal(readiness.pendingCount, 0);
});

test("cold-start requests without a window go to the first ready renderer, in order, none dropped", () => {
  const readiness = new DeepLinkRendererReadiness();
  readiness.queueWithoutWindow("/work/one");
  readiness.queueWithoutWindow("/work/two");
  assert.deepEqual(readiness.markReady(7), ["/work/one", "/work/two"]);
  assert.deepEqual(readiness.markReady(8), []);
});

test("a reload makes the renderer not ready again; a closed window hands its requests on", () => {
  const readiness = new DeepLinkRendererReadiness();
  readiness.markReady(3);
  readiness.markNotReady(3);
  assert.equal(readiness.route("/work/reloading", 3), "queued");
  readiness.clearWindow(3);
  assert.equal(readiness.isReady(3), false);
  assert.deepEqual(readiness.markReady(4), ["/work/reloading"]);
});

test("the renderer reports readiness after its tabs are restored", () => {
  const root = repo("packages/ui/src/Root.tsx");
  assert.match(root, /platform\.notifyRendererReady\(\)/);
  const effects = repo("packages/ui/src/root/useRootPlatformEffects.ts");
  assert.match(effects, /platform\.onOpenWorkspacePath && canBootstrapInitialWorkspace/);
  assert.doesNotMatch(repo("packages/desktop/src/main/desktopDeepLink.ts"), /hit-and-off/);
});

test("the desktop renderer has no splash: the window shows the app shell first", () => {
  const html = repo("packages/desktop/src/renderer/index.html");
  assert.doesNotMatch(html, /id="loading"|startup-logo|orvlet-startup-ready|orvlet-react-startup-ready/);
  const brand = repo("packages/desktop/scripts/brand-assets.mjs");
  assert.doesNotMatch(brand, /path: "packages\/desktop\/src\/renderer\/index\.html"/);
  const chrome = repo("packages/desktop/src/main/desktopWindowChrome.ts");
  assert.match(chrome, /show: false/);
  const startup = repo("packages/desktop/src/main/desktopWindowStartup.ts");
  assert.match(startup, /"ready-to-show"/);
  assert.match(startup, /fallback-timeout/);
  const renderer = repo("packages/desktop/src/renderer/src/main.tsx");
  assert.match(renderer, /flushSync\(renderDatabaseStartup\)/);
  assert.doesNotMatch(repo("packages/ui/src/Root.tsx"), /<RootStartupLoading\b/);
});

test("the Local Host starts with the window and storage preparation does not wait for the CLI exit watchdog", () => {
  const lifecycle = repo("packages/desktop/src/main/desktopWindowLifecycle.ts");
  assert.match(lifecycle, /"window-created"/);
  const prep = repo("packages/desktop/src/host/storagePreparationProcesses.ts");
  assert.match(prep, /storagePreparationWorker\.js/);
  assert.match(prep, /startup\/storagePrepared[\s\S]*settle\(\);\s*terminate\(\);/);
});

test("the startup specification describes the shell-first startup", () => {
  const spec = repo("specs/standalone-desktop.md");
  assert.match(spec, /^## Startup$/m);
});

test("the desktop renderer entry stays split from the full @orvlet/ui barrel and lazy-loads the business root", () => {
  const mainEntry = repo("packages/desktop/src/renderer/src/main.tsx");
  assert.match(mainEntry, /from "@orvlet\/ui\/startup-shell"/);
  assert.match(mainEntry, /import\("\.\/appRootLoader\.js"\)/);
  assert.doesNotMatch(mainEntry, /from "@orvlet\/ui"(?!\/)/);
  assert.doesNotMatch(mainEntry, /from "@orvlet\/client"/);
  assert.doesNotMatch(mainEntry, /from "@orvlet\/shared"(?!\/)/);
  // Message listeners must be registered synchronously before flushSync and lazy root import.
  const listenerIndex = mainEntry.indexOf('window.addEventListener("message", handleServicePortMessage)');
  const flushIndex = mainEntry.indexOf("flushSync(renderDatabaseStartup)");
  const loadRootIndex = mainEntry.indexOf("void ensureAppRootModuleLoading()");
  assert.ok(listenerIndex > 0 && flushIndex > listenerIndex && loadRootIndex > flushIndex);
});

test("Main does not serially await non-window-blocking browser stores or OS Finder/cleanup work before primary window creation", () => {
  const mainProcess = repo("packages/desktop/src/main/index.ts");
  const whenReadyStart = mainProcess.indexOf("app.whenReady().then(async () => {");
  const ensureWindowCall = mainProcess.indexOf('await primaryWindowCoordinator.ensurePrimaryWindow("app-ready")', whenReadyStart);
  assert.ok(whenReadyStart > 0 && ensureWindowCall > whenReadyStart);
  const preWindowSection = mainProcess.slice(whenReadyStart, ensureWindowCall);
  assert.doesNotMatch(preWindowSection, /await createBrowserDownloadHistory\(/);
  assert.doesNotMatch(preWindowSection, /await createBrowserCookiePolicy\(/);
  assert.doesNotMatch(preWindowSection, /await browserCookiePolicy\.enforce\(/);
  assert.doesNotMatch(preWindowSection, /await createActivityTimelineService\(/);
  assert.doesNotMatch(preWindowSection, /await createBrowserHistoryStore\(/);
  assert.doesNotMatch(preWindowSection, /await resolveSavedPasswordSource\(/);
  assert.doesNotMatch(preWindowSection, /await browserTaskProfiles\.removeReleasedAtStartup\(/);
  assert.doesNotMatch(preWindowSection, /await installArtifactSandbox\(/);
  assert.doesNotMatch(preWindowSection, /^\s{2}installFinderOpenFolderWorkflow\(/m);
  // Security and settings gates still stay before primary window creation.
  assert.match(preWindowSection, /await enforceManagedPolicyAtStartup\(/);
  assert.match(preWindowSection, /await desktopAppLockBootstrapReady;/);
  assert.match(preWindowSection, /await applyDesktopChromiumNetworkPolicies\(/);
  assert.match(preWindowSection, /installDesktopSessionPermissionPolicy\(/);
  assert.match(preWindowSection, /installArtifactSandbox\(/);
});
