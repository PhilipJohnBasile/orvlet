// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/uxAuditFixes.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import { isWindowShortcutCommandId } from "@orvlet/shared";
import { isDuplicateMenuShortcutCommand } from "../src/hooks/useAppKeyboard.js";
import { pluralMessageId } from "../src/lib/pluralMessageId.js";
import { planThemePreferenceSync } from "../src/lib/themePreferenceSync.js";
import {
  createQuickPickCommands,
  dedupeQuickPickCommands,
} from "../src/quickpick/quickPickCommands.js";
import { DEFAULT_THEME_PREFERENCE, normalizeSettingsThemePreference } from "../src/useTheme.js";
import enUS from "../src/i18n/locales/en-US.js";

const noop = () => {};

test("the command palette lists Settings once, with its shortcut", () => {
  const commands = createQuickPickCommands({
    allowOpenWorkspace: true,
    isSidebarVisible: true,
    themeTarget: "dark",
    shortcuts: {
      newTask: "⌘N",
      openWorkspace: "⌘O",
      toggleSidebar: "⌘B",
      toggleTerminal: "⌘J",
      openSettings: "⌘,",
      switchTheme: "⇧⌘L",
    },
    handlers: {
      createTask: noop,
      openWorkspace: noop,
      openSettings: noop,
      openSkillsSettings: noop,
      openMcpSettings: noop,
      switchTheme: noop,
      openFeedback: noop,
      exportLogs: noop,
      openProductDocs: noop,
      toggleSidebar: noop,
      toggleTerminal: noop,
      togglePreview: noop,
      openTerminalTab: noop,
      openBrowserTab: noop,
      openReviewTab: noop,
    },
  });
  const settings = commands.filter((command) => command.titleId === "quickPick.command.settings");
  assert.equal(settings.length, 1);
  assert.equal(settings[0]?.shortcut, "⌘,");
  assert.equal(new Set(commands.map((command) => command.id)).size, commands.length);
  assert.equal(commands.find((command) => command.id === "switch-theme")?.shortcut, "⇧⌘L");
});

test("dedupe keeps the first entry per id and per title", () => {
  const base = { sectionId: "suggested", icon: "settings", keywords: [], run: noop } as const;
  const deduped = dedupeQuickPickCommands([
    { ...base, id: "a", titleId: "x" },
    { ...base, id: "b", titleId: "x" },
    { ...base, id: "a", titleId: "y" },
    { ...base, id: "c", titleId: "z" },
  ]);
  assert.deepEqual(
    deduped.map((command) => command.id),
    ["a", "c"],
  );
});

test("a menu command right after the same keyboard shortcut is treated as one press", () => {
  const last = { commandId: "toggleSidebar" as const, at: 1_000 };
  assert.equal(isDuplicateMenuShortcutCommand(last, "toggleSidebar", 1_100), true);
  assert.equal(isDuplicateMenuShortcutCommand(last, "toggleSidebar", 1_400), false);
  assert.equal(isDuplicateMenuShortcutCommand(last, "findInTask", 1_050), false);
  assert.equal(isDuplicateMenuShortcutCommand(null, "toggleSidebar", 1_050), false);
  assert.equal(isWindowShortcutCommandId("toggleSidebar"), true);
  assert.equal(isWindowShortcutCommandId("newTask"), false);
  assert.equal(isWindowShortcutCommandId("composerSend"), false);
  assert.equal(isWindowShortcutCommandId(42), false);
});

test("theme defaults to the system appearance and settings keep explicit choices", () => {
  assert.equal(DEFAULT_THEME_PREFERENCE, "system");
  // Settings hold a choice: it wins over the boot value.
  assert.deepEqual(
    planThemePreferenceSync({
      settingsValue: "orvlet-light",
      storeTheme: "system",
      hasLocalChoice: false,
    }),
    { apply: "orvlet-light" },
  );
  assert.deepEqual(
    planThemePreferenceSync({
      settingsValue: "orvlet-dark",
      storeTheme: "orvlet-dark",
      hasLocalChoice: true,
    }),
    {},
  );
  // An explicit choice from before settings stored themes is kept and copied once.
  assert.deepEqual(
    planThemePreferenceSync({
      settingsValue: undefined,
      storeTheme: "orvlet-dark",
      hasLocalChoice: true,
    }),
    { persist: "orvlet-dark" },
  );
  // No choice anywhere: follow the system, write nothing.
  assert.deepEqual(
    planThemePreferenceSync({
      settingsValue: undefined,
      storeTheme: "system",
      hasLocalChoice: false,
    }),
    {},
  );
  assert.equal(normalizeSettingsThemePreference("dark"), null);
  assert.equal(normalizeSettingsThemePreference("orvlet-light"), "orvlet-light");
});

test("reasoning duration uses one/other keys that exist in the catalog", () => {
  const catalog = enUS as Record<string, string>;
  assert.equal(
    pluralMessageId("chat.reasoning.durationSeconds", 1),
    "chat.reasoning.durationSeconds.one",
  );
  assert.equal(
    pluralMessageId("chat.reasoning.durationSeconds", 2),
    "chat.reasoning.durationSeconds.other",
  );
  assert.equal(
    pluralMessageId("chat.reasoning.durationSeconds", 0),
    "chat.reasoning.durationSeconds.other",
  );
  assert.equal(catalog["chat.reasoning.durationSeconds.one"], "{seconds} second");
  assert.equal(catalog["chat.reasoning.durationSeconds.other"], "{seconds} seconds");
  assert.equal(catalog["chat.reasoning.durationSeconds"], undefined);
});
