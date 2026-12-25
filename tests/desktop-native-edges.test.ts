// Native desktop edges in the main process (specs/native-desktop-edges.md): menu templates, the
// context menu, notification action layout, window placement, login item gate, the diagnostic
// report and the menu bar icon.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import type { MenuItemConstructorOptions } from "electron";
import {
  getDesktopMenuMessage,
  resolveMacosMenuDefaultBinding,
  SHORTCUT_COMMANDS,
  type DesktopMenuMessageId,
} from "../packages/shared/src/index.ts";
import {
  buildDockMenuTemplate,
  buildEditMenuSubmenu,
  buildMenuBarTemplate,
  buildTextContextMenuTemplate,
  buildTroubleshootingSubmenu,
  buildWindowMenuRoleItems,
  formatLookUpText,
  isOpenableLink,
  menuBarTitleFor,
  mergeWindowTaskMenuSummaries,
  type TextContextMenuActions,
  type TextContextMenuParams,
} from "../packages/desktop/src/main/desktopNativeMenuTemplates.ts";
import {
  notificationButtonAction,
  resolveNotificationActionLayout,
} from "../packages/desktop/src/main/desktopNotificationActions.ts";
import { resolveDesktopWindowPlacement } from "../packages/desktop/src/main/desktopWindowPlacement.ts";
import {
  isOpenAtLoginSupported,
  resolveOpenAtLoginState,
} from "../packages/desktop/src/main/desktopLoginItem.ts";
import {
  abbreviateHomePaths,
  formatDiagnosticReport,
  tailLines,
} from "../packages/desktop/src/main/desktopDiagnosticReport.ts";
import { rasterizeMenuBarTemplateIcon } from "../packages/desktop/src/main/desktopMenuBarIcon.ts";
import { formatTrayTooltip } from "../packages/desktop/src/main/trayStatusState.ts";

const label = (id: DesktopMenuMessageId) => getDesktopMenuMessage("en-US", id);
type Item = MenuItemConstructorOptions;

function labels(items: readonly Item[]): string[] {
  return items.map((item) => (item.type === "separator" ? "---" : String(item.label)));
}

/** Runs an item's click handler (the tests call the real handlers the menus carry). */
function invoke(item: Item | undefined, ...args: unknown[]): void {
  assert.ok(item && typeof item.click === "function", `item ${String(item?.label)} has a click handler`);
  (item.click as (...clickArgs: unknown[]) => void)(...args);
}

function submenu(item: Item | undefined): Item[] {
  assert.ok(item && Array.isArray(item.submenu), "item has a submenu");
  return item.submenu as Item[];
}

test("the Edit menu has Paste and Match Style, Find, Spelling, Substitutions and Speech", () => {
  const shortcutCalls: Array<[string, string | undefined]> = [];
  const spellCheckChanges: boolean[] = [];
  const edit = buildEditMenuSubmenu({
    label,
    spellCheck: { enabled: true, setEnabled: (enabled) => spellCheckChanges.push(enabled) },
    windowShortcutItem: (labelId, commandId, fallback) => {
      shortcutCalls.push([commandId, fallback]);
      return { label: label(labelId), click: () => undefined };
    },
  });
  assert.deepEqual(labels(edit), [
    "Undo",
    "Redo",
    "---",
    "Cut",
    "Copy",
    "Paste",
    "Paste and Match Style",
    "Delete",
    // specs/composer-v508-draft-history-quote-paste.md (row 1649).
    "Restore Cleared Draft",
    "Select All",
    "---",
    "Find",
    "Spelling and Grammar",
    "Substitutions",
    "Speech",
  ]);
  const roleOf = (text: string) => edit.find((item) => item.label === text)?.role;
  assert.equal(roleOf("Paste and Match Style"), "pasteAndMatchStyle");
  assert.deepEqual(labels(submenu(edit.find((item) => item.label === "Find"))), [
    "Find…",
    "Find Next",
    "Find Previous",
  ]);
  assert.deepEqual(shortcutCalls, [
    ["restoreClearedDraft", undefined],
    ["findInTask", "CmdOrCtrl+F"],
    ["findNext", undefined],
    ["findPrevious", undefined],
  ]);
  const spelling = submenu(edit.find((item) => item.label === "Spelling and Grammar"))[0];
  assert.equal(spelling?.label, "Check Spelling While Typing");
  assert.equal(spelling?.type, "checkbox");
  assert.equal(spelling?.checked, true);
  invoke(spelling, { checked: false });
  assert.deepEqual(spellCheckChanges, [false]);
  assert.deepEqual(
    submenu(edit.find((item) => item.label === "Substitutions")).map((item) => item.role ?? item.type),
    ["showSubstitutions", "separator", "toggleSmartQuotes", "toggleSmartDashes", "toggleTextReplacement"],
  );
  assert.deepEqual(
    submenu(edit.find((item) => item.label === "Speech")).map((item) => item.role),
    ["startSpeaking", "stopSpeaking"],
  );
  // No item sets both a role and a click handler.
  const walk = (items: readonly Item[]): Item[] =>
    items.flatMap((item) => [item, ...(Array.isArray(item.submenu) ? walk(item.submenu as Item[]) : [])]);
  assert.ok(walk(edit).every((item) => !(item.role && item.click)));
});

