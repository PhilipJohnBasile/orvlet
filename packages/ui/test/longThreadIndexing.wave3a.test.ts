// Wave 3A tests: O(1) long-thread indexing & incremental delta/lookup performance
// (specs/runtime-and-ui-performance.md §3).
import assert from "node:assert/strict";
import test from "node:test";
import {
  applyConversationDelta,
  applyConversationDeltas,
  type ConversationDelta,
  type ConversationRow,
  type ConversationSnapshot,
  type WorkflowRunState,
} from "@orvlet/shared/orvlet-protocol-v4";
import {
  buildConversationFindIndex,
  findConversationMatchIndexByKey,
} from "../src/v4/conversationFindIndex.js";
import { buildConversationTurnRenderUnits } from "../src/v4/conversationTurnRenderUnits.js";
import {
  getRowByEntityId,
  getRowById,
  getThreadRenderUnitIndex,
  getThreadRowIndex,
  getThreadRowIndexVersion,
  getToolCallRowById,
  isThreadRowIndexTip,
  resolvePromptJumpTargetFromIndex,
  resolveQuoteAnchor,
  type ThreadRowIndex,
} from "../src/v4/threadRowIndex.js";
import {
  createTranscriptViewRowsFilter,
  filterRowsForTranscriptView,
  turnsWithReasoningSummaries,
} from "../src/v4/transcriptViews.js";
import { resolveWorkflowRunGraph } from "../src/v4/workflowRunCardJoin.js";

function makeLongThreadRows(turnCount: number): ConversationRow[] {
  const rows: ConversationRow[] = [];
  let rowId = 1;
  for (let t = 0; t < turnCount; t += 1) {
    const turnId = `turn_${t}`;
    rows.push({
      kind: "turnHeader",
      rowId: rowId++,
      turnId,
      entityId: `hdr_${t}`,
      createdAt: 1000 + t * 10,
      createdAtSeq: rowId,
      origin: "userInput",
      state: t === turnCount - 1 ? "running" : "completedSuccess",
      startedAt: 1000 + t * 10,
      ...(t < turnCount - 1 ? { endedAt: 1005 + t * 10 } : {}),
    });
    rows.push({
      kind: "userInput",
      rowId: rowId++,
      turnId,
      entityId: `usr_${t}`,
      createdAt: 1001 + t * 10,
      createdAtSeq: rowId,
      text: `Prompt number ${t} searching alpha-token`,
      origin: "realUser",
      sourceCommandId: `cmd_${t}`,
    });
    rows.push({
      kind: "reasoning",
      rowId: rowId++,
      turnId,
      entityId: `rsn_${t}`,
      createdAt: 1002 + t * 10,
      createdAtSeq: rowId,
      text: `Thinking for turn ${t}`,
      state: "complete",
      ...(t % 5 === 0 ? { format: "summary" as const } : {}),
    });
    rows.push({
      kind: "toolCall",
      rowId: rowId++,
      turnId,
      entityId: `tool_row_${t}`,
      createdAt: 1003 + t * 10,
      createdAtSeq: rowId,
      toolCallId: `tc_${t}`,
      toolName: "Read",
      status: "success",
      inputText: `{"path":"src/file_${t}.ts"}`,
    });
    rows.push({
      kind: "assistantText",
      rowId: rowId++,
      turnId,
      entityId: `asst_mid_${t}`,
      createdAt: 1004 + t * 10,
      createdAtSeq: rowId,
      text: `Intermediate update ${t}`,
      state: "complete",
    });
    rows.push({
      kind: "assistantText",
      rowId: rowId++,
      turnId,
      entityId: `asst_final_${t}`,
      createdAt: 1005 + t * 10,
      createdAtSeq: rowId,
      text: `Final reply ${t} with alpha-token`,
      state: t === turnCount - 1 ? "streaming" : "complete",
    });
  }
  return rows;
}

