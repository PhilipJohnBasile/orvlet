import { parseSubagentMarkdownSelection, type ModelSelection } from "@orvlet/shared";

/** Host/Agent shared official Markdown codec; the provider migration must be completed first at the user storage limit. */
export function resolveProfileModelSelection(
  frontmatter: Record<string, unknown>,
): ModelSelection | undefined {
  return parseSubagentMarkdownSelection(frontmatter);
}
