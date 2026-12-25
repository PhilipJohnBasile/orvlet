import assert from "node:assert/strict";
import test from "node:test";
import { DesktopCommandIds, type IPlatformService } from "@orvlet/shared";
import { createNativeMacPlatform, isNativeMacBridgeAvailable, type NativeMacBridge } from "../src/nativeMacBridge.js";

function fixture() {
  const calls: unknown[][] = [];
  const listeners = new Map<string, (payload: unknown) => void>();
  const classNames: string[] = [];
  let currentTime = 1_000_000;
  const fallbackCommands: string[] = [];
  const platformFallback = {
    canSelectFilePath: false,
    selectDirectory: async () => null,
    openExternal: async () => ({ opened: false }),
    getPathForFile: () => null,
    executeDesktopCommand: async (command) => {
      fallbackCommands.push(command);
    },
  } as IPlatformService;

  const sampleTelemetry = {
    thermalState: "nominal" as const,
    isLowPowerModeEnabled: false,
    physicalMemoryBytes: 128 * 1024 ** 3,
    availableMemoryBytes: 96 * 1024 ** 3,
    activeProcessorCount: 16,
  };

  const bridge: NativeMacBridge = {
    invoke: async (method, params) => {
      calls.push([method, params]);
      return ({
        selectDirectory: "/tmp/workspace",
        selectFile: "/tmp/file",
        selectFiles: ["/tmp/file", "/tmp/other"],
        saveFile: { success: true, path: "/tmp/saved.txt" },
        openExternal: { opened: true },
        openInFileManager: { success: true },
        openExternalFile: { success: true },
        quickLookFile: { success: true },
        openPrivacyAndSecuritySettings: true,
        confirmHighRiskApproval: { approved: false, method: "touch-id" },
        getDesktopZoomLevel: { zoomLevel: 2 },
        getSystemTelemetry: sampleTelemetry,
      }[method as string] ?? null) as never;
    },
    subscribe: (event, handler) => {
      listeners.set(event, handler);
      return () => { listeners.delete(event); };
    },
  };
  const documentRoot = {
    classList: { add: (name: string) => classNames.push(name) },
  } as HTMLElement;
  const source = { __orvletMacBridge: bridge };
  return {
    calls, listeners, classNames, platformFallback, documentRoot, source, sampleTelemetry, fallbackCommands,
    advanceTime: (ms: number) => { currentTime += ms; },
    platform: () => createNativeMacPlatform(platformFallback, source, documentRoot, () => currentTime),
  };
}

test("without a valid bridge the browser platform and document are untouched", async () => {
  const { platformFallback, classNames, documentRoot } = fixture();
  classNames.length = 0;
  for (const source of [{}, { __orvletMacBridge: null }, { __orvletMacBridge: { invoke() {} } }]) {
    assert.equal(isNativeMacBridgeAvailable(source), false);
    assert.equal(createNativeMacPlatform(platformFallback, source, documentRoot), platformFallback);
  }
  assert.deepEqual(classNames, []);
  assert.equal(platformFallback.canSelectFilePath, false);
  assert.equal(await platformFallback.selectDirectory(), null);
});

test("the native adapter sends typed platform calls and preserves unrelated browser bindings", async () => {
  const { calls, classNames, source, platform, sampleTelemetry, fallbackCommands } = fixture();
  const native = platform();
  assert.equal(isNativeMacBridgeAvailable(source), true);
  assert.deepEqual(classNames, ["platform-mac-desktop"]);
  assert.equal(native.canSelectFilePath, true);
  assert.equal(native.getPathForFile?.({ name: "unseen.txt" }), null);
  assert.equal(await native.selectDirectory(), "/tmp/workspace");
  assert.equal(await native.selectFile(), "/tmp/file");
  assert.deepEqual(await native.selectFiles?.(), ["/tmp/file", "/tmp/other"]);
  assert.deepEqual(await native.saveFile?.({ data: new Uint8Array([255, 0, 1]).buffer, suggestedName: "test.bin" }),
    { success: true, path: "/tmp/saved.txt" });
  assert.deepEqual(await native.openExternal("https://example.org"), { opened: true });
  assert.deepEqual(await native.openInFileManager("/tmp"), { success: true });
  assert.deepEqual(await native.openExternalFile?.("/tmp/file"), { success: true });
  assert.deepEqual(await native.previewLocalFile?.("/tmp/doc.docx"), { ok: true });
  assert.deepEqual(await native.localFileAction?.("quick-look", "/tmp/doc.docx"), { ok: true });
  assert.deepEqual(await native.localFileAction?.("open", "/tmp/doc.docx"), { ok: true });
  assert.deepEqual(await native.localFileAction?.("reveal", "/tmp/doc.docx"), { ok: true });
  assert.equal(await native.openPrivacyAndSecuritySettings?.(), true);
  assert.deepEqual(await native.confirmHighRiskApproval?.({ reason: "approve an action" }),
    { approved: false, method: "touch-id" });
  assert.deepEqual(await native.getDesktopZoomLevel?.(), { zoomLevel: 2 });
  await native.setDesktopZoomLevel?.(99);
  await native.setDesktopZoomLevel?.(Number.NaN);
  await native.setWindowTitle?.("Running · Fix\u0007 auth — Orvlet");
  await native.setWindowTitle?.("   \u0000  ");
  assert.deepEqual(await native.getSystemTelemetry?.(), sampleTelemetry);
  await native.executeDesktopCommand(DesktopCommandIds.ZoomIn);
  await native.executeDesktopCommand(DesktopCommandIds.ZoomOut);
  await native.executeDesktopCommand(DesktopCommandIds.ResetZoom);
  await native.executeDesktopCommand(DesktopCommandIds.ShowAbout);
  assert.deepEqual(fallbackCommands, [DesktopCommandIds.ShowAbout]);
  await native.setTitleBarTheme("dim");
  native.triggerHapticFeedback?.("alignment");
  native.syncWindowUnreadCount(3);
  native.showTaskNotification({
    taskId: "task",
    status: "completed",
    title: "Done",
    body: "Finished",
    requestId: "request",
    deliverWhenActive: true,
    playSound: false,
    dockBounce: true,
  });
  native.showTaskNotification({
    taskId: "task-classic",
    status: "permission_request",
    title: "Approval needed",
    body: "Run command",
    deliverWhenActive: false,
    playSound: true,
    soundChoice: "classic",
    dockBounce: true,
  });
  native.setKeepAwake?.(true);
  native.notifyRendererReady();
  assert.deepEqual(calls, [
    ["selectDirectory", {}], ["selectFile", {}], ["selectFiles", {}],
    ["saveFile", { suggestedName: "test.bin", base64: "/wAB" }],
    ["openExternal", { url: "https://example.org" }],
    ["openInFileManager", { path: "/tmp" }], ["openExternalFile", { path: "/tmp/file" }],
    ["quickLookFile", { path: "/tmp/doc.docx" }],
    ["quickLookFile", { path: "/tmp/doc.docx" }],
    ["openExternalFile", { path: "/tmp/doc.docx" }],
    ["openInFileManager", { path: "/tmp/doc.docx" }],
    ["openPrivacyAndSecuritySettings", { pane: "filesAndFolders" }],
    ["confirmHighRiskApproval", { reason: "approve an action" }], ["getDesktopZoomLevel", {}],
    ["setDesktopZoomLevel", { zoomLevel: 5 }],
    ["setWindowTitle", { title: "Running · Fix auth — Orvlet" }],
    ["getSystemTelemetry", {}],
    ["getDesktopZoomLevel", {}], ["setDesktopZoomLevel", { zoomLevel: 3 }],
    ["getDesktopZoomLevel", {}], ["setDesktopZoomLevel", { zoomLevel: 1 }],
    ["setDesktopZoomLevel", { zoomLevel: 0 }],
    ["setTitleBarTheme", { theme: "dim" }], ["performHaptic", { pattern: "alignment" }],
    ["syncWindowUnreadCount", { count: 3 }],
    [
      "showTaskNotification",
      {
        taskId: "task",
        status: "completed",
        requestId: "request",
        title: "Done",
        body: "Finished",
        redactWhenLocked: true,
        deliverWhenActive: true,
        playSound: false,
        soundChoice: "none",
        dockBounce: true,
      },
    ],
    [
      "showTaskNotification",
      {
        taskId: "task-classic",
        status: "permission_request",
        title: "Approval needed",
        body: "Run command",
        redactWhenLocked: true,
        deliverWhenActive: false,
        playSound: true,
        soundChoice: "classic",
        dockBounce: true,
      },
    ],
    ["setKeepAwake", { active: true }],
    ["notifyRendererReady", {}],
  ]);
});

