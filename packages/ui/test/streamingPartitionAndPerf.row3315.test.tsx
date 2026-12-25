// Row 3315: O(1) streaming conversation partitioning, render-unit & navigator reuse,
// and Radix Collapsible / work-item WeakMap / MarkdownTable / Reasoning perf pack.
// Run: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/streamingPartitionAndPerf.row3315.test.tsx
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type {
  ConversationDelta,
  ConversationRow,
  ToolCallRow,
} from "@orvlet/shared/orvlet-protocol-v4";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { TooltipProvider } from "../src/components/ui/tooltip.js";
import { SharedTooltipProvider } from "../src/components/ui/shared-tooltip.js";
import { Collapsible, CollapsibleContent } from "../src/components/ui/collapsible.js";
import { MarkdownTable } from "../src/components/ai-elements/markdown-table.js";
import { Reasoning, ReasoningContent, ReasoningTrigger } from "../src/components/ai-elements/reasoning.js";
import {
  advanceConversationRowsPartition,
  getConversationRowsPartition,
  memoizeByRows,
} from "../src/v4/conversationProjectionStore.js";
import { buildConversationTurnRenderUnits } from "../src/v4/conversationTurnRenderUnits.js";
import {
  createConversationTurnRenderUnitsBuilder,
  createConversationTurnRenderUnitsSelector,
  sameFields,
  sameItems,
} from "../src/v4/conversationTurnRenderUnitsCache.js";
import {
  createConversationTurnNavigatorItemsSelector,
  createConversationTurnNavigatorQueryRowIdsSelector,
  resolveConversationTurnNavigatorActiveQueryRowId,
  resolveConversationTurnNavigatorActiveUnitIndex,
} from "../src/v4/conversationTurnNavigatorHelpers.js";
import { ConversationTurnNavigator } from "../src/v4/ConversationTurnNavigator.js";
import {
  buildAssistantWorkRenderItems,
  getAssistantSummaryToolCategory,
} from "../src/v4/conversationAssistantWorkItems.js";
import { buildLongTranscriptRows } from "./fixtures/longTranscriptRows.js";

const LATER = Date.UTC(2027, 0, 1);

function appendTailText(rows: readonly ConversationRow[], append: string): ConversationRow[] {
  const next = [...rows];
  const last = next.at(-1)!;
  if (last.kind === "assistantText" || last.kind === "reasoning") {
    next[next.length - 1] = { ...last, text: `${last.text}${append}` };
  } else if (last.kind === "toolCall") {
    next[next.length - 1] = { ...last, inputText: `${last.inputText ?? ""}${append}` };
  }
  return next;
}

