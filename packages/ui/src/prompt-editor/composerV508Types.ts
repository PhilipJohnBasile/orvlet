// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Shared types of the composer plugins (specs/composer-v508-draft-history-quote-paste.md).
import type { PromptHistoryScope, RankedPromptHistoryHit } from "@/lib/promptHistorySearch.js";

export const HISTORY_SEARCH_MAX_RESULTS = 50;

export interface ComposerV508Extensions {
  bindings: {
    composerClearDraft: readonly string[];
    composerSearchPromptHistory: readonly string[];
    composerPastePlainText: readonly string[];
    composerStashDraft?: readonly string[];
  };
  /** Row 3147: a task link was pasted; true when it became a chip. */
  onPasteTaskLink?: (link: string) => boolean;
  /** Row 3139: a pull request URL was pasted; true when it will become a chip (its title is fetched first). */
  onPastePullRequestLink?: (url: string) => boolean;
  /** Row 3137: the stash key was pressed. */
  onStashShortcut?: () => void;
  /** Row 1649: save the cleared draft (`withAttachments` false for a select-all delete). */
  onClearDraft?: (draft: { text: string; editorStateJson: string; withAttachments: boolean }) => void;
  /** Row 1649: restore the slot into the composer; true when something was restored. */
  restoreClearedDraft?: () => boolean;
  /** Row 1671: the user's earlier prompts matching a query, best first. */
  searchPromptHistory?: (query: string) => readonly string[];
  /** Row 2062: fuzzy-ranked matches of a scope, with the matching characters and the prompt's origin. */
  searchPromptHistoryHits?: (query: string, scope: PromptHistoryScope) => readonly RankedPromptHistoryHit[];
  /** Row 2062: the chat title and workspace label of a match, for the preview. */
  describePromptHistoryHit?: (hit: RankedPromptHistoryHit) => { chat?: string; workspace: string };
  /** Row 2062: Shift+Enter opens the chat a match was sent to; false when it is unknown. */
  openPromptHistoryChat?: (hit: RankedPromptHistoryHit) => boolean;
  /** Row 2061: Cmd/Ctrl+S on a history match saves it as a prompt template. */
  onSaveAsTemplate?: (text: string) => void;
  /** Row 1664: the predicted next prompt shown as ghost text in the empty composer. */
  ghostSuggestion?: { text: string; onAccept: () => void; onDismiss: () => void } | null;
}
