// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/checkpointTree.test.ts
// specs/checkpoints.md: list labels, keyboard navigation, mode choice and the open shortcut.
import assert from "node:assert/strict";
import test from "node:test";
import {
  getDefaultShortcutBindings,
  isWindowShortcutCommandId,
  SHORTCUT_COMMANDS,
} from "@orvlet/shared";
import {
  checkpointTreeItemSchema,
  restoreCheckpointPayloadSchema,
  type CheckpointTreeItem,
} from "@orvlet/shared/orvlet-protocol-v4";
import enUS from "../src/i18n/locales/en-US.js";
import { checkShortcutBindingConflict } from "../src/shortcuts/conflicts.js";
import {
  branchSummary,
  checkpointItemAccessibleLabel,
  checkpointItemTitle,
  chooseRestoreMode,
  hunkLines,
  initialCheckpointIndex,
  isRestorableItem,
  nextCheckpointIndex,
  type FormatMessage,
} from "../src/v4/checkpointTreeModel.js";
import {
  addCheckpointTreeListener,
  requestCheckpointTree,
} from "../src/v4/checkpointTreeRequests.js";

const messages = enUS as Record<string, string>;
const format: FormatMessage = (id, values) => {
  let message = messages[id];
  assert.ok(message, `missing message ${id}`);
  for (const [key, value] of Object.entries(values ?? {})) {
    message = message.replaceAll(`{${key}}`, String(value));
  }
  assert.doesNotMatch(message, /\{[a-z]+\}/i, `unfilled placeholder in ${id}`);
  return message;
};

const items: CheckpointTreeItem[] = [
  { kind: "start", id: "start", depth: 0 },
  {
    kind: "turn",
    id: "turn:u1",
    depth: 0,
    turnIndex: 1,
    preview: "Add a README",
    createdAt: 1,
    files: [{ path: "README.md", additions: 3, deletions: 0 }],
    unreadableFileCount: 0,
    latest: false,
  },
  {
    kind: "step",
    id: "step:c1",
    depth: 1,
    turnIndex: 1,
    stepIndex: 1,
    createdAt: 2,
    toolNames: ["Write"],
    files: [{ path: "README.md" }],
    unreadableFileCount: 0,
  },
  {
    kind: "branch",
    id: "restore:r1",
    depth: 1,
    restoredAt: Date.UTC(2026, 0, 1, 10, 42),
    targetId: "turn:u1",
    mode: "both",
    undoneTurns: [
      { turnIndex: 2, preview: "b" },
      { turnIndex: 3, preview: "c" },
    ],
    files: [{ path: "a.ts" }],
    conversationChanged: true,
  },
  {
    kind: "turn",
    id: "turn:u2",
    depth: 0,
    turnIndex: 2,
    preview: "",
    createdAt: 5,
    files: [],
    unreadableFileCount: 0,
    latest: true,
  },
  { kind: "fork", id: "fork:s2", depth: 1, sessionId: "s2", title: "Try B", createdAt: 6 },
];

test("items validate against the protocol schema and have VoiceOver labels", () => {
  for (const item of items) checkpointTreeItemSchema.parse(item);
  assert.equal(
    checkpointItemAccessibleLabel(items[1]!, format),
    "Turn 1, Add a README, 1 file",
  );
  assert.equal(
    checkpointItemAccessibleLabel(items[2]!, format),
    "Turn 1 step 1, Write, 1 file",
  );
  assert.match(checkpointItemAccessibleLabel(items[3]!, format), /^Undone branch, Undid turns 2–3, restored at /);
  assert.equal(
    checkpointItemAccessibleLabel(items[4]!, format),
    "Turn 2, No prompt text, No file changes",
  );
  assert.equal(checkpointItemTitle(items[4]!, format), "Turn 2 (current)");
  assert.equal(checkpointItemAccessibleLabel(items[0]!, format), "Task start, before the first turn");
  const branch = items[3]! as Extract<CheckpointTreeItem, { kind: "branch" }>;
  assert.equal(branchSummary({ ...branch, undoneTurns: [] }, format), "Undid file changes");
  assert.equal(isRestorableItem(items[5]!), false);
  assert.equal(isRestorableItem(items[3]!), true);
});

