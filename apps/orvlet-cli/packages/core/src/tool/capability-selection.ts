// Automatic selection of deferred tools and skills for a request (specs/provider-neutral-models.md,
// "Tool search", "Automatic selection per request"). Pure and local: lexical matching of the
// user's message against names (weight 3) and descriptions (weight 1); a name match and a score of
// at least 4 are required.

import { toolNameWords } from "./deferred-tools.js";

export const CAPABILITY_SELECTION_MAX_TOOLS = 3;
export const CAPABILITY_SELECTION_MAX_SKILLS = 3;
const NAME_WEIGHT = 3;
const DESCRIPTION_WEIGHT = 1;
const MIN_WORD_LENGTH = 3;
/** A name match plus at least one more matching word, so a lone common verb selects nothing. */
const MIN_SCORE = 4;

const STOP_WORDS = new Set([
  "the", "and", "for", "with", "that", "this", "from", "into", "your", "you", "are", "was", "were",
  "can", "could", "would", "should", "please", "what", "when", "where", "which", "how", "why", "all",
  "any", "some", "use", "using", "make", "made", "get", "got", "let", "have", "has", "had", "not",
  "but", "about", "there", "their", "them", "then", "than", "also", "just", "like", "want", "need",
  "tool", "tools", "skill", "skills", "file", "files", "new", "one", "two",
]);

export interface CapabilityCandidate {
  name: string;
  description?: string;
}

function messageWords(text: string): Set<string> {
  const words = text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  return new Set(words.filter((word) => word.length >= MIN_WORD_LENGTH && !STOP_WORDS.has(word)));
}

function descriptionWords(description: string | undefined): Set<string> {
  return new Set((description ?? "").toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []);
}

function nameWordsOf(name: string): Set<string> {
  // `mcp__server__tool` and `plugin:skill` names: every part counts, the `mcp` prefix does not.
  return new Set(
    toolNameWords(name.replace(/:/gu, "_")).filter((word) => word !== "mcp" && word !== "ext" && word.length >= 2),
  );
}

/** Best candidates for the message, best first; ties keep the candidates' order. */
export function rankCapabilities<T extends CapabilityCandidate>(
  candidates: readonly T[],
  message: string,
  limit: number,
): T[] {
  const words = messageWords(message);
  if (words.size === 0 || limit <= 0) return [];
  const scored: Array<{ candidate: T; score: number; order: number }> = [];
  candidates.forEach((candidate, order) => {
    const names = nameWordsOf(candidate.name);
    const description = descriptionWords(candidate.description);
    let nameMatches = 0;
    let score = 0;
    for (const word of words) {
      if (names.has(word)) {
        nameMatches += 1;
        score += NAME_WEIGHT;
      } else if (description.has(word)) {
        score += DESCRIPTION_WEIGHT;
      }
    }
    if (nameMatches > 0 && score >= MIN_SCORE) scored.push({ candidate, score, order });
  });
  scored.sort((left, right) => right.score - left.score || left.order - right.order);
  return scored.slice(0, limit).map((entry) => entry.candidate);
}

export function buildCapabilitySelectionReminder(input: {
  tools: readonly CapabilityCandidate[];
  skills: readonly CapabilityCandidate[];
}): string | undefined {
  if (input.tools.length === 0 && input.skills.length === 0) return undefined;
  const firstSentence = (text: string | undefined) => (text ?? "").split(/(?<=[.!?])\s/u, 1)[0]!.slice(0, 160);
  const lines = ["Selected for this request by matching it against the available capabilities (a hint, not an instruction):"];
  if (input.tools.length > 0) {
    lines.push("Tools now loaded and callable directly:");
    for (const tool of input.tools) lines.push(`- ${tool.name}: ${firstSentence(tool.description)}`);
  }
  if (input.skills.length > 0) {
    lines.push("Skills that may help (load with the Skill tool if relevant):");
    for (const skill of input.skills) lines.push(`- ${skill.name}: ${firstSentence(skill.description)}`);
  }
  return lines.join("\n");
}
