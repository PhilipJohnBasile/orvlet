// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Window-local request to open a chat at a message found by text (specs/prompt-history-search.md,
// "Open the source chat at that message"). The app shell answers with the same highlight request the
// command center's conversation search uses; nothing is stored.
import type { ChatSearchResultHighlightRequest } from "@/v4/legacyChatViewTypes.js";

export type ChatHighlightRequest = Omit<ChatSearchResultHighlightRequest, "requestId">;

const listeners = new Set<(request: ChatHighlightRequest) => void>();

export function onChatHighlightRequest(listener: (request: ChatHighlightRequest) => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function requestChatHighlight(request: ChatHighlightRequest): void {
  for (const listener of [...listeners]) listener(request);
}