test("native event listeners validate payloads and unsubscribe", () => {
  const { listeners, platform } = fixture();
  const native = platform();
  const delivered: unknown[] = [];
  const disposers = [
    native.onNewTask(() => delivered.push("newTask")),
    native.onOpenWorkspace(() => delivered.push("openWorkspace")),
    native.onOpenWorkspacePath?.((path) => delivered.push(path)),
    native.onFocusTab((path) => delivered.push(path)),
    native.onNewTab(() => delivered.push("newTab")),
    native.onCloseActiveContextRequest?.(() => delivered.push("close")),
    native.onWindowFullscreenChanged((value) => delivered.push(value)),
    native.onTaskNotificationClick((id) => delivered.push(id)),
    native.onDesktopZoomLevelChanged?.((value) => delivered.push(value)),
    native.onWindowShortcutCommand?.((command) => delivered.push(command)),
    native.onMemoryPressure?.((level) => delivered.push(`pressure:${level}`)),
    native.onFilesDropped?.((paths) => delivered.push(paths)),
  ];
  for (const [event, payload] of [
    ["newTask", null], ["openWorkspace", null], ["openWorkspacePath", "/tmp/drop"],
    ["focusTab", "/tmp/focus"], ["newTab", null], ["closeActiveContextRequest", null],
    ["windowFullscreenChanged", true], ["windowFullscreenChanged", "true"],
    ["taskNotificationClick", "task"], ["taskNotificationClick", 123],
    ["desktopZoomLevelChanged", { zoomLevel: -1 }], ["desktopZoomLevelChanged", { zoomLevel: "invalid" }],
    ["windowShortcutCommand", "openSettings"], ["windowShortcutCommand", "toggleSidebar"],
    ["windowShortcutCommand", "openCommandCenter"], ["windowShortcutCommand", "anotherCommand"],
    ["memoryPressure", "warning"], ["memoryPressure", "critical"], ["memoryPressure", "nominal"],
    ["filesDropped", ["/tmp/a.pdf", "../relative.pdf", "/tmp/../escape.pdf", "/tmp/b.png"]],
    ["filesDropped", "not-an-array"],
  ] as const) {
    listeners.get(event)?.(payload);
  }
  assert.deepEqual(delivered, [
    "newTask", "openWorkspace", "/tmp/drop", "/tmp/focus", "newTab", "close",
    true, "task", { zoomLevel: -1 }, "openSettings", "toggleSidebar", "openCommandCenter",
    "pressure:warning", "pressure:critical", ["/tmp/a.pdf", "/tmp/b.png"],
  ]);
  disposers.forEach((dispose) => dispose?.());
  // Only the bridge's internal filesDropped listener (for DOM getPathForFile) remains active.
  assert.deepEqual([...listeners.keys()], ["filesDropped"]);
  listeners.get("filesDropped")?.(["/tmp/after-dispose.txt"]);
  assert.equal(delivered.length, 15);
});

