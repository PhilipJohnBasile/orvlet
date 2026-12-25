// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/taskQuickActions.test.ts
// specs/task-quick-actions.md: the pure parts of the ten task quick actions.
import assert from "node:assert/strict";
import test from "node:test";
import {
  getDefaultShortcutBindings,
  isWindowShortcutCommandId,
  MACOS_MENU_DEFAULT_BINDINGS,
  resolveMacosMenuDefaultBinding,
  SHORTCUT_COMMANDS,
  type OrvletTaskMeta,
} from "@orvlet/shared";
import {
  appearancePreferencesPatchSchema,
  DEFAULT_APPEARANCE_PREFERENCES,
  normalizeAppearancePreferences,
} from "@orvlet/shared/appearance-preferences";
import enUS from "../src/i18n/locales/en-US.js";
import { resolveMouseNavigationCommand } from "../src/hooks/useAppKeyboard.js";
import { resolveCaptureCropRect } from "../src/lib/annotatePage.js";
import { mergeTaskMetaCandidates } from "../src/lib/orvletTaskMetaMerge.js";
import {
  initialRecentTaskSelection,
  isSwitcherModifierReleased,
  recordRecentTask,
  stepRecentTaskSelection,
} from "../src/lib/recentTaskSwitcher.js";
import {
  collectAttentionTasks,
  collectUnreadTasks,
  isTaskMarkedCompleted,
} from "../src/lib/taskAttentionNavigation.js";
import { resolveLatestForkTarget, resolvePromptJumpTarget } from "../src/lib/taskQuickActionEvents.js";
import { matchesShortcutBinding, resolveEffectiveShortcutBindings } from "../src/shortcuts/bindings.js";
import { isComposerSendInBackgroundEvent } from "../src/shortcuts/composerShortcuts.js";
import { checkShortcutBindingConflict } from "../src/shortcuts/conflicts.js";
import { resolveTaskAttentionLevel } from "../src/sidebar-tasks/taskAttention.js";
import { resolveAutoArchiveDecision } from "../src/sidebar-tasks/taskArchiveGuard.js";
import { buildComposerSendModeOverrides } from "../src/v4/composer/composerSendMode.js";
import {
  getConversationContentWidthClassName,
  TRANSCRIPT_WIDTH_HOOK_CLASS_NAME,
} from "../src/v4/conversationLayout.js";
import { pickLocalVoice, splitSpeechChunks } from "../src/v4/readAloud.js";

const APPLE = { platform: "MacIntel", userAgent: "Macintosh" };
const LINUX = { platform: "Linux x86_64", userAgent: "X11; Linux x86_64" };
const WINDOW_COMMANDS = [
  "clearAllUnread",
  "nextRecentTask",
  "previousRecentTask",
  "jumpToPreviousPrompt",
  "jumpToNextPrompt",
  "forkSession",
  "openSessionPullRequest",
] as const;

function key(overrides: Partial<{ key: string; code: string; metaKey: boolean; ctrlKey: boolean; shiftKey: boolean; altKey: boolean }>) {
  return { key: "Enter", code: "Enter", metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, ...overrides };
}

function task(overrides: Partial<OrvletTaskMeta> = {}): OrvletTaskMeta {
  return {
    taskId: "t1",
    traceId: "trace",
    title: "Task",
    workspacePath: "/p",
    createdAt: 1,
    updatedAt: 2,
    mode: "build",
    ...overrides,
  } as OrvletTaskMeta;
}

// ── Shortcut registry ──

test("new window commands have labels and conflict-free defaults on both platforms", () => {
  const messages = enUS as Record<string, string>;
  for (const id of WINDOW_COMMANDS) {
    assert.equal(isWindowShortcutCommandId(id), true, id);
    assert.ok(messages[`settings.shortcuts.command.${id}`], `label for ${id}`);
    for (const binding of getDefaultShortcutBindings(id)) {
      for (const platformInfo of [APPLE, LINUX]) {
        assert.equal(checkShortcutBindingConflict(id, binding, undefined, { platformInfo }), null, `${id} ${binding}`);
      }
    }
  }
  assert.ok(messages["settings.shortcuts.command.composerSendInBackground"]);
  assert.equal(isWindowShortcutCommandId("composerSendInBackground"), false, "composer scope only");
  const globalDefaults = SHORTCUT_COMMANDS.filter((entry) => (entry.scope ?? "global") === "global").flatMap(
    (entry) => entry.defaultBindings,
  );
  assert.equal(new Set(globalDefaults).size, globalDefaults.length);
});