test("a compaction entry validates, is restorable and names its size (specs/checkpoints.md)", () => {
  const compaction: CheckpointTreeItem = {
    kind: "compaction",
    id: "compaction:b1",
    depth: 1,
    createdAt: Date.UTC(2026, 0, 1, 10, 42),
    automatic: true,
    tokensBefore: 42000,
    tokensAfter: 6000,
    restoresToTurnIndex: 2,
  };
  checkpointTreeItemSchema.parse(compaction);
  assert.equal(checkpointItemTitle(compaction, format), "Before compaction");
  assert.match(
    checkpointItemAccessibleLabel(compaction, format),
    /^Before compaction, Automatic, 42,000 → 6,000 tokens, at /,
  );
  assert.equal(isRestorableItem(compaction), true);
  assert.equal(
    restoreCheckpointPayloadSchema.safeParse({ checkpointId: "compaction:b1", mode: "conversation" }).success,
    true,
  );
  assert.ok(messages["checkpoints.mode.unavailable.compactionConversationOnly"]);
});

test("arrow keys, Home and End move within the list", () => {
  assert.equal(nextCheckpointIndex(0, "ArrowDown", 6), 1);
  assert.equal(nextCheckpointIndex(5, "ArrowDown", 6), 5);
  assert.equal(nextCheckpointIndex(0, "ArrowUp", 6), 0);
  assert.equal(nextCheckpointIndex(3, "Home", 6), 0);
  assert.equal(nextCheckpointIndex(3, "End", 6), 5);
  assert.equal(nextCheckpointIndex(3, "a", 6), null);
  assert.equal(nextCheckpointIndex(0, "ArrowDown", 0), null);
  assert.equal(initialCheckpointIndex(items), 4);
});

test("the chosen mode is kept when available and otherwise falls back in order", () => {
  const modes = {
    both: { available: false, reason: "conversationInsideTurn" as const },
    files: { available: true },
    conversation: { available: false, reason: "conversationInsideTurn" as const },
  };
  assert.equal(chooseRestoreMode({ modes }, "both"), "files");
  assert.equal(chooseRestoreMode({ modes }, "files"), "files");
  assert.equal(
    chooseRestoreMode(
      {
        modes: {
          both: { available: false },
          files: { available: false },
          conversation: { available: false },
        },
      },
      null,
    ),
    null,
  );
  assert.deepEqual(
    hunkLines({
      path: "a",
      status: "restore",
      additions: 1,
      deletions: 1,
      diffOmitted: false,
      hunks: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: ["-a", "+b"] }],
    }),
    ["@@ -1,1 +1,1 @@", "-a", "+b"],
  );
});

test("the restore payload accepts only checkpoint ids and known modes", () => {
  assert.equal(
    restoreCheckpointPayloadSchema.safeParse({ checkpointId: "turn:m1", mode: "both" }).success,
    true,
  );
  assert.equal(
    restoreCheckpointPayloadSchema.safeParse({ checkpointId: "../x", mode: "both" }).success,
    false,
  );
  assert.equal(
    restoreCheckpointPayloadSchema.safeParse({ checkpointId: "start", mode: "everything" }).success,
    false,
  );
});

test("openCheckpoints is a rebindable window shortcut with a conflict-free default", () => {
  assert.equal(isWindowShortcutCommandId("openCheckpoints"), true);
  assert.ok(messages["settings.shortcuts.command.openCheckpoints"]);
  assert.deepEqual(getDefaultShortcutBindings("openCheckpoints"), ["CmdOrCtrl+Shift+h"]);
  for (const platformInfo of [
    { platform: "MacIntel", userAgent: "Macintosh" },
    { platform: "Linux x86_64", userAgent: "X11; Linux x86_64" },
  ]) {
    assert.equal(
      checkShortcutBindingConflict("openCheckpoints", "CmdOrCtrl+Shift+h", undefined, {
        platformInfo,
      }),
      null,
    );
  }
  const defaults = SHORTCUT_COMMANDS.filter((entry) => (entry.scope ?? "global") === "global").flatMap(
    (entry) => entry.defaultBindings,
  );
  assert.equal(defaults.filter((binding) => binding === "CmdOrCtrl+Shift+h").length, 1);
});

test("an open request reaches only the pane of that task, once", () => {
  const globals = globalThis as { window?: unknown };
  const hadWindow = globals.window !== undefined;
  if (!hadWindow) globals.window = new EventTarget();
  const calls: string[] = [];
  const disposeA = addCheckpointTreeListener("task-a", () => calls.push("a1"));
  const disposeA2 = addCheckpointTreeListener("task-a", () => calls.push("a2"));
  const disposeB = addCheckpointTreeListener("task-b", () => calls.push("b"));
  try {
    assert.equal(requestCheckpointTree({ taskId: "task-a" }), true);
    assert.equal(requestCheckpointTree({ taskId: "task-c" }), false);
  } finally {
    disposeA();
    disposeA2();
    disposeB();
    if (!hadWindow) delete globals.window;
  }
  assert.deepEqual(calls, ["a1"]);
});
