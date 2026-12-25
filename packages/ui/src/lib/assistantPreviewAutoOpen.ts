// Automatic previews (specs/conversation-preview-cards.md, "Automatic previews", row 1796): which
// files a finished task opens by itself in the preview pane. A document (.docx), spreadsheet
// (.xlsx), slide deck (.pptx) or PDF the task's final reply names and the Host confirmed exists.
import { getAssistantPreviewCardsValidationSignature } from "@/lib/assistantPreviewCardValidation.js";
import type { AssistantPreviewCard, AssistantPreviewCardsAutoOpenRequest } from "@/lib/assistantPreviewCards.js";
import type { CodeViewerSource } from "@/lib/codeViewer.js";

/** The kinds Automatic previews opens: document, spreadsheet, slide deck and PDF. */
export const AUTO_PREVIEW_FILE_KINDS = ["docx", "xlsx", "pptx", "pdf"] as const;
export type AutoPreviewFileKind = (typeof AUTO_PREVIEW_FILE_KINDS)[number];

export function isAutoPreviewCard(
  card: AssistantPreviewCard,
): card is Extract<AssistantPreviewCard, { type: "file" }> {
  return card.type === "file" && (AUTO_PREVIEW_FILE_KINDS as readonly string[]).includes(card.kind);
}

export interface AutoPreviewScope {
  workspacePath?: string;
  workspaceIdentity?: string;
  workspaceRemoteSessionId?: string;
}

function fileSource(card: Extract<AssistantPreviewCard, { type: "file" }>, scope: AutoPreviewScope): CodeViewerSource {
  return {
    type: "file",
    title: card.title,
    path: card.path,
    ...(scope.workspacePath ? { workspacePath: scope.workspacePath } : {}),
    ...(scope.workspaceIdentity ? { workspaceIdentity: scope.workspaceIdentity } : {}),
    ...(scope.workspaceRemoteSessionId ? { workspaceRemoteSessionId: scope.workspaceRemoteSessionId } : {}),
  };
}

/**
 * The one-time open request for a completed turn's visible cards, or null when Automatic previews is
 * off or the turn produced no previewable document. The key includes the final card signature, so a
 * late stat result is a new request and a consumed one is not repeated.
 */
export function buildAutoPreviewOpenRequest(
  visibleCards: readonly AssistantPreviewCard[],
  baseKey: string,
  scope: AutoPreviewScope,
  enabled: boolean,
): AssistantPreviewCardsAutoOpenRequest | null {
  if (!enabled) return null;
  const cards = visibleCards.filter(isAutoPreviewCard);
  if (cards.length === 0) return null;
  return {
    key: JSON.stringify([baseKey, getAssistantPreviewCardsValidationSignature(cards)]),
    sources: cards.map((card) => fileSource(card, scope)),
  };
}
