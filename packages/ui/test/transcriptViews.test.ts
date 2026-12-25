// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/transcriptViews.test.ts
// specs/transcript-views.md: summary filtering, cycling, per-task storage and the shortcut.
import assert from "node:assert/strict";
import test from "node:test";
import {
  SHORTCUT_COMMANDS,
  appSettingsSchema,
  getDefaultShortcutBindings,
  isWindowShortcutCommandId,
} from "@orvlet/shared";
import type { ConversationRow } from "@orvlet/shared/orvlet-protocol-v4";
import enUS from "../src/i18n/locales/en-US.js";
import { checkShortcutBindingConflict } from "../src/shortcuts/conflicts.js";
import {
  TRANSCRIPT_VIEW_STORAGE_KEY,
  TRANSCRIPT_VIEW_STORAGE_MAX_ENTRIES,
  filterRowsForTranscriptView,
  nextTranscriptView,
  normalizeTranscriptView,
  turnsWithReasoningSummaries,
  readStoredTranscriptView,
  writeStoredTranscriptView,
  type TranscriptViewStorage,
} from "../src/v4/transcriptViews.js";

const base = { createdAt: "2026-09-25T00:00:00.000Z", createdAtSeq: 1 };
const row = (rowId: number, turnId: string, kind: string, extra: Record<string, unknown> = {}) =>
  ({ ...base, rowId, turnId, kind, ...extra }) as unknown as ConversationRow;

const rows = [
  row(1, "t1", "turnHeader"),
  row(2, "t1", "userInput", { text: "Q1", origin: "realUser" }),
  row(3, "t1", "reasoning", { text: "thinking" }),
  row(4, "t1", "assistantText", { text: "Let me look", state: "complete" }),
  row(5, "t1", "toolCall", { toolName: "Read", toolCallId: "c5", status: "success", inputText: "{}" }),
  row(6, "t1", "toolCall", {
    toolName: "MarkChapter",
    toolCallId: "c6",
    status: "success",
    inputText: '{"title":"Fix"}',
  }),
  row(7, "t1", "assistantText", { text: "Done", state: "complete" }),
  row(8, "t1", "timelineMarker", { lane: "lightBoundary" }),
  row(9, "t2", "userInput", { text: "Q2", origin: "realUser" }),
  row(10, "t2", "assistantText", { text: "Streaming", state: "streaming" }),
];

test("Summary keeps prompts, each turn's final answer and chapters; other views keep every row", () => {
  assert.equal(filterRowsForTranscriptView(rows, "normal"), rows);
  assert.equal(filterRowsForTranscriptView(rows, "verbose"), rows);
  assert.deepEqual(
    filterRowsForTranscriptView(rows, "summary").map((entry) => entry.rowId),
    [1, 2, 6, 7, 9, 10],
  );
});

test("Thinking keeps prompts, every reasoning block, tool calls and each turn's final answer", () => {
  assert.deepEqual(
    filterRowsForTranscriptView(rows, "thinking").map((entry) => entry.rowId),
    [1, 2, 3, 5, 6, 7, 9, 10],
  );
  const summaryRows = [row(20, "t3", "reasoning", { text: "s", format: "summary" }), row(21, "t4", "reasoning", { text: "r" })];
  assert.deepEqual([...turnsWithReasoningSummaries(summaryRows)], ["t3"]);
});

test("views cycle Normal → Verbose → Summary → Thinking and unknown values read as Normal", () => {
  assert.equal(nextTranscriptView("normal"), "verbose");
  assert.equal(nextTranscriptView("verbose"), "summary");
  assert.equal(nextTranscriptView("summary"), "thinking");
  assert.equal(nextTranscriptView("thinking"), "normal");
  assert.equal(normalizeTranscriptView("thinking"), "thinking");
  assert.equal(normalizeTranscriptView("detailed"), "normal");
  assert.equal(normalizeTranscriptView(undefined), "normal");
});

function memoryStorage(): TranscriptViewStorage & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => void data.set(key, value),
  };
}

test("a task's view is stored per workspace key and task; the default removes the entry", () => {
  const storage = memoryStorage();
  assert.equal(writeStoredTranscriptView(storage, "/p", "sess_a", "verbose", "normal"), true);
  assert.equal(readStoredTranscriptView(storage, "/p", "sess_a"), "verbose");
  assert.equal(readStoredTranscriptView(storage, "remote:ssh:h:/p", "sess_a"), undefined);
  writeStoredTranscriptView(storage, "/p", "sess_a", "normal", "normal");
  assert.equal(readStoredTranscriptView(storage, "/p", "sess_a"), undefined);
  for (let index = 0; index < TRANSCRIPT_VIEW_STORAGE_MAX_ENTRIES + 5; index++) {
    writeStoredTranscriptView(storage, "/p", `sess_${index}`, "summary", "normal");
  }
  const stored = JSON.parse(storage.data.get(TRANSCRIPT_VIEW_STORAGE_KEY) ?? "[]") as unknown[];
  assert.equal(stored.length, TRANSCRIPT_VIEW_STORAGE_MAX_ENTRIES);
  assert.equal(readStoredTranscriptView(storage, "/p", "sess_0"), undefined);
  assert.equal(readStoredTranscriptView(storage, "/p", `sess_${TRANSCRIPT_VIEW_STORAGE_MAX_ENTRIES + 4}`), "summary");
});

test("unreadable or refusing storage falls back without throwing", () => {
  const broken: TranscriptViewStorage = {
    getItem: () => "{not json",
    setItem: () => {
      throw new Error("quota");
    },
  };
  assert.equal(readStoredTranscriptView(broken, "/p", "sess_a"), undefined);
  assert.equal(writeStoredTranscriptView(broken, "/p", "sess_a", "summary", "normal"), false);
  assert.equal(writeStoredTranscriptView(undefined, "/p", "sess_a", "summary", "normal"), false);
});

test("the default transcript view setting defaults to Normal and tolerates bad values", () => {
  assert.equal(appSettingsSchema.parse({}).transcriptViewDefault, "normal");
  assert.equal(appSettingsSchema.parse({ transcriptViewDefault: "summary" }).transcriptViewDefault, "summary");
  assert.equal(appSettingsSchema.parse({ transcriptViewDefault: "thinking" }).transcriptViewDefault, "thinking");
  assert.equal(appSettingsSchema.parse({ transcriptViewDefault: "tiny" }).transcriptViewDefault, "normal");
});

test("Cycle transcript view is a labelled window shortcut with a conflict-free default", () => {
  const messages = enUS as Record<string, string>;
  assert.equal(isWindowShortcutCommandId("cycleTranscriptView"), true);
  assert.ok(messages["settings.shortcuts.command.cycleTranscriptView"]);
  assert.deepEqual(getDefaultShortcutBindings("cycleTranscriptView"), ["CmdOrCtrl+Shift+d"]);
  for (const platformInfo of [
    { platform: "MacIntel", userAgent: "Macintosh" },
    { platform: "Linux x86_64", userAgent: "X11; Linux x86_64" },
  ]) {
    assert.equal(
      checkShortcutBindingConflict("cycleTranscriptView", "CmdOrCtrl+Shift+d", undefined, {
        platformInfo,
      }),
      null,
    );
  }
  const defaults = SHORTCUT_COMMANDS.filter((entry) => (entry.scope ?? "global") === "global").flatMap(
    (entry) => entry.defaultBindings,
  );
  assert.equal(new Set(defaults).size, defaults.length);
});
