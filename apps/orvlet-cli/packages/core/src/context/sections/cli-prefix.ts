// ============================================================
// CLI Prefix Section Builder
// ============================================================

import type { ContextSection } from "../types.js";
import { estimateTokens } from "../utils.js";
import { promptTemplateDefault } from "@orvlet/shared/prompt-templates";

/** `override` is the user's text for the section (specs/prompt-templates.md); "" removes it. */
export function buildCliPrefixSection(override?: string): ContextSection | null {
  const content = override ?? promptTemplateDefault("cli_prefix");
  if (!content.trim()) return null;

  return {
    name: "CLI Prefix",
    source: "cli_prefix",
    injectionTarget: "system",
    cacheHint: "stable",
    chars: content.length,
    tokens: estimateTokens(content),
    content,
    preview: content.slice(0, 100),
  };
}
