// Quote in reply (specs/composer-v508-draft-history-quote-paste.md, row 1680): the transcript
// selection menu asks the composer of the same task to append a block quote. Nothing is sent.
import { buildQuoteMarkdown } from "@/lib/htmlPasteToMarkdown.js";

const QUOTE_EVENT = "orvlet:composer-insert-quote";

export interface ComposerQuoteRequest {
  targetSessionId: string;
  workspaceKey: string;
  markdown: string;
  /** Row 3138: the request is a cite chip, not Markdown to append. */
  cite?: { workspacePath: string; text: string; sourceRowId: number };
  /** Row 3136: the message's own attachments, re-attached as session-owned chips. */
  attachments?: ReadonlyArray<{ ref: string; fileName: string; mime: string; bytes: number; previewRef?: string }>;
  /** Row 3136: Edit from here puts the message above any unsent draft instead of below it. */
  placement?: "append" | "prepend";
  /** Set by the composer that accepted it. */
  accepted?: boolean;
}

export function dispatchComposerQuote(input: {
  targetSessionId: string;
  workspaceKey: string;
  text: string;
  sourceRowId: number;
}): boolean {
  const detail: ComposerQuoteRequest = {
    targetSessionId: input.targetSessionId,
    workspaceKey: input.workspaceKey,
    markdown: buildQuoteMarkdown(input.text, { sessionId: input.targetSessionId, rowId: input.sourceRowId }),
  };
  window.dispatchEvent(new CustomEvent(QUOTE_EVENT, { detail }));
  return detail.accepted === true;
}

/**
 * Appends Markdown as it is (no quote formatting) to the composer of that task, through the same
 * event as a quote. Nothing is sent. Returns whether that task's composer accepted it.
 */
export function dispatchComposerAppend(input: {
  targetSessionId: string;
  workspaceKey: string;
  markdown: string;
  attachments?: ReadonlyArray<{ ref: string; fileName: string; mime: string; bytes: number; previewRef?: string }>;
  placement?: "append" | "prepend";
}): boolean {
  if (typeof window === "undefined") return false;
  const detail: ComposerQuoteRequest = { ...input };
  window.dispatchEvent(new CustomEvent(QUOTE_EVENT, { detail }));
  return detail.accepted === true;
}

export function onComposerQuote(listener: (request: ComposerQuoteRequest) => void): () => void {
  const handle = (event: Event) => {
    if (event instanceof CustomEvent) listener(event.detail as ComposerQuoteRequest);
  };
  window.addEventListener(QUOTE_EVENT, handle);
  return () => window.removeEventListener(QUOTE_EVENT, handle);
}

/** Row 3138: asks the composer of that task to insert the selected words as a cite chip at the caret. */
export function dispatchComposerCite(input: { targetSessionId: string; workspaceKey: string; workspacePath: string; text: string; sourceRowId: number }): boolean {
  if (typeof window === "undefined") return false;
  const detail: ComposerQuoteRequest = {
    targetSessionId: input.targetSessionId,
    workspaceKey: input.workspaceKey,
    markdown: "",
    cite: { workspacePath: input.workspacePath, text: input.text, sourceRowId: input.sourceRowId },
  };
  window.dispatchEvent(new CustomEvent(QUOTE_EVENT, { detail }));
  return detail.accepted === true;
}

/** A single exact-target handoff waits for the composer opened by same-window navigation. */
let pendingAppend: Pick<ComposerQuoteRequest, "workspaceKey" | "targetSessionId" | "markdown"> | null = null;

export function stageComposerAppendForNavigation(request: Pick<ComposerQuoteRequest, "workspaceKey" | "targetSessionId" | "markdown">): void {
  pendingAppend = dispatchComposerAppend(request) ? null : request;
}

export function deliverComposerAppendAfterNavigation(targetSessionId: string | null, workspaceKey: string): void {
  if (pendingAppend?.targetSessionId === targetSessionId && pendingAppend.workspaceKey === workspaceKey && dispatchComposerAppend(pendingAppend)) {
    pendingAppend = null;
  }
}