test("getConversationRowsPartition splits into turn-disjoint history/tail and advanceConversationRowsPartition preserves history reference on tail-only deltas", () => {
  const rows0 = buildLongTranscriptRows(10, 2);
  const part0 = getConversationRowsPartition(rows0);
  assert.equal(getConversationRowsPartition(rows0), part0, "WeakMap caches by row-array identity");
  assert.deepEqual([...part0.history, ...part0.tail], rows0);
  const historyTurns = new Set(part0.history.map((row) => row.turnId));
  for (const row of part0.tail) {
    assert.equal(historyTurns.has(row.turnId), false, "history and tail have disjoint turn IDs");
  }

  // Tail-only row.delta preserves exact history array identity.
  const rows1 = appendTailText(rows0, " delta");
  const lastRow = rows0.at(-1)!;
  const tailDelta: ConversationDelta = {
    op: "row.delta",
    rowId: lastRow.rowId,
    path: "inputText",
    append: " delta",
  };
  advanceConversationRowsPartition(rows0, rows1, [tailDelta]);
  const part1 = getConversationRowsPartition(rows1);
  assert.equal(part1.history, part0.history, "tail-only row.delta keeps identical history array ref");
  assert.deepEqual([...part1.history, ...part1.tail], rows1);

  // Tail-only row.appended on the same turn also preserves history identity.
  const appendedAssistant = {
    rowId: lastRow.rowId + 1,
    createdAt: lastRow.createdAt + 1000,
    createdAtSeq: lastRow.rowId + 1,
    turnId: lastRow.turnId,
    kind: "assistantText",
    text: "Streaming reply",
    state: "streaming",
  } as unknown as ConversationRow;
  const rows2 = [...rows1, appendedAssistant];
  advanceConversationRowsPartition(rows1, rows2, [{ op: "row.appended", row: appendedAssistant }]);
  const part2 = getConversationRowsPartition(rows2);
  assert.equal(part2.history, part0.history, "tail-turn append keeps identical history array ref");
  assert.equal(part2.tail.at(-1), appendedAssistant);

  // Starting a brand-new turn invalidates fast advance so the previous tail moves into history.
  const nextTurnHeader = {
    rowId: lastRow.rowId + 2,
    createdAt: lastRow.createdAt + 2000,
    createdAtSeq: lastRow.rowId + 2,
    turnId: "turn-brand-new",
    kind: "turnHeader",
    origin: "userInput",
    executionKind: "agent",
    state: "running",
    startedAt: lastRow.createdAt + 2000,
  } as unknown as ConversationRow;
  const rows3 = [...rows2, nextTurnHeader];
  advanceConversationRowsPartition(rows2, rows3, [{ op: "row.appended", row: nextTurnHeader }]);
  const part3 = getConversationRowsPartition(rows3);
  assert.notEqual(part3.history, part0.history, "new turn rebuilds partition history");
  assert.equal(part3.tail.length, 1);
  assert.equal(part3.tail[0]?.turnId, "turn-brand-new");

  // Interleaved late row from an earlier turn expands tail leftward to keep turn sets disjoint.
  const interleaved = [
    ...rows0.slice(0, 12),
    { ...rows0[0]!, rowId: 9999, turnId: rows0[0]!.turnId },
  ];
  const interleavedPart = getConversationRowsPartition(interleaved);
  assert.equal(interleavedPart.history.length, 0);
  assert.equal(interleavedPart.tail.length, interleaved.length);

  // memoizeByRows computes once per array reference.
  let calls = 0;
  const countRows = memoizeByRows((list) => {
    calls += 1;
    return list.length;
  });
  assert.equal(countRows(part0.history), part0.history.length);
  assert.equal(countRows(part1.history), part0.history.length);
  assert.equal(calls, 1, "memoizeByRows reuses cached result across identical history references");
});

