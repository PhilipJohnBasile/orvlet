// An AnswerCard tool call shown as the native card it carries (specs/intelligent-answers.md,
// "Constrained card generation"). The tool input is the card record; it renders through the same
// strict parser and interaction owner as an `orvlet-ui` line, in the same assistant scope. A refused
// call (status error) keeps the ordinary tool row, so the reason stays visible.
import { memo, useMemo } from "react";
import { ANSWER_CARD_TOOL_NAME, answerCardFromToolInput, answerCardPatchFromToolInput, answerCardSource } from "@orvlet/shared/answer-card-tool";
import type { ToolCallRow } from "@orvlet/shared/orvlet-protocol-v4";
import { HtmlWidgetScopeContext } from "@/visualization/HtmlWidgetBlock.js";
import { InteractiveAnswerBlock } from "@/visualization/InteractiveAnswerBlock.js";
import type { ConversationRowRenderContext } from "./conversationRowContext.js";
import { useResolvedAnswerCard } from "./answerCardRevisions.js";

/**
 * Whether the row is an AnswerCard call the card view draws: refused, cancelled or card-less calls
 * keep the ordinary tool row, and so does a row without an assistant scope.
 */
export function isAnswerCardRow(row: ToolCallRow, context: Pick<ConversationRowRenderContext, "sessionId">): boolean {
  if (row.toolName !== ANSWER_CARD_TOOL_NAME || !context.sessionId) return false;
  // A refused patch is drawn as the refusal line (with the field path from the tool error), not as a
  // generic successful card row; a cancelled call keeps the ordinary tool row.
  if (row.status === "error") return answerCardPatchFromToolInput(row.input) !== null;
  if (row.status === "cancelled") return false;
  if (answerCardPatchFromToolInput(row.input) !== null) return true;
  return row.status !== "success" || answerCardFromToolInput(row.input) !== null;
}

function scrollToRow(rowId: number) {
  document.querySelector(`[data-row-id="${rowId}"]`)?.scrollIntoView({ block: "center" });
}

export const AnswerCardToolRow = memo(function AnswerCardToolRow({
  row,
  context,
}: {
  row: ToolCallRow;
  context: ConversationRowRenderContext;
}) {
  const resolved = useResolvedAnswerCard(row.rowId);
  const isPatch = answerCardPatchFromToolInput(row.input) !== null;
  const workspaceKey = context.workspaceIdentity?.trim() || context.workspacePath;
  const scope = useMemo(
    () =>
      context.sessionId
        ? {
            workspaceKey,
            taskId: context.sessionId,
            responseKey: String(resolved?.rootRowId ?? row.rowId),
            workspacePath: context.workspacePath,
            ...(context.workspaceIdentity?.trim() ? { workspaceIdentity: context.workspaceIdentity.trim() } : {}),
            ...(context.workspaceRemoteSessionId ? { workspaceRemoteSessionId: context.workspaceRemoteSessionId } : {}),
          }
        : null,
    [context.sessionId, workspaceKey, row.rowId, resolved?.rootRowId, context.workspacePath, context.workspaceIdentity, context.workspaceRemoteSessionId],
  );
  const card = row.status === "inputStreaming" ? null : isPatch ? (resolved?.card ?? null) : answerCardFromToolInput(row.input);
  const source = card ? answerCardSource(card) : "";
  if (!scope) return null;
  if (isPatch && row.status !== "inputStreaming" && !card) {
    const message = resolved?.refusal
      ? `${resolved.refusal.path}: ${resolved.refusal.message}. The earlier card is unchanged.`
      : row.status === "error" && row.error?.message
        ? `${row.error.message} The earlier card is unchanged.`
        : "The earlier card is not loaded, so this revision cannot be shown.";
    return (
      <div data-testid="answer-card-revision-refused" role="status" className="w-full text-ui-caption text-foreground-subtle">
        Card revision not applied. {message}
        {resolved?.previousRowId !== undefined ? (
          <button type="button" className="ml-2 underline" onClick={() => scrollToRow(resolved.previousRowId!)}>Show the card</button>
        ) : null}
      </div>
    );
  }
  return (
    <div data-testid="answer-card-tool-row" data-tool-call-id={row.toolCallId} className="w-full text-ui-base">
      {resolved?.previousRowId !== undefined && card ? (
        <div data-testid="answer-card-revision-marker" className="flex items-center gap-2 text-ui-xs text-foreground-subtle">
          <span>Revision {resolved.revision}</span>
          <button type="button" className="underline" onClick={() => scrollToRow(resolved.previousRowId!)}>Previous version</button>
        </div>
      ) : null}
      <HtmlWidgetScopeContext.Provider value={scope}>
        <InteractiveAnswerBlock
          source={source}
          streaming={card === null}
          inheritFromSource={resolved?.previousCard ? answerCardSource(resolved.previousCard) : undefined}
          theme={context.theme}
          scopeKey={JSON.stringify([scope.workspaceKey, scope.taskId, scope.responseKey])}
          refusalAttribution={
            context.modelSelectionView?.effectiveSelection
              ? {
                  model: context.modelSelectionView.effectiveSelection.modelId,
                  profile: context.modelSelectionView.effectiveSelection.providerId,
                }
              : undefined
          }
        />
      </HtmlWidgetScopeContext.Provider>
    </div>
  );
});
