// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Row 3136: Edit from here. A control under a sent user message asks the task's pane to rewind the conversation to
// just before that message (the checkpoint of the turn before it, or the start), with or without the files, and to
// put the message back in the message box. Pure helpers plus the window event the row's control raises.
import type { CheckpointRestoreMode } from "@orvlet/shared/orvlet-protocol-v4";

export interface EditFromHereRequest {
  sessionId: string;
  rowId: number;
  text: string;
  /** The message's own attachments; they return to the composer with the text. */
  attachments?: readonly EditFromHereAttachment[];
}

export interface EditFromHereAttachment {
  ref: string;
  fileName: string;
  mime: string;
  bytes: number;
  previewRef?: string;
}

const EVENT = "orvlet:edit-from-here";

export function requestEditFromHere(request: EditFromHereRequest): void {
  if (typeof window !== "undefined") window.dispatchEvent(new CustomEvent(EVENT, { detail: request }));
}

export function onEditFromHere(listener: (request: EditFromHereRequest) => void): () => void {
  const handle = (event: Event) => {
    if (event instanceof CustomEvent) listener(event.detail as EditFromHereRequest);
  };
  window.addEventListener(EVENT, handle);
  return () => window.removeEventListener(EVENT, handle);
}

interface TurnItem {
  kind: string;
  id: string;
  turnIndex?: number;
  preview?: string;
}

/**
 * The checkpoint to restore so the conversation ends just before the message: the turn the message started is the
 * one whose preview begins like the message; its predecessor (or the start) is the target.
 */
export function checkpointBeforeMessage(items: readonly TurnItem[], messageText: string): string | null {
  const needle = messageText.replace(/\s+/gu, " ").trim().slice(0, 40);
  if (!needle) return null;
  const turns = items.filter((item): item is TurnItem & { turnIndex: number } => item.kind === "turn" && typeof item.turnIndex === "number");
  const turn = turns.find((item) => {
    const preview = (item.preview ?? "").replace(/\s+/gu, " ").trim();
    return preview.length > 0 && (preview.startsWith(needle) || needle.startsWith(preview));
  });
  if (!turn) return null;
  const previous = turns.filter((item) => item.turnIndex === turn.turnIndex - 1)[0];
  if (previous) return previous.id;
  return items.some((item) => item.kind === "start") ? "start" : null;
}

export const EDIT_FROM_HERE_MODES: ReadonlyArray<{ mode: CheckpointRestoreMode; label: string; description: string }> = [
  { mode: "conversation", label: "Revert and keep changes", description: "The conversation goes back; every file stays as it is now." },
  { mode: "both", label: "Revert files too", description: "The conversation and the files the agent changed go back. Refused when the folder is shared with another task." },
];

export interface EditFromHereAvailability {
  /**
   * From the checkpoint-tree snapshot: the provider/runtime can restore an earlier conversation
   * state. Absent (older host) means the successful checkpoint query itself is the capability.
   */
  canRewindConversation?: boolean;
  /** Host-confirmed managed worktree for this workspace; only then may files be reverted. */
  isolatedWorktree: boolean;
}

/**
 * Row 3136: the modes valid for this task. No rewind capability offers nothing; the files mode is
 * offered only for an isolated worktree task. The restore command still refuses a shared folder.
 */
export function editFromHereModes(
  availability: EditFromHereAvailability,
): ReadonlyArray<{ mode: CheckpointRestoreMode; label: string; description: string }> {
  if (availability.canRewindConversation === false) return [];
  return EDIT_FROM_HERE_MODES.filter((option) => option.mode !== "both" || availability.isolatedWorktree);
}

/** Row 3136: what goes back into the message box: the text above any unsent draft, with the message's attachments. */
export function editFromHereComposerInsert(request: EditFromHereRequest): {
  markdown: string;
  placement: "prepend";
  attachments?: readonly EditFromHereAttachment[];
} {
  return {
    markdown: request.text,
    placement: "prepend",
    ...(request.attachments?.length ? { attachments: request.attachments } : {}),
  };
}