test("createConversationTurnRenderUnitsSelector matches full builds and reuses history in O(1)", () => {
  assert.equal(sameItems([1, 2], [1, 2]), true);
  assert.equal(sameItems([1, 2], [1, 3]), false);
  assert.equal(sameFields({ a: 1, b: Number.NaN }, { a: 1, b: Number.NaN }), true);
  assert.equal(sameFields({ a: 1, skip: 2 }, { a: 1, skip: 9 }, "skip"), true);
  assert.equal(sameFields({ a: 1 }, { a: 1, b: 2 }), false);

  const select = createConversationTurnRenderUnitsSelector();
  // 100 historical turns (~700 history rows) + 1 running tail turn to prove strict O(1) stability.
  const rows0 = buildLongTranscriptRows(100, 4);
  const p0 = getConversationRowsPartition(rows0);
  assert.ok(p0.history.length >= 600, `expected >= 600 history rows, got ${p0.history.length}`);
  const r0 = select(p0, { nowMs: LATER + 1_000, sessionPhase: "running" });
  assert.equal(r0.history.length, 100);
  assert.deepEqual(
    [...r0.history, ...r0.tail],
    buildConversationTurnRenderUnits(rows0, { nowMs: LATER + 1_000, sessionPhase: "running" }),
  );

  // Repeated tail streaming deltas + clock ticks preserve exact history array AND every unit ref.
  let prevRows = rows0;
  let prevPartition = p0;
  let prevUnits = r0;
  for (let step = 1; step <= 25; step += 1) {
    const nextRows = appendTailText(prevRows, ` token-${step}`);
    advanceConversationRowsPartition(prevRows, nextRows, [
      {
        op: "row.delta",
        rowId: prevRows.at(-1)!.rowId,
        path: "inputText",
        append: ` token-${step}`,
      },
    ]);
    const nextPartition = getConversationRowsPartition(nextRows);
    assert.strictEqual(nextPartition.history, prevPartition.history);
    const nextUnits = select(nextPartition, {
      nowMs: LATER + 1_000 + step * 1_000,
      sessionPhase: "running",
    });
    assert.strictEqual(nextUnits.history, prevUnits.history, `delta ${step}: history array ref unchanged`);
    for (let i = 0; i < prevUnits.history.length; i += 1) {
      assert.strictEqual(
        nextUnits.history[i],
        prevUnits.history[i],
        `delta ${step}: prevHistoryUnits[${i}] === nextHistoryUnits[${i}]`,
      );
    }
    assert.notStrictEqual(nextUnits.tail[0], prevUnits.tail[0], `delta ${step}: tail unit updated`);
    prevRows = nextRows;
    prevPartition = nextPartition;
    prevUnits = nextUnits;
  }
  const rows1 = prevRows;
  assert.deepEqual(
    [...prevUnits.history, ...prevUnits.tail],
    buildConversationTurnRenderUnits(rows1, {
      nowMs: LATER + 26_000,
      sessionPhase: "running",
    }),
  );

  // Tail containing only a hidden assistantText row is dropped; last history turn normalizes as last and caches by phase.
  const finishedHistory = rows1.map((row) =>
    row.kind === "turnHeader" && row.state === "running"
      ? ({ ...row, state: "completedSuccess", activeMs: 1000 } as ConversationRow)
      : row,
  );
  const hiddenTailRow = {
    rowId: rows1.at(-1)!.rowId + 100,
    createdAt: LATER,
    createdAtSeq: rows1.at(-1)!.rowId + 100,
    turnId: "turn-hidden-only",
    kind: "assistantText",
    text: "Hidden by hook",
    hidden: true,
    state: "complete",
  } as unknown as ConversationRow;
  const rowsHidden = [...finishedHistory, hiddenTailRow];
  const rHidden1 = select(getConversationRowsPartition(rowsHidden), {
    nowMs: LATER + 3_000,
    sessionPhase: "completedSuccess",
  });
  const rHidden2 = select(getConversationRowsPartition(rowsHidden), {
    nowMs: LATER + 4_000,
    sessionPhase: "completedSuccess",
  });
  assert.equal(rHidden1.tail.length, 0);
  assert.equal(rHidden1.history.at(-1)?.isLastTurn, true);
  assert.equal(rHidden2.history, rHidden1.history, "tailDropped history array is cached across frames");

  // Flat cached builder delegates cleanly and keeps finished turns stable without advanceConversationRowsPartition.
  const build = createConversationTurnRenderUnitsBuilder();
  const flat0 = build(rows0, { nowMs: LATER + 1_000, sessionPhase: "running" });
  const rowsUnadvanced = appendTailText(rows0, " unadvanced");
  const flat1 = build(rowsUnadvanced, { nowMs: LATER + 2_000, sessionPhase: "running" });
  for (let i = 0; i < flat0.length - 1; i += 1) {
    assert.equal(flat1[i], flat0[i], `history unit ${i} stays identical without explicit advance`);
  }
  assert.deepEqual(
    flat1,
    buildConversationTurnRenderUnits(rowsUnadvanced, { nowMs: LATER + 2_000, sessionPhase: "running" }),
  );
});

