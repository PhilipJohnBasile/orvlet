// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/appUiRefresh.test.ts
// specs/app-ui-refresh-2026-10.md: presentation mode, prose width, terminal location, app action
// undo/redo, task color tags, bookmarks, feature lessons, option previews and decision notes.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { SHORTCUT_COMMANDS, getDefaultShortcutBindings } from "@orvlet/shared";
import {
  appearancePreferencesPatchSchema,
  DEFAULT_APPEARANCE_PREFERENCES,
  normalizeAppearancePreferences,
} from "@orvlet/shared/appearance-preferences";
import { PLAN_APPROVAL_NOTE_CONTENT_KEY } from "@orvlet/shared";
import enUS from "../src/i18n/locales/en-US.js";
import { resolveElicitationOptionPreview } from "../src/lib/elicitationOptionPreview.js";
import {
  FEATURE_LESSONS,
  FEATURE_LESSONS_STORAGE_KEY,
  readFinishedLessons,
  sanitizeFinishedLessons,
  setLessonFinished,
  writeFinishedLessons,
} from "../src/lib/featureLessons.js";
import { resolvePermissionDecisionNote } from "../src/lib/permissionRequest.js";
import { getPlanNote, setPlanNote, withPlanNote, clearPlanComments } from "../src/lib/planComments.js";
import {
  REDACTED_EMAIL,
  REDACTED_ORGANIZATION,
  isPresentationModeActive,
  redactIdentityText,
  setPresentationMode,
} from "../src/lib/presentationMode.js";
import { resolveTerminalOpenTarget, resolveTerminalShortcutTarget } from "../src/lib/terminalLocation.js";
import { AppActionHistory } from "../src/sidebar-tasks/appActionHistory.js";
import {
  TASK_COLOR_CHOICES,
  parseTaskColorCommand,
  sanitizeTaskDecorations,
} from "../src/sidebar-tasks/taskDecorations.js";
import { buildSessionChapters, listBookmarks } from "../src/v4/sessionChapters.js";

const messages = enUS as Record<string, string>;

class MemoryStorage {
  private readonly values = new Map<string, string>();
  getItem(key: string) {
    return this.values.get(key) ?? null;
  }
  setItem(key: string, value: string) {
    this.values.set(key, value);
  }
  removeItem(key: string) {
    this.values.delete(key);
  }
}

// ── Appearance preferences: presentation mode, prose width, terminal location ──

test("new appearance fields default, validate and never reset the other fields", () => {
  assert.equal(DEFAULT_APPEARANCE_PREFERENCES.proseWidth, "readable");
  assert.equal(DEFAULT_APPEARANCE_PREFERENCES.presentationMode, "off");
  assert.equal(DEFAULT_APPEARANCE_PREFERENCES.defaultTerminalLocation, "bottom");
  const normalized = normalizeAppearancePreferences({
    accent: "green",
    proseWidth: "readable",
    presentationMode: "on",
    defaultTerminalLocation: "right",
  });
  assert.equal(normalized.accent, "green");
  assert.equal(normalized.proseWidth, "readable");
  assert.equal(normalized.presentationMode, "on");
  assert.equal(normalized.defaultTerminalLocation, "right");
  const invalid = normalizeAppearancePreferences({ accent: "green", proseWidth: "huge", presentationMode: 3, defaultTerminalLocation: "left" });
  assert.equal(invalid.accent, "green");
  assert.equal(invalid.proseWidth, "readable");
  assert.equal(invalid.presentationMode, "off");
  assert.equal(invalid.defaultTerminalLocation, "bottom");
  // A writer that predates the fields still validates; a bad value is refused.
  const base = { ...DEFAULT_APPEARANCE_PREFERENCES };
  const { proseWidth: _p, presentationMode: _m, defaultTerminalLocation: _t, ...legacy } = base;
  assert.equal(appearancePreferencesPatchSchema.safeParse(legacy).success, true);
  assert.equal(appearancePreferencesPatchSchema.safeParse({ ...base, proseWidth: "huge" }).success, false);
});

