// "Before compaction" checkpoints (specs/checkpoints.md, "Before a compaction"). Pure: finds the
// compactions of the active branch and the conversation to keep to go back to just before one.

import type { MessageWithParts } from "@orvlet/contracts";

import {
  conversationKeepForTurn,
  type ConversationMessageRef,
  type ConversationTurn,
} from "./checkpoint-tree-plan.js";

export interface CompactionPoint {
  boundaryId: string;
  /** Index of the first active message that belongs to the compaction. */
  index: number;
  createdAt: number;
  trigger: string;
  tokensBefore?: number;
  tokensAfter?: number;
  /** The turn the conversation goes back to (`null` = before the first turn). */
  targetTurn: ConversationTurn | null;
  /** The turn in which the compaction appears in the list. */
  listedAfterTurn: ConversationTurn | null;
}

interface CompactionPartLike {
  type: string;
  operationId?: string;
  compactBoundary?: {
    boundaryId?: string;
    trigger?: string;
    turnId?: string;
    preCompactTokenCount?: number;
    truePostCompactTokenCount?: number;
    postCompactTokenCount?: number;
  };
  timeline?: { operationId?: string };
}

function partOperationId(part: CompactionPartLike): string | undefined {
  return part.operationId ?? part.timeline?.operationId;
}

export function findCompactionPoints(
  activeMessages: readonly MessageWithParts[],
  turns: readonly ConversationTurn[],
): CompactionPoint[] {
  const points: CompactionPoint[] = [];
  const indexById = new Map(activeMessages.map((message, index) => [String(message.info.id), index]));
  activeMessages.forEach((message, index) => {
    for (const rawPart of message.parts) {
      const part = rawPart as unknown as CompactionPartLike;
      if (part.type !== "compaction" || !part.compactBoundary?.boundaryId) continue;
      const boundary = part.compactBoundary;
      const operationId = part.operationId;
      // The timeline row of the same operation is written when the compaction starts, before the summary.
      let first = index;
      if (operationId) {
        activeMessages.forEach((candidate, candidateIndex) => {
          if (candidateIndex >= first) return;
          if (candidate.parts.some((candidatePart) => partOperationId(candidatePart as unknown as CompactionPartLike) === operationId)) {
            first = candidateIndex;
          }
        });
      }
      const containing = [...turns].reverse().find((turn) => (indexById.get(turn.userMessageId) ?? Infinity) < first) ?? null;
      const interruptedTurn =
        containing && boundary.turnId && containing.turnId && containing.turnId === String(boundary.turnId);
      const targetTurn = interruptedTurn
        ? (turns[turns.indexOf(containing) - 1] ?? null)
        : containing;
      points.push({
        boundaryId: boundary.boundaryId!,
        index: first,
        createdAt: activeMessages[first]!.info.time.created,
        trigger: boundary.trigger ?? "auto",
        ...(boundary.preCompactTokenCount !== undefined ? { tokensBefore: boundary.preCompactTokenCount } : {}),
        ...((boundary.truePostCompactTokenCount ?? boundary.postCompactTokenCount) !== undefined
          ? { tokensAfter: boundary.truePostCompactTokenCount ?? boundary.postCompactTokenCount }
          : {}),
        targetTurn,
        listedAfterTurn: containing,
      });
    }
  });
  return points;
}

/** Active message ids to keep to go back to just before the compaction. */
export function conversationKeepBeforeCompaction(
  active: readonly ConversationMessageRef[],
  point: CompactionPoint,
): string[] {
  const keep = conversationKeepForTurn(active, point.targetTurn?.userMessageId ?? null) ?? [];
  const allowed = new Set(active.slice(0, point.index).map((message) => message.id));
  return keep.filter((id) => allowed.has(id));
}