test("Find Next / Previous get ⌘G / ⇧⌘G on macOS only while the key is free and the command unbound", () => {
  assert.deepEqual(
    SHORTCUT_COMMANDS.filter((entry) => entry.id === "findNext" || entry.id === "findPrevious").map(
      (entry) => entry.defaultBindings,
    ),
    [[], []],
  );
  assert.equal(resolveMacosMenuDefaultBinding("findNext", undefined), "CmdOrCtrl+g");
  assert.equal(resolveMacosMenuDefaultBinding("findPrevious", {}), "CmdOrCtrl+Shift+g");
  assert.equal(resolveMacosMenuDefaultBinding("findNext", { findNext: ["CmdOrCtrl+Alt+g"] }), null);
  assert.equal(resolveMacosMenuDefaultBinding("findNext", { toggleSidebar: ["CmdOrCtrl+g"] }), null);
  assert.equal(resolveMacosMenuDefaultBinding("toggleSidebar", undefined), null);
});

test("Help ▸ Troubleshooting runs local commands and labels the GPU toggle from the setting", () => {
  const ran: string[] = [];
  const menu = buildTroubleshootingSubmenu({
    label,
    gpuAccelerationEnabled: true,
    run: (command) => ran.push(command),
  });
  const items = submenu(menu);
  assert.equal(menu.label, "Troubleshooting");
  assert.deepEqual(labels(items), [
    "Show Logs in Finder",
    "Generate Diagnostic Report",
    "---",
    "Disable GPU Acceleration…",
    "Clear Cache and Restart…",
    "---",
    "Restart in Safe Mode",
  ]);
  for (const item of items) (item.click as (() => void) | undefined)?.();
  assert.deepEqual(ran, [
    "showLogsFolder",
    "generateDiagnosticReport",
    "toggleGpuAcceleration",
    "clearCacheAndRestart",
    "restartInSafeMode",
  ]);
  // In safe mode (specs/safe-mode.md) the same place offers to leave it.
  const safe = buildTroubleshootingSubmenu({ label, gpuAccelerationEnabled: true, safeModeActive: true, run: () => undefined });
  assert.equal(labels(submenu(safe)).at(-1), "Restart Normally (Leave Safe Mode)");
  const disabled = buildTroubleshootingSubmenu({
    label,
    gpuAccelerationEnabled: false,
    run: () => undefined,
  });
  assert.deepEqual(labels(submenu(disabled)).filter((text) => text !== "---").slice(0, 3), [
    "Show Logs in Finder",
    "Generate Diagnostic Report",
    "Enable GPU Acceleration…",
  ]);
});

