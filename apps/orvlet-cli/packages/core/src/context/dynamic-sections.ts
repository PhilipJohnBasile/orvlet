import type { ContextBuilderConfig, ContextSection } from "./types.js";
import { estimateTokens } from "./utils.js";
import {
  PROMPT_TEMPLATE_ACTION_SAFETY_TEXT,
  promptTemplateDefault,
} from "@orvlet/shared/prompt-templates";

export function buildSessionGuidanceSection(toolNames: readonly string[], hasSkills = false): ContextSection | null {
  const tools = new Set(toolNames);
  const lines = ["# Session-specific guidance"];

  if (tools.has("Skill") && hasSkills) {
    lines.push("- When the user invokes `/<skill-name>`, load it through the Skill tool using an exact name from the available skills list.");
  }

  if (lines.length <= 1) {
    return null;
  }

  return createDynamicSection("Session-specific guidance", "session_guidance", lines.join("\n"));
}

/**
 * Communication guidance (editable, specs/prompt-templates.md) followed by the locked action-safety
 * paragraph, which is sent whatever the override says.
 */
export function buildDynamicBehaviorSection(communicationOverride?: string): ContextSection {
  const communication = communicationOverride ?? promptTemplateDefault("communication");
  return createDynamicSection(
    "Dynamic Behavior",
    "dynamic_behavior",
    communication.trim()
      ? [communication, "", PROMPT_TEMPLATE_ACTION_SAFETY_TEXT].join("\n")
      : PROMPT_TEMPLATE_ACTION_SAFETY_TEXT,
  );
}

export function buildOutputStyleSection(
  style: ContextBuilderConfig["outputStyle"],
): ContextSection | null {
  if (!style || style.prompt.trim().length === 0) return null;
  return createDynamicSection(
    "Output Style",
    "output_style",
    [`# Output Style: ${style.name}`, style.prompt.trim()].join("\n"),
  );
}

export function buildContextManagementSection(override?: string): ContextSection | null {
  const content = override ?? promptTemplateDefault("context_management");
  if (!content.trim()) return null;
  return createDynamicSection("Context Management", "context_management", content);
}

function createDynamicSection(
  name: string,
  source: ContextSection["source"],
  content: string,
): ContextSection {
  return {
    name,
    source,
    injectionTarget: "system",
    cacheHint: "dynamic",
    chars: content.length,
    tokens: estimateTokens(content),
    content,
    preview: content.slice(0, 100),
  };
}