test("partitioned navigator selectors reuse history and stabilize after preview saturation; binary search & single-pass active resolvers agree", async () => {
  const selectUnits = createConversationTurnRenderUnitsSelector();
  const selectNavItems = createConversationTurnNavigatorItemsSelector();
  const selectQueryRowIds = createConversationTurnNavigatorQueryRowIdsSelector();
  const labels = {
    assistantEmptyPreview: "(no reply)",
    assistantRunningPreview: "(working)",
    userFallbackPreview: "(prompt)",
  };

  const baseRows = buildLongTranscriptRows(3, 1);
  const longText = "A".repeat(260);
  const tailTurnId = baseRows.at(-1)!.turnId;
  const tailAssistant: ConversationRow = {
    rowId: baseRows.at(-1)!.rowId + 1,
    createdAt: LATER,
    createdAtSeq: baseRows.at(-1)!.rowId + 1,
    turnId: tailTurnId,
    kind: "assistantText",
    text: longText,
    state: "streaming",
  } as unknown as ConversationRow;
  const rowsA = [...baseRows, tailAssistant];
  const rowsB = [...baseRows, { ...tailAssistant, text: `${longText} extra suffix beyond 220` }];
  getConversationRowsPartition(rowsA);
  advanceConversationRowsPartition(rowsA, rowsB, [
    { op: "row.delta", rowId: tailAssistant.rowId, path: "text", append: " extra suffix beyond 220" },
  ]);

  const unitsA = selectUnits(getConversationRowsPartition(rowsA), { nowMs: LATER, sessionPhase: "running" });
  const unitsB = selectUnits(getConversationRowsPartition(rowsB), { nowMs: LATER + 1000, sessionPhase: "running" });
  const itemsA = selectNavItems(unitsA, labels);
  const itemsB = selectNavItems(unitsB, labels);
  assert.equal(itemsB, itemsA, "saturated preview text reuses the exact navigator items array");
  assert.equal(selectQueryRowIds(unitsB), selectQueryRowIds(unitsA), "query rowId Set keeps identity");

  // Active unit index binary search and single-pass query resolver.
  assert.equal(
    resolveConversationTurnNavigatorActiveUnitIndex({
      items: itemsA,
      virtualItems: [
        { index: 0, start: 0, size: 100 },
        { index: 1, start: 100, size: 100 },
        { index: 2, start: 200, size: 100 },
      ],
      scrollOffsetPx: 140,
      viewportHeightPx: 120,
    }),
    1,
  );
  assert.equal(
    resolveConversationTurnNavigatorActiveQueryRowId({
      positions: [
        { rowId: 20, start: 200, end: 250 },
        { rowId: 10, start: 50, end: 90 },
        { rowId: 30, start: 120, end: 180 },
      ],
      scrollOffsetPx: 115,
      viewportHeightPx: 100,
    }),
    30,
  );

  // ConversationTurnNavigator renders directly from ConversationTurnRenderUnitsPartition.
  const container = testDom.window.document.createElement("div");
  testDom.window.document.body.append(container);
  const root = createRoot(container);
  const proto = testDom.window.HTMLElement.prototype;
  const heights = Object.getOwnPropertyDescriptor(proto, "offsetHeight");
  const widths = Object.getOwnPropertyDescriptor(proto, "offsetWidth");
  Object.defineProperty(proto, "offsetHeight", { configurable: true, get: () => 200 });
  Object.defineProperty(proto, "offsetWidth", { configurable: true, get: () => 36 });
  const jumps: Array<{ unitIndex: number; rowId: number }> = [];
  try {
    await act(async () =>
      root.render(
        <OrvletIntlProvider>
          <ConversationTurnNavigator
            renderUnits={unitsA}
            scrollOffsetPx={0}
            viewportHeightPx={600}
            virtualItems={[]}
            onJumpToQuery={(target) => jumps.push(target)}
          />
        </OrvletIntlProvider>,
      ),
    );
    const nav = container.querySelector("nav");
    assert.ok(nav);
    assert.equal(nav.getAttribute("data-item-count"), String(itemsA.length));
    const firstBtn = container.querySelector<HTMLButtonElement>("button[data-query-row-id]");
    assert.ok(firstBtn);
    await act(async () => firstBtn.click());
    assert.equal(jumps.length, 1);
  } finally {
    if (heights) Object.defineProperty(proto, "offsetHeight", heights);
    else delete (proto as unknown as Record<string, unknown>).offsetHeight;
    if (widths) Object.defineProperty(proto, "offsetWidth", widths);
    else delete (proto as unknown as Record<string, unknown>).offsetWidth;
    await act(async () => root.unmount());
    container.remove();
  }
});