test("prose width readable caps prose blocks and leaves tables and code at full width", () => {
  const css = readFileSync(new URL("../src/appearance-preferences.css", import.meta.url), "utf8");
  assert.match(css, /html\[data-prose-width="readable"\] \.conversation-content-width :is\(p, ul, ol, h1, h2, h3, h4, h5, h6, blockquote\) \{\s*max-width: 56ch;/u);
  assert.match(css, /:is\(pre, table, img\) \{\s*max-width: none;/u);
});

test("presentation mode hides emails, organizations and the home path, and only then", () => {
  const home = "/Users/alex";
  const text = "Mail alex.smith@example.com in /Users/alex/projects/app for Acme Corp";
  const redacted = redactIdentityText(text, { homeDirs: [home], organizations: ["Acme Corp"] });
  assert.equal(redacted, `Mail ${REDACTED_EMAIL} in ~/projects/app for ${REDACTED_ORGANIZATION}`);
  assert.doesNotMatch(redacted, /alex|example\.com|Acme/u);
  // The home directory alone, and a path that only shares a prefix with it.
  assert.equal(redactIdentityText("/Users/alex", { homeDirs: [home] }), "~");
  assert.equal(redactIdentityText("/Users/alexander/x", { homeDirs: [home] }), "/Users/alexander/x");
  // Windows separators and a trailing slash on the home directory.
  assert.equal(redactIdentityText("C:\\Users\\alex\\src", { homeDirs: ["C:\\Users\\alex\\"] }), "~\\src");
  // Configured addresses that are not written like an email are hidden too.
  assert.equal(redactIdentityText("contact: alex at home", { emails: ["alex at home"] }), `contact: ${REDACTED_EMAIL}`);
  // Nothing to hide leaves the text alone.
  assert.equal(redactIdentityText("plain text", { homeDirs: [home] }), "plain text");
  assert.equal(redactIdentityText("", { homeDirs: [home] }), "");
});

test("presentation mode store reports its state for the status bar", () => {
  assert.equal(isPresentationModeActive(), false);
  setPresentationMode(true);
  assert.equal(isPresentationModeActive(), true);
  setPresentationMode(false);
  assert.equal(isPresentationModeActive(), false);
});

test("the status bar, the setting and the redaction sites are wired to presentation mode", () => {
  const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");
  assert.match(read("../src/status-bar/WorkspaceStatusBar.tsx"), /data-status-bar-item="presentation"/u);
  assert.match(read("../src/lib/appearancePreferences.ts"), /setPresentationMode\(preferences\.presentationMode === "on"\)/u);
  for (const site of [
    "../src/WorkspaceHeaderSections/WorkspaceContextPath.tsx",
    "../src/settings/AccountConnectorsSection.tsx",
    "../src/settings/TrustedContactSettingsGroup.tsx",
    "../src/settings/AgentProvisioningPanel.tsx",
  ]) {
    assert.match(read(site), /usePresentationRedactor/u, site);
  }
  for (const id of [
    "settings.appearance.presentationMode",
    "settings.appearance.proseWidth",
    "settings.appearance.defaultTerminalLocation",
    "quickPick.command.togglePresentationMode",
    "quickPick.command.openFeatureLessons",
  ]) {
    assert.ok(messages[id], id);
  }
});

// ── Terminal location ──

test("the terminal shortcut follows the default location", () => {
  assert.equal(resolveTerminalShortcutTarget("bottom"), "bottom-panel");
  assert.equal(resolveTerminalShortcutTarget("right"), "right-panel");
});

test("environment actions open the bottom panel only when it can serve them", () => {
  const request = { cwd: "/work/app", workspacePath: "/work/app" };
  assert.equal(resolveTerminalOpenTarget("bottom", request), "bottom-panel");
  assert.equal(resolveTerminalOpenTarget("bottom", { ...request, cwd: "/work/app/" }), "bottom-panel");
  assert.equal(resolveTerminalOpenTarget("right", request), "right-panel");
  // Another folder, a handoff and a task opened below its pane never go to the bottom panel.
  assert.equal(resolveTerminalOpenTarget("bottom", { ...request, cwd: "/work/app/packages/x" }), "right-panel");
  assert.equal(resolveTerminalOpenTarget("bottom", { ...request, handoffId: "h1" }), "right-panel");
  assert.equal(resolveTerminalOpenTarget("bottom", { ...request, region: "lower" }), "right-panel");
});

// ── App action history ──

function recorder() {
  const log: string[] = [];
  const action = (name: string, options: { redo?: boolean; failUndo?: boolean } = {}) => ({
    kind: name,
    label: name,
    undo: async () => {
      if (options.failUndo) throw new Error("no");
      log.push(`undo ${name}`);
    },
    ...(options.redo === false ? {} : { redo: async () => void log.push(`redo ${name}`) }),
  });
  return { log, action };
}

test("undo steps back through actions and redo steps forward again", async () => {
  const { log, action } = recorder();
  const history = new AppActionHistory();
  history.record(action("archive"));
  history.record(action("pin"));
  assert.equal((await history.undo()).status, "applied");
  assert.equal((await history.undo()).status, "applied");
  assert.equal((await history.undo()).status, "empty");
  assert.deepEqual(log, ["undo pin", "undo archive"]);
  assert.equal((await history.redo()).status, "applied");
  assert.equal((await history.redo()).status, "applied");
  assert.equal((await history.redo()).status, "empty");
  assert.deepEqual(log.slice(2), ["redo archive", "redo pin"]);
});

test("a new action clears redo, and a failed undo keeps its place", async () => {
  const { log, action } = recorder();
  const history = new AppActionHistory();
  history.record(action("a"));
  history.record(action("b"));
  await history.undo();
  assert.equal(history.canRedo(), true);
  history.record(action("c"));
  assert.equal(history.canRedo(), false);
  assert.equal(history.size(), 2);
  const failing = new AppActionHistory();
  failing.record(action("x", { failUndo: true }));
  const outcome = await failing.undo();
  assert.equal(outcome.status, "failed");
  assert.equal(failing.canUndo(), true);
  assert.deepEqual(log, ["undo b"]);
});

test("an action without a forward call cannot be redone, and the history is bounded", async () => {
  const { action } = recorder();
  const history = new AppActionHistory(3);
  history.record(action("one", { redo: false }));
  await history.undo();
  assert.equal(history.canRedo(), false);
  assert.equal((await history.redo()).status, "empty");
  for (let index = 0; index < 5; index += 1) history.record(action(`n${index}`));
  assert.equal(history.size(), 3);
});

test("a toast Undo of a specific entry marks it undone for redo", async () => {
  const { log, action } = recorder();
  const history = new AppActionHistory();
  const first = history.record(action("first"));
  history.record(action("second"));
  assert.equal((await history.undo(first.id)).status, "applied");
  assert.equal((await history.undo(first.id)).status, "empty");
  assert.deepEqual(log, ["undo first"]);
});

test("undo and redo are window commands that never act inside text fields", () => {
  const undo = SHORTCUT_COMMANDS.find((command) => command.id === "undoAppAction");
  const redo = SHORTCUT_COMMANDS.find((command) => command.id === "redoAppAction");
  assert.equal(undo?.channel, "window");
  assert.equal(undo?.skipInEditable, true);
  assert.equal(redo?.skipInEditable, true);
  assert.deepEqual(getDefaultShortcutBindings("undoAppAction"), ["CmdOrCtrl+z"]);
  assert.deepEqual(getDefaultShortcutBindings("redoAppAction"), ["CmdOrCtrl+Shift+z"]);
  const keyboard = readFileSync(new URL("../src/hooks/useAppKeyboard.ts", import.meta.url), "utf8");
  assert.match(keyboard, /editableTarget && entry\.skipInEditable/u);
  const sidebarUndo = readFileSync(new URL("../src/sidebar-tasks/sidebarUndo.ts", import.meta.url), "utf8");
  assert.match(sidebarUndo, /appActionHistory\.record/u);
  assert.equal(messages["settings.shortcuts.command.undoAppAction"], "Undo Last App Action");
});

// ── Task color tags ──

test("/color parses names, clearing and mistakes", () => {
  assert.deepEqual(parseTaskColorCommand("/color red"), { kind: "set", color: "red" });
  assert.deepEqual(parseTaskColorCommand("  /COLOR   Blue "), { kind: "set", color: "blue" });
  assert.deepEqual(parseTaskColorCommand("/color"), { kind: "clear" });
  assert.deepEqual(parseTaskColorCommand("/color none"), { kind: "clear" });
  const invalid = parseTaskColorCommand("/color chartreuse");
  assert.equal(invalid?.kind, "invalid");
  assert.deepEqual(invalid?.kind === "invalid" ? invalid.valid : [], TASK_COLOR_CHOICES);
  assert.equal(parseTaskColorCommand("/colors red"), null);
  assert.equal(parseTaskColorCommand("color red"), null);
});

test("stored task colors keep only valid colors keyed by task entity key", () => {
  const stored = sanitizeTaskDecorations({
    taskIcons: {},
    hostColors: {},
    taskColors: { "/w::t1": "green", "not-a-key": "red", "/w::t2": "mauve" },
  });
  assert.deepEqual(stored.taskColors, { "/w::t1": "green" });
  assert.deepEqual(sanitizeTaskDecorations({ taskIcons: {} }).taskColors, {});
});

test("the task menu, sidebar row, composer and slash command use the color tag", () => {
  const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");
  assert.match(read("../src/sidebar-tasks/TaskTriageMenuItems.tsx"), /data-testid="task-set-color"/u);
  assert.match(read("../src/TaskListItem.tsx"), /<TaskColorBadge task=\{task\} \/>/u);
  assert.match(read("../src/v4/ConversationComposer.tsx"), /data-composer-task-color/u);
  assert.match(read("../src/v4/useSessionPaneLocalComposerCommands.ts"), /taskColorCommand\.handleCommandText/u);
});

// ── Bookmarks ──

test("Bookmarks list the pinned responses with their first line, in conversation order", () => {
  const rows = [
    { kind: "userInput", rowId: 1, entityId: "u1", turnId: "t1", text: "question" },
    { kind: "assistantText", rowId: 2, entityId: "a1", turnId: "t1", text: "# First answer\nbody" },
    { kind: "assistantText", rowId: 4, entityId: "a2", turnId: "t2", text: "second" },
    { kind: "toolCall", rowId: 5, turnId: "t2", toolName: "MarkChapter", status: "completed", input: { title: "Agent phase" }, inputText: "" },
  ] as never;
  const { chapters } = buildSessionChapters(rows, [
    { rowKey: "a2", title: "second" },
    { rowKey: "a1", title: "First answer" },
  ] as never);
  assert.equal(chapters.length, 3);
  const bookmarks = listBookmarks(chapters);
  assert.deepEqual(bookmarks.map((entry) => entry.title), ["First answer", "second"]);
  assert.ok(bookmarks.every((entry) => entry.source === "pinned"));
  assert.deepEqual(listBookmarks([]), []);
  assert.equal(messages["sessionChapters.viewBookmarks"], "Bookmarks");
  const rail = readFileSync(new URL("../src/v4/ChapterRail.tsx", import.meta.url), "utf8");
  assert.match(rail, /listBookmarks\(chapters\)/u);
  assert.match(rail, /onClick=\{\(\) => jump\(chapter\)\}/u);
});

// ── Feature lessons ──

test("every lesson has a goal, steps with demos, and progress is remembered", () => {
  assert.deepEqual(
    FEATURE_LESSONS.map((lesson) => lesson.id),
    ["plan-mode", "rewind", "skills", "hooks", "background-tasks"],
  );
  for (const lesson of FEATURE_LESSONS) {
    assert.ok(lesson.goal.length > 0 && lesson.steps.length >= 3, lesson.id);
    for (const step of lesson.steps) assert.ok(step.instruction && step.demoCaption && step.demo, lesson.id);
  }
  const storage = new MemoryStorage();
  assert.deepEqual(readFinishedLessons(storage), []);
  let finished = setLessonFinished([], "hooks", true);
  finished = setLessonFinished(finished, "plan-mode", true);
  writeFinishedLessons(finished, storage);
  assert.deepEqual(readFinishedLessons(storage), ["plan-mode", "hooks"]);
  finished = setLessonFinished(readFinishedLessons(storage), "plan-mode", false);
  assert.deepEqual(finished, ["hooks"]);
  // Unknown ids, bad shapes and unreadable storage are ignored.
  assert.deepEqual(sanitizeFinishedLessons(["hooks", "nope", 3, "hooks"]), ["hooks"]);
  assert.deepEqual(setLessonFinished(["hooks"], "nope", true), ["hooks"]);
  storage.setItem(FEATURE_LESSONS_STORAGE_KEY, "{broken");
  assert.deepEqual(readFinishedLessons(storage), []);
  assert.deepEqual(readFinishedLessons(null), []);
});

// ── Option previews ──

test("the highlighted option's preview shows, single-select only", () => {
  const question = {
    options: [
      { value: "a", preview: "+--+\n|A |\n+--+" },
      { value: "b", preview: "const b = 1;" },
      { value: "c" },
    ],
  };
  assert.equal(resolveElicitationOptionPreview(question, 0, []), "+--+\n|A |\n+--+");
  assert.equal(resolveElicitationOptionPreview(question, 1, ["a"]), "const b = 1;");
  assert.equal(resolveElicitationOptionPreview(question, 2, ["a"]), null);
  assert.equal(resolveElicitationOptionPreview(question, -1, ["b"]), "const b = 1;");
  assert.equal(resolveElicitationOptionPreview({ ...question, multiSelect: true }, 0, []), null);
  assert.equal(resolveElicitationOptionPreview(undefined, 0, []), null);
  const long = resolveElicitationOptionPreview({ options: [{ value: "x", preview: "z".repeat(9000) }] }, 0, []);
  assert.ok(long && long.length < 8100 && long.endsWith("…"));
  const dialog = readFileSync(new URL("../src/ElicitationDialog.tsx", import.meta.url), "utf8");
  assert.match(dialog, /data-testid="elicitation-option-preview"/u);
  assert.match(dialog, /\.\.\.\(option\.preview \? \{ preview: option\.preview \} : \{\}\)/u);
});

// ── Decision notes ──

test("a note typed in the permission panel travels with approvals and refusals", () => {
  const note = (displayKind: Parameters<typeof resolvePermissionDecisionNote>[0]["displayKind"], draft: string, refineOption = false) =>
    resolvePermissionDecisionNote({ displayKind, draft, refineOption });
  assert.equal(note("allowOnce", "  use the staging db "), "use the staging db");
  assert.equal(note("allowAlways", "ok"), "ok");
  assert.equal(note("rejectOnce", "no"), "no");
  assert.equal(note("allowOnce", "   "), undefined);
  assert.equal(note("custom", "x"), undefined);
  assert.equal(note("allowOnce", "x", true), undefined);
});

test("a plan note is a bounded draft that joins the response content and clears with it", () => {
  const key = "task::call";
  assert.equal(getPlanNote(key), "");
  setPlanNote(key, "  keep the API stable ");
  assert.equal(getPlanNote(key), "  keep the API stable ");
  assert.deepEqual(withPlanNote({ answer: "approve" }, getPlanNote(key)), {
    answer: "approve",
    [PLAN_APPROVAL_NOTE_CONTENT_KEY]: "keep the API stable",
  });
  assert.deepEqual(withPlanNote({ answer: "approve" }, "   "), { answer: "approve" });
  assert.equal(withPlanNote(undefined, ""), undefined);
  setPlanNote(key, "x".repeat(900));
  assert.equal(getPlanNote(key).length, 500);
  clearPlanComments(key);
  assert.equal(getPlanNote(key), "");
});

test("only the app-action undo and redo may take the reserved Cmd+Z / Cmd+Shift+Z, and only as their own defaults", async () => {
  const { checkShortcutBindingConflict } = await import("../src/shortcuts/conflicts.js");
  const apple = { platform: "MacIntel", userAgent: "Macintosh" };
  assert.equal(checkShortcutBindingConflict("undoAppAction", "CmdOrCtrl+z", undefined, { platformInfo: apple }), null);
  assert.equal(checkShortcutBindingConflict("redoAppAction", "CmdOrCtrl+Shift+z", undefined, { platformInfo: apple }), null);
  // Any other command, and any other key for these commands, still hits the reserved list.
  assert.equal(checkShortcutBindingConflict("newTask", "CmdOrCtrl+z", undefined, { platformInfo: apple })?.kind, "reserved");
  assert.equal(checkShortcutBindingConflict("undoAppAction", "CmdOrCtrl+c", undefined, { platformInfo: apple })?.kind, "reserved");
});

// ── Presentation mode safety net: hides identity text wherever it is drawn ──

test("the redaction layer hides emails and the home path in displayed text, skips typed values and restores on stop", async () => {
  const { JSDOM } = await import("jsdom");
  const { startPresentationRedaction } = await import("../src/lib/presentationRedactionDom.js");
  const dom = new JSDOM(
    `<!doctype html><body>
      <p id="a">Signed in as alex.smith@example.com</p>
      <p id="b">Project at /Users/alex/projects/app</p>
      <textarea id="t">draft to alex.smith@example.com</textarea>
      <div id="e" contenteditable="true">alex.smith@example.com</div>
      <script id="s">var x = "alex.smith@example.com"</script>
    </body>`,
    { pretendToBeVisual: true },
  );
  const doc = dom.window.document;
  // jsdom does not compute isContentEditable; the layer also reads the attribute.
  const stop = startPresentationRedaction(doc.body, () => ({ homeDirs: ["/Users/alex"] }));
  const text = (id: string) => doc.getElementById(id)!.textContent;
  assert.equal(text("a"), `Signed in as ${REDACTED_EMAIL}`);
  assert.equal(text("b"), "Project at ~/projects/app");
  assert.equal(text("t"), "draft to alex.smith@example.com", "a typed value is never changed");
  assert.equal(text("e"), "alex.smith@example.com", "an editable region is never changed");
  assert.match(text("s")!, /alex\.smith@example\.com/u);

  // Text drawn later, and text React rewrites, is hidden too (observer runs on microtasks).
  const late = doc.createElement("p");
  late.textContent = "Reply to jo@corp.example";
  doc.body.appendChild(late);
  doc.getElementById("a")!.firstChild!.nodeValue = "Now bob@corp.example";
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(late.textContent, `Reply to ${REDACTED_EMAIL}`);
  assert.equal(text("a"), `Now ${REDACTED_EMAIL}`);

  // Stopping restores what each node said before it was hidden.
  stop();
  assert.equal(text("b"), "Project at /Users/alex/projects/app");
  assert.equal(late.textContent, "Reply to jo@corp.example");
  assert.equal(text("a"), "Now bob@corp.example");
  dom.window.close();
});

test("the window mounts the redaction layer, and Settings turns presentation mode on and off", () => {
  const app = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");
  assert.match(app, /<PresentationRedactionLayer workspacePath=\{workspaceAbsPath\} \/>/u);
  assert.match(app, /togglePresentationMode: presentationModeSetting\.toggle/u);
  const group = readFileSync(new URL("../src/settings/AppearancePreferencesGroup.tsx", import.meta.url), "utf8");
  assert.match(group, /"presentationMode"/u);
});
