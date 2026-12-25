import { createPortal } from "react-dom";
import type { ConversationFindMatch } from "./conversationFindIndex.js";

const CONTEXT_CHARS = 72;

/** Only indexed, already masked text. Never open a file or load an omitted result to show a hit. */
export function renderConversationFindToolExcerpt(match: ConversationFindMatch, card: HTMLElement) {
  const { sourceText, start, end } = match;
  const left = Math.max(start - CONTEXT_CHARS, 0);
  const right = Math.min(end + CONTEXT_CHARS, sourceText.length);
  return createPortal(
    <div
      data-conversation-find-ignore="true"
      data-conversation-find-excerpt=""
      className="mt-1 whitespace-pre-wrap break-words rounded-md bg-muted px-2 py-1 font-mono text-ui-sm text-foreground"
    >
      {left > 0 && "…"}
      {sourceText.slice(left, start)}
      <mark data-find-occurrence={match.rowMatchIndex}>{sourceText.slice(start, end)}</mark>
      {sourceText.slice(end, right)}
      {right < sourceText.length && "…"}
    </div>,
    card,
  );
}
