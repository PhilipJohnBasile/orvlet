// Renderer side of the native desktop edges (specs/native-desktop-edges.md): notification action
// decisions and payload actions, the Dock / menu bar task summary, the Keyboard Shortcuts sheet,
// whitespace hiding and the diff line menu text.
import assert from "node:assert/strict";
import test from "node:test";
import {
  getDefaultShortcutBindings,
  isWindowShortcutCommandId,
  taskNotificationActionSchema,
  windowTaskMenuSummarySchema,
  type TaskNotificationAction,
} from "@orvlet/shared";
import type {
  ConversationSnapshot,
  PendingInteraction,
  SessionSummary,
} from "@orvlet/shared/orvlet-protocol-v4";
import enUS from "../src/i18n/locales/en-US.js";
import {
  decideNotificationAction,
  notificationActionsForInteraction,
} from "../src/lib/notificationActions.js";
import {
  collectBackgroundPermissionNotificationPayloads,
  collectPendingInteractionNotificationPayloads,
  collectTerminalTaskNotificationPayloads,
} from "../src/lib/taskNotificationOrchestrator.js";
import { deriveWindowTaskMenuSummary } from "../src/lib/taskMenuSummary.js";
import {
  buildKeyboardShortcutSheetRows,
  filterKeyboardShortcutSheetRows,
} from "../src/lib/keyboardShortcutSheet.js";
import { filterWhitespaceOnlyChanges } from "../src/lib/diffWhitespace.js";
import { extractDiffLineRange, formatDiffLocation } from "../src/lib/diffLineText.js";
import { buildDiffCommentMessage } from "../src/lib/diffCommentSteer.js";
import { checkShortcutBindingConflict } from "../src/shortcuts/conflicts.js";
import { findCodeViewerShortcutConflicts } from "../src/lib/codeViewerShortcuts.js";

const formatMessage = (descriptor: { id: string }, values?: Record<string, unknown>) => {
  let text = enUS[descriptor.id] ?? descriptor.id;
  for (const [key, value] of Object.entries(values ?? {})) text = text.replaceAll(`{${key}}`, String(value));
  return text;
};

function permission(
  interactionId: string,
  overrides: { options?: Array<{ optionId: string; kind: "allowOnce" | "allowAlways" | "deny" | "custom" }>; detail?: unknown; summary?: string } = {},
): PendingInteraction {
  return {
    interactionId,
    kind: "permission",
    anchorRowId: null,
    createdAt: 1,
    payload: {
      kind: "permission",
      toolCallId: `call-${interactionId}`,
      toolName: "Bash",
      summary: overrides.summary ?? "Tool has side effects and requires approval",
      detail: overrides.detail ?? { command: "npm test" },
      options: (
        overrides.options ?? [
          { optionId: "allow", kind: "allowOnce" },
          { optionId: "always", kind: "allowAlways" },
          { optionId: "deny", kind: "deny" },
        ]
      ).map((option) => ({ ...option, label: option.optionId })),
      fullAccessOption: { optionId: "fullAccess", kind: "custom", label: "Full access" },
    },
  } as PendingInteraction;
}

function question(interactionId: string, payload: Record<string, unknown> = {}): PendingInteraction {
  return {
    interactionId,
    kind: "userInput",
    anchorRowId: null,
    createdAt: 1,
    payload: { kind: "userInput", prompt: "Which branch?", freeText: true, ...payload },
  } as PendingInteraction;
}

function snapshot(pendingInteractions: PendingInteraction[]): ConversationSnapshot {
  return {
    sessionId: "task-1",
    pendingInteractions,
    meta: { title: "Fix the build" },
  } as unknown as ConversationSnapshot;
}

function action(overrides: Partial<TaskNotificationAction>): TaskNotificationAction {
  return { actionId: "a1", taskId: "task-1", action: "approve", requestId: "p1", ...overrides } as TaskNotificationAction;
}