function makeSnapshotWithRows(rows: ConversationRow[]): ConversationSnapshot {
  return {
    protocolVersion: 1,
    sessionId: "sess_long",
    logEpoch: "epoch_1",
    seq: 1,
    revision: 1,
    control: {
      phase: "running",
      sessionEnded: false,
      canStop: true,
      stopState: "stoppable",
      stopTargetKind: "assistant",
      activeWorks: [],
      lastError: null,
      apiRetry: null,
    },
    availability: {
      fork: { allowed: true },
      compact: { allowed: true },
      switchModelConfig: { allowed: true },
      setFollowupMode: { allowed: true },
      queueEdit: { allowed: true },
      sendQueuedNow: { allowed: true },
      pauseGoal: { allowed: false, reasonCode: "none" },
      resumeGoal: { allowed: false, reasonCode: "none" },
    },
    inputRouting: { mode: "enqueue" },
    meta: { title: "Long thread", titleSource: "default" },
    config: {
      provider: "orvlet-agent",
      mode: "agent",
      model: "claude-sonnet-4",
      thoughtLevel: "medium",
      followupMode: "queue",
    },
    modelTransition: null,
    usage: {
      contextWindow: null,
      cumulative: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
    },
    queue: { items: [], autoDrain: true },
    pendingInteractions: [],
    pendingCommands: [],
    backgroundWorks: [],
    goal: null,
    plan: null,
    workspaceHookAdmission: null,
    interruption: null,
    transcriptSave: null,
    rows: {
      window: rows,
      totalCount: rows.length,
      firstRowId: rows[0]?.rowId ?? null,
    },
  };
}

test("applyConversationDeltas matches single-step semantics bit-for-bit across 2,400-row threads", () => {
  const initialRows = makeLongThreadRows(400); // 2,400 rows
  const base = makeSnapshotWithRows(initialRows);
  const lastRowId = initialRows.at(-1)!.rowId;
  const midRowId = initialRows[1200]!.rowId;

  const batch: ConversationDelta[] = [
    { op: "row.delta", rowId: lastRowId, path: "text", append: " +delta1" },
    { op: "row.delta", rowId: lastRowId, path: "text", append: " +delta2" },
    {
      op: "row.upserted",
      row: {
        ...(initialRows[1200] as Extract<ConversationRow, { kind: "turnHeader" }>),
        state: "completedSuccess",
      },
    },
    {
      op: "row.appended",
      row: {
        kind: "assistantText",
        rowId: lastRowId + 1,
        turnId: "turn_399",
        createdAt: 999_999,
        createdAtSeq: lastRowId + 1,
        text: "Appended tail",
        state: "streaming",
      },
    },
    { op: "row.delta", rowId: lastRowId + 1, path: "text", append: "!" },
    { op: "state.updated", patch: { revision: 42 } },
  ];

  let stepByStep = base;
  for (const delta of batch) {
    stepByStep = applyConversationDelta(stepByStep, delta);
  }
  const batched = applyConversationDeltas(base, batch);

  assert.deepEqual(batched, stepByStep);
  assert.equal(batched.rows.window.length, 2401);
  assert.equal(batched.rows.window[1200]!.rowId, midRowId);
  assert.equal(batched.revision, 42);
});