test("Finder filesDropped connects to getPathForFile with basename matching, WeakMap stability, Unicode normalization, and TTL expiry", () => {
  const { listeners, platform, advanceTime } = fixture();
  const native = platform();

  listeners.get("filesDropped")?.([
    "/Users/me/Desktop/a/notes.txt",
    "/Users/me/Desktop/b/notes.txt",
    "/Users/me/Desktop/cafe\u0301.pdf",
  ]);

  const firstNotes = { name: "notes.txt" };
  const secondNotes = { name: "notes.txt" };
  const cafePdf = { name: "caf\u00e9.pdf" };
  const unrelated = { name: "other.txt" };

  assert.equal(native.getPathForFile?.(firstNotes), "/Users/me/Desktop/a/notes.txt");
  // Repeated lookups on the same File object stay deterministic.
  assert.equal(native.getPathForFile?.(firstNotes), "/Users/me/Desktop/a/notes.txt");
  assert.equal(native.getPathForFile?.(secondNotes), "/Users/me/Desktop/b/notes.txt");
  assert.equal(native.getPathForFile?.(cafePdf), "/Users/me/Desktop/cafe\u0301.pdf");
  assert.equal(native.getPathForFile?.(unrelated), null);

  // Stale drop batches expire so later unrelated file picks never collide by filename.
  listeners.get("filesDropped")?.(["/Users/me/Desktop/stale.pdf"]);
  advanceTime(15_000);
  assert.equal(native.getPathForFile?.({ name: "stale.pdf" }), null);
});

test("native save rejects unsupported URL and oversized inputs before invoking AppKit", async () => {
  const { calls, platform } = fixture();
  const native = platform();
  assert.equal((await native.saveFile?.({ sourceUrl: "https://example.org/file", suggestedName: "file" }))?.success, false);
  assert.equal((await native.saveFile?.({ data: new ArrayBuffer(16 * 1024 * 1024 + 1), suggestedName: "file" }))?.success, false);
  assert.deepEqual(calls, []);
});

test("quickLookFile propagates native failure results honestly", async () => {
  const { platformFallback, documentRoot } = fixture();
  const failingBridge: NativeMacBridge = {
    invoke: async () => ({ success: false, error: "The file could not be read for Quick Look." }) as never,
    subscribe: () => () => {},
  };
  const native = createNativeMacPlatform(platformFallback, { __orvletMacBridge: failingBridge }, documentRoot);
  assert.deepEqual(await native.previewLocalFile?.("/tmp/missing.docx"), {
    ok: false,
    error: "The file could not be read for Quick Look.",
  });
  assert.deepEqual(await native.localFileAction?.("quick-look", "/tmp/missing.docx"), {
    ok: false,
    error: "The file could not be read for Quick Look.",
  });
});

test("takePendingOrvletLinks parses share links through @orvlet/shared and subscribes to open events", async () => {
  const { platformFallback, documentRoot } = fixture();
  const listeners = new Map<string, (payload: unknown) => void>();
  const bridge: NativeMacBridge = {
    invoke: async (method) => {
      if (method === "takePendingOrvletLinks") {
        return [
          { id: "link-1", receivedAt: 1700000000000, url: "orvlet://new?prompt=Summarize%20README" },
          { id: "link-2", receivedAt: 1700000001000, url: "orvlet://unknown/route" },
          { id: "", receivedAt: 1, url: "orvlet://new?prompt=ignored" },
        ] as never;
      }
      return null as never;
    },
    subscribe: (event, handler) => {
      listeners.set(event, handler);
      return () => { listeners.delete(event); };
    },
  };
  const native = createNativeMacPlatform(platformFallback, { __orvletMacBridge: bridge }, documentRoot);
  let openedCount = 0;
  const dispose = native.onOrvletLinksOpened?.(() => { openedCount += 1; });
  listeners.get("orvletLinksOpened")?.(null);
  assert.equal(openedCount, 1);
  dispose?.();
  assert.equal(listeners.has("orvletLinksOpened"), false);

  const pending = await native.takePendingOrvletLinks?.();
  assert.equal(pending?.length, 2);
  assert.equal(pending?.[0]?.id, "link-1");
  assert.equal(pending?.[0]?.result.ok, true);
  if (pending?.[0]?.result.ok) {
    assert.equal(pending[0].result.link.kind, "new");
    if (pending[0].result.link.kind === "new") {
      assert.equal(pending[0].result.link.prompt, "Summarize README");
    }
  }
  assert.equal(pending?.[1]?.id, "link-2");
  assert.equal(pending?.[1]?.result.ok, false);
});

test("MAC-02: CloseWindow executes native closeWindow, shortcut overrides sync, and recording suppression toggles", async () => {
  const { calls, platform } = fixture();
  const native = platform();

  await native.executeDesktopCommand(DesktopCommandIds.CloseWindow);
  native.syncAppSettings?.({
    shortcutBindings: {
      openCommandCenter: ["CmdOrCtrl+Shift+p"],
      findInTask: [],
      toggleSidebar: ["not-a-real-shortcut"],
    },
  });
  native.setShortcutRecordingActive?.(true);
  native.setShortcutRecordingActive?.(false);

  assert.deepEqual(calls, [
    ["closeWindow", {}],
    ["syncMenuShortcuts", { bindings: { openCommandCenter: ["CmdOrCtrl+Shift+p"], findInTask: [] } }],
    ["setShortcutRecording", { active: true }],
    ["setShortcutRecording", { active: false }],
  ]);
});

