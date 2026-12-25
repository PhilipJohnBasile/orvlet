// Per-agent generation defaults from Markdown frontmatter (specs/agent-profiles.md, "Generation
// defaults"). Kept apart from profile.ts so the profile parser stays under the file-size limit.
import { AGENT_SPECULATION_MODES, type AgentGenerationDefaults } from "@orvlet/shared";

function finiteNumber(value: unknown): number | undefined {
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

/** `temperature`, `topP`, `topK`, `maxOutputTokens` and `speculation` of a profile. */
export function parseGenerationDefaults(
  frontmatter: Record<string, unknown>,
): AgentGenerationDefaults | undefined {
  const defaults: AgentGenerationDefaults = {};
  const temperature = finiteNumber(frontmatter.temperature);
  if (temperature !== undefined && temperature >= 0 && temperature <= 2) defaults.temperature = temperature;
  const topP = finiteNumber(frontmatter.topP);
  if (topP !== undefined && topP >= 0 && topP <= 1) defaults.topP = topP;
  const topK = finiteNumber(frontmatter.topK);
  if (topK !== undefined && Number.isInteger(topK) && topK >= 0 && topK <= 500) defaults.topK = topK;
  const maxOutputTokens = positiveInteger(frontmatter.maxOutputTokens);
  if (maxOutputTokens !== undefined) defaults.maxOutputTokens = maxOutputTokens;
  const speculationValue = typeof frontmatter.speculation === "string" ? frontmatter.speculation.trim().toLowerCase() : undefined;
  const speculation = AGENT_SPECULATION_MODES.find((mode) => mode === speculationValue);
  if (speculation) defaults.speculation = speculation;
  return Object.keys(defaults).length > 0 ? defaults : undefined;
}