test("O(1) ThreadRowIndex, ThreadRenderUnitIndex, find index, and streaming tail updates stay fast on 2,400-row threads", () => {
  const rows = makeLongThreadRows(400); // 2,400 rows
  const renderUnits = buildConversationTurnRenderUnits(rows);
  assert.equal(renderUnits.length, 400);

  const rowIndex = getThreadRowIndex(rows);
  const unitIndex = getThreadRenderUnitIndex(renderUnits);

  // Verify O(1) index accuracy across rowId, entityId, toolCallId, sourceCommandId, quote anchor, and prompt jumps.
  const sampleTool = getToolCallRowById(rowIndex, "tc_250");
  assert.equal(sampleTool?.toolCallId, "tc_250");
  assert.equal(getRowByEntityId(rowIndex, "asst_final_399")?.turnId, "turn_399");
  assert.equal(rowIndex.rowIndexBySourceCommandId.get("cmd_123") !== undefined, true);

  const targetUserRow = getRowByEntityId(rowIndex, "usr_200")!;
  const anchor = resolveQuoteAnchor(rowIndex, unitIndex, targetUserRow.rowId);
  assert.ok(anchor);
  assert.equal(anchor.row.rowId, targetUserRow.rowId);
  assert.equal(anchor.unitIndex, 200);

  const prevPrompt = resolvePromptJumpTargetFromIndex(unitIndex, "prev", targetUserRow.rowId);
  const nextPrompt = resolvePromptJumpTargetFromIndex(unitIndex, "next", targetUserRow.rowId);
  assert.equal(prevPrompt, getRowByEntityId(rowIndex, "usr_199")!.rowId);
  assert.equal(nextPrompt, getRowByEntityId(rowIndex, "usr_201")!.rowId);

  // Verify streaming tail delta reuses index map references in O(1) without rescanning 2,400 rows.
  let currentSnap = makeSnapshotWithRows(rows);
  const tailRowId = rows.at(-1)!.rowId;
  const startedAt = performance.now();
  let currentIndex = rowIndex;
  for (let i = 0; i < 500; i += 1) {
    currentSnap = applyConversationDelta(currentSnap, {
      op: "row.delta",
      rowId: tailRowId,
      path: "text",
      append: "x",
    });
    const nextIndex = getThreadRowIndex(currentSnap.rows.window, currentIndex);
    assert.equal(
      nextIndex.rowIndexById,
      currentIndex.rowIndexById,
      "streaming delta on last assistantText row must reuse rowIndexById map in O(1)",
    );
    currentIndex = nextIndex;
  }
  const elapsedMs = performance.now() - startedAt;
  assert.ok(elapsedMs < 1_000, `500 streaming deltas + incremental index updates took ${elapsedMs}ms`);
  assert.equal(getRowById(currentIndex, tailRowId)?.kind, "assistantText");

  // Verify O(1) find-match key lookup across 800 matches.
  const findIndex = buildConversationFindIndex(renderUnits, "alpha-token");
  assert.equal(findIndex.matchCount, 800);
  const lastMatch = findIndex.matches[799]!;
  assert.equal(
    findConversationMatchIndexByKey(findIndex, {
      rowId: lastMatch.rowId,
      rowKind: lastMatch.rowKind,
      rowMatchIndex: lastMatch.rowMatchIndex,
    }),
    799,
  );

  // Verify summary & thinking transcript views + summary reasoning turns match expected counts.
  const summaryRows = filterRowsForTranscriptView(rows, "summary");
  // Each turn keeps turnHeader + userInput + final assistantText = 3 rows * 400 turns = 1200 rows.
  assert.equal(summaryRows.length, 1200);
  const summaryReasoningTurns = turnsWithReasoningSummaries(rows);
  assert.equal(summaryReasoningTurns.size, 80); // every 5th turn of 400
});

test("resolveWorkflowRunGraph resolves chained settings runs via O(1) map lookup", () => {
  const graph = { steps: [{ id: "s1", label: "Build", kind: "agent" as const }], edges: [] };
  const graphs = new Map([["tc_origin", graph]]);
  const runs = [
    { runId: "r1", toolCallId: "tc_origin" },
    { runId: "r2", toolCallId: "settings-1", resumedFrom: "r1" },
    { runId: "r3", toolCallId: "settings-2", resumedFrom: "r2" },
  ] as unknown as WorkflowRunState[];

  assert.equal(resolveWorkflowRunGraph(graphs, "settings-2", runs), graph);
  assert.equal(resolveWorkflowRunGraph(graphs, "settings-missing", runs), undefined);
});

function assertThreadRowIndexMatches(actual: ThreadRowIndex, expected: ThreadRowIndex, label: string): void {
  assert.deepEqual(
    [...actual.rowIndexById.entries()],
    [...expected.rowIndexById.entries()],
    `${label}: rowIndexById mismatch`,
  );
  assert.deepEqual(
    [...actual.rowIndexByEntityId.entries()],
    [...expected.rowIndexByEntityId.entries()],
    `${label}: rowIndexByEntityId mismatch`,
  );
  assert.deepEqual(
    [...actual.rowIndexByToolCallId.entries()],
    [...expected.rowIndexByToolCallId.entries()],
    `${label}: rowIndexByToolCallId mismatch`,
  );
  assert.deepEqual(
    [...actual.toolCallRowById.entries()],
    [...expected.toolCallRowById.entries()],
    `${label}: toolCallRowById mismatch`,
  );
  assert.deepEqual(
    [...actual.rowIndexBySourceCommandId.entries()],
    [...expected.rowIndexBySourceCommandId.entries()],
    `${label}: rowIndexBySourceCommandId mismatch`,
  );
  assert.deepEqual(
    [...actual.lastAssistantTextRowIdByTurn.entries()],
    [...expected.lastAssistantTextRowIdByTurn.entries()],
    `${label}: lastAssistantTextRowIdByTurn mismatch`,
  );
  assert.deepEqual(
    [...actual.turnsWithSummaryReasoning.values()],
    [...expected.turnsWithSummaryReasoning.values()],
    `${label}: turnsWithSummaryReasoning mismatch`,
  );
}