function contextParams(overrides: Partial<TextContextMenuParams>): TextContextMenuParams {
  return {
    isEditable: false,
    selectionText: "",
    misspelledWord: "",
    dictionarySuggestions: [],
    linkURL: "",
    mediaType: "none",
    srcURL: "",
    hasImageContents: false,
    editFlags: {
      canUndo: true,
      canRedo: false,
      canCut: true,
      canCopy: true,
      canPaste: true,
      canDelete: true,
      canSelectAll: true,
      canEditRichly: false,
    },
    ...overrides,
  };
}

function recordingActions(): TextContextMenuActions & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    replaceMisspelling: (value) => calls.push(`replace:${value}`),
    learnSpelling: (word) => calls.push(`learn:${word}`),
    lookUp: () => calls.push("lookUp"),
    openLink: (url) => calls.push(`open:${url}`),
    copyLink: (url) => calls.push(`copyLink:${url}`),
    copyImage: () => calls.push("copyImage"),
    saveImage: () => calls.push("saveImage"),
  };
}

test("the context menu offers spelling suggestions, Learn Spelling, Look Up, editing and Services", () => {
  const actions = recordingActions();
  const menu = buildTextContextMenuTemplate(
    contextParams({
      isEditable: true,
      selectionText: "recieve",
      misspelledWord: "recieve",
      dictionarySuggestions: ["receive", "relieve", "a", "b", "c", "d"],
    }),
    { label, actions, platform: "darwin" },
  );
  assert.deepEqual(labels(menu), [
    "receive",
    "relieve",
    "a",
    "b",
    "c",
    "Learn Spelling",
    "---",
    "Look Up “recieve”",
    "---",
    "Undo",
    "Redo",
    "---",
    "Cut",
    "Copy",
    "Paste",
    "Paste and Match Style",
    "Delete",
    "---",
    "Select All",
    "---",
    "Services",
  ]);
  invoke(menu[0]);
  invoke(menu.find((item) => item.label === "Learn Spelling"));
  invoke(menu.find((item) => item.label === "Look Up “recieve”"));
  assert.deepEqual(actions.calls, ["replace:receive", "learn:recieve", "lookUp"]);
  assert.equal(menu.find((item) => item.label === "Services")?.role, "services");
  assert.equal(menu.find((item) => item.label === "Redo")?.enabled, false);

  const noGuesses = buildTextContextMenuTemplate(
    contextParams({ isEditable: true, misspelledWord: "qzxv", dictionarySuggestions: [] }),
    { label, actions: recordingActions(), platform: "darwin" },
  );
  assert.equal(noGuesses[0]?.label, "No Guesses Found");
  assert.equal(noGuesses[0]?.enabled, false);
  assert.ok(!labels(noGuesses).some((text) => text.startsWith("Look Up") || text === "Services"));
});

test("links open only http, https and mailto; images can be copied and saved", () => {
  const actions = recordingActions();
  const menu = buildTextContextMenuTemplate(
    contextParams({
      linkURL: "https://example.com/a",
      mediaType: "image",
      srcURL: "data:image/png;base64,AAAA",
      hasImageContents: true,
    }),
    { label, actions, platform: "darwin" },
  );
  assert.deepEqual(labels(menu), ["Open Link", "Copy Link", "---", "Copy Image", "Save Image As…"]);
  for (const item of menu) (item.click as (() => void) | undefined)?.();
  assert.deepEqual(actions.calls, [
    "open:https://example.com/a",
    "copyLink:https://example.com/a",
    "copyImage",
    "saveImage",
  ]);
  const fileLink = buildTextContextMenuTemplate(contextParams({ linkURL: "file:///etc/passwd" }), {
    label,
    actions: recordingActions(),
  });
  assert.deepEqual(labels(fileLink), ["Copy Link"]);
  assert.equal(isOpenableLink("mailto:a@example.com"), true);
  assert.equal(isOpenableLink("javascript:alert(1)"), false);
  assert.deepEqual(
    buildTextContextMenuTemplate(contextParams({}), { label, actions: recordingActions(), platform: "darwin" }),
    [],
  );
  assert.equal(formatLookUpText("  a   very long selection that goes on and on  "), "a very long selection t…");
});

