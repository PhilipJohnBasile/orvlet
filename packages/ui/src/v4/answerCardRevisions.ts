// Resolves AnswerCard revisions across a session's rows (specs/intelligent-answers.md, "Card state
// across restarts and in-place revision"). A patch row is applied to the latest version of the card it
// names; a refused patch leaves that version untouched. Pure.
import { createContext, useContext, useMemo } from "react";
import { ANSWER_CARD_TOOL_NAME, answerCardFromToolInput, answerCardPatchFromToolInput, answerCardSource } from "@orvlet/shared/answer-card-tool";
import { applyAnswerCardPatch, parseAnswerCardPatch } from "@orvlet/shared/answer-cards/revision";
import type { ConversationRow } from "@orvlet/shared/orvlet-protocol-v4";
import { parseInteractiveAnswer } from "@/visualization/interactiveAnswer.js";

export interface ResolvedAnswerCard {
  /** The card to show, or null when the patch was refused or its card is not loaded. */
  card: Record<string, unknown> | null;
  /** The row of the first version; its row ID keys the card's local state across revisions. */
  rootRowId: number;
  /** The row of the version this one replaced, for the "previous version" link. */
  previousRowId?: number;
  /** The card of that previous version, whose local values a revision keeps. */
  previousCard?: Record<string, unknown>;
  revision: number;
  refusal?: { path: string; message: string };
}

export type AnswerCardRevisions = ReadonlyMap<number, ResolvedAnswerCard>;

export function resolveAnswerCardRevisions(rows: readonly ConversationRow[]): AnswerCardRevisions {
  const resolved = new Map<number, ResolvedAnswerCard>();
  const latest = new Map<string, { card: Record<string, unknown>; rowId: number; rootRowId: number; revision: number }>();
  for (const row of rows) {
    if (row.kind !== "toolCall" || row.toolName !== ANSWER_CARD_TOOL_NAME) continue;
    if (row.status === "error" || row.status === "cancelled" || row.status === "inputStreaming") continue;
    const card = answerCardFromToolInput(row.input);
    if (card) {
      if (typeof card.id === "string") latest.set(card.id, { card, rowId: row.rowId, rootRowId: row.rowId, revision: 1 });
      resolved.set(row.rowId, { card, rootRowId: row.rowId, revision: 1 });
      continue;
    }
    const raw = answerCardPatchFromToolInput(row.input);
    if (raw === null) continue;
    const parsed = parseAnswerCardPatch(raw);
    if (!parsed.ok) {
      resolved.set(row.rowId, { card: null, rootRowId: row.rowId, revision: 1, refusal: { path: parsed.path, message: parsed.message } });
      continue;
    }
    const previous = latest.get(parsed.patch.card);
    if (!previous) {
      resolved.set(row.rowId, { card: null, rootRowId: row.rowId, revision: 1, refusal: { path: "patch.card", message: `no card ${JSON.stringify(parsed.patch.card)} is loaded before this call` } });
      continue;
    }
    const applied = applyAnswerCardPatch(previous.card, parsed.patch);
    let refusal: { path: string; message: string } | undefined = applied.ok ? undefined : { path: applied.path, message: applied.message };
    if (applied.ok) {
      const shown = parseInteractiveAnswer(answerCardSource(applied.card));
      if (shown.components.length === 0 || shown.errors.length > 0)
        refusal = { path: "card", message: shown.errors[0] ?? "the revised card is not valid" };
    }
    if (refusal || !applied.ok) {
      resolved.set(row.rowId, { card: null, rootRowId: previous.rootRowId, previousRowId: previous.rowId, revision: previous.revision, refusal });
      continue;
    }
    const revision = previous.revision + 1;
    latest.set(parsed.patch.card, { card: applied.card, rowId: row.rowId, rootRowId: previous.rootRowId, revision });
    resolved.set(row.rowId, { card: applied.card, rootRowId: previous.rootRowId, previousRowId: previous.rowId, previousCard: previous.card, revision });
  }
  return resolved;
}

export const AnswerCardRevisionContext = createContext<AnswerCardRevisions | null>(null);

export function useAnswerCardRevisions(rows: readonly ConversationRow[]): AnswerCardRevisions {
  return useMemo(() => resolveAnswerCardRevisions(rows), [rows]);
}

export function useResolvedAnswerCard(rowId: number): ResolvedAnswerCard | undefined {
  return useContext(AnswerCardRevisionContext)?.get(rowId);
}
