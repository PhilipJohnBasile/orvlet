import { SelectionActionMenu } from "@/v4/SelectionActionMenu.js";
import { useTextSelection } from "@/hooks/useTextSelection.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { quickQuoteEnabledFor } from "@orvlet/shared";
import { useCallback, useEffect, useRef, type RefObject } from "react";
import type { ConversationRow } from "@orvlet/shared/orvlet-protocol-v4";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { selectionOwner, selectionWithinOneTree } from "@/lib/selectionRangeContent.js";
import { measureConversationSelection } from "@/lib/htmlPasteToMarkdown.js";
import {
  CONVERSATION_SELECTION_MAX_TEXT_LENGTH,
  createConversationSelectionReference,
  type ConversationSelectionContentType,
  type ConversationSelectionReference,
} from "@/lib/conversationSelectionReference.js";
import {
  guardConversationSelectionCandidate,
  hasExcludedConversationSelectionEndpoint,
} from "@/lib/conversationSelectionGuard.js";

interface TooltipState {
  center: number;
  bottom: number;
  top: number;
  reference?: ConversationSelectionReference;
  /** The selection's Markdown for Quote in reply (row 1680); absent when it holds no formatting. */
  quoteMarkdown?: string;
  error?: "single";
}

const SELECTABLE_SELECTOR = "[data-conversation-selectable]";

function contentTypeForRow(row: ConversationRow): ConversationSelectionContentType | null {
  if (row.kind === "userInput") return "user";
  if (row.kind === "assistantText") return "assistant";
  if (row.kind === "reasoning") return "reasoning";
  if (row.kind === "toolCall") return "tool";
  return null;
}

export function ConversationSelectionTooltip({
  rootRef,
  rows,
  sourceSessionId,
  enabled,
  sideActionDisabled,
  onAddToCurrentTask,
  onAskInSideChat,
  onQuoteInReply,
  onTranslate,
  onCite,
}: {
  rootRef: RefObject<HTMLDivElement | null>;
  rows: readonly ConversationRow[];
  sourceSessionId: string;
  enabled: boolean;
  sideActionDisabled?: boolean;
  onAddToCurrentTask: (reference: ConversationSelectionReference) => void;
  onAskInSideChat: (reference: ConversationSelectionReference) => void;
  onQuoteInReply?: (reference: ConversationSelectionReference, quoteMarkdown?: string) => void;
  onTranslate?: (reference: ConversationSelectionReference) => void;
  onCite?: (reference: ConversationSelectionReference) => void;
}) {
  const { intl } = useOrvletIntl();
  const { settings } = useSettings();
  const surfaceEnabled = quickQuoteEnabledFor(settings?.quickQuoteSurfaces, "conversation");
  const rowsRef = useRef(rows);
  rowsRef.current = rows;
  const inspectSelection = useCallback((): TooltipState | null => {
    if (!enabled) return null;
    const root = rootRef.current;
    const selection = window.getSelection();
    const range = selection && selectionWithinOneTree(selection);
    if (!root || !selection || !range) return null;
    const startElement = selectionOwner(range.startContainer);
    const endElement = selectionOwner(range.endContainer);
    const startRow = startElement?.closest<HTMLElement>("[data-row-id]");
    const endRow = endElement?.closest<HTMLElement>("[data-row-id]");
    if (!startRow || !endRow) return null;
    // For normal Markdown, when the selection reaches a table cell, Range.cloneContents() sets the DOM in order
    // The select-none table toolbar button is cloned along with it; without this check, legitimate original text would be wrongly treated as a control region
    // Selection ends; crossed rows / selectable regions are refused independently by the guard below.
    const excluded = hasExcludedConversationSelectionEndpoint(startElement, endElement);
    const startContent = startElement?.closest(SELECTABLE_SELECTOR);
    const endContent = endElement?.closest(SELECTABLE_SELECTOR);
    const rowId = Number(startRow.dataset.rowId);
    const row = rowsRef.current.find((candidate) => candidate.rowId === rowId);
    const contentType = row ? contentTypeForRow(row) : null;
    const raw = selection.toString().trim();
    const projection = measureConversationSelection(range, raw, CONVERSATION_SELECTION_MAX_TEXT_LENGTH);
    if (!projection) return null;
    const rect = range.getBoundingClientRect();
    const guardResult = guardConversationSelectionCandidate({
      enabled,
      sameRow: startRow === endRow,
      insideTimeline: root.contains(startRow),
      excluded,
      sameSelectableRegion: Boolean(
        startContent && startContent === endContent && startRow.contains(startContent),
      ),
      supportedContent: contentType !== null,
      text: projection === "limit" ? (raw || " ") : projection.text,
      hasLayout: rect.width > 0 || rect.height > 0,
    });
    if (guardResult === "ineligible" || !contentType) return null;
    const position = {
      center: rect.left + rect.width / 2,
      top: rect.top,
      bottom: rect.bottom,
    };
    if (guardResult === "single-limit" || projection === "limit") return { ...position, error: "single" };
    const { quoteMarkdown } = projection;
    return {
      ...position,
      ...(quoteMarkdown ? { quoteMarkdown } : {}),
      reference: createConversationSelectionReference({
        sourceSessionId,
        sourceRowId: rowId,
        contentType,
        text: projection.text,
      }),
    };
  }, [enabled, rootRef, sourceSessionId]);
  const { state, close } = useTextSelection({
    rootRef,
    enabled: enabled && surfaceEnabled,
    inspect: inspectSelection,
    scopeKey: sourceSessionId,
  });

  const selectedText = state?.reference?.text;
  useEffect(() => {
    if (!selectedText) return;
    // The row's copy-on-select: selecting text in the transcript puts it on the clipboard.
    void navigator.clipboard?.writeText(selectedText).catch(() => undefined);
  }, [selectedText]);

  if (!state) return null;
  return (
    <SelectionActionMenu
      center={state.center}
      top={state.top}
      bottom={state.bottom}
      singleLimit={Boolean(state.error)}
      sideActionDisabled={sideActionDisabled}
      sideDisabledTitle={intl.formatMessage({ id: "chat.selections.sideBlocked" })}
      onAddToCurrentTask={() => {
        if (state.reference) onAddToCurrentTask(state.reference);
        close();
      }}
      onAskInSideChat={() => {
        if (state.reference) onAskInSideChat(state.reference);
        close();
      }}
      onQuoteInReply={
        onQuoteInReply
          ? () => {
              if (state.reference) onQuoteInReply(state.reference, state.quoteMarkdown);
              close();
            }
          : undefined
      }
      onCite={
        onCite
          ? () => {
              if (state.reference) onCite(state.reference);
              close();
            }
          : undefined
      }
      onTranslate={
        onTranslate
          ? () => {
              if (state.reference) onTranslate(state.reference);
              close();
            }
          : undefined
      }
    />
  );
}
