// Selection handlers for SessionPane (extracted from SessionPane.tsx, row 3494).
// Each handler only forwards the selection to the current task's composer or
// selection store; no pane state is read or written.
import { useCallback } from "react";
import { buildQuickQuotePrompt, localeLanguageName } from "@orvlet/shared";
import { toast } from "@/components/ui/toast.js";
import {
  dispatchConversationSelectionAdd,
  type ConversationSelectionReference,
} from "@/lib/conversationSelectionReference.js";
import { dispatchComposerAppend, dispatchComposerCite, dispatchComposerQuote } from "@/v4/composer/composerQuoteInsert.js";

export interface SessionPaneSelectionHandlersInput {
  sessionId: string | null;
  workspaceKey: string;
  workspacePath: string;
  locale: string;
}

export function useSessionPaneSelectionHandlers({
  sessionId,
  workspaceKey,
  workspacePath,
  locale,
}: SessionPaneSelectionHandlersInput) {
  const handleAddSelectionToCurrentTask = useCallback(
    (reference: ConversationSelectionReference) => {
      if (!sessionId) return;
      dispatchConversationSelectionAdd({
        targetSessionId: sessionId,
        workspaceKey,
        reference,
      });
    },
    [sessionId, workspaceKey],
  );
  // Row 1680: quote the selection into this task's composer (nothing is sent).
  const handleQuoteSelectionInReply = useCallback(
    (reference: ConversationSelectionReference, quoteMarkdown?: string) => {
      if (!sessionId || reference.contentType === "markdown") return;
      // The selection's own Markdown when it held formatting, else its plain text (row 1680).
      const text = quoteMarkdown ?? reference.text;
      if (!dispatchComposerQuote({ targetSessionId: sessionId, workspaceKey, text, sourceRowId: reference.sourceRowId })) {
        toast("Open this task's composer to quote the selection.");
      }
    },
    [sessionId, workspaceKey],
  );
  // Row 3138: cite the selected words as a chip in this task's composer (nothing is sent).
  const handleCiteSelection = useCallback(
    (reference: ConversationSelectionReference) => {
      if (!sessionId || reference.contentType === "markdown") return;
      if (!dispatchComposerCite({ targetSessionId: sessionId, workspaceKey, workspacePath, text: reference.text, sourceRowId: reference.sourceRowId })) {
        toast("Open this task's composer to cite the selection.");
      }
    },
    [sessionId, workspaceKey, workspacePath],
  );
  // Row 2675: append a translation request for the selection to this task's composer.
  const handleTranslateSelection = useCallback(
    (reference: ConversationSelectionReference) => {
      if (!sessionId) return;
      const language = localeLanguageName(locale);
      if (
        !dispatchComposerAppend({
          targetSessionId: sessionId,
          workspaceKey,
          markdown: buildQuickQuotePrompt(reference.text, language),
        })
      ) {
        toast("Open this task's composer to translate the selection.");
      }
    },
    [locale, sessionId, workspaceKey],
  );
  return {
    handleAddSelectionToCurrentTask,
    handleQuoteSelectionInReply,
    handleCiteSelection,
    handleTranslateSelection,
  };
}
