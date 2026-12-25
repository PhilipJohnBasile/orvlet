// Handoff of a design to Code mode (specs/design-mode.md, row 2896): builds the first message of a new Code task from the
// screens, their element inventory, the design system's tokens and an intent note. Pure; the review dialog shows this exact text.
import { DESIGN_SYSTEM_BLOCK_BEGIN, DESIGN_SYSTEM_BLOCK_END } from "./design-systems.js";
import { extractMarkupElements } from "./element-feedback-markup.js";

export const DESIGN_HANDOFF_SOURCE_CAP = 24_000;
export const DESIGN_HANDOFF_INVENTORY_CAP = 60;

export interface DesignHandoffInput {
  designs: ReadonlyArray<{ path: string; source: string }>;
  /** CSS-variables block; when omitted the tokens are read from each design's design-system block. */
  tokens?: string;
  intent: string;
}

export function designTitle(source: string, path: string): string {
  const title = /<title[^>]*>([\s\S]*?)<\/title\s*>/iu.exec(source)?.[1]?.replace(/\s+/gu, " ").trim();
  return title || path.split("/").pop() || path;
}

/** The design-system tokens a page embeds (the CSS between the Orvlet markers), or null. */
export function embeddedDesignTokens(source: string): string | null {
  const begin = source.indexOf(DESIGN_SYSTEM_BLOCK_BEGIN);
  const end = source.indexOf(DESIGN_SYSTEM_BLOCK_END);
  if (begin < 0 || end < begin) return null;
  const css = source.slice(begin + DESIGN_SYSTEM_BLOCK_BEGIN.length, end).replace(/<\/?style[^>]*>/giu, "").trim();
  return css || null;
}

export function buildDesignHandoff(input: DesignHandoffInput): string {
  const lines: string[] = ["Implement this design in the repository. The design source is below; match its structure, copy and states.", ""];
  lines.push("## Screens", "");
  if (input.designs.length === 0) lines.push("(no screens)");
  for (const design of input.designs) {
    const elements = extractMarkupElements(design.source);
    lines.push(`- ${designTitle(design.source, design.path)} (${design.path}), ${elements.length} named element${elements.length === 1 ? "" : "s"}`);
    for (const element of elements.slice(0, DESIGN_HANDOFF_INVENTORY_CAP)) lines.push(`  - #${element.id} <${element.tag}>${element.text ? ` "${element.text.slice(0, 60)}"` : ""}`);
    if (elements.length > DESIGN_HANDOFF_INVENTORY_CAP) lines.push(`  - ... ${elements.length - DESIGN_HANDOFF_INVENTORY_CAP} more`);
  }
  const tokens = input.tokens?.trim() || input.designs.map((d) => embeddedDesignTokens(d.source)).find((css) => css) || null;
  lines.push("", "## Design tokens", "");
  if (tokens) {
    lines.push("```css", tokens, "```", "", "Map these tokens onto the repository's existing theme (its CSS variables, Tailwind config or theme file). Do not hard-code the values.");
  } else {
    lines.push("The design has no design system. Use the repository's existing theme and components.");
  }
  lines.push("", "## Intent", "", input.intent.trim() || "No note. Match the design faithfully; spacing and exact pixel values are flexible.");
  lines.push("", "## Design source", "");
  let budget = DESIGN_HANDOFF_SOURCE_CAP;
  for (const design of input.designs) {
    const shown = design.source.slice(0, Math.max(budget, 0));
    budget -= shown.length;
    lines.push(`### ${design.path}`, "```html", shown, "```");
    if (shown.length < design.source.length) lines.push(`(truncated at ${DESIGN_HANDOFF_SOURCE_CAP} characters; read the file for the rest)`);
  }
  return lines.join("\n");
}
