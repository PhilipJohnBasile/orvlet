// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Row 3199: "Bring back" hands what a side chat found to its thread. The last exchanges of the side chat become a
// quoted note that is appended to the thread's message box and goes out with the user's next message. It changes
// no task or run identity: the side chat stays a separate task and nothing is sent by this action. Pure.
import type { ConversationExportEntry } from "@/lib/conversationExport.js";

const MAX_ENTRIES = 6;
const MAX_CHARS_PER_ENTRY = 700;

export function buildBringBackMarkdown(entries: readonly ConversationExportEntry[], sideChatTitle: string): string | null {
  const exchanges = entries
    .filter((entry): entry is Extract<ConversationExportEntry, { role: "user" | "assistant" }> => (entry.role === "user" || entry.role === "assistant") && entry.text.trim().length > 0)
    .slice(-MAX_ENTRIES);
  if (exchanges.length === 0) return null;
  const quote = (text: string) =>
    text
      .trim()
      .slice(0, MAX_CHARS_PER_ENTRY)
      .split("\n")
      .map((line) => `> ${line}`)
      .join("\n");
  return [
    `Notes from a side chat${sideChatTitle.trim() ? ` ("${sideChatTitle.trim().replace(/\s+/gu, " ").slice(0, 80)}")` : ""}:`,
    "",
    ...exchanges.flatMap((entry) => [`> **${entry.role === "user" ? "I asked" : "The answer"}:**`, quote(entry.text), ">"]),
  ]
    .join("\n")
    .replace(/\n>\s*$/u, "");
}