const summary = (
  windowId: number,
  waiting: string[],
  running: string[],
  unread: string[],
  recent: string[],
) => ({
  windowId,
  summary: {
    waiting: waiting.map((taskId) => ({ taskId, title: `Task ${taskId}` })),
    running: running.map((taskId) => ({ taskId, title: `Task ${taskId}` })),
    unread: unread.map((taskId) => ({ taskId, title: `Task ${taskId}` })),
    recent: recent.map((taskId) => ({ taskId, title: `Task ${taskId}` })),
  },
});

test("the Dock menu has New Task, waiting and recent tasks without repeats, at most 5 each", () => {
  const merged = mergeWindowTaskMenuSummaries([
    summary(1, ["a", "b"], ["c"], [], ["a", "d", "e", "f", "g", "h", "i"]),
    summary(2, ["b", "x"], [], [], ["y"]),
  ]);
  assert.deepEqual(
    merged.waiting.map((entry) => [entry.taskId, entry.windowId]),
    [["a", 1], ["b", 1], ["x", 2]],
  );
  const opened: string[] = [];
  let newTasks = 0;
  const dock = buildDockMenuTemplate({
    label,
    summary: merged,
    newTask: () => {
      newTasks += 1;
    },
    openTask: (target) => opened.push(`${target.windowId}:${target.taskId}`),
  });
  assert.deepEqual(labels(dock), [
    "New Task",
    "---",
    "Waiting for You (3)",
    "Task a",
    "Task b",
    "Task x",
    "---",
    "Recent Tasks",
    "Task d",
    "Task e",
    "Task f",
    "Task g",
    "Task h",
  ]);
  assert.equal(dock[2]?.enabled, false);
  invoke(dock[0]);
  invoke(dock.find((item) => item.label === "Task x"));
  assert.equal(newTasks, 1);
  assert.deepEqual(opened, ["2:x"]);
});

test("the Dock menu exposes Quick Entry…, waiting overflow, and resident Orvlet Engine Unload without auto-approving", () => {
  const merged = mergeWindowTaskMenuSummaries([
    summary(1, ["w1", "w2", "w3", "w4", "w5", "w6", "w7"], [], [], ["r1"]),
  ]);
  const calls: string[] = [];
  const dock = buildDockMenuTemplate({
    label,
    summary: merged,
    newTask: () => calls.push("new"),
    openApp: () => calls.push("openApp"),
    quickEntry: () => calls.push("quickEntry"),
    openTask: (target) => calls.push(`open:${target.windowId}:${target.taskId}`),
    engine: {
      available: true,
      modelLoaded: true,
      status: "Orvlet Engine: Qwen3-8B-4bit (4.3 GB)",
      unload: () => calls.push("unload"),
    },
  });
  assert.deepEqual(labels(dock), [
    "New Task",
    "Quick Entry…",
    "---",
    "Waiting for You (7)",
    "Task w1",
    "Task w2",
    "Task w3",
    "Task w4",
    "Task w5",
    "+2 more waiting in Orvlet…",
    "---",
    "Recent Tasks",
    "Task r1",
    "---",
    "Orvlet Engine: Qwen3-8B-4bit (4.3 GB)",
    "Unload Model",
  ]);
  // Never exposes approve/bypass actions from the Dock menu; clicking a waiting task opens it safely.
  assert.ok(dock.every((item) => !/approve/iu.test(String(item.label ?? ""))));
  invoke(dock.find((item) => item.label === "Quick Entry…"));
  invoke(dock.find((item) => item.label === "Task w2"));
  invoke(dock.find((item) => item.label === "+2 more waiting in Orvlet…"));
  invoke(dock.find((item) => item.label === "Unload Model"));
  assert.deepEqual(calls, ["quickEntry", "open:1:w2", "openApp", "unload"]);

  // Stopped or idle engine with no loaded model omits the Dock engine section.
  const idleDock = buildDockMenuTemplate({
    label,
    summary: mergeWindowTaskMenuSummaries([]),
    newTask: () => undefined,
    openTask: () => undefined,
    engine: { available: true, modelLoaded: false, status: "Orvlet Engine: stopped", unload: () => undefined },
  });
  assert.deepEqual(labels(idleDock), ["New Task"]);
});