test("CollapsibleContent resets Radix measurement CSS vars on inner wrapper and WeakMap tool classification preserves orchestrationGroup", async () => {
  const container = testDom.window.document.createElement("div");
  testDom.window.document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(
        <Collapsible open>
          <CollapsibleContent>
            <span data-testid="inside">Detail</span>
          </CollapsibleContent>
        </Collapsible>,
      ),
    );
    const content = container.querySelector<HTMLElement>('[data-slot="collapsible-content"]');
    assert.ok(content);
    const inner = content.firstElementChild as HTMLElement | null;
    assert.ok(inner);
    assert.match(inner.className, /\[--radix-collapsible-content-height:initial\]/u);
    assert.match(inner.className, /\[--radix-collapsible-content-width:initial\]/u);
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }

  // Tool classification cache + orchestrationGroup preservation.
  const readRow = {
    kind: "toolCall",
    rowId: 1,
    turnId: "t1",
    toolCallId: "c1",
    toolName: "Read",
    status: "success",
    inputText: '{"path":"a.ts"}',
    input: { path: "a.ts" },
  } as unknown as ToolCallRow;
  const writeRow = {
    kind: "toolCall",
    rowId: 2,
    turnId: "t1",
    toolCallId: "c2",
    toolName: "Write",
    status: "success",
    inputText: '{"path":"b.ts"}',
    input: { path: "b.ts" },
  } as unknown as ToolCallRow;
  const pendingRow = { ...readRow, rowId: 3, status: "pendingApproval" } as unknown as ToolCallRow;
  const orchA = {
    kind: "toolCall",
    rowId: 4,
    turnId: "t1",
    toolCallId: "c4",
    toolName: "app_list_tasks",
    status: "success",
    inputText: "{}",
    input: {},
  } as unknown as ToolCallRow;
  const orchB = { ...orchA, rowId: 5, toolCallId: "c5", toolName: "app_message_task" } as unknown as ToolCallRow;

  assert.equal(getAssistantSummaryToolCategory(readRow), "explore");
  assert.equal(getAssistantSummaryToolCategory(readRow), "explore");
  assert.equal(getAssistantSummaryToolCategory(writeRow), "change");
  assert.equal(getAssistantSummaryToolCategory(pendingRow), null);
  assert.equal(getAssistantSummaryToolCategory(orchA), null);

  const items = buildAssistantWorkRenderItems([orchA, orchB], { messageStreamShowReasoning: true });
  assert.equal(items.length, 1);
  assert.equal(items[0]?.kind, "orchestrationGroup");
});