test("approve and deny answer with the one-time options only", () => {
  const current = snapshot([permission("p1")]);
  assert.deepEqual(decideNotificationAction(action({}), current), {
    kind: "resolveInteraction",
    interactionId: "p1",
    answer: { optionId: "allow" },
  });
  assert.deepEqual(decideNotificationAction(action({ action: "deny" }), current), {
    kind: "resolveInteraction",
    interactionId: "p1",
    answer: { optionId: "deny" },
  });
  // Without a one-time allow the notification opens the task; it never picks "always" or Full access.
  const alwaysOnly = snapshot([permission("p1", { options: [{ optionId: "always", kind: "allowAlways" }] })]);
  assert.deepEqual(decideNotificationAction(action({}), alwaysOnly), { kind: "open" });
});

test("high-risk approvals and sandbox escapes open the task instead", () => {
  const highRisk = snapshot([permission("p1", { summary: "High risk tools require explicit approval" })]);
  assert.deepEqual(decideNotificationAction(action({}), highRisk), { kind: "open" });
  // Deny is still answered.
  assert.equal(decideNotificationAction(action({ action: "deny" }), highRisk).kind, "resolveInteraction");
  const escape = snapshot([permission("p1", { detail: { command: "rm x", dangerouslyDisableSandbox: true } })]);
  assert.deepEqual(decideNotificationAction(action({}), escape), { kind: "open" });
  assert.deepEqual(notificationActionsForInteraction("task-1", escape.pendingInteractions[0]!), { deny: true });
});

test("an answered request is stale; a question gets a plain reply or opens the task", () => {
  assert.deepEqual(decideNotificationAction(action({ requestId: "gone" }), snapshot([permission("p1")])), {
    kind: "stale",
  });
  const simple = snapshot([question("q1")]);
  assert.deepEqual(
    decideNotificationAction(action({ action: "reply", requestId: "q1", text: "  main " }), simple),
    { kind: "resolveInteraction", interactionId: "q1", answer: { freeText: "main" } },
  );
  for (const payload of [
    { sensitive: true },
    { freeText: false },
    { toolName: "ExitPlanMode" },
    { questions: [{ question: "Pick", header: "Pick", options: [] }] },
  ]) {
    const current = snapshot([question("q1", payload)]);
    assert.deepEqual(
      decideNotificationAction(action({ action: "reply", requestId: "q1", text: "x" }), current),
      { kind: "open" },
      JSON.stringify(payload),
    );
    assert.equal(notificationActionsForInteraction("task-1", current.pendingInteractions[0]!), undefined);
  }
  assert.deepEqual(notificationActionsForInteraction("task-1", simple.pendingInteractions[0]!), { reply: true });
  // A reply to a finished task is its next message.
  assert.deepEqual(decideNotificationAction(action({ action: "reply", requestId: undefined, text: "Now add tests" }), snapshot([])), {
    kind: "sendText",
    text: "Now add tests",
  });
});

test("the action message is validated at the boundary", () => {
  assert.equal(taskNotificationActionSchema.safeParse(action({})).success, true);
  assert.equal(taskNotificationActionSchema.safeParse(action({ requestId: undefined })).success, false);
  assert.equal(taskNotificationActionSchema.safeParse(action({ action: "reply", text: "  " })).success, false);
  assert.equal(taskNotificationActionSchema.safeParse(action({ text: "sneaky" })).success, false);
  assert.equal(
    taskNotificationActionSchema.safeParse(action({ action: "reply", text: "x".repeat(4001) })).success,
    false,
  );
  assert.equal(taskNotificationActionSchema.safeParse({ ...action({}), extra: 1 }).success, false);
});

test("notification payloads carry the actions the request allows", () => {
  const session = (overrides: Partial<SessionSummary>): SessionSummary =>
    ({ sessionId: "task-1", title: "Fix the build", phase: "running", lastActivityAt: 1, ...overrides }) as SessionSummary;
  const [background] = collectBackgroundPermissionNotificationPayloads({
    previousBySessionId: new Map([["task-1", session({})]]),
    sessions: [session({ pendingInteraction: { interactionId: "p1", kind: "permission", toolName: "Bash" } })],
    formatMessage,
  });
  assert.deepEqual(background?.actions, { approve: true, deny: true });
  const [open] = collectPendingInteractionNotificationPayloads({
    snapshot: snapshot([permission("p1", { summary: "Critical risk tools require explicit approval" })]),
    seenRequestIds: new Set(),
    formatMessage,
  });
  assert.deepEqual(open?.actions, { deny: true });
  const [finished] = collectTerminalTaskNotificationPayloads({
    previousBySessionId: new Map([["task-1", session({})]]),
    sessions: [session({ phase: "completedSuccess" })],
    formatMessage,
  });
  assert.deepEqual(finished?.actions, { reply: true });
});

