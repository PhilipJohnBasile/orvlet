// Row 3315 (reopened): the shipped path — ConversationProjectionStore delta frames → ConversationTimeline →
// ConversationTurnNavigator — must reuse the frozen history partition on every streaming frame without
// visiting history rows (specs/streaming-window-step.md).
// Run: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --experimental-test-module-mocks --test packages/ui/test/streamingPartitionWiring.row3315.test.tsx
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test, { mock } from "node:test";
import { registerHooks } from "node:module";
import React, { act, useSyncExternalStore } from "react";
import { createRoot } from "react-dom/client";
import type {
  ConversationRow,
  ConversationSnapshot,
  ConversationTopicFrame,
} from "@orvlet/shared/orvlet-protocol-v4";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { TooltipProvider } from "../src/components/ui/tooltip.js";
import {
  ConversationProjectionStore,
  readConversationRowsPartitionStats,
  resetConversationRowsPartitionStats,
} from "../src/v4/conversationProjectionStore.js";
import {
  buildConversationTurnRenderUnits,
  type ConversationTurnRenderUnit,
} from "../src/v4/conversationTurnRenderUnits.js";
import type { ConversationTurnRenderUnitsPartition } from "../src/v4/conversationTurnRenderUnitsCache.js";
import { createConversationTurnNavigatorItemsSelector } from "../src/v4/conversationTurnNavigatorHelpers.js";
import { buildLongTranscriptRows } from "./fixtures/longTranscriptRows.js";

registerHooks({ load(url, context, nextLoad) {
  if (/\.(png|jpe?g|gif|webp|svg|mp3|wav|css)(\?.*)?$/u.test(url)) {
    return { format: "module", shortCircuit: true, source: `export default ${JSON.stringify(url)};` };
  }
  return nextLoad(url, context);
} });

// Keep the real timeline owner and render-unit pipeline; stub unrelated surfaces.
for (const [path, exported] of [
  ["../src/v4/ChapterRail.tsx", "ChapterRail"],
  ["../src/v4/ConversationPendingGuideList.tsx", "ConversationPendingGuideList"],
  ["../src/v4/ConversationSelectionTooltip.tsx", "ConversationSelectionTooltip"],
  ["../src/v4/ConversationToolOutputRecording.tsx", "ConversationToolOutputRecording"],
  ["../src/v4/ConversationTurnMinimap.tsx", "ConversationTurnMinimap"],
  ["../src/walkthrough/TaskWalkthroughCard.tsx", "TaskWalkthroughCard"],
  ["../src/citation-check/CitationCheckCard.tsx", "CitationCheckCard"],
  ["../src/v4/TurnBrief.tsx", "TurnBrief"],
  ["../src/v4/ConversationTurnSources.tsx", "ConversationTurnSources"],
  ["../src/v4/ConversationTurnPastTasks.tsx", "ConversationTurnPastTasks"],
] as const) mock.module(new URL(path, import.meta.url), { namedExports: { [exported]: () => null } });
mock.module(new URL("../src/v4/ConversationTurnRow.tsx", import.meta.url), { namedExports: {
  resolveAssistantCopyText: (unit: ConversationTurnRenderUnit) => unit.assistantTextRows.map((row) => row.text).join("\n"),
  ConversationTurnRow: ({ row }: { row: ConversationRow }) => <div data-row-id={row.rowId} />,
} });

// The navigator records exactly what the timeline hands it, then runs the real navigator item selector.
type NavigatorUnits = ConversationTurnRenderUnitsPartition | readonly ConversationTurnRenderUnit[];
const navigatorRenders: NavigatorUnits[] = [];
const navigatorItems: unknown[] = [];
const selectNavigatorItems = createConversationTurnNavigatorItemsSelector();
const NAV_LABELS = { assistantEmptyPreview: "(none)", assistantRunningPreview: "(working)", userFallbackPreview: "(prompt)" };
mock.module(new URL("../src/v4/ConversationTurnNavigator.tsx", import.meta.url), { namedExports: {
  ConversationTurnNavigator: ({ renderUnits }: { renderUnits: NavigatorUnits }) => {
    navigatorRenders.push(renderUnits);
    if (!Array.isArray(renderUnits)) {
      navigatorItems.push(selectNavigatorItems(renderUnits as ConversationTurnRenderUnitsPartition, NAV_LABELS));
    }
    return null;
  },
} });
const { ConversationTimeline } = await import("../src/v4/ConversationTimeline.js");

