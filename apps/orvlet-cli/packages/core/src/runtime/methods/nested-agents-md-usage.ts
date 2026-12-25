// Size of the nested AGENTS.md reminders in the conversation, reported by /context under
// Instructions instead of Messages (specs/context-and-doctor.md).

import type { RuntimeMessageEntry } from "../../agent/message-history.js";
import { estimateTokens } from "../deps.js";

export function measureNestedAgentsMd(
  entries: readonly RuntimeMessageEntry[],
): { count: number; chars: number; tokens: number } | undefined {
  let count = 0;
  let chars = 0;
  let tokens = 0;
  for (const entry of entries) {
    if (!("kind" in entry) || entry.kind !== "attachment") continue;
    if (entry.metadata?.source !== "nested_agents_md") continue;
    const content = "content" in entry ? entry.content : "";
    count += 1;
    chars += content.length;
    tokens += estimateTokens(content);
  }
  return count > 0 ? { count, chars, tokens } : undefined;
}