test("the task summary lists waiting, running, unread and recent tasks within bounds", () => {
  const summary = deriveWindowTaskMenuSummary({
    fallbackTitle: "Untitled task",
    sessions: [
      { sessionId: "w2", title: "later wait", phase: "running", lastActivityAt: 20, pendingInteraction: { interactionId: "i2", kind: "userInput" } },
      { sessionId: "w1", title: "early wait", phase: "running", lastActivityAt: 10, pendingInteraction: { interactionId: "i1", kind: "permission" } },
      { sessionId: "r1", title: "run", phase: "running", lastActivityAt: 5 },
      { sessionId: "done", title: "done", phase: "completedSuccess", lastActivityAt: 50 },
    ],
    tasks: [
      { taskId: "w1", title: "Early wait (renamed)", updatedAt: 10 },
      { taskId: "u1", title: "", updatedAt: 3, unreadAt: 3 },
      ...Array.from({ length: 14 }, (_, index) => ({ taskId: `t${index}`, title: `T${index} ${"x".repeat(100)}`, updatedAt: 100 + index })),
    ],
  });
  assert.equal(windowTaskMenuSummarySchema.safeParse(summary).success, true);
  assert.deepEqual(summary.waiting.map((entry) => [entry.taskId, entry.title]), [
    ["w1", "Early wait (renamed)"],
    ["w2", "later wait"],
  ]);
  assert.deepEqual(summary.running.map((entry) => entry.taskId), ["r1"]);
  assert.deepEqual(summary.unread, [{ taskId: "u1", title: "Untitled task" }]);
  assert.equal(summary.recent.length, 10);
  assert.equal(summary.recent[0]?.taskId, "t13");
  assert.ok(summary.recent.every((entry) => entry.title.length <= 80));
});

test("Find Next / Previous and Keyboard Shortcuts are window commands with safe defaults", () => {
  for (const id of ["findNext", "findPrevious", "showKeyboardShortcuts"] as const) {
    assert.equal(isWindowShortcutCommandId(id), true);
    assert.ok(enUS[`settings.shortcuts.command.${id}`], id);
  }
  // Ctrl+G stays the file viewer's Go to Line off Apple.
  assert.deepEqual(getDefaultShortcutBindings("findNext"), []);
  assert.deepEqual(findCodeViewerShortcutConflicts(), []);
  assert.deepEqual(getDefaultShortcutBindings("showKeyboardShortcuts"), ["CmdOrCtrl+/"]);
  assert.equal(checkShortcutBindingConflict("showKeyboardShortcuts", "CmdOrCtrl+/"), null);
});

test("the Keyboard Shortcuts sheet lists effective bindings, the macOS menu keys, and filters", () => {
  const rows = buildKeyboardShortcutSheetRows({
    effective: { openCommandCenter: ["CmdOrCtrl+k", "CmdOrCtrl+Shift+p"], findNext: [], toggleSidebar: [] },
    overrides: { toggleSidebar: [] },
    isApple: true,
    label: (id) => formatMessage({ id: `settings.shortcuts.command.${id}` }),
    formatBinding: (binding) => binding.replace("CmdOrCtrl+", "⌘").replace("Shift+", "⇧").toUpperCase(),
  });
  assert.ok(!rows.some((row) => row.commandId === "openOnboarding" || row.commandId === "toggleInterfaceMode"));
  const byId = new Map(rows.map((row) => [row.commandId, row]));
  assert.deepEqual(byId.get("openCommandCenter")?.bindings, ["CmdOrCtrl+k", "CmdOrCtrl+Shift+p"]);
  assert.deepEqual(byId.get("findNext")?.bindings, ["CmdOrCtrl+g"]);
  assert.deepEqual(byId.get("toggleSidebar")?.bindings, []);
  assert.deepEqual(
    filterKeyboardShortcutSheetRows(rows, "find next").map((row) => row.commandId),
    ["findNext"],
  );
  assert.ok(filterKeyboardShortcutSheetRows(rows, "⌘ k").some((row) => row.commandId === "openCommandCenter"));
  const other = buildKeyboardShortcutSheetRows({
    effective: {},
    overrides: undefined,
    isApple: false,
    label: (id) => id,
    formatBinding: (binding) => binding,
  });
  assert.deepEqual(other.find((row) => row.commandId === "findNext")?.bindings, []);
});