function appendMixedTurnRows(
  baseRows: readonly ConversationRow[],
  startRowId: number,
  startTurnIndex: number,
  appendCount: number,
): ConversationRow[] {
  const out = [...baseRows];
  let nextRowId = startRowId;
  for (let i = 0; i < appendCount; i += 1) {
    const turnIdx = startTurnIndex + Math.floor(i / 4);
    const turnId = `turn_app_${turnIdx}`;
    const kindSlot = i % 4;
    if (kindSlot === 0) {
      out.push({
        kind: "turnHeader",
        rowId: nextRowId,
        turnId,
        entityId: `hdr_app_${nextRowId}`,
        createdAt: 100_000 + nextRowId,
        createdAtSeq: nextRowId,
        origin: "userInput",
        state: "running",
        startedAt: 100_000 + nextRowId,
        sourceCommandId: `cmd_app_${turnIdx}`,
      });
    } else if (kindSlot === 1) {
      out.push({
        kind: "toolCall",
        rowId: nextRowId,
        turnId,
        entityId: `tool_app_${nextRowId}`,
        createdAt: 100_000 + nextRowId,
        createdAtSeq: nextRowId,
        toolCallId: `tc_app_${nextRowId}`,
        toolName: "Read",
        status: "success",
        inputText: `{"path":"file_${nextRowId}.ts"}`,
      });
    } else if (kindSlot === 2) {
      out.push({
        kind: "reasoning",
        rowId: nextRowId,
        turnId,
        entityId: `rsn_app_${nextRowId}`,
        createdAt: 100_000 + nextRowId,
        createdAtSeq: nextRowId,
        text: `Thinking ${nextRowId}`,
        state: "complete",
        ...(i % 8 === 2 ? { format: "summary" as const } : {}),
      });
    } else {
      out.push({
        kind: "assistantText",
        rowId: nextRowId,
        turnId,
        entityId: `asst_app_${nextRowId}`,
        createdAt: 100_000 + nextRowId,
        createdAtSeq: nextRowId,
        text: `Reply ${nextRowId}`,
        state: "complete",
      });
    }
    nextRowId += 1;
  }
  return out;
}

function measureAppendBench(turnCount: number, appendCount: number): {
  elapsedMs: number;
  finalIndex: ThreadRowIndex;
  finalRows: ConversationRow[];
  initialIndex: ThreadRowIndex;
  initialRows: ConversationRow[];
} {
  const initialRows = makeLongThreadRows(turnCount);
  const initialIndex = getThreadRowIndex(initialRows);
  const startRowId = initialRows.at(-1)!.rowId + 1;
  const fullBatch = appendMixedTurnRows(initialRows, startRowId, turnCount, appendCount);

  // Pre-build immutable window arrays so the benchmark isolates indexing work rather than
  // measuring test-harness `[...rows, row]` array cloning across 500 steps.
  const stepWindows: ConversationRow[][] = [];
  let working = initialRows;
  for (let i = 0; i < appendCount; i += 1) {
    working = [...working, fullBatch[initialRows.length + i]!];
    stepWindows.push(working);
  }

  let currentIndex = initialIndex;
  const startedAt = performance.now();
  for (let i = 0; i < appendCount; i += 1) {
    currentIndex = getThreadRowIndex(stepWindows[i]!, currentIndex);
  }
  const elapsedMs = performance.now() - startedAt;
  assert.equal(isThreadRowIndexTip(currentIndex), true);
  assert.equal(
    getThreadRowIndexVersion(currentIndex),
    getThreadRowIndexVersion(initialIndex) + appendCount,
    "every append must advance the same lineage without full rebuilds or map copies",
  );
  return {
    elapsedMs,
    finalIndex: currentIndex,
    finalRows: stepWindows.at(-1)!,
    initialIndex,
    initialRows,
  };
}

