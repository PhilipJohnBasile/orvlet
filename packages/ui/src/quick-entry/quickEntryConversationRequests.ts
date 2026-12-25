// Requests for the Quick Entry panel conversation that this main window carries out
// (specs/desktop-windows.md, section 3): the Quick Entry intake (Root) hands them to
// QuickEntryConversationHost (App). A module store, because the two sit in different subtrees.

import type { QuickEntryImage, QuickEntryPreset } from "@orvlet/shared";

export interface QuickEntryWorkspaceScope {
  workspacePath: string;
  workspaceIdentity?: string;
}

export type QuickEntryConversationRequest =
  | {
      kind: "ask";
      requestId: string;
      conversationId: string;
      text: string;
      workspace: QuickEntryWorkspaceScope | null;
      /** `/command` preset: fixed model and the agent profile whose instructions are the system prompt. */
      preset?: QuickEntryPreset;
      /** A pasted image to attach to the task's first turn (row 2451). */
      image?: QuickEntryImage;
    }
  | {
      kind: "send";
      requestId: string;
      conversationId: string;
      taskId: string;
      text: string;
      /** A pasted image to attach to this follow-up (row 2451). */
      image?: QuickEntryImage;
    }
  | { kind: "end"; requestId: string; conversationId: string };

const listeners = new Set<(request: QuickEntryConversationRequest) => void>();
const pending: QuickEntryConversationRequest[] = [];

/** Hands a request to the host; kept until a host listens (it mounts with the app shell). */
export function pushQuickEntryConversationRequest(request: QuickEntryConversationRequest): void {
  if (listeners.size === 0) {
    pending.push(request);
    return;
  }
  for (const listener of listeners) listener(request);
}

export function onQuickEntryConversationRequest(listener: (request: QuickEntryConversationRequest) => void): () => void {
  listeners.add(listener);
  for (const request of pending.splice(0)) listener(request);
  return () => {
    listeners.delete(listener);
  };
}
