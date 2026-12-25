import "./domGlobals.js";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { IPlatformService, PendingQuickEntry } from "@orvlet/shared";
import type { CreateTaskRequest } from "../src/app-shell/types.js";
import { useOpenedFilesIntake } from "../src/root/useOpenedFilesIntake.js";
import { useQuickEntryIntake } from "../src/root/useQuickEntryIntake.js";

registerHooks({
  load(url, context, nextLoad) {
    if (/\.(?:png|jpe?g|gif|webp|svg|css|mp3|wav|woff2?)(\?.*)?$/u.test(url)) {
      return { format: "module", source: `export default ${JSON.stringify(url)};`, shortCircuit: true };
    }
    return nextLoad(url, context);
  },
});

const { resolveRootIntakeCapabilities } = await import("../src/Root.js");

function fullIntakePlatform(): Partial<IPlatformService> {
  return {
    takeQuickEntries: async () => [],
    onQuickEntryAvailable: () => () => {},
    syncQuickEntryTarget: () => {},
    takeOpenedFiles: async () => [],
    onOpenedFilesAvailable: () => () => {},
    onSelectedTextAiActionRequested: () => () => {},
    completeSelectedTextAiAction: () => {},
    installDownloadedUpdate: async () => ({ started: false }),
    consumeUpdateInstallResult: async () => null,
    onUpdateAvailable: () => () => {},
  };
}

test("OrvletMac enables Finder, Quick Entry/Shortcuts, and Services intakes only when platform capabilities exist, keeping Electron-only hosts off", () => {
  const withCapabilities = resolveRootIntakeCapabilities({
    isDesktop: false,
    isMacDesktop: true,
    isStartupRenderBlocked: false,
    hasCompletedFullRestore: true,
    isTaskWindow: false,
    platform: fullIntakePlatform(),
  });
  assert.equal(withCapabilities.quickEntryIntakeEnabled, true);
  assert.equal(withCapabilities.openedFilesIntakeEnabled, true);
  assert.equal(withCapabilities.selectedTextAiActionIntakeMounted, true);

  // Electron-only hosts must never mount in OrvletMac even if optional platform methods exist.
  assert.equal(withCapabilities.appshotIntakeEnabled, false);
  assert.equal(withCapabilities.userBrowserShareIntakeEnabled, false);
  assert.equal(withCapabilities.holdToDictateMounted, false);
  assert.equal(withCapabilities.quitHoldOverlayEnabled, false);
  assert.equal(withCapabilities.updateInstallHostMounted, false);
  assert.equal(withCapabilities.updateAvailableNoticeMounted, false);

  const withoutCapabilities = resolveRootIntakeCapabilities({
    isDesktop: false,
    isMacDesktop: true,
    isStartupRenderBlocked: false,
    hasCompletedFullRestore: true,
    isTaskWindow: false,
    platform: {},
  });
  assert.equal(withoutCapabilities.quickEntryIntakeEnabled, false);
  assert.equal(withoutCapabilities.openedFilesIntakeEnabled, false);
  assert.equal(withoutCapabilities.selectedTextAiActionIntakeMounted, false);
});

test("Electron macOS preserves all intakes and Electron-only hosts; non-macOS Electron excludes macOS Services and Hold-to-Dictate", () => {
  const macElectron = resolveRootIntakeCapabilities({
    isDesktop: true,
    isMacDesktop: true,
    isStartupRenderBlocked: false,
    hasCompletedFullRestore: true,
    isTaskWindow: false,
    platform: fullIntakePlatform(),
  });
  assert.deepEqual(macElectron, {
    quickEntryIntakeEnabled: true,
    openedFilesIntakeEnabled: true,
    appshotIntakeEnabled: true,
    userBrowserShareIntakeEnabled: true,
    selectedTextAiActionIntakeMounted: true,
    holdToDictateMounted: true,
    quitHoldOverlayEnabled: true,
    updateInstallHostMounted: true,
    updateAvailableNoticeMounted: true,
  });

  const nonMacElectron = resolveRootIntakeCapabilities({
    isDesktop: true,
    isMacDesktop: false,
    isStartupRenderBlocked: false,
    hasCompletedFullRestore: true,
    isTaskWindow: false,
    platform: fullIntakePlatform(),
  });
  assert.equal(nonMacElectron.quickEntryIntakeEnabled, true);
  assert.equal(nonMacElectron.openedFilesIntakeEnabled, true);
  assert.equal(nonMacElectron.appshotIntakeEnabled, true);
  assert.equal(nonMacElectron.userBrowserShareIntakeEnabled, true);
  assert.equal(nonMacElectron.quitHoldOverlayEnabled, true);
  assert.equal(nonMacElectron.updateInstallHostMounted, true);
  assert.equal(nonMacElectron.updateAvailableNoticeMounted, true);
  assert.equal(nonMacElectron.selectedTextAiActionIntakeMounted, false);
  assert.equal(nonMacElectron.holdToDictateMounted, false);
});