test("ThreadRowIndex incremental appends are genuinely amortized O(1), preserve snapshot immutability, and match fresh rebuild", () => {
  // Warm up JIT cleanly before timing N=100 vs N=5,000 appends.
  measureAppendBench(35, 200);

  const small = measureAppendBench(17, 500); // ~102 initial rows + 500 mixed row appends
  const large = measureAppendBench(834, 500); // ~5,004 initial rows + 500 mixed row appends

  assert.ok(
    large.elapsedMs < 200,
    `500 mixed row appends on 5,004-row thread took ${large.elapsedMs.toFixed(2)}ms (expected < 200ms)`,
  );
  // 50x growth in thread size must remain O(1) per append (nowhere near 50x linear Map-copy cost).
  const scalingRatio = large.elapsedMs / Math.max(small.elapsedMs, 0.5);
  assert.ok(
    scalingRatio < 6,
    `expected O(1) scaling between N=100 (${small.elapsedMs.toFixed(2)}ms) and N=5000 (${large.elapsedMs.toFixed(2)}ms), got ratio ${scalingRatio.toFixed(2)}x`,
  );

  // Verify exact equivalence of the 5,504-row incremental index against an independent uncached full rebuild
  // (clone first row so threadRowIndexByFirstRow does not reuse the existing lineage).
  const freshRowsCopy = [{ ...large.finalRows[0]! }, ...large.finalRows.slice(1)];
  const freshExpected = getThreadRowIndex(freshRowsCopy);
  assertThreadRowIndexMatches(large.finalIndex, freshExpected, "5,504-row incremental vs fresh rebuild");

  // Verify React immutability: the pre-append snapshot captured 500 appends ago is untouched!
  const freshInitialExpected = getThreadRowIndex([{ ...large.initialRows[0]! }, ...large.initialRows.slice(1)]);
  assertThreadRowIndexMatches(
    large.initialIndex,
    freshInitialExpected,
    "historical snapshot remains immutable after 500 appends",
  );
  assert.equal(large.initialIndex.rowIndexById.size, large.initialRows.length);
  assert.equal(large.finalIndex.rowIndexById.size, large.finalRows.length);
});

test("createTranscriptViewRowsFilter and standalone transcriptViews callers use incremental O(1) indexing during streaming", () => {
  const baseRows = makeLongThreadRows(850); // 5,100 rows
  let currentSnap = makeSnapshotWithRows(baseRows);
  const filterSummary = createTranscriptViewRowsFilter();
  const filterThinking = createTranscriptViewRowsFilter();

  const initialSummary = filterSummary(currentSnap.rows.window, "summary");
  assert.equal(initialSummary.length, 850 * 3);
  const initialThinking = filterThinking(currentSnap.rows.window, "thinking");
  assert.equal(initialThinking.length, 850 * 5);

  // Append a new assistantText row and stream deltas in summary & thinking views.
  const nextRowId = baseRows.at(-1)!.rowId + 1;
  currentSnap = applyConversationDelta(currentSnap, {
    op: "row.appended",
    row: {
      kind: "assistantText",
      rowId: nextRowId,
      turnId: "turn_849",
      createdAt: 999_999,
      createdAtSeq: nextRowId,
      text: "Second final message",
      state: "streaming",
    },
  });
  const afterAppendSummary = filterSummary(currentSnap.rows.window, "summary");
  assert.equal(afterAppendSummary.at(-1)?.rowId, nextRowId);
  assert.equal(
    afterAppendSummary.some((row) => row.entityId === "asst_final_849"),
    false,
    "earlier assistantText in turn_849 replaced as latest assistant message",
  );

  // Also check standalone filterRowsForTranscriptView & turnsWithReasoningSummaries without explicit previousIndex.
  const standaloneSummary = filterRowsForTranscriptView(currentSnap.rows.window, "summary");
  assert.deepEqual(
    standaloneSummary.map((r) => r.rowId),
    afterAppendSummary.map((r) => r.rowId),
  );
  assert.equal(turnsWithReasoningSummaries(currentSnap.rows.window).size, 170);

  // Verify ThreadRenderUnitIndex incremental tail updates on renderUnits.
  const units0 = buildConversationTurnRenderUnits(baseRows);
  const unitIdx0 = getThreadRenderUnitIndex(units0);
  const units1 = buildConversationTurnRenderUnits(currentSnap.rows.window);
  const unitIdx1 = getThreadRenderUnitIndex(units1, unitIdx0);
  assert.equal(unitIdx1.unitIndexByRowId.get(nextRowId), units1.length - 1);
  assert.equal(unitIdx0.unitIndexByRowId.get(nextRowId), undefined);
});