test("fork and pull request have macOS menu defaults only (AltGr letters off Apple)", () => {
  assert.deepEqual(getDefaultShortcutBindings("forkSession"), []);
  assert.deepEqual(getDefaultShortcutBindings("openSessionPullRequest"), []);
  assert.equal(MACOS_MENU_DEFAULT_BINDINGS.forkSession, "CmdOrCtrl+Alt+o");
  assert.equal(resolveMacosMenuDefaultBinding("forkSession", undefined), "CmdOrCtrl+Alt+o");
  assert.equal(resolveMacosMenuDefaultBinding("openSessionPullRequest", undefined), "CmdOrCtrl+Alt+g");
  // Distinct from New Window (⌥⌘N) and the side pane (⌥⌘B).
  const menuValues = Object.values(MACOS_MENU_DEFAULT_BINDINGS);
  assert.equal(new Set(menuValues).size, menuValues.length);
});

test("bare Tab and Escape are reserved; the modified defaults match the right keys", () => {
  for (const platformInfo of [APPLE, LINUX]) {
    assert.equal(checkShortcutBindingConflict("clearAllUnread", "Escape", undefined, { platformInfo })?.kind, "reserved");
    assert.equal(checkShortcutBindingConflict("nextRecentTask", "Tab", undefined, { platformInfo })?.kind, "reserved");
  }
  const shiftEscape = key({ key: "Escape", code: "Escape", shiftKey: true });
  assert.equal(matchesShortcutBinding(shiftEscape, "Shift+Escape", APPLE), true);
  assert.equal(matchesShortcutBinding({ ...shiftEscape, shiftKey: false }, "Shift+Escape", APPLE), false);
  const ctrlTab = key({ key: "Tab", code: "Tab", ctrlKey: true });
  assert.equal(matchesShortcutBinding(ctrlTab, "Ctrl+Tab", APPLE), true);
  assert.equal(matchesShortcutBinding(ctrlTab, "Ctrl+Tab", LINUX), true);
  assert.equal(matchesShortcutBinding({ ...ctrlTab, metaKey: true, ctrlKey: false }, "Ctrl+Tab", APPLE), false);
  assert.equal(matchesShortcutBinding({ ...ctrlTab, shiftKey: true }, "Ctrl+Shift+Tab", LINUX), true);
  const up = key({ key: "ArrowUp", code: "ArrowUp", metaKey: true, altKey: true });
  assert.equal(matchesShortcutBinding(up, "CmdOrCtrl+Alt+ArrowUp", APPLE), true);
  assert.equal(matchesShortcutBinding({ ...up, metaKey: false }, "CmdOrCtrl+Alt+ArrowUp", APPLE), false);
});

// ── §4 Unread, recent tasks, mouse ──

test("mark all as read collects each unread task once", () => {
  const unread = collectUnreadTasks([
    task({ taskId: "a", unreadAt: 5 }),
    task({ taskId: "a", unreadAt: 5 }),
    task({ taskId: "b" }),
    task({ taskId: "a", workspacePath: "/other", unreadAt: 3 }),
    task({ taskId: "c", workspacePath: "/p", workspaceIdentity: "ssh:host:/p", unreadAt: 1 }),
  ]);
  assert.deepEqual(
    unread.map((entry) => `${entry.workspaceIdentity ?? entry.workspacePath}:${entry.taskId}`),
    ["/p:a", "/other:a", "ssh:host:/p:c"],
  );
});

test("recent tasks move to the front, keep identities apart and are bounded", () => {
  let list = recordRecentTask([], { taskId: "a", workspacePath: "/p" });
  list = recordRecentTask(list, { taskId: "b", workspacePath: "/p" });
  list = recordRecentTask(list, { taskId: "a", workspacePath: "/p" });
  assert.deepEqual(list.map((entry) => entry.taskId), ["a", "b"]);
  list = recordRecentTask(list, { taskId: "a", workspacePath: "/p", workspaceIdentity: "ssh:h:/p" });
  assert.equal(list.length, 3, "a remote task with the same path and id is a different entry");
  let bounded: ReturnType<typeof recordRecentTask> = [];
  for (let index = 0; index < 30; index += 1) {
    bounded = recordRecentTask(bounded, { taskId: `t${index}`, workspacePath: "/p" }, 20);
  }
  assert.equal(bounded.length, 20);
  assert.equal(bounded[0]?.taskId, "t29");
});

test("the switcher opens on the previous task, steps and wraps", () => {
  assert.equal(initialRecentTaskSelection(1, "next"), null);
  assert.equal(initialRecentTaskSelection(4, "next"), 1);
  assert.equal(initialRecentTaskSelection(4, "previous"), 3);
  assert.equal(stepRecentTaskSelection(3, 4, "next"), 0);
  assert.equal(stepRecentTaskSelection(0, 4, "previous"), 3);
  assert.equal(isSwitcherModifierReleased({ ctrlKey: false, metaKey: false, altKey: false }), true);
  assert.equal(isSwitcherModifierReleased({ ctrlKey: true, metaKey: false, altKey: false }), false);
});