test("the menu bar extra lists waiting (with count), running and unread tasks, then New Task, Open Orvlet and Quit", () => {
  const merged = mergeWindowTaskMenuSummaries([summary(1, ["a"], ["a", "b"], ["b", "c"], ["z"])]);
  const calls: string[] = [];
  const menu = buildMenuBarTemplate({
    label,
    summary: merged,
    newTask: () => calls.push("new"),
    openApp: () => calls.push("open"),
    quit: () => calls.push("quit"),
    openTask: (target) => calls.push(`task:${target.taskId}`),
  });
  assert.deepEqual(labels(menu), [
    "Waiting for You (1)",
    "Task a",
    "---",
    "Running",
    "Task b",
    "---",
    "Unread",
    "Task c",
    "---",
    "New Task",
    "Open Orvlet",
    "---",
    "Quit Orvlet",
  ]);
  for (const item of menu) (item.click as (() => void) | undefined)?.();
  assert.deepEqual(calls, ["task:a", "task:b", "task:c", "new", "open", "quit"]);
  assert.equal(menuBarTitleFor(merged), "1");
  assert.equal(
    formatTrayTooltip("Orvlet", "idle", { runningCount: 0, waitingCount: 0, unreadCount: 0 }, "Qwen3-8B-4bit"),
    "Orvlet — Local: Qwen3-8B-4bit",
  );
  assert.equal(
    formatTrayTooltip("Orvlet", "unread", { runningCount: 0, waitingCount: 2, unreadCount: 0 }, "Qwen3-8B-4bit"),
    "Orvlet — 2 waiting, Local: Qwen3-8B-4bit",
  );
  const empty = buildMenuBarTemplate({
    label,
    summary: mergeWindowTaskMenuSummaries([]),
    newTask: () => undefined,
    openApp: () => undefined,
    quit: () => undefined,
    openTask: () => undefined,
  });
  assert.deepEqual(labels(empty), ["No active tasks", "---", "New Task", "Open Orvlet", "---", "Quit Orvlet"]);
  assert.equal(empty[0]?.enabled, false);
  assert.equal(menuBarTitleFor(mergeWindowTaskMenuSummaries([])), "");
});

test("row 2524: the menu bar starts or stops the meeting transcript", () => {
  const calls: string[] = [];
  const base = {
    label,
    summary: mergeWindowTaskMenuSummaries([]),
    newTask: () => undefined,
    openApp: () => undefined,
    quit: () => undefined,
    openTask: () => undefined,
  };
  const idle = buildMenuBarTemplate({ ...base, meetingTranscript: { active: false, start: () => calls.push("start"), stop: () => calls.push("stop") } });
  const start = idle.find((item) => item.label === "Start meeting transcript…");
  assert.ok(start, "the menu bar offers the meeting transcript switch");
  (start.click as () => void)();
  const recording = buildMenuBarTemplate({ ...base, meetingTranscript: { active: true, start: () => calls.push("start"), stop: () => calls.push("stop") } });
  const stop = recording.find((item) => item.label === "Stop meeting transcript");
  assert.ok(stop, "while recording the same item stops it");
  (stop.click as () => void)();
  assert.deepEqual(calls, ["start", "stop"]);
});

test("notification buttons and reply fit their status and exist on macOS only", () => {
  const all = { approve: true, deny: true, reply: true };
  const approval = resolveNotificationActionLayout("darwin", "permission_request", all);
  assert.deepEqual(
    approval.buttons.map((button) => button.text),
    ["Approve Once", "Deny"],
  );
  assert.equal(approval.reply, false);
  assert.equal(notificationButtonAction(approval, 0), "approve");
  assert.equal(notificationButtonAction(approval, 1), "deny");
  assert.equal(notificationButtonAction(approval, 2), null);
  assert.deepEqual(resolveNotificationActionLayout("darwin", "permission_request", { deny: true }).buttons, [
    { kind: "deny", text: "Deny" },
  ]);
  assert.deepEqual(resolveNotificationActionLayout("darwin", "elicitation_request", all), {
    buttons: [],
    reply: true,
  });
  assert.deepEqual(resolveNotificationActionLayout("darwin", "completed", all), { buttons: [], reply: true });
  assert.deepEqual(resolveNotificationActionLayout("darwin", "failed", all), { buttons: [], reply: false });
  assert.deepEqual(resolveNotificationActionLayout("win32", "permission_request", all), {
    buttons: [],
    reply: false,
  });
  assert.deepEqual(resolveNotificationActionLayout("darwin", "completed", undefined), {
    buttons: [],
    reply: false,
  });
});