test("MAC-03 & MAC-04: shareLocalFile validates local paths and setRepresentedFilename clears remote/invalid/null contexts", async () => {
  const { calls, platformFallback, documentRoot } = fixture();
  const bridge: NativeMacBridge = {
    invoke: async (method, params) => {
      calls.push([method, params]);
      if (method === "shareLocalFile") {
        return ((params as { path: string }).path === "/tmp/missing.txt"
          ? { success: false, error: "The file was not found." }
          : { success: true }) as never;
      }
      return null as never;
    },
    subscribe: () => () => {},
  };
  const native = createNativeMacPlatform(platformFallback, { __orvletMacBridge: bridge }, documentRoot);

  assert.deepEqual(await native.shareLocalFile?.("/tmp/report.pdf"), { ok: true });
  assert.deepEqual(await native.shareLocalFile?.("/tmp/missing.txt"), { ok: false, error: "The file was not found." });
  assert.deepEqual(await native.shareLocalFile?.("../escape.pdf"), { ok: false, error: "Not an absolute local file path." });
  assert.deepEqual(await native.shareLocalFile?.("remote:ssh:dev:/srv/app/file.ts"), {
    ok: false,
    error: "Not an absolute local file path.",
  });

  await native.setRepresentedFilename?.("/Users/me/project/README.md");
  await native.setRepresentedFilename?.(null);
  await native.setRepresentedFilename?.("remote:ssh:dev:/srv/app");
  await native.setRepresentedFilename?.("/tmp/../etc/passwd");

  assert.deepEqual(calls, [
    ["shareLocalFile", { path: "/tmp/report.pdf" }],
    ["shareLocalFile", { path: "/tmp/missing.txt" }],
    ["setRepresentedFilename", { path: "/Users/me/project/README.md" }],
    ["setRepresentedFilename", { path: null }],
    ["setRepresentedFilename", { path: null }],
    ["setRepresentedFilename", { path: null }],
  ]);
});

test("MAC-05: triggerHapticFeedback enforces user preference, reduced-motion, focus, and cooldown rate limit", () => {
  const calls: unknown[][] = [];
  let currentTime = 5_000;
  let prefersReducedMotion = false;
  let appReduceMotion = false;
  let focused = true;

  const bridge: NativeMacBridge = {
    invoke: async (method, params) => {
      calls.push([method, params]);
      return null as never;
    },
    subscribe: () => () => {},
  };
  const source = {
    __orvletMacBridge: bridge,
    matchMedia: (query: string) => ({
      matches: query === "(prefers-reduced-motion: reduce)" && prefersReducedMotion,
    }),
  };
  const documentRoot = {
    classList: { add: () => {} },
    getAttribute: (name: string) => (name === "data-reduce-motion" && appReduceMotion ? "reduce" : null),
    ownerDocument: { hasFocus: () => focused },
  } as unknown as HTMLElement;

  const { platformFallback } = fixture();
  const native = createNativeMacPlatform(platformFallback, source, documentRoot, () => currentTime);

  // First call passes.
  native.triggerHapticFeedback?.("alignment");
  assert.equal(calls.length, 1);

  // Within 75ms cooldown: suppressed.
  currentTime += 40;
  native.triggerHapticFeedback?.("levelChange");
  assert.equal(calls.length, 1);

  // Past cooldown: passes.
  currentTime += 40;
  native.triggerHapticFeedback?.("levelChange");
  assert.equal(calls.length, 2);

  // Unfocused window: suppressed.
  currentTime += 100;
  focused = false;
  native.triggerHapticFeedback?.("generic");
  assert.equal(calls.length, 2);
  focused = true;

  // System prefers-reduced-motion: suppressed.
  currentTime += 100;
  prefersReducedMotion = true;
  native.triggerHapticFeedback?.("generic");
  assert.equal(calls.length, 2);
  prefersReducedMotion = false;

  // Orvlet reduce-motion attribute: suppressed.
  currentTime += 100;
  appReduceMotion = true;
  native.triggerHapticFeedback?.("generic");
  assert.equal(calls.length, 2);
  appReduceMotion = false;

  // User preference disabled via syncAppSettings: suppressed until re-enabled.
  currentTime += 100;
  native.syncAppSettings?.({ hapticFeedback: false });
  native.triggerHapticFeedback?.("alignment");
  assert.equal(calls.length, 2);

  native.syncAppSettings?.({ hapticFeedback: true });
  native.triggerHapticFeedback?.("generic");
  assert.equal(calls.length, 3);
  assert.deepEqual(calls, [
    ["performHaptic", { pattern: "alignment" }],
    ["performHaptic", { pattern: "levelChange" }],
    ["performHaptic", { pattern: "generic" }],
  ]);
});

test("MAC-08: opened files, shortcuts/ask + search + open-task links, and task-only Handoff sync work cleanly", async () => {
  const calls: unknown[][] = [];
  const listeners = new Map<string, (payload: unknown) => void>();
  const bridge: NativeMacBridge = {
    invoke: async (method, params) => {
      calls.push([method, params]);
      if (method === "takeOpenedFiles") {
        return ["/Users/me/notes.txt", "../bad.txt", "/Users/me/image.png"] as never;
      }
      if (method === "takePendingOrvletLinks") {
        return [
          {
            id: "ask-1",
            receivedAt: 1700000000001,
            url: "orvlet://shortcuts/ask?project=/Users/me/app&prompt=Explain%20routing&mode=plan",
          },
          {
            id: "ask-bad",
            receivedAt: 1700000000002,
            url: "orvlet://shortcuts/ask?project=Orvlet&prompt=Run&mode=full",
          },
          {
            id: "search-1",
            receivedAt: 1700000000003,
            url: "orvlet://shortcuts/search?q=memory%20pressure",
          },
          {
            id: "task-1",
            receivedAt: 1700000000004,
            url: "orvlet://shortcuts/open-task?id=task-77",
          },
          {
            id: "ext-1",
            receivedAt: 1700000000005,
            url: "orvlet://extension/install?name=Demo&cmd=npx",
          },
        ] as never;
      }
      return null as never;
    },
    subscribe: (event, handler) => {
      listeners.set(event, handler);
      return () => { listeners.delete(event); };
    },
  };

  const { platformFallback, documentRoot } = fixture();
  const native = createNativeMacPlatform(platformFallback, { __orvletMacBridge: bridge }, documentRoot);

  let openedFilesEvents = 0;
  const disposeOpened = native.onOpenedFilesAvailable?.(() => { openedFilesEvents += 1; });
  listeners.get("openedFilesAvailable")?.(null);
  assert.equal(openedFilesEvents, 1);
  assert.deepEqual(await native.takeOpenedFiles?.(), ["/Users/me/notes.txt", "/Users/me/image.png"]);

  const searchEvents: Array<{ query: string }> = [];
  const taskClicks: string[] = [];
  const disposeSearch = native.onShortcutOpenSearch?.((req) => searchEvents.push(req));
  const disposeTaskClick = native.onTaskNotificationClick((id) => taskClicks.push(id));

  listeners.get("shortcutOpenSearch")?.({ query: "direct search" });
  const pending = await native.takePendingOrvletLinks?.();
  assert.equal(pending?.length, 3);
  assert.equal(pending?.[0]?.id, "ask-1");
  assert.equal(pending?.[0]?.result.ok, true);
  if (pending?.[0]?.result.ok && pending[0].result.link.kind === "new") {
    assert.equal(pending[0].result.link.workspace, "/Users/me/app");
    assert.equal(pending[0].result.link.prompt, "Explain routing");
    assert.ok(pending[0].result.link.notices.some((note) => note.includes("plan mode")));
  }
  assert.equal(pending?.[1]?.id, "ask-bad");
  assert.equal(pending?.[1]?.result.ok, false);
  assert.equal(pending?.[2]?.id, "ext-1");
  assert.equal(pending?.[2]?.result.ok, true);
  if (pending?.[2]?.result.ok) {
    assert.equal(pending[2].result.link.kind, "extension");
  }

  assert.deepEqual(searchEvents, [{ query: "direct search" }, { query: "memory pressure" }]);
  assert.deepEqual(taskClicks, ["task-77"]);

  native.syncActiveTaskSession("task-42");
  native.syncActiveTaskSession("bad\ntask");
  native.syncActiveTaskSession(null);

  disposeOpened?.();
  disposeSearch?.();
  disposeTaskClick();
  assert.deepEqual([...listeners.keys()], ["filesDropped"]);
  assert.deepEqual(calls.slice(-3), [
    ["syncActiveTaskSession", { sessionId: "task-42" }],
    ["syncActiveTaskSession", { sessionId: null }],
    ["syncActiveTaskSession", { sessionId: null }],
  ]);
});