test("ThreadRowIndex falls back cleanly to full rebuild on prefix mutation, interior upsert, truncation, reset, and branched forks", () => {
  const rows = makeLongThreadRows(50); // 300 rows
  const idx0 = getThreadRowIndex(rows);

  // 1. Interior row.upserted via applyConversationDelta must NOT serve stale toolCall status.
  const midTool = rows[153] as Extract<ConversationRow, { kind: "toolCall" }>;
  assert.equal(midTool.kind, "toolCall");
  const snap0 = makeSnapshotWithRows(rows);
  const snapUpserted = applyConversationDelta(snap0, {
    op: "row.upserted",
    row: { ...midTool, status: "error" },
  });
  const idxAfterUpsert = getThreadRowIndex(snapUpserted.rows.window, idx0);
  assert.equal(getToolCallRowById(idxAfterUpsert, midTool.toolCallId)?.status, "error");
  assert.equal(getToolCallRowById(idx0, midTool.toolCallId)?.status, "success");

  // 2. Manual prefix/middle replacement triggers full rebuild and matches ground truth.
  const replacedFirst = [{ ...rows[0]!, entityId: "hdr_0_edited" }, ...rows.slice(1)];
  const idxReplacedFirst = getThreadRowIndex(replacedFirst, idx0);
  assert.equal(getRowByEntityId(idxReplacedFirst, "hdr_0_edited")?.rowId, rows[0]!.rowId);
  assert.equal(getRowByEntityId(idxReplacedFirst, "hdr_0"), undefined);

  const replacedMid = [...rows];
  replacedMid[150] = { ...(rows[150] as Extract<ConversationRow, { kind: "turnHeader" }>), entityId: "hdr_mid_edited" };
  const idxReplacedMid = getThreadRowIndex(replacedMid, idx0);
  assert.equal(getRowByEntityId(idxReplacedMid, "hdr_mid_edited")?.rowId, rows[150]!.rowId);
  assert.equal(getRowByEntityId(idxReplacedMid, rows[150]!.entityId!), undefined);

  // 3. Truncation / row.removed rewind rebuilds cleanly and drops removed rows.
  const snapRewound = applyConversationDelta(snap0, { op: "row.removed", fromRowId: rows[60]!.rowId });
  const idxRewound = getThreadRowIndex(snapRewound.rows.window, idx0);
  assert.equal(idxRewound.rowIndexById.size, 60);
  assert.equal(getRowById(idxRewound, rows[60]!.rowId), undefined);

  // 4. Empty / session reset falls back cleanly with zero cross-session bleed.
  const emptyIdx = getThreadRowIndex([], idx0);
  assert.equal(emptyIdx.rowIndexById.size, 0);
  const otherThreadRows = makeLongThreadRows(5).map((r) => ({ ...r, rowId: r.rowId + 90_000, entityId: `other_${r.rowId}` }));
  const otherIdx = getThreadRowIndex(otherThreadRows, idx0);
  assert.equal(otherIdx.rowIndexById.size, otherThreadRows.length);
  assert.equal(getRowByEntityId(otherIdx, "usr_0"), undefined);

  // 5. Branched fork extending the exact same prior snapshot twice keeps both branches isolated.
  const baseSmall = makeLongThreadRows(5);
  const forkBaseIdx = getThreadRowIndex(baseSmall);
  const branchARows: ConversationRow[] = [
    ...baseSmall,
    {
      kind: "assistantText",
      rowId: 9001,
      turnId: "turn_4",
      entityId: "branch_a",
      createdAt: 200_001,
      createdAtSeq: 9001,
      text: "Branch A",
      state: "complete",
    },
  ];
  const branchBRows: ConversationRow[] = [
    ...baseSmall,
    {
      kind: "assistantText",
      rowId: 9002,
      turnId: "turn_4",
      entityId: "branch_b",
      createdAt: 200_002,
      createdAtSeq: 9002,
      text: "Branch B",
      state: "complete",
    },
  ];
  const branchAIdx = getThreadRowIndex(branchARows, forkBaseIdx);
  const branchBIdx = getThreadRowIndex(branchBRows, forkBaseIdx);
  assert.equal(getRowByEntityId(branchAIdx, "branch_b"), undefined);
  assert.equal(getRowByEntityId(branchBIdx, "branch_a"), undefined);
  assert.equal(branchAIdx.lastAssistantTextRowIdByTurn.get("turn_4"), 9001);
  assert.equal(branchBIdx.lastAssistantTextRowIdByTurn.get("turn_4"), 9002);
});