test("window position is restored only on a connected display and clamped to its work area", () => {
  const primary = { x: 0, y: 25, width: 1440, height: 875 };
  const secondary = { x: 1440, y: 0, width: 1920, height: 1080 };
  assert.deepEqual(
    resolveDesktopWindowPlacement(
      { width: 1000, height: 700, maximized: false, x: 1600, y: 100 },
      [primary, secondary],
      primary,
    ),
    { x: 1600, y: 100, width: 1000, height: 700, maximized: false },
  );
  // Hanging off the right edge of the secondary display: clamped inside it.
  assert.deepEqual(
    resolveDesktopWindowPlacement(
      { width: 1000, height: 700, maximized: false, x: 3000, y: 900 },
      [primary, secondary],
      primary,
    ),
    { x: 2360, y: 380, width: 1000, height: 700, maximized: false },
  );
  // A display that is gone: centered on the primary display.
  assert.deepEqual(
    resolveDesktopWindowPlacement(
      { width: 1000, height: 700, maximized: false, x: 5000, y: 100 },
      [primary],
      primary,
    ),
    { x: 220, y: 113, width: 1000, height: 700, maximized: false },
  );
  // Less than 64 × 64 points visible counts as off-screen.
  assert.equal(
    resolveDesktopWindowPlacement(
      { width: 1000, height: 700, maximized: false, x: 1400, y: 100 },
      [primary],
      primary,
    ).x,
    220,
  );
  // Older profiles without a position and maximized windows.
  assert.deepEqual(resolveDesktopWindowPlacement(undefined, [primary], primary), {
    x: 120,
    y: 63,
    width: 1200,
    height: 800,
    maximized: false,
  });
  assert.deepEqual(
    resolveDesktopWindowPlacement(
      { width: 1000, height: 700, maximized: true, x: 1600, y: 100 },
      [primary, secondary],
      primary,
    ),
    { ...secondary, maximized: true },
  );
});

test("Open at login is never registered by an unpackaged build", () => {
  assert.equal(isOpenAtLoginSupported({ packaged: false, platform: "darwin" }), false);
  assert.equal(isOpenAtLoginSupported({ packaged: true, platform: "linux" }), false);
  assert.equal(isOpenAtLoginSupported({ packaged: false, platform: "linux" }), false);
  assert.equal(isOpenAtLoginSupported({ packaged: true, platform: "win32" }), false);
  let reads = 0;
  assert.deepEqual(
    resolveOpenAtLoginState({
      packaged: false,
      platform: "darwin",
      read: () => {
        reads += 1;
        return { openAtLogin: true };
      },
    }),
    { supported: false, openAtLogin: false, requiresApproval: false },
  );
  assert.equal(reads, 0);
  assert.deepEqual(
    resolveOpenAtLoginState({
      packaged: true,
      platform: "darwin",
      read: () => ({ openAtLogin: true, status: "requires-approval" }),
    }),
    { supported: true, openAtLogin: true, requiresApproval: true },
  );
});