const TOPIC = "conversation/session-3315";
const SUB = "sub-3315";

function snapshotOf(window: ConversationRow[], seq: number): ConversationSnapshot {
  return {
    protocolVersion: 1,
    sessionId: "session-3315",
    logEpoch: "epoch-3315",
    seq,
    revision: seq,
    config: { provider: "local", model: "scripted", thought: "", thoughtLevels: [], followupMode: "queue", mode: "build" },
    rows: { window, firstRowId: window[0]?.rowId ?? null, totalCount: window.length },
    queue: { items: [] },
    backgroundWorks: [],
    pendingCommands: [],
    pendingInteractions: [],
    control: {} as ConversationSnapshot["control"],
    availability: {} as ConversationSnapshot["availability"],
    inputRouting: {} as ConversationSnapshot["inputRouting"],
    usage: {} as ConversationSnapshot["usage"],
    goal: null,
    plan: null,
    modelTransition: null,
  } as unknown as ConversationSnapshot;
}

function createTransport() {
  return {
    async subscribe() {
      return { ack: { subscriptionId: SUB, mode: "snapshot" as const, logEpoch: "epoch-3315" } };
    },
    activate() {},
    async resync() { throw new Error("unexpected resync"); },
    async unsubscribe() {},
    onFrame() { return () => {}; },
    onAssemblyFault() { return () => {}; },
    onRuntimeRestart() { return () => {}; },
  };
}

function deltaFrame(fromSeq: number, deltas: ConversationTopicFrame["payload"] & { kind: "deltas" }): ConversationTopicFrame {
  return { topic: TOPIC, subscriptionId: SUB, fromSeq, toSeq: fromSeq + 1, sentAt: "2026-12-18T00:00:00.000Z", payload: deltas };
}

