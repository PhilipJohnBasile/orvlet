// Generation defaults in an agent's Markdown frontmatter (specs/agent-profiles.md). Kept apart from
// subagentMarkdown.ts so the Markdown reader stays under the file-size limit.
import { AGENT_SPECULATION_MODES, type AgentGenerationDefaults } from "@orvlet/shared";

function numeric(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "" && Number.isFinite(Number(value))) {
    return Number(value);
  }
  return undefined;
}

function positiveInteger(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isInteger(value) && value > 0) return value;
  if (typeof value === "string" && /^\d+$/u.test(value)) {
    const parsed = Number(value);
    return parsed > 0 ? parsed : undefined;
  }
  return undefined;
}

export function parseGenerationDefaults(
  frontmatter: Record<string, unknown>,
): AgentGenerationDefaults | undefined {
  const defaults: AgentGenerationDefaults = {};
  const temperature = numeric(frontmatter.temperature);
  if (temperature !== undefined && temperature >= 0 && temperature <= 2) defaults.temperature = temperature;
  const topP = numeric(frontmatter.topP);
  if (topP !== undefined && topP >= 0 && topP <= 1) defaults.topP = topP;
  const topK = numeric(frontmatter.topK);
  if (topK !== undefined && Number.isInteger(topK) && topK >= 0 && topK <= 500) defaults.topK = topK;
  const maxOutputTokens = positiveInteger(frontmatter.maxOutputTokens);
  if (maxOutputTokens !== undefined) defaults.maxOutputTokens = maxOutputTokens;
  const speculationValue = typeof frontmatter.speculation === "string" ? frontmatter.speculation.trim().toLowerCase() : undefined;
  const speculation = AGENT_SPECULATION_MODES.find((mode) => mode === speculationValue);
  if (speculation) defaults.speculation = speculation;
  return Object.keys(defaults).length > 0 ? defaults : undefined;
}


/** Appends the non-empty generation fields to a profile's frontmatter lines. */
export function appendGenerationDefaultLines(
  lines: string[],
  defaults: AgentGenerationDefaults | undefined,
): void {
  if (defaults?.temperature !== undefined) lines.push(`temperature: ${defaults.temperature}`);
  if (defaults?.topP !== undefined) lines.push(`topP: ${defaults.topP}`);
  if (defaults?.topK !== undefined) lines.push(`topK: ${defaults.topK}`);
  if (defaults?.maxOutputTokens !== undefined) lines.push(`maxOutputTokens: ${defaults.maxOutputTokens}`);
  if (defaults?.speculation !== undefined) lines.push(`speculation: ${defaults.speculation}`);
}