test("MAC-09: printPageToPdf decodes PDF bytes and extracts pptx print host HTML; printDocument validates & forwards", async () => {
  const calls: unknown[][] = [];
  const pdfBase64 = btoa("%PDF-1.4\n1 0 obj\n<<>>\nendobj\n");
  const bridge: NativeMacBridge = {
    invoke: async (method, params) => {
      calls.push([method, params]);
      if (method === "printPageToPdf") return { success: true, base64: pdfBase64 } as never;
      if (method === "printDocument") {
        return ((params as { title?: string }).title === "Cancel Me"
          ? { success: false, cancelled: true }
          : { success: true }) as never;
      }
      return null as never;
    },
    subscribe: () => () => {},
  };

  const mockPrintHost = {
    outerHTML: '<div data-orvlet-pptx-print-host=""><div data-orvlet-pptx-print-page="">Slide 1</div></div>',
    cloneNode: () => mockPrintHost,
    querySelectorAll: () => [],
  };
  const mockStyle = { textContent: "@page { size: 960px 540px; margin: 0; }" };
  const documentRoot = {
    classList: { add: () => {} },
    ownerDocument: {
      querySelector: (selector: string) =>
        selector === "[data-orvlet-pptx-print-host]"
          ? mockPrintHost
          : selector === "style[data-orvlet-pptx-print-style]"
            ? mockStyle
            : null,
    },
  } as unknown as HTMLElement;

  const { platformFallback } = fixture();
  const native = createNativeMacPlatform(platformFallback, { __orvletMacBridge: bridge }, documentRoot);

  const pdfResult = await native.printPageToPdf?.();
  assert.equal(pdfResult?.success, true);
  assert.ok(pdfResult?.data instanceof ArrayBuffer);
  assert.equal(new TextDecoder().decode(pdfResult?.data), "%PDF-1.4\n1 0 obj\n<<>>\nendobj\n");
  const pdfCallParams = calls[0]?.[1] as { html?: string; pageWidth?: number; pageHeight?: number };
  assert.equal(pdfCallParams.pageWidth, 960);
  assert.equal(pdfCallParams.pageHeight, 540);
  assert.ok(pdfCallParams.html?.includes("Slide 1"));

  assert.deepEqual(await native.printDocument?.({ title: "Summary\u0007", html: "<h1>Hello</h1>" }), { success: true });
  assert.deepEqual(await native.printDocument?.({ title: "Cancel Me" }), { success: false, cancelled: true });
  const badDoc = await native.printDocument?.({ html: "bad\u0000html" });
  assert.equal(badDoc?.success, false);
  assert.equal(calls.length, 3);
});

test("MAC-11: Open at Login, bounded task summary, and opt-in menu bar extra wire through bridge", async () => {
  const calls: unknown[][] = [];
  const bridge: NativeMacBridge = {
    invoke: async (method, params) => {
      calls.push([method, params]);
      if (method === "getOpenAtLoginState") {
        return { supported: true, openAtLogin: true, requiresApproval: true } as never;
      }
      if (method === "setOpenAtLogin") {
        return { supported: true, openAtLogin: Boolean((params as { enabled: boolean }).enabled), requiresApproval: false } as never;
      }
      return null as never;
    },
    subscribe: () => () => {},
  };

  const { platformFallback, documentRoot } = fixture();
  const native = createNativeMacPlatform(platformFallback, { __orvletMacBridge: bridge }, documentRoot);

  assert.deepEqual(await native.getOpenAtLogin?.(), {
    supported: true,
    openAtLogin: true,
    requiresApproval: true,
  });
  assert.deepEqual(await native.setOpenAtLogin?.(false), {
    supported: true,
    openAtLogin: false,
    requiresApproval: false,
  });

  native.syncAppSettings?.({ showInMenuBar: true });
  native.syncAppSettings?.({ showInMenuBar: false });
  native.syncWindowTaskMenuSummary?.({
    waiting: [{ taskId: "w1", title: "Approve\u0007 shell command" }],
    running: Array.from({ length: 12 }, (_, index) => ({ taskId: `r${index}`, title: `Run ${index}` })),
    unread: [],
    recent: [{ taskId: "", title: "Ignored empty id" }, { taskId: "rec1", title: "Recent task" }],
    limits: [{ provider: "openai", label: "5h", remainingPercent: 80, observedAt: "2026-12-03T12:00:00.000Z" }],
  });

  assert.deepEqual(calls.slice(0, 4), [
    ["getOpenAtLoginState", {}],
    ["setOpenAtLogin", { enabled: false }],
    ["setMenuBarExtraEnabled", { enabled: true }],
    ["setMenuBarExtraEnabled", { enabled: false }],
  ]);
  const summaryCall = calls[4] as [string, { waiting: unknown[]; running: unknown[]; unread: unknown[]; recent: unknown[] }];
  assert.equal(summaryCall[0], "syncWindowTaskMenuSummary");
  assert.deepEqual(summaryCall[1].waiting, [{ taskId: "w1", title: "Approve shell command" }]);
  assert.equal(summaryCall[1].running.length, 10);
  assert.deepEqual(summaryCall[1].recent, [{ taskId: "rec1", title: "Recent task" }]);
  assert.equal("limits" in summaryCall[1], false);
});