test("MarkdownTable uses 100% normal width, ref-driven thumb updates, and memoized toolbar with Copy HTML/CSV", async () => {
  const container = testDom.window.document.createElement("div");
  testDom.window.document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(
        <OrvletIntlProvider>
          <TooltipProvider>
            <SharedTooltipProvider>
              <MarkdownTable>
                <thead>
                  <tr>
                    <th>Metric</th>
                    <th>Value</th>
                  </tr>
                </thead>
                <tbody>
                  <tr>
                    <td>Latency</td>
                    <td>12ms</td>
                  </tr>
                </tbody>
              </MarkdownTable>
            </SharedTooltipProvider>
          </TooltipProvider>
        </OrvletIntlProvider>,
      ),
    );
    const frame = container.querySelector<HTMLElement>("[data-markdown-table-frame]");
    assert.ok(frame);
    const widthBox = frame.firstElementChild as HTMLElement | null;
    assert.ok(widthBox);
    assert.equal(widthBox.style.maxWidth, "100%", "normal mode uses CSS 100% maxWidth");
    assert.ok(container.querySelector('button[aria-label="Copy Markdown"]'));
    assert.ok(container.querySelector('button[aria-label="Copy as HTML"]'));
    assert.ok(container.querySelector('button[aria-label="Copy as CSV"]'));
    assert.ok(container.querySelector('button[aria-label="Download CSV"]'));
    assert.ok(container.querySelector('button[aria-label="Preview table"]'));
    const track = container.querySelector<HTMLElement>("[data-markdown-table-virtual-scroll-track]");
    const thumb = track?.firstElementChild as HTMLElement | null;
    assert.ok(thumb, "virtual scrollbar thumb is mounted via ref");
    // Repeated scroll events with identical metrics must coalesce and skip redundant DOM style writes.
    const scrollViewport = container.querySelector<HTMLElement>(".overflow-x-auto");
    assert.ok(scrollViewport);
    const originalStyle = thumb.style;
    let widthWrites = 0;
    let transformWrites = 0;
    let widthVal = originalStyle.width;
    let transformVal = originalStyle.transform;
    Object.defineProperty(thumb, "style", {
      configurable: true,
      get: () => ({
        get width() {
          return widthVal;
        },
        set width(v: string) {
          widthWrites += 1;
          widthVal = v;
        },
        get transform() {
          return transformVal;
        },
        set transform(v: string) {
          transformWrites += 1;
          transformVal = v;
        },
      }),
    });
    await act(async () => {
      for (let i = 0; i < 10; i += 1) {
        scrollViewport.dispatchEvent(new testDom.window.Event("scroll"));
      }
    });
    assert.equal(widthWrites, 0, "unchanged thumb width performs zero redundant DOM writes");
    assert.equal(transformWrites, 0, "unchanged thumb transform performs zero redundant DOM writes");
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

test("ReasoningTrigger and ReasoningContent guard against redundant ResizeObserver state dispatches (React #185)", async () => {
  const callbacks: Array<() => void> = [];
  const OriginalResizeObserver = globalThis.ResizeObserver;
  class BurstResizeObserver {
    constructor(cb: ResizeObserverCallback) {
      callbacks.push(() => cb([], this as unknown as ResizeObserver));
    }
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  globalThis.ResizeObserver = BurstResizeObserver as unknown as typeof ResizeObserver;

  const container = testDom.window.document.createElement("div");
  testDom.window.document.body.append(container);
  const root = createRoot(container);
  let triggerRenders = 0;
  function TrackedReasoning({ text }: { text: string }) {
    triggerRenders += 1;
    return (
      <OrvletIntlProvider>
        <Reasoning isStreaming defaultOpen={false}>
          <ReasoningTrigger streamingText={text} />
          <ReasoningContent>{text}</ReasoningContent>
        </Reasoning>
      </OrvletIntlProvider>
    );
  }
  try {
    await act(async () => root.render(<TrackedReasoning text="Analyzing streaming performance" />));
    const rendersAfterMount = triggerRenders;
    // Fire 100 synchronous ResizeObserver notifications with unchanged dimensions; must not throw #185 or loop.
    await act(async () => {
      for (let i = 0; i < 100; i += 1) {
        for (const cb of callbacks) cb();
      }
    });
    assert.equal(triggerRenders, rendersAfterMount, "unchanged overflow state triggers zero extra renders");
  } finally {
    globalThis.ResizeObserver = OriginalResizeObserver;
    await act(async () => root.unmount());
    container.remove();
  }
});
