// Copyright 2026 The Orvlet contributors
// SPDX-License-Identifier: Apache-2.0
//
// Helpers for the scripted model in the row 1520 tests. The runtime's memory extraction runs in the
// background and also offers tools, so it must never take a scripted step meant for the
// conversation; it gets a harmless answer and is left out of the conversation's requests.

const MEMORY_EXTRACTION = "You are now acting as the memory extraction subagent";

/** The text of the last user message of a chat-completions request. */
export function lastUserText(body: Record<string, unknown>): string {
  const messages = Array.isArray(body.messages) ? (body.messages as Array<{ role?: string; content?: unknown }>) : [];
  const last = messages.filter((message) => message.role === "user").at(-1);
  if (typeof last?.content === "string") return last.content;
  return Array.isArray(last?.content) ? last.content.map((part: { text?: unknown }) => (typeof part.text === "string" ? part.text : "")).join("") : "";
}

export function isMemoryExtraction(body: Record<string, unknown>): boolean {
  return lastUserText(body).startsWith(MEMORY_EXTRACTION);
}

/** A `respond` option for startFakeModel: memory extraction answers "OK."; others use the script. */
export function answerMemoryExtraction(body: Record<string, unknown>): { text: string[] } | undefined {
  return isMemoryExtraction(body) ? { text: ["OK."] } : undefined;
}

/** The conversation's most recent request (memory extraction excluded). */
export function lastConversationRequest(requests: readonly Record<string, unknown>[]): Record<string, unknown> | undefined {
  return requests.findLast((body) => !isMemoryExtraction(body));
}
