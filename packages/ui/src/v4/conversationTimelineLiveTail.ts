import type { ConversationTurnRenderUnit } from "@/v4/conversationTurnRenderUnits.js";
import { hasInteractiveAnswerFence } from "@/visualization/interactiveAnswerIdentity.js";

interface ConversationTimelineLiveTailSplit {
  virtualizedUnits: readonly ConversationTurnRenderUnit[];
  liveUnit: ConversationTurnRenderUnit | null;
  liveUnitIndex: number | null;
}

/**
 * A running turn kept in the absolutely positioned virtual list makes the raw text DOM taller first,
 * and ResizeObserver then fills totalSize/scrollTop, causing the round ChatLoading to jump back.
 * Keep only the latest running or native-interactive turn in the normal-flow tail. An interactive
 * turn stays in the same parent when it ends, preserving mounted controls and focus. A newer turn
 * moves it into virtual history; retention is always bounded to one latest turn.
 */
export function splitConversationTimelineLiveTail(
  units: readonly ConversationTurnRenderUnit[],
): ConversationTimelineLiveTailSplit {
  const liveUnitIndex = units.length - 1;
  const liveUnit = units[liveUnitIndex];
  // Match the Markdown renderer's native-answer fence detection. This changes placement only;
  // validation and interactive authority remain with the assistant-scoped renderer.
  const hasInteractiveAnswer = liveUnit?.assistantTextRows.some((row) =>
    hasInteractiveAnswerFence(row.text),
  );
  if (!liveUnit || (!liveUnit.isRunning && !hasInteractiveAnswer)) {
    return { virtualizedUnits: units, liveUnit: null, liveUnitIndex: null };
  }
  return {
    virtualizedUnits: units.slice(0, liveUnitIndex),
    liveUnit,
    liveUnitIndex,
  };
}
