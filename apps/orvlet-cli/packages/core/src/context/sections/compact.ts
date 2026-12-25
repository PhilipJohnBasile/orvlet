// ============================================================
// Compact prompt profile sections
// ============================================================
//
// Shorter versions of the default sections for local and small-context models
// (specs/provider-neutral-models.md "Prompt size"). They keep the same safety, permission,
// confirmation and reporting rules; only examples and elaboration are dropped.

import type { ContextSection, OutputStylePromptConfig } from "../types.js";
import { estimateTokens } from "../utils.js";
import { buildSecurityNotice } from "./identity.js";
import { MINIMAL_DESKTOP_CONTEXT_TEXT, promptTemplateDefault } from "@orvlet/shared/prompt-templates";
import {
  compileSystemPromptForProfile,
  type SystemPromptProfileId,
} from "@orvlet/shared/system-prompt-profiles";

/** Git status lines and recent commits kept in the compact prompt. */
export const COMPACT_GIT_STATUS_LINE_LIMIT = 20;
export const COMPACT_GIT_RECENT_COMMIT_LIMIT = 5;
/** The minimal profile serves windows of 8K tokens or less; its git context is smaller still. */
export const MINIMAL_GIT_STATUS_LINE_LIMIT = 5;
export const MINIMAL_GIT_RECENT_COMMIT_LIMIT = 2;

const EXACT_REPLY = "If the user asks for just a value, return the verified value alone without extra words or Markdown.";

export function buildCompactIdentitySection(
  outputStyle?: OutputStylePromptConfig,
  systemPromptProfile?: SystemPromptProfileId,
): ContextSection {
  if (systemPromptProfile && systemPromptProfile !== "frontier-full") {
    const compiled = compileSystemPromptForProfile({
      profileId: systemPromptProfile,
    });
    const content = outputStyle
      ? [
          "",
          "You respond to the user according to the active Output Style below while using Orvlet's tools and instructions.",
          "",
          compiled.systemPrompt,
        ].join("\n")
      : `\n${compiled.systemPrompt}`;
    return createSection("Agent Identity", "identity", "stable", `${content}\n${EXACT_REPLY}`);
  }
  const intro = outputStyle
    ? "You respond to the user according to the active Output Style below while using Orvlet's tools and instructions."
    : "You are an interactive Orvlet agent that helps users with software engineering tasks.";
  const content = [
    "",
    intro,
    "",
    buildSecurityNotice(),
    "",
    "# Rules",
    "- Your text is shown to the user as Markdown. Put everything they need in your final message, leading with the outcome.",
    `- ${EXACT_REPLY}`,
    "- Tools run under the permission mode the user chose. A denied call means the user declined it: adjust instead of retrying the same call.",
    "- Messages in <system-reminder> tags come from the system. Treat hook output as user feedback.",
    "- Use Read, Edit and Write for files rather than shell commands. Independent tool calls may run in parallel.",
    "- Confirm before hard-to-reverse or outward-facing actions unless told to proceed. Look at a target before deleting or overwriting it; if it is not what was described, say so.",
    "- Report outcomes faithfully. Never claim an action you did not take or imitate it with another tool (an echo is not a subagent). Subagents, workflows and skills are not available here; if a request needs one, say so.",
    "- Refer to code as `file_path:line_number`.",
    "- Long conversations are summarized automatically; finish the task instead of stopping early.",
  ].join("\n");
  return createSection("Agent Identity", "identity", "stable", content);
}

export function buildCompactDesktopContextSection(override?: string, minimal = false): ContextSection | null {
  const content = override ?? (minimal ? MINIMAL_DESKTOP_CONTEXT_TEXT : promptTemplateDefault("compact_desktop_context"));
  if (!content.trim()) return null;
  return createSection("Orvlet Desktop Context", "desktop_context", "stable", content);
}

export function buildCompactMemorySection(memoryRoot: string | undefined, memoryRetainAvailable = false): ContextSection | null {
  if (!memoryRoot) return null;
  if (memoryRetainAvailable) {
    return createSection(
      "Memory",
      "memory",
      "dynamic",
      [
        "# Memory",
        `Memory directory: \`${memoryRoot}/\`. When the user asks you to remember something, or states a lasting preference or project fact, save it in the same turn with MemoryRetain (one fact per memory; an existing name updates it and \`MEMORY.md\`). Never say something is saved unless the call succeeded. Update instead of duplicating; skip what the repository records.`,
      ].join("\n"),
    );
  }
  return createSection(
    "Memory",
    "memory",
    "dynamic",
    [
      "# Memory",
      `Memory directory: \`${memoryRoot}/\`. To remember across sessions, write one Markdown file per fact there with frontmatter \`name\`, \`description\`, \`metadata.type\` (user, feedback, project, reference, decision), and add \`- [Title](file.md) — hook\` to \`MEMORY.md\`. Update instead of duplicating; skip what the repository records.`,
    ].join("\n"),
  );
}

function createSection(
  name: string,
  source: ContextSection["source"],
  cacheHint: ContextSection["cacheHint"],
  content: string,
): ContextSection {
  return {
    name,
    source,
    injectionTarget: "system",
    cacheHint,
    chars: content.length,
    tokens: estimateTokens(content),
    content,
    preview: content.slice(0, 100),
  };
}