test("MAC-17: showTaskNotification forwards validated actions/requestId/redactWhenLocked and taskNotificationAction enforces fail-closed delivery", () => {
  const { calls, listeners, platform } = fixture();
  const native = platform();

  // Valid permission request forwards requestId, approve/deny actions, and redactWhenLocked.
  native.showTaskNotification({
    taskId: "task-approve",
    status: "permission_request",
    requestId: "req-101",
    title: "Approval needed: Deploy",
    body: "Run npm test",
    actions: { approve: true, deny: true, reply: true },
    deliverWhenActive: true,
    playSound: true,
    soundChoice: "default",
    dockBounce: true,
  });

  // Missing requestId on permission_request must strip actions fail-closed.
  native.showTaskNotification({
    taskId: "task-no-req",
    status: "permission_request",
    title: "Approval needed",
    body: "Run command",
    actions: { approve: true, deny: true },
    deliverWhenActive: false,
    playSound: true,
    dockBounce: false,
  });

  // Elicitation and completed only keep reply; failed strips all actions.
  native.showTaskNotification({
    taskId: "task-question",
    status: "elicitation_request",
    requestId: "q-55",
    title: "Question",
    body: "Which branch?",
    actions: { approve: true, reply: true },
    deliverWhenActive: false,
    playSound: true,
    dockBounce: true,
  });
  native.showTaskNotification({
    taskId: "task-failed",
    status: "failed",
    title: "Task failed",
    body: "Build exited with code 1",
    actions: { approve: true, deny: true, reply: true },
    deliverWhenActive: false,
    playSound: false,
    dockBounce: false,
  });

  assert.deepEqual(calls, [
    [
      "showTaskNotification",
      {
        taskId: "task-approve",
        status: "permission_request",
        requestId: "req-101",
        title: "Approval needed: Deploy",
        body: "Run npm test",
        actions: { approve: true, deny: true },
        redactWhenLocked: true,
        deliverWhenActive: true,
        playSound: true,
        soundChoice: "default",
        dockBounce: true,
      },
    ],
    [
      "showTaskNotification",
      {
        taskId: "task-no-req",
        status: "permission_request",
        title: "Approval needed",
        body: "Run command",
        redactWhenLocked: true,
        deliverWhenActive: false,
        playSound: true,
        soundChoice: "default",
        dockBounce: false,
      },
    ],
    [
      "showTaskNotification",
      {
        taskId: "task-question",
        status: "elicitation_request",
        requestId: "q-55",
        title: "Question",
        body: "Which branch?",
        actions: { reply: true },
        redactWhenLocked: true,
        deliverWhenActive: false,
        playSound: true,
        soundChoice: "default",
        dockBounce: true,
      },
    ],
    [
      "showTaskNotification",
      {
        taskId: "task-failed",
        status: "failed",
        title: "Task failed",
        body: "Build exited with code 1",
        redactWhenLocked: true,
        deliverWhenActive: false,
        playSound: false,
        soundChoice: "none",
        dockBounce: false,
      },
    ],
  ]);

  const receivedActions: unknown[] = [];
  const clickedTasks: string[] = [];
  const disposeActions = native.onTaskNotificationAction?.((action) => receivedActions.push(action));
  const disposeClicks = native.onTaskNotificationClick((taskId) => clickedTasks.push(taskId));

  // Valid Swift wire payloads ({ taskId, requestId?, actionId, replyText? }) and explicit-action payloads.
  listeners.get("taskNotificationAction")?.({ taskId: "task-approve", requestId: "req-101", actionId: "approve" });
  listeners.get("taskNotificationAction")?.({ taskId: "task-approve", requestId: "req-102", actionId: "deny" });
  listeners.get("taskNotificationAction")?.({ taskId: "task-question", requestId: "q-55", actionId: "reply", replyText: "main" });
  listeners.get("taskNotificationAction")?.({ taskId: "task-done", actionId: "reply", replyText: "Add tests too" });
  listeners.get("taskNotificationAction")?.({ actionId: "explicit-1", taskId: "task-approve", requestId: "req-103", action: "deny" });

  // Fail-closed rejections: locked, cancelled, expired, unknown, non-one-time, missing requestId, bad reply.
  for (const invalid of [
    { taskId: "task-approve", requestId: "req-101", actionId: "approve", locked: true },
    { taskId: "task-approve", requestId: "req-101", actionId: "approve", cancelled: true },
    { taskId: "task-approve", requestId: "req-101", actionId: "approve", expired: true },
    { taskId: "task-approve", requestId: "req-101", actionId: "cancel" },
    { taskId: "task-approve", requestId: "req-101", actionId: "com.apple.UNNotificationDismissActionIdentifier" },
    { taskId: "task-approve", requestId: "req-101", actionId: "allowAlways" },
    { taskId: "task-approve", requestId: "req-101", actionId: "fullAccess" },
    { taskId: "task-approve", actionId: "approve" },
    { taskId: "task-approve", requestId: "req-101", actionId: "approve", replyText: "unexpected" },
    { taskId: "task-question", requestId: "q-55", actionId: "reply", replyText: "   " },
    { taskId: "task-question", requestId: "q-55", actionId: "reply", replyText: "x".repeat(4001) },
    null,
    "approve",
  ]) {
    listeners.get("taskNotificationAction")?.(invalid);
  }

  assert.deepEqual(receivedActions, [
    { actionId: "mac-notif-1", taskId: "task-approve", requestId: "req-101", action: "approve" },
    { actionId: "mac-notif-2", taskId: "task-approve", requestId: "req-102", action: "deny" },
    { actionId: "mac-notif-3", taskId: "task-question", requestId: "q-55", action: "reply", text: "main" },
    { actionId: "mac-notif-4", taskId: "task-done", action: "reply", text: "Add tests too" },
    { actionId: "explicit-1", taskId: "task-approve", requestId: "req-103", action: "deny" },
  ]);

  // Reporting `open` routes once to taskClickHandlers; `done` and `stale` do not open/focus.
  native.reportTaskNotificationActionResult?.({ actionId: "mac-notif-1", outcome: "open" });
  native.reportTaskNotificationActionResult?.({ actionId: "mac-notif-1", outcome: "open" });
  native.reportTaskNotificationActionResult?.({ actionId: "mac-notif-2", outcome: "done" });
  native.reportTaskNotificationActionResult?.({ actionId: "mac-notif-3", outcome: "stale" });
  assert.deepEqual(clickedTasks, ["task-approve"]);

  disposeActions?.();
  disposeClicks();
  assert.equal(listeners.has("taskNotificationAction"), false);
  assert.equal(listeners.has("taskNotificationClick"), false);
});

