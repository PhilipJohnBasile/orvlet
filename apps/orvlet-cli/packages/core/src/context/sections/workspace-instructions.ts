// ============================================================
// Workspace Instructions Section Builder (specs/project-environments.md)
// ============================================================

import { ORVLET_WORKSPACE_INSTRUCTIONS_MAX_CHARS } from "@orvlet/shared";
import type { ContextSection } from "../types.js";
import { estimateTokens } from "../utils.js";

const TRUNCATION_MARKER = "\n[truncated]";

/** Removes control characters other than tab and newline, trims and caps the Host-provided text. */
export function sanitizeWorkspaceInstructions(text: string | undefined): string {
  if (typeof text !== "string") return "";
  let sanitized = "";
  for (const char of text.replace(/\r\n?/gu, "\n")) {
    const code = char.charCodeAt(0);
    if (char === "\n" || char === "\t" || (code >= 0x20 && code !== 0x7f)) sanitized += char;
  }
  sanitized = sanitized.trim();
  if (sanitized.length <= ORVLET_WORKSPACE_INSTRUCTIONS_MAX_CHARS) return sanitized;
  return `${sanitized
    .slice(0, ORVLET_WORKSPACE_INSTRUCTIONS_MAX_CHARS - TRUNCATION_MARKER.length)
    .trimEnd()}${TRUNCATION_MARKER}`;
}

export function buildWorkspaceInstructionsSection(
  workspaceInstructions: string | undefined,
): ContextSection | null {
  const text = sanitizeWorkspaceInstructions(workspaceInstructions);
  if (!text) return null;

  const content = `# Workspace instructions\n${text}`;
  return {
    name: "Workspace Instructions",
    source: "workspace_instructions",
    injectionTarget: "meta_user",
    cacheHint: "stable",
    chars: content.length,
    tokens: estimateTokens(content),
    content,
    preview: content.slice(0, 100),
  };
}
