// Several skills in one message (specs/composer-v508-draft-history-quote-paste.md, row 1651): the
// skill chips already in the draft, read inside an editor read/update.
import { $getRoot } from "lexical";
import { $isPromptMentionNode } from "@/mentions/nodes/PromptMentionNode.js";

export const MAX_SKILLS_PER_MESSAGE = 6;
export const TOO_MANY_SKILLS_MESSAGE = "At most six skills can be used in one message.";

/** Lower-cased names of the skill chips in the draft, in order. Call inside `read`/`update`. */
export function $draftSkillChipNames(): string[] {
  const names: string[] = [];
  for (const node of $getRoot().getAllTextNodes()) {
    if ($isPromptMentionNode(node)) {
      const mention = node.getMention();
      if (mention.category === "skills" || mention.id.startsWith("mcp-skill:")) {
        names.push(mention.value.toLowerCase());
      }
    }
  }
  return names;
}

/** Whether another skill chip may be added: "ok", "duplicate" or "limit". Pure. */
export function skillChainAdmission(existing: readonly string[], next: string): "ok" | "duplicate" | "limit" {
  if (existing.includes(next.toLowerCase())) return "duplicate";
  return existing.length >= MAX_SKILLS_PER_MESSAGE ? "limit" : "ok";
}