const PATCH = [
  "diff --git a/a.ts b/a.ts",
  "--- a/a.ts",
  "+++ b/a.ts",
  "@@ -1,4 +1,4 @@",
  " const a = 1;",
  "-if (a) {return 1;}",
  "+if (a) {",
  "+  return 1; }",
  "-const b=2;",
  "@@ -10,3 +10,3 @@ function f()",
  " x();",
  "-  y( 1 );",
  "+  y(1);",
  " z();",
  "",
].join("\n");

test("hide whitespace changes turns whitespace-only pairs into context and drops empty hunks", () => {
  const onlySpaces = [
    "--- a/x",
    "+++ b/x",
    "@@ -1,3 +1,3 @@",
    " a",
    "-b  = 1",
    "+b = 1",
    " c",
    "",
  ].join("\n");
  const filtered = filterWhitespaceOnlyChanges(onlySpaces);
  assert.equal(filtered.hasChanges, false);
  assert.ok(!filtered.patch.includes("@@"));

  const mixed = [
    "--- a/x",
    "+++ b/x",
    "@@ -1,4 +1,4 @@",
    " a",
    "-b  = 1",
    "-c = 2",
    "+b = 1",
    "+c = 3",
    " d",
    "@@ -20,2 +20,2 @@",
    "-e\t= 5",
    "+e = 5",
    " f",
    "",
  ].join("\n");
  const result = filterWhitespaceOnlyChanges(mixed);
  assert.equal(result.hasChanges, true);
  assert.equal(
    result.patch,
    ["--- a/x", "+++ b/x", "@@ -1,4 +1,4 @@", " a", " b = 1", "-c = 2", "+c = 3", " d", ""].join("\n"),
  );
  // Patches without whitespace-only changes are unchanged.
  assert.equal(filterWhitespaceOnlyChanges(PATCH).patch.includes("-const b=2;"), true);
});

test("diff line text, locations and the comment message", () => {
  assert.equal(extractDiffLineRange({ kind: "patch", patch: PATCH }, { side: "additions", start: 2, end: 3 }), "if (a) {\n  return 1; }");
  assert.equal(extractDiffLineRange({ kind: "patch", patch: PATCH }, { side: "deletions", start: 3, end: 2 }), "if (a) {return 1;}\nconst b=2;");
  assert.equal(extractDiffLineRange({ kind: "patch", patch: PATCH }, { side: "additions", start: 11, end: 11 }), "  y(1);");
  assert.equal(
    extractDiffLineRange({ kind: "files", oldContents: "a\nb", newContents: "a\nB\nc" }, { side: "additions", start: 2, end: 3 }),
    "B\nc",
  );
  assert.equal(formatDiffLocation("src/a.ts", { start: 4, end: 4 }), "src/a.ts:4");
  assert.equal(formatDiffLocation("src/a.ts", { start: 9, end: 4 }), "src/a.ts:4-9");
  const message = buildDiffCommentMessage({
    workspacePath: "/repo",
    path: "src/a.ts",
    comment: { range: { side: "additions", start: 2, end: 3 }, code: "if (a) {", comment: "Use a guard clause" },
  });
  assert.match(message, /File: src\/a\.ts\nSide: R\nLines: 2-3\nSelected text:\n```\nif \(a\) \{\n```\nComment:\nUse a guard clause/u);
  const removed = buildDiffCommentMessage({
    workspacePath: "/repo",
    path: "src/a.ts",
    comment: { range: { side: "deletions", start: 5, end: 5 }, code: "old()", comment: "Why remove this?" },
  });
  assert.match(removed, /line numbers refer to the previous version/u);
});