test("the diagnostic report is local, redacted and shows the home folder as ~", () => {
  const log = [
    ...Array.from({ length: 250 }, (_, index) => `line ${index}`),
    'token="abc" at /Users/ada/project and /Users/adam/other',
    "",
  ].join("\n");
  assert.equal(tailLines("a\nb\nc\n", 2), "b\nc");
  assert.equal(abbreviateHomePaths("/Users/ada/x /Users/adam/y /Users/ada", "/Users/ada"), "~/x /Users/adam/y ~");
  const report = formatDiagnosticReport(
    {
      generatedAt: new Date("2026-09-25T12:00:00Z"),
      about: {
        appVersion: "3.14.0",
        buildCommitId: "abc1234",
        environment: "production",
        electronVersion: "41.0.3",
        chromiumVersion: "140",
        nodeVersion: "24",
        osPlatform: "darwin",
        osRelease: "27.0.0",
        osVersion: "Darwin 27",
        osArch: "arm64",
      },
      packaged: true,
      hardwareAccelerationEnabled: false,
      gpuFeatureStatus: { webgl: "enabled", gpu_compositing: "disabled_software" },
      displays: [{ width: 3024, height: 1964, scaleFactor: 2 }],
      processes: [
        { type: "Browser", workingSetKilobytes: 2048 },
        { type: "GPU", workingSetKilobytes: 1024 },
        { type: "Tab", workingSetKilobytes: 1024 },
        { type: "Tab", workingSetKilobytes: 3072 },
      ],
      mainLogTail: log,
      homeDir: "/Users/ada",
    },
    (text) => text.replace(/token="[^"]*"/gu, 'token="***REDACTED***"'),
  );
  assert.match(report, /^Orvlet diagnostic report\. This file stays on this Mac; Orvlet never uploads it\./u);
  assert.match(report, /Hardware acceleration: off/u);
  assert.match(report, /Tab: 2 \(4\.0 MB\)/u);
  assert.match(report, /3024×1964 @2x/u);
  assert.ok(report.includes('token="***REDACTED***" at ~/project and /Users/adam/other'));
  assert.ok(!report.includes("line 49\n"), "only the last 200 lines");
  assert.ok(report.includes("line 51\n"));
  assert.ok(!report.includes("abc\""));
});

test("the menu bar icon is a template glyph with transparent corners and an opaque ring", () => {
  for (const size of [18, 36]) {
    const pixels = rasterizeMenuBarTemplateIcon(size);
    assert.equal(pixels.length, size * size * 4);
    const alpha = (x: number, y: number) => pixels[(y * size + x) * 4 + 3]!;
    // Colour channels stay black; only alpha carries the shape.
    for (let index = 0; index < pixels.length; index += 4) {
      assert.equal(pixels[index]! + pixels[index + 1]! + pixels[index + 2]!, 0);
    }
    assert.equal(alpha(0, 0), 0);
    assert.equal(alpha(size - 1, size - 1), 0);
    // The ring's left edge at mid-height is solid.
    const ringX = Math.round(((512 - 300 - 140) / 744) * size);
    assert.ok(alpha(ringX, Math.floor(size / 2)) > 200, `ring pixel at ${size}`);
    // The centre of the ring is empty.
    assert.ok(alpha(Math.round(((600 - 140) / 744) * size), Math.round(((380 - 140) / 744) * size)) < 60);
  }
});

test("the Window menu roles are Minimize, Zoom and Bring All to Front", () => {
  const mac = buildWindowMenuRoleItems({ label, platform: "darwin" });
  assert.deepEqual(mac.map((item) => item.role ?? item.type), ["minimize", "zoom", "separator", "front"]);
  assert.ok(mac.every((item) => item.registerAccelerator === undefined));
  // Linux keeps Minimize only; Zoom and Bring All to Front are macOS roles.
  const linux = buildWindowMenuRoleItems({ label, platform: "linux" });
  assert.deepEqual(linux.map((item) => item.role ?? item.type), ["minimize"]);
});

test("Linux context menus leave out Look Up and Services", () => {
  const menu = buildTextContextMenuTemplate(contextParams({ selectionText: "word" }), {
    label,
    actions: recordingActions(),
    platform: "linux",
  });
  assert.ok(menu.every((item) => item.role !== "services"));
  assert.ok(menu.every((item) => typeof item.label !== "string" || !item.label.includes("word")));
});

