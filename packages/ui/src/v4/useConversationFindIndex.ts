import { useEffect, useMemo, useReducer } from "react";
import type { ToolCallRow } from "@orvlet/shared/orvlet-protocol-v4";
import {
  buildConversationFindIndex,
  foldTypographicQuotes,
  hasToolCallFindText,
  serializeFindMatchKey,
  toolCallFindText,
  type ConversationFindMatch,
} from "./conversationFindIndex.js";
import type { ConversationTurnRenderUnit } from "./conversationTurnRenderUnits.js";

type Units = readonly ConversationTurnRenderUnit[];
const SLICE_MS = 6;

/** The projection is independent of the query. Typing more characters can share the work. */
export function usePendingFindTools(units: Units, enabled: boolean) {
  const [revision, ready] = useReducer((value: number) => value + 1, 0);
  const pending = useMemo(() => {
    const tools: ToolCallRow[] = [];
    if (enabled) {
      for (const unit of units) {
        for (const row of unit.renderRows) {
          if (row.kind === "toolCall" && !hasToolCallFindText(row)) tools.push(row);
        }
      }
    }
    return tools;
  }, [units, enabled, revision]);

  // A single new row in a live turn must not interrupt the current selection.
  const defer = pending.length > 1 || (pending.length === 1 && !units.some(
    (unit) => unit.isRunning && unit.renderRows.includes(pending[0]!),
  ));
  useEffect(() => {
    if (!defer) return;
    let at = 0;
    function prepare() {
      const deadline = performance.now() + SLICE_MS;
      do {
        toolCallFindText(pending[at++]!);
      } while (at < pending.length && performance.now() < deadline);
      if (at < pending.length) timer = window.setTimeout(prepare, 0);
      else ready();
    }
    let timer = window.setTimeout(prepare, 0);
    return () => window.clearTimeout(timer);
  }, [defer, pending]);
  return defer;
}

/** Reuse stable turn indexes during streaming, scoped to the current query and immutable units. */
export function useConversationFindIndex(
  units: Units, query: string, projectAssistantCodeComments: boolean, pending: boolean,
  selectedToolRowId?: number,
) {
  const normalized = foldTypographicQuotes(query.trim()).toLocaleLowerCase();
  const cache = useMemo(() => ({
    normalized,
    projectAssistantCodeComments,
    turns: new WeakMap<ConversationTurnRenderUnit, ReturnType<typeof buildConversationFindIndex>>(),
  }), [normalized, projectAssistantCodeComments]);
  return useMemo(() => {
    if (!cache.normalized) return buildConversationFindIndex([], "");
    const matches: ConversationFindMatch[] = [];
    const firstMatchByRow = new Map<string, number>();
    let loadedRowCount = 0;
    units.forEach((unit, unitIndex) => {
      let section = unit.isRunning ? undefined : cache.turns.get(unit);
      if (!section) {
        // Keep ready results, including earlier rows in the same turn. Never cache a partial index.
        const ready = pending
          ? unit.renderRows.filter((row) => row.kind !== "toolCall" || row.rowId === selectedToolRowId || hasToolCallFindText(row))
          : unit.renderRows;
        const complete = ready.length === unit.renderRows.length;
        section = buildConversationFindIndex([complete ? unit : { ...unit, renderRows: ready }], cache.normalized, {
          projectAssistantCodeComments: cache.projectAssistantCodeComments,
        });
        if (complete && !unit.isRunning) cache.turns.set(unit, section);
      }
      loadedRowCount += section.loadedRowCount;
      for (const match of section.matches) {
        const globalIndex = matches.length;
        if (match.rowMatchIndex === 0) firstMatchByRow.set(serializeFindMatchKey(match), globalIndex);
        matches.push({ ...match, globalIndex, unitIndex });
      }
    });
    return { query: cache.normalized, matches, matchCount: matches.length, loadedRowCount, firstMatchByRow };
  }, [cache, units, pending, selectedToolRowId]);
}