test("mouse buttons 3 and 4 are Back and Forward", () => {
  assert.equal(resolveMouseNavigationCommand(3), "navigateBack");
  assert.equal(resolveMouseNavigationCommand(4), "navigateForward");
  assert.equal(resolveMouseNavigationCommand(0), null);
  assert.equal(resolveMouseNavigationCommand(1), null);
});

// ── §3 Mark as completed ──

test("a completed task is out of Needs attention and the next-attention list", () => {
  assert.equal(isTaskMarkedCompleted(task({ completedAt: 0 })), false);
  assert.equal(isTaskMarkedCompleted(task({ completedAt: 10 })), true);
  assert.equal(resolveTaskAttentionLevel(task({ unreadAt: 5 })), "unread");
  assert.equal(resolveTaskAttentionLevel(task({ unreadAt: 5, completedAt: 9 })), "none");
  assert.deepEqual(collectAttentionTasks([task({ unreadAt: 5, completedAt: 9 })]), []);
});

test("the task index's done flag wins over sources that do not know it", () => {
  const indexed = task({ completedAt: 10, updatedAt: 5 });
  const snapshot = task({ updatedAt: 9 });
  assert.equal(mergeTaskMetaCandidates(snapshot, indexed)?.completedAt, 10, "a snapshot keeps the flag");
  const cleared = task({ completedAt: 0, updatedAt: 5 });
  assert.equal(mergeTaskMetaCandidates(cleared, indexed)?.completedAt, 0, "the index clears it");
});

// ── §2 Auto-archive ──

test("auto-archive skips any archive risk instead of asking", () => {
  assert.equal(resolveAutoArchiveDecision([]), "archive");
  assert.equal(resolveAutoArchiveDecision(["running", "uncommittedChanges"]), "skipped-running");
  assert.equal(resolveAutoArchiveDecision(["uncommittedChanges"]), "skipped-dirty");
  assert.equal(resolveAutoArchiveDecision(["scheduled"]), "skipped-scheduled");
});

// ── §5 Prompt jumps and §8 fork ──

test("prompt jumps move relative to the prompt at the viewport top", () => {
  const queries = [
    { unitIndex: 0, rowId: 1 },
    { unitIndex: 2, rowId: 7 },
    { unitIndex: 5, rowId: 12 },
  ];
  const jump = (activeRowId: number | undefined, offset: number | null, direction: "previous" | "next") =>
    resolvePromptJumpTarget({ queries, activeRowId, activeRowOffsetPx: offset, direction })?.rowId ?? null;
  assert.equal(jump(7, 0, "previous"), 1);
  assert.equal(jump(7, 0, "next"), 12);
  assert.equal(jump(7, -300, "previous"), 7, "inside a long turn, previous returns to its prompt");
  assert.equal(jump(7, 200, "next"), 7, "a prompt below the top is the next one");
  assert.equal(jump(1, 0, "previous"), null);
  assert.equal(jump(12, 0, "next"), null);
  assert.equal(jump(undefined, null, "previous"), 12);
  assert.equal(resolvePromptJumpTarget({ queries: [], activeRowId: undefined, activeRowOffsetPx: null, direction: "next" }), null);
});

test("fork session picks the latest forkable turn", () => {
  assert.deepEqual(
    resolveLatestForkTarget([
      { rowId: 1, entityId: "a", actions: { canFork: true } },
      { rowId: 2, entityId: "b" },
      { rowId: 3, entityId: "c", actions: { canFork: true } },
      { rowId: 4, actions: { canFork: true } },
    ]),
    { rowId: 3, entityId: "c" },
  );
  assert.equal(resolveLatestForkTarget([{ rowId: 1, entityId: "a" }]), null);
});

// ── §6 Transcript width ──

test("transcript width is an appearance preference with a medium default", () => {
  assert.equal(DEFAULT_APPEARANCE_PREFERENCES.transcriptWidth, "medium");
  assert.equal(normalizeAppearancePreferences({ transcriptWidth: "wide" }).transcriptWidth, "wide");
  assert.equal(normalizeAppearancePreferences({ transcriptWidth: "huge" }).transcriptWidth, "medium");
  const { transcriptWidth: _omitted, ...older } = DEFAULT_APPEARANCE_PREFERENCES;
  assert.equal(appearancePreferencesPatchSchema.safeParse(older).success, true, "older writers validate");
  const className = getConversationContentWidthClassName({ centeredEmptyLayout: false, statusPanelLayout: "none" });
  assert.ok(className.split(" ").includes(TRANSCRIPT_WIDTH_HOOK_CLASS_NAME));
  assert.ok(
    getConversationContentWidthClassName({ centeredEmptyLayout: true, statusPanelLayout: "none" }).includes(
      TRANSCRIPT_WIDTH_HOOK_CLASS_NAME,
    ),
    "the centered new-task composer shares the saved transcript width",
  );
});