test("MAC-17: verifyAppLock handles authenticated, cancelled, locked Mac, TCC-refused, and error flows honestly", async () => {
  const calls: unknown[][] = [];
  let nextResponse: unknown = { authenticated: true, method: "touch-id" };
  let shouldThrow = false;
  const bridge: NativeMacBridge = {
    invoke: async (method, params) => {
      calls.push([method, params]);
      if (shouldThrow) throw new Error("LocalAuthentication context invalidated");
      return nextResponse as never;
    },
    subscribe: () => () => {},
  };
  const { platformFallback, documentRoot } = fixture();
  const native = createNativeMacPlatform(platformFallback, { __orvletMacBridge: bridge }, documentRoot);

  // App Lock availability is not fabricated without a non-prompting native probe.
  assert.equal(native.getAppLockAvailability, undefined);

  // 1. Authenticated with Touch ID
  assert.deepEqual(await native.verifyAppLock?.({ reason: "unlock Orvlet" }), {
    authenticated: true,
    method: "touch-id",
  });

  // 2. Authenticated with device-owner password fallback
  nextResponse = { authenticated: true, method: "device-owner" };
  assert.deepEqual(await native.verifyAppLock?.({ reason: "unlock Orvlet" }), {
    authenticated: true,
    method: "device-owner",
  });

  // 3. Touch ID cancelled by user (even if a buggy response flipped authenticated: true)
  nextResponse = { authenticated: true, method: "touch-id", cancelled: true };
  assert.deepEqual(await native.verifyAppLock?.({ reason: "unlock Orvlet" }), {
    authenticated: false,
    method: "touch-id",
    cancelled: true,
  });

  // 4. Locked Mac / TCC biometric refusal
  nextResponse = { authenticated: false, method: "unavailable", error: "Touch ID is unavailable while the Mac is locked." };
  assert.deepEqual(await native.verifyAppLock?.({ reason: "unlock Orvlet" }), {
    authenticated: false,
    method: "unavailable",
    error: "Touch ID is unavailable while the Mac is locked.",
  });

  nextResponse = { authenticated: false, error: "TCC refused biometric authentication." };
  assert.deepEqual(await native.verifyAppLock?.({ reason: "unlock Orvlet" }), {
    authenticated: false,
    method: "unavailable",
    error: "TCC refused biometric authentication.",
  });

  // 5. Bridge rejection fails closed without fabricating authentication
  shouldThrow = true;
  assert.deepEqual(await native.verifyAppLock?.({ reason: "unlock Orvlet" }), {
    authenticated: false,
    method: "unavailable",
    error: "LocalAuthentication context invalidated",
  });
  assert.deepEqual(await native.confirmHighRiskApproval?.({ reason: "run shell command" }), {
    approved: false,
    method: "unavailable",
  });

  // 6. Empty/control-only reason fails closed before invoking Swift
  shouldThrow = false;
  const countBeforeInvalid = calls.length;
  assert.deepEqual(await native.verifyAppLock?.({ reason: "   \u0007  " }), {
    authenticated: false,
    method: "unavailable",
    error: "An authentication reason is required.",
  });
  assert.equal(calls.length, countBeforeInvalid);
  assert.deepEqual(calls[0], ["verifyAppLock", { reason: "unlock Orvlet" }]);
});

