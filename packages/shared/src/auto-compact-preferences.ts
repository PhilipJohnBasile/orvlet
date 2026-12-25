import { z } from "zod";

/** Percentage of the safe input budget, after reserving output and the safety buffer. */
export const DEFAULT_AUTO_COMPACT_THRESHOLD_PERCENT = 100;
export const MIN_AUTO_COMPACT_THRESHOLD_PERCENT = 1;
export const MAX_AUTO_COMPACT_THRESHOLD_PERCENT = 100;

export const autoCompactThresholdPercentSchema = z
  .number()
  .int()
  .min(MIN_AUTO_COMPACT_THRESHOLD_PERCENT)
  .max(MAX_AUTO_COMPACT_THRESHOLD_PERCENT);

/** Invalid stored values and older clients keep the established automatic policy. */
export function normalizeAutoCompactThresholdPercent(value: unknown): number {
  const parsed = autoCompactThresholdPercentSchema.safeParse(value);
  return parsed.success ? parsed.data : DEFAULT_AUTO_COMPACT_THRESHOLD_PERCENT;
}

/** What automatic compaction does at the threshold (specs/model-context-compaction.md, "Compaction strategy"). */
export const AUTO_COMPACT_STRATEGIES = ["summarize", "clear-tool-results", "truncate", "clear", "ask"] as const;
export type AutoCompactStrategy = (typeof AUTO_COMPACT_STRATEGIES)[number];
export const DEFAULT_AUTO_COMPACT_STRATEGY: AutoCompactStrategy = "summarize";
export const autoCompactStrategySchema = z.enum(AUTO_COMPACT_STRATEGIES);

/** Invalid stored values and older clients keep summarizing. */
export function normalizeAutoCompactStrategy(value: unknown): AutoCompactStrategy {
  const parsed = autoCompactStrategySchema.safeParse(value);
  return parsed.success ? parsed.data : DEFAULT_AUTO_COMPACT_STRATEGY;
}

/** Tokens for the text of files attached to one message (specs/model-context-compaction.md). */
export const MIN_ATTACHMENT_TOKEN_BUDGET = 500;
export const MAX_ATTACHMENT_TOKEN_BUDGET = 200_000;
export const attachmentTokenBudgetSchema = z
  .number()
  .int()
  .min(MIN_ATTACHMENT_TOKEN_BUDGET)
  .max(MAX_ATTACHMENT_TOKEN_BUDGET);

/** Characters of earlier conversation handed to a newly selected AI (specs/multi-ai-chat.md, "Handoff selection"). */
export const MIN_CONTEXT_HANDOFF_CHARS = 2_000;
export const MAX_CONTEXT_HANDOFF_CHARS = 200_000;
export const DEFAULT_CONTEXT_HANDOFF_CHARS = 12_000;
export const contextHandoffMaxCharsSchema = z.number().int().min(MIN_CONTEXT_HANDOFF_CHARS).max(MAX_CONTEXT_HANDOFF_CHARS);

/** An invalid or absent value means the documented default. */
export function normalizeContextHandoffMaxChars(value: unknown): number {
  const parsed = contextHandoffMaxCharsSchema.safeParse(value);
  return parsed.success ? parsed.data : DEFAULT_CONTEXT_HANDOFF_CHARS;
}

/** An invalid or absent value means off. */
export function normalizeAttachmentTokenBudget(value: unknown): number | undefined {
  const parsed = attachmentTokenBudgetSchema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

/**
 * A custom agent's own automatic compaction threshold (specs/agent-profiles.md, "Automatic
 * compaction"): a percentage of the safe input budget (`60%`) or a token count (`40000`). It
 * applies only to that agent's runs; an agent without one uses the global setting.
 */
export type AgentAutoCompactThreshold =
  | { readonly kind: "percent"; readonly value: number }
  | { readonly kind: "tokens"; readonly value: number };

export const MIN_AGENT_AUTO_COMPACT_TOKENS = 1_000;
export const MAX_AGENT_AUTO_COMPACT_TOKENS = 10_000_000;

/** Frontmatter `autoCompact`: "60%" or "40000" (a number is tokens). Anything else is ignored. */
export function parseAgentAutoCompactThreshold(value: unknown): AgentAutoCompactThreshold | undefined {
  if (typeof value === "number") return tokensThreshold(value);
  if (typeof value !== "string") return undefined;
  const text = value.trim().replace(/[_,]/gu, "");
  const percent = /^(\d{1,3})\s*%$/u.exec(text);
  if (percent) {
    const parsed = autoCompactThresholdPercentSchema.safeParse(Number(percent[1]));
    return parsed.success ? { kind: "percent", value: parsed.data } : undefined;
  }
  return /^\d+$/u.test(text) ? tokensThreshold(Number(text)) : undefined;
}

function tokensThreshold(value: number): AgentAutoCompactThreshold | undefined {
  if (!Number.isInteger(value)) return undefined;
  if (value < MIN_AGENT_AUTO_COMPACT_TOKENS || value > MAX_AGENT_AUTO_COMPACT_TOKENS) return undefined;
  return { kind: "tokens", value };
}

/** `{ autoCompact }` for a valid frontmatter value, else nothing. */
export function agentAutoCompactField(value: unknown): { autoCompact?: AgentAutoCompactThreshold } {
  const autoCompact = parseAgentAutoCompactThreshold(value);
  return autoCompact ? { autoCompact } : {};
}

/** The frontmatter value of a threshold (round-trips through the parser). */
export function formatAgentAutoCompactThreshold(threshold: AgentAutoCompactThreshold): string {
  return threshold.kind === "percent" ? `${threshold.value}%` : String(threshold.value);
}