test("application menu fallback accelerators match the shortcut registry defaults", () => {
  const source = readFileSync(
    new URL("../packages/desktop/src/main/desktopApplicationMenu.ts", import.meta.url),
    "utf8",
  );
  const fallbacks = [
    ...source.matchAll(/resolveMenuAccelerator\(options, "(\w+)", "([^"]+)"\)/g),
    ...source.matchAll(/windowShortcutItem\(\s*desktopMenuMessageIds\.\w+,\s*"(\w+)",\s*"([^"]+)",?\s*\)/g),
  ];
  assert.ok(fallbacks.length >= 10, `found ${fallbacks.length} fallbacks`);
  for (const [, commandId, fallback] of fallbacks) {
    const defaults = SHORTCUT_COMMANDS.find((entry) => entry.id === commandId)?.defaultBindings ?? [];
    assert.ok(
      defaults.some((binding) => binding.toLowerCase() === fallback!.toLowerCase()),
      `${commandId}: menu ${fallback} vs registry ${defaults.join(", ")}`,
    );
  }
});

test("File ▸ New Window cascades from its source window and stays on the display", async () => {
  const { cascadeDesktopWindowPlacement, NEW_WINDOW_CASCADE_OFFSET } = await import(
    "../packages/desktop/src/main/desktopWindowPlacement.ts"
  );
  const workArea = { x: 0, y: 25, width: 1440, height: 875 };
  assert.deepEqual(cascadeDesktopWindowPlacement({ x: 100, y: 100, width: 1000, height: 700 }, workArea), {
    x: 100 + NEW_WINDOW_CASCADE_OFFSET,
    y: 100 + NEW_WINDOW_CASCADE_OFFSET,
    width: 1000,
    height: 700,
  });
  // A step past the bottom-right edge starts again at the work area's corner.
  assert.deepEqual(cascadeDesktopWindowPlacement({ x: 430, y: 190, width: 1000, height: 700 }, workArea), {
    x: 0,
    y: 25,
    width: 1000,
    height: 700,
  });
  // A window as large as the work area keeps its size and stays inside.
  const full = cascadeDesktopWindowPlacement({ x: 0, y: 25, width: 1440, height: 875 }, workArea);
  assert.deepEqual(full, { x: 0, y: 25, width: 1440, height: 875 });
});

test("menu commands go to the focused main window, else the most recently focused main window", async () => {
  const { createMainWindowFocusHistory, pickMainCommandWindow } = await import(
    "../packages/desktop/src/main/desktopMainWindowFocus.ts"
  );
  const win = (id: number, destroyed = false) => ({ id, isDestroyed: () => destroyed });
  const resourceManager = win(1);
  const first = win(2);
  const second = win(3);
  const history = createMainWindowFocusHistory();
  history.noteFocus(2);
  history.noteFocus(3);
  // The Resource Manager is focused (and was created first): the last focused main window gets it.
  assert.equal(
    pickMainCommandWindow({ focused: resourceManager, mainWindows: [first, second], recentMainWindowIds: history.recent() }),
    second,
  );
  assert.equal(
    pickMainCommandWindow({ focused: first, mainWindows: [first, second], recentMainWindowIds: history.recent() }),
    first,
  );
  history.forget(3);
  assert.equal(
    pickMainCommandWindow({ focused: null, mainWindows: [first, win(3, true)], recentMainWindowIds: history.recent() }),
    first,
  );
  assert.equal(pickMainCommandWindow({ focused: resourceManager, mainWindows: [], recentMainWindowIds: [] }), null);
});

test("embedded browser guests are opaque and hardened, so pages paint their own canvas", async () => {
  const { applyEmbeddedBrowserGuestWebPreferences } = await import(
    "../packages/desktop/src/main/embeddedBrowserGuestPreferences.ts"
  );
  const prefs: Record<string, unknown> = { nodeIntegration: true, webviewTag: true };
  applyEmbeddedBrowserGuestWebPreferences(prefs, "/app/dialog-preload.js");
  assert.equal(prefs.transparent, false);
  assert.equal(prefs.preload, "/app/dialog-preload.js");
  assert.equal(prefs.nodeIntegration, false);
  assert.equal(prefs.webviewTag, false);
  assert.equal(prefs.sandbox, true);
  assert.equal(prefs.contextIsolation, true);
});
