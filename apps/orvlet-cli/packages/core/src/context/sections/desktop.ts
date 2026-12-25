import type { ContextSection } from "../types.js";
import { estimateTokens } from "../utils.js";
import { promptTemplateDefault } from "@orvlet/shared/prompt-templates";

export function buildDesktopContextSection(override?: string): ContextSection | null {
  const content = override ?? promptTemplateDefault("desktop_context");
  if (!content.trim()) return null;
  return createDesktopSection("Orvlet Desktop Context", "desktop_context", content);
}

function createDesktopSection(
  name: string,
  source: ContextSection["source"],
  content: string,
): ContextSection {
  return {
    name,
    source,
    injectionTarget: "system",
    cacheHint: "stable",
    chars: content.length,
    tokens: estimateTokens(content),
    content,
    preview: content.slice(0, 100),
  };
}