test("plain browser web and unready/task-window states keep desktop intakes disabled", () => {
  const browserWeb = resolveRootIntakeCapabilities({
    isDesktop: false,
    isMacDesktop: false,
    isStartupRenderBlocked: false,
    hasCompletedFullRestore: true,
    isTaskWindow: false,
    platform: fullIntakePlatform(),
  });
  assert.deepEqual(browserWeb, {
    quickEntryIntakeEnabled: false,
    openedFilesIntakeEnabled: false,
    appshotIntakeEnabled: false,
    userBrowserShareIntakeEnabled: false,
    selectedTextAiActionIntakeMounted: false,
    holdToDictateMounted: false,
    quitHoldOverlayEnabled: false,
    updateInstallHostMounted: false,
    updateAvailableNoticeMounted: false,
  });

  const blockedMac = resolveRootIntakeCapabilities({
    isDesktop: false,
    isMacDesktop: true,
    isStartupRenderBlocked: true,
    hasCompletedFullRestore: true,
    isTaskWindow: false,
    platform: fullIntakePlatform(),
  });
  assert.equal(blockedMac.quickEntryIntakeEnabled, false);
  assert.equal(blockedMac.openedFilesIntakeEnabled, false);

  const taskWindowMac = resolveRootIntakeCapabilities({
    isDesktop: false,
    isMacDesktop: true,
    isStartupRenderBlocked: false,
    hasCompletedFullRestore: false,
    isTaskWindow: true,
    platform: fullIntakePlatform(),
  });
  assert.equal(taskWindowMac.quickEntryIntakeEnabled, false);
  assert.equal(taskWindowMac.openedFilesIntakeEnabled, false);
  assert.equal(taskWindowMac.selectedTextAiActionIntakeMounted, false);
});

test("OrvletMac intake hooks activate and clean up cleanly when gated by resolveRootIntakeCapabilities", async () => {
  let quickEntryListener: (() => void) | null = null;
  let openedFilesListener: (() => void) | null = null;
  let quickEntryDisposed = 0;
  let openedFilesDisposed = 0;
  const queuedEntries: PendingQuickEntry[] = [
    { id: "qe-1", text: "Summarize recent diff", createdAt: 1 },
  ];
  const queuedFiles: string[] = ["/workspace/alpha/README.md"];

  const platform = {
    takeQuickEntries: async () => queuedEntries.splice(0, queuedEntries.length),
    onQuickEntryAvailable: (cb: () => void) => {
      quickEntryListener = cb;
      return () => {
        quickEntryDisposed += 1;
        quickEntryListener = null;
      };
    },
    takeOpenedFiles: async () => queuedFiles.splice(0, queuedFiles.length),
    onOpenedFilesAvailable: (cb: () => void) => {
      openedFilesListener = cb;
      return () => {
        openedFilesDisposed += 1;
        openedFilesListener = null;
      };
    },
  } as unknown as IPlatformService;

  const started: Array<{ source: string; request: CreateTaskRequest }> = [];
  const capabilities = resolveRootIntakeCapabilities({
    isDesktop: false,
    isMacDesktop: true,
    isStartupRenderBlocked: false,
    hasCompletedFullRestore: true,
    isTaskWindow: false,
    platform,
  });

  function IntakeHarness() {
    useQuickEntryIntake({
      platform,
      enabled: capabilities.quickEntryIntakeEnabled,
      activeTab: null,
      tabs: [],
      startNewTask: (source, request) => started.push({ source, request }),
    });
    useOpenedFilesIntake({
      platform,
      enabled: capabilities.openedFilesIntakeEnabled,
      startNewTask: (source, request) => started.push({ source, request }),
      activeWorkspaceKey: () => null,
    });
    return null;
  }

  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);

  try {
    await act(async () => {
      root.render(<IntakeHarness />);
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    assert.ok(quickEntryListener !== null, "OrvletMac subscribes to Quick Entry intake");
    assert.ok(openedFilesListener !== null, "OrvletMac subscribes to Finder opened-files intake");
    assert.equal(started.some((item) => item.source === "quick-entry"), true);
    assert.equal(started.some((item) => item.source === "open-files"), true);
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }

  assert.equal(quickEntryDisposed, 1);
  assert.equal(openedFilesDisposed, 1);
});