test("MAC-17: keychainStatus and voiceCapabilities report real macOS availability honestly and preserve Web Speech fallback", async () => {
  const calls: unknown[][] = [];
  let keychainReply: unknown = { available: true, backend: "macos-keychain" };
  let voiceReply: unknown = { nativeHelperAvailable: true, webSpeechFallback: true };
  let failKeychain = false;
  let failVoice = false;

  const bridge: NativeMacBridge = {
    invoke: async (method, params) => {
      calls.push([method, params]);
      if (method === "keychainStatus") {
        if (failKeychain) throw new Error("Keychain locked");
        return keychainReply as never;
      }
      if (method === "voiceCapabilities") {
        if (failVoice) throw new Error("Voice probe unavailable");
        return voiceReply as never;
      }
      return null as never;
    },
    subscribe: () => () => {},
  };

  const { platformFallback, documentRoot } = fixture();
  const sourceWithSpeech = { __orvletMacBridge: bridge, speechSynthesis: { getVoices: () => [] } };
  const native = createNativeMacPlatform(platformFallback, sourceWithSpeech, documentRoot);

  // Honest macOS Keychain available
  assert.deepEqual(await native.getKeychainStatus?.(), { available: true, backend: "macos-keychain" });

  // Unavailable Keychain & refusal of plaintext/none backends
  keychainReply = { available: false, backend: "unavailable" };
  assert.deepEqual(await native.getKeychainStatus?.(), { available: false, backend: "unavailable" });
  for (const spoofed of [
    { available: true, backend: "plaintext" },
    { available: true, backend: "none" },
    { available: true, backend: "memory" },
    { available: true, backend: "" },
  ]) {
    keychainReply = spoofed;
    assert.deepEqual(await native.getKeychainStatus?.(), { available: false, backend: "unavailable" });
  }
  failKeychain = true;
  assert.deepEqual(await native.getKeychainStatus?.(), { available: false, backend: "unavailable" });

  // Voice capabilities with bundled orvlet-voice staged
  assert.deepEqual(await native.getVoiceCapabilities?.(), {
    nativeHelperAvailable: true,
    webSpeechFallback: true,
  });
  assert.deepEqual(await native.getVoiceStatus?.(), {
    supported: true,
    microphone: null,
    speechRecognition: null,
    inputSource: "microphone",
  });
  // Shared Web Speech read-aloud stays preserved (engine TTS and unimplemented dictation capture are not faked)
  assert.equal(native.startVoiceDictation, undefined);
  assert.equal(native.synthesizeEngineSpeech, undefined);
  assert.equal(native.listEngineVoices, undefined);

  // Without bundled orvlet-voice helper, preserving Web Speech read-aloud fallback
  voiceReply = { nativeHelperAvailable: false, webSpeechFallback: true };
  assert.deepEqual(await native.getVoiceCapabilities?.(), {
    nativeHelperAvailable: false,
    webSpeechFallback: true,
  });
  const missingStatus = await native.getVoiceStatus?.();
  assert.equal(missingStatus?.supported, false);
  assert.equal(missingStatus?.unsupportedReason, "helper-missing");
  assert.match(missingStatus?.error ?? "", /Web Speech read-aloud remains available/u);

  // Without helper and without Web Speech
  voiceReply = { nativeHelperAvailable: false, webSpeechFallback: false };
  const noSpeechStatus = await native.getVoiceStatus?.();
  assert.equal(noSpeechStatus?.supported, false);
  assert.equal(noSpeechStatus?.unsupportedReason, "helper-missing");
  assert.equal(noSpeechStatus?.error?.includes("Web Speech"), false);

  // Bridge failure falls back to honest window.speechSynthesis presence without faking native helper
  failVoice = true;
  assert.deepEqual(await native.getVoiceCapabilities?.(), {
    nativeHelperAvailable: false,
    webSpeechFallback: true,
  });
  assert.ok(calls.some(([method]) => method === "keychainStatus"));
  assert.ok(calls.some(([method]) => method === "voiceCapabilities"));
});

test("MAC-17: multi-window and theme backdrop bridge methods stay aligned and validate inputs fail-closed", async () => {
  const calls: unknown[][] = [];
  const bridge: NativeMacBridge = {
    invoke: async (method, params) => {
      calls.push([method, params]);
      if (method === "openNewMainWindow") return { opened: true, windowId: "main-2" } as never;
      if (method === "openAuxiliaryWindow") return { opened: true, windowId: "aux-1" } as never;
      return null as never;
    },
    subscribe: () => () => {},
  };
  const { platformFallback, documentRoot } = fixture();
  const native = createNativeMacPlatform(platformFallback, { __orvletMacBridge: bridge }, documentRoot);

  await native.executeDesktopCommand(DesktopCommandIds.NewWindow);
  assert.deepEqual(await native.openNewMainWindow?.({ workspacePath: "/Users/me/project" }), {
    opened: true,
    windowId: "main-2",
  });
  assert.equal((await native.openNewMainWindow?.({ workspacePath: "../escape" }))?.opened, false);

  assert.deepEqual(
    await native.openAuxiliaryWindow?.({
      kind: "task",
      taskId: "task-9",
      workspacePath: "/Users/me/project",
      title: "Inspect\u0007 diff",
    }),
    { opened: true, windowId: "aux-1" },
  );
  native.openTaskWindow?.({ taskId: "task-10", workspacePath: "/Users/me/project", view: "design" });
  // Remote or invalid paths never cross openAuxiliaryWindow
  native.openTaskWindow?.({ taskId: "task-bad", workspacePath: "remote:ssh:/srv/app" });
  assert.equal(
    (await native.openAuxiliaryWindow?.({ kind: "task", route: "/../escape" }))?.opened,
    false,
  );

  await native.setNativeWindowTabbing?.({ mode: "preferred", tabbingIdentifier: "orvlet.main" });
  await native.setNativeWindowTabbing?.({ mode: "invalid" as never });

  await native.syncThemeBackdrop?.({
    theme: "dim",
    material: "underWindowBackground",
    reducedTransparency: false,
    backgroundHex: "#1e222a",
  });
  await native.syncThemeBackdrop?.({ theme: "dark", backgroundHex: "javascript:alert(1)" });

  assert.deepEqual(calls, [
    ["openNewMainWindow", {}],
    ["openNewMainWindow", { workspacePath: "/Users/me/project" }],
    ["openAuxiliaryWindow", { kind: "task", taskId: "task-9", workspacePath: "/Users/me/project", title: "Inspect diff" }],
    ["openAuxiliaryWindow", { kind: "design", taskId: "task-10", workspacePath: "/Users/me/project" }],
    ["setNativeWindowTabbing", { mode: "preferred", tabbingIdentifier: "orvlet.main" }],
    ["syncThemeBackdrop", { theme: "dim", material: "underWindowBackground", reducedTransparency: false, backgroundHex: "#1e222a" }],
  ]);
});