test("store delta frames advance the rows partition so the real timeline and navigator reuse history without visiting history rows", async () => {
  const HISTORY_TURNS = 150;
  const FRAMES = 120;
  const initialRows = buildLongTranscriptRows(HISTORY_TURNS, 4);
  const store = new ConversationProjectionStore(TOPIC, createTransport() as never);
  await store.connect();
  store.handleFrame(
    { topic: TOPIC, subscriptionId: SUB, fromSeq: 0, toSeq: 1, sentAt: "2026-12-18T00:00:00.000Z",
      payload: { kind: "snapshot", snapshot: snapshotOf(initialRows, 1) } },
    { deliveryKind: "initial" },
  );

  const context = { workspacePath: "/project", workspaceIdentity: "local:/project", sessionId: "session-3315", theme: "light", codePreviewSettings: {} } as never;
  function Harness() {
    const state = useSyncExternalStore(
      (listener) => store.subscribe(listener),
      () => store.getState(),
    );
    const rows = state.snapshot?.rows.window ?? [];
    return (
      <ConversationTimeline rows={rows} totalCount={rows.length} sessionKey="session-3315" rowContext={context} sessionPhase="running" />
    );
  }

  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  try {
    await act(async () => root.render(<OrvletIntlProvider><TooltipProvider><Harness /></TooltipProvider></OrvletIntlProvider>));
    const first = navigatorRenders.at(-1)!;
    assert.equal(Array.isArray(first), false, "timeline hands the navigator a { history, tail } partition, not a flat list");
    const firstPartition = first as ConversationTurnRenderUnitsPartition;
    assert.equal(firstPartition.history.length, HISTORY_TURNS);

    // Stream: one appended assistant row in the running turn, then many text deltas on it.
    resetConversationRowsPartitionStats();
    const lastRow = initialRows.at(-1)!;
    const answerRowId = lastRow.rowId + 1;
    let seq = 1;
    const answerRow = { rowId: answerRowId, createdAt: lastRow.createdAt + 1000, createdAtSeq: answerRowId, turnId: lastRow.turnId,
      kind: "assistantText", text: "Streaming", state: "streaming" } as unknown as ConversationRow;
    await act(async () => {
      store.handleFrame(deltaFrame(seq, { kind: "deltas", deltas: [{ op: "row.appended", row: answerRow }] }));
    });
    seq += 1;
    const navigatorRendersBefore = navigatorRenders.length;
    for (let frame = 0; frame < FRAMES; frame += 1) {
      await act(async () => {
        store.handleFrame(deltaFrame(seq, { kind: "deltas", deltas: [{ op: "row.delta", rowId: answerRowId, path: "text", append: ` token-${frame}` }] }));
      });
      seq += 1;
    }

    const stats = readConversationRowsPartitionStats();
    assert.equal(stats.advanced, FRAMES + 1, "every streaming frame's partition was advanced by the store");
    assert.equal(stats.fullSplits, 0, "no streaming frame re-split the window");
    assert.equal(stats.historyRowsVisited, 0, "no streaming frame visited or compared history rows");

    const streamed = navigatorRenders.slice(navigatorRendersBefore) as ConversationTurnRenderUnitsPartition[];
    assert.ok(streamed.length >= FRAMES, `navigator re-rendered for each frame (${streamed.length})`);
    for (const partition of streamed) {
      assert.equal(Array.isArray(partition), false);
      assert.strictEqual(partition.history, firstPartition.history, "history render units keep one array reference");
    }
    const lastPartition = streamed.at(-1)!;
    assert.match(lastPartition.tail[0]!.assistantTextRows.at(-1)!.text, new RegExp(`token-${FRAMES - 1}$`, "u"));

    // Same rows, same order, same keys as a full rebuild of the final window.
    const finalRows = store.getState().snapshot!.rows.window;
    const full = buildConversationTurnRenderUnits(finalRows, { nowMs: Date.now(), sessionPhase: "running" });
    const shipped = [...lastPartition.history, ...lastPartition.tail];
    assert.deepEqual(shipped.map((unit) => unit.key), full.map((unit) => unit.key));
    assert.deepEqual(
      shipped.map((unit) => unit.renderRows.map((row) => row.rowId)),
      full.map((unit) => unit.renderRows.map((row) => row.rowId)),
    );
    assert.equal(container.querySelector("[data-render-unit-count]")?.getAttribute("data-render-unit-count"), String(full.length));

    // The real navigator item selector reuses every history item while the tail streams.
    const firstItems = navigatorItems[navigatorItems.length - streamed.length] as readonly unknown[];
    const lastItems = navigatorItems.at(-1) as readonly unknown[];
    for (let index = 0; index < HISTORY_TURNS; index += 1) {
      assert.strictEqual(lastItems[index], firstItems[index], `navigator item ${index} reused`);
    }

    // A new turn is a structural change: the next read re-splits once and history grows.
    const header = { rowId: answerRowId + 1, createdAt: lastRow.createdAt + 5000, createdAtSeq: answerRowId + 1, turnId: "turn-next",
      kind: "turnHeader", origin: "userInput", executionKind: "agent", state: "running", startedAt: lastRow.createdAt + 5000 } as unknown as ConversationRow;
    resetConversationRowsPartitionStats();
    await act(async () => {
      store.handleFrame(deltaFrame(seq, { kind: "deltas", deltas: [{ op: "row.appended", row: header }] }));
    });
    assert.equal(readConversationRowsPartitionStats().advanced, 0);
    const afterTurn = navigatorRenders.at(-1) as ConversationTurnRenderUnitsPartition;
    assert.notStrictEqual(afterTurn.history, firstPartition.history);
    assert.equal(afterTurn.history.length, HISTORY_TURNS + 1);
  } finally {
    await act(async () => root.unmount());
    await store.close();
  }
});
