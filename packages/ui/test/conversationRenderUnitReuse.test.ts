// Long transcripts: finished turns keep their render units across the running turn's clock ticks and
// streaming deltas, so their memoized rows do not re-render every second.
// Run: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/conversationRenderUnitReuse.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import type { ConversationRow } from "@orvlet/shared/orvlet-protocol-v4";
import {
  buildConversationTurnRenderUnits,
} from "../src/v4/conversationTurnRenderUnits.js";
import { createConversationTurnRenderUnitsBuilder } from "../src/v4/conversationTurnRenderUnitsCache.js";
import { buildLongTranscriptRows } from "./fixtures/longTranscriptRows.js";

const LATER = Date.UTC(2027, 0, 1);

function appendToLastRow(rows: readonly ConversationRow[], text: string): ConversationRow[] {
  const next = [...rows];
  const last = next.at(-1)!;
  next[next.length - 1] = { ...last, inputText: `${(last as { inputText: string }).inputText}${text}` } as ConversationRow;
  return next;
}

test("finished turns keep their unit objects across clock ticks and deltas", () => {
  const build = createConversationTurnRenderUnitsBuilder();
  let rows = buildLongTranscriptRows(50);
  const first = build(rows, { nowMs: LATER + 1_000, sessionPhase: "running" });
  const tick = build(rows, { nowMs: LATER + 2_000, sessionPhase: "running" });
  assert.equal(tick.length, first.length);
  for (let index = 0; index < first.length - 1; index += 1) {
    assert.equal(tick[index], first[index], `turn ${index} was rebuilt on a clock tick`);
  }
  assert.notEqual(tick.at(-1), first.at(-1), "the running turn follows the clock");
  assert.notEqual(tick.at(-1)?.workStatus?.durationMs, first.at(-1)?.workStatus?.durationMs);

  rows = appendToLastRow(rows, "x");
  const delta = build(rows, { nowMs: LATER + 2_000, sessionPhase: "running" });
  for (let index = 0; index < first.length - 1; index += 1) assert.equal(delta[index], first[index]);
  assert.notEqual(delta.at(-1), tick.at(-1), "the running turn follows its rows");
});

test("the cached builder gives the same units as a fresh build", () => {
  const build = createConversationTurnRenderUnitsBuilder();
  let rows = buildLongTranscriptRows(20);
  const check = (options: Parameters<typeof buildConversationTurnRenderUnits>[1]) =>
    assert.deepEqual(build(rows, options), buildConversationTurnRenderUnits(rows, options));
  check({ nowMs: LATER + 1_000, sessionPhase: "running" });
  check({ nowMs: LATER + 5_000, sessionPhase: "running" });
  rows = appendToLastRow(rows, "more");
  check({ nowMs: LATER + 5_000, sessionPhase: "running" });
  // The running turn finishes and a new one starts: the previous last turn is no longer last.
  const finished = rows.map((row) =>
    row.kind === "turnHeader" && row.state === "running" ? ({ ...row, state: "completedSuccess", activeMs: 10 } as ConversationRow) : row,
  );
  rows = finished;
  check({ nowMs: LATER + 6_000, sessionPhase: "completedSuccess" });
  const nextTurn = buildLongTranscriptRows(0).map(
    (row) => ({ ...row, rowId: row.rowId + 10_000, turnId: "turn-next" }) as ConversationRow,
  );
  rows = [...rows, ...nextTurn];
  check({ nowMs: LATER + 7_000, sessionPhase: "running" });
  // A different session phase (interrupted) opens abnormal history everywhere.
  check({ nowMs: LATER + 7_000, sessionPhase: "completedInterrupted" });
  // Older history loaded in front keeps the later units correct.
  rows = rows.slice(30);
  check({ nowMs: LATER + 8_000, sessionPhase: "running" });
});
