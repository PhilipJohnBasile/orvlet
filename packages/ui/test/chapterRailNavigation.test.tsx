// specs/session-chapters.md and specs/task-quick-actions.md §5: jumping between prompts in the
// transcript. The real ChapterRail lists agent chapters and pinned prompts and jumps to the rendered
// turn of the chosen one. The previous/next prompt shortcut target is covered by
// resolvePromptJumpTarget in taskQuickActions.test.ts.
// Run: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/chapterRailNavigation.test.tsx
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
// The test runner compiles JSX with the classic runtime.
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { ConversationRow } from "@orvlet/shared/orvlet-protocol-v4";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { ChapterRail } from "../src/v4/ChapterRail.js";
import {
  SessionAnnotationsProvider,
  type SessionAnnotationsContextValue,
} from "../src/v4/SessionAnnotationsContext.js";

const at = { createdAt: "2026-09-29T00:00:00.000Z", createdAtSeq: 1 };
const rows = [
  { ...at, rowId: 1, turnId: "t1", kind: "userInput", origin: "realUser", text: "Set up the parser", entityId: "msg-1" },
  { ...at, rowId: 2, turnId: "t1", kind: "toolCall", toolCallId: "c2", toolName: "MarkChapter", status: "success", inputText: "", input: { title: "Parser scaffolding" } },
  { ...at, rowId: 3, turnId: "t2", kind: "userInput", origin: "realUser", text: "Now add error recovery\nwith tests", entityId: "msg-3" },
  { ...at, rowId: 4, turnId: "t3", kind: "toolCall", toolCallId: "c4", toolName: "MarkChapter", status: "error", inputText: "", input: { title: "Failed chapter" } },
] as unknown as ConversationRow[];
const renderUnits = [{ turnId: "t1" }, { turnId: "t2" }, { turnId: "t3" }];

function annotations(taskId: string): SessionAnnotationsContextValue {
  return {
    taskId,
    workspacePath: "/work/app",
    annotations: {
      chapterPins: [{ taskId, rowKey: "msg-3", title: "Error recovery prompt", createdAt: 1 }],
      suggestions: [],
      loaded: true,
      setChapterPin: async () => {},
      closeSuggestion: async () => "closed",
    },
    suggestionTurnByToolCallId: new Map(),
    transcriptView: "default" as never,
    setTranscriptView: () => {},
    paneChromeAtTopLeft: false,
  };
}

test("the chapter rail lists chapters and pinned prompts and jumps to the chosen turn", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const jumps: Array<{ unitIndex: number; rowId: number }> = [];
  await act(async () =>
    root.render(
      <OrvletIntlProvider>
        <SessionAnnotationsProvider value={annotations("task-1")}>
          <ChapterRail
            rows={rows}
            renderUnits={renderUnits}
            activeRowId={2}
            canLoadOlder={false}
            loadingOlder={false}
            onJump={(target) => jumps.push(target)}
          />
        </SessionAnnotationsProvider>
      </OrvletIntlProvider>,
    ),
  );
  try {
    const doc = container.ownerDocument;
    const rail = doc.querySelector<HTMLElement>("[data-testid=v4-chapter-rail]");
    assert.ok(rail, "the rail is mounted");
    assert.equal(rail.dataset.chapterCount, "2", "a failed MarkChapter is not a chapter");
    const toggle = rail.querySelector<HTMLButtonElement>("button[aria-expanded]")!;
    assert.equal(toggle.getAttribute("aria-expanded"), "false");
    await act(async () => toggle.click());
    assert.equal(toggle.getAttribute("aria-expanded"), "true");

    const items = [...rail.querySelectorAll<HTMLButtonElement>("button[data-chapter-key]")];
    assert.deepEqual(
      items.map((item) => item.textContent),
      ["Parser scaffolding", "Error recovery promptPinned"],
    );
    assert.equal(items[0]!.getAttribute("aria-current"), "location", "the chapter at the top is current");

    // Jumping to the pinned prompt scrolls to its turn and row.
    await act(async () => items[1]!.click());
    assert.deepEqual(jumps, [{ unitIndex: 1, rowId: 3 }]);
    await act(async () => items[0]!.click());
    assert.deepEqual(jumps.at(-1), { unitIndex: 0, rowId: 2 });

    // Arrow keys move between chapters in the open list; Escape closes it.
    items[0]!.focus();
    await act(async () => {
      items[0]!.dispatchEvent(new testDom.window.KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    });
    assert.equal(doc.activeElement, items[1]);
    await act(async () => {
      items[1]!.dispatchEvent(new testDom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    assert.equal(toggle.getAttribute("aria-expanded"), "false");
  } finally {
    await act(async () => root.unmount());
  }
});