// ── §7 Read aloud ──

test("read aloud speaks sentence-sized chunks", () => {
  const chunks = splitSpeechChunks("First sentence. Second one!\n\nA list item\nAnother", 40);
  // Pieces are merged up to the limit; a line break is a boundary like a sentence end.
  assert.deepEqual(chunks, ["First sentence. Second one! A list item", "Another"]);
  const long = splitSpeechChunks(`${"word ".repeat(100)}end.`, 50);
  assert.ok(long.every((chunk) => chunk.length <= 50));
  assert.equal(long.join(" ").split(" ").length, 101);
  assert.deepEqual(splitSpeechChunks("   "), []);
});

test("read aloud uses local voices only", () => {
  const voices = [
    { name: "Cloud", lang: "en-US", localService: false, default: true },
    { name: "Anna", lang: "de-DE", localService: true, default: false },
    { name: "Samantha", lang: "en-US", localService: true, default: false },
  ];
  assert.equal(pickLocalVoice(voices, "en-US")?.name, "Samantha");
  assert.equal(pickLocalVoice(voices, "de")?.name, "Anna");
  assert.equal(pickLocalVoice(voices, "fr-FR")?.name, "Samantha", "falls back to local English");
  assert.equal(pickLocalVoice([voices[0]!], "en-US"), null, "never a network voice");
});

// ── §9 Send in background ──

test("send in background: ⌘Enter in the new-task composer, ⇧⌘Enter when ⌘Enter sends", () => {
  const defaults = resolveEffectiveShortcutBindings(undefined);
  const modEnter = key({ metaKey: true });
  assert.equal(isComposerSendInBackgroundEvent(modEnter, defaults, APPLE), true);
  assert.equal(isComposerSendInBackgroundEvent(key({}), defaults, APPLE), false);
  assert.equal(isComposerSendInBackgroundEvent(key({ ctrlKey: true }), defaults, LINUX), true);
  const modOverrides = buildComposerSendModeOverrides(undefined, "modEnter");
  const modEffective = resolveEffectiveShortcutBindings(modOverrides);
  assert.equal(isComposerSendInBackgroundEvent(modEnter, modEffective, APPLE), false, "send wins");
  assert.equal(isComposerSendInBackgroundEvent(key({ metaKey: true, shiftKey: true }), modEffective, APPLE), true);
  // Back to Enter restores the default; a custom background binding is kept.
  assert.equal(buildComposerSendModeOverrides(modOverrides, "enter").composerSendInBackground, undefined);
  const custom = buildComposerSendModeOverrides({ composerSendInBackground: ["F9"] }, "modEnter");
  assert.deepEqual(custom.composerSendInBackground, ["F9"]);
  assert.equal(
    checkShortcutBindingConflict("composerSendInBackground", "CmdOrCtrl+Enter", undefined, { platformInfo: APPLE }),
    null,
  );
});

// ── §10 Annotate page ──

test("the capture is cropped to the pane in image pixels", () => {
  assert.deepEqual(
    resolveCaptureCropRect({ left: 100, top: 50, width: 300, height: 200 }, { width: 1000, height: 800 }, { width: 2000, height: 1600 }),
    { x: 200, y: 100, width: 600, height: 400 },
  );
  assert.deepEqual(
    resolveCaptureCropRect({ left: -10, top: 700, width: 200, height: 300 }, { width: 1000, height: 800 }, { width: 1000, height: 800 }),
    { x: 0, y: 700, width: 190, height: 100 },
    "clamped to the image",
  );
  assert.equal(resolveCaptureCropRect({ left: 0, top: 0, width: 0, height: 10 }, { width: 10, height: 10 }, { width: 10, height: 10 }), null);
});

test("named keys are shown as symbols, not as their key names", async () => {
  const { formatShortcutBindingLabel } = await import("../src/shortcuts/label.js");
  assert.equal(formatShortcutBindingLabel("CmdOrCtrl+Alt+ArrowUp", APPLE), "⌥ ⌘ ↑");
  assert.equal(formatShortcutBindingLabel("CmdOrCtrl+Alt+ArrowDown", LINUX), "Ctrl+Alt+↓");
  assert.equal(formatShortcutBindingLabel("Shift+Escape", APPLE), "⇧ Esc");
  assert.equal(formatShortcutBindingLabel("Ctrl+Tab", APPLE), "⌃ ⇥");
  assert.equal(formatShortcutBindingLabel("Ctrl+Shift+Tab", LINUX), "Ctrl+Shift+Tab");
});
