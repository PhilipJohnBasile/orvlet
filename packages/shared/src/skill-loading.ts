// Skill loading mode (specs/skill-on-demand-loading.md, row 2423).
//
// A skill is either on demand (the model sees only its name and description and the Skill tool returns the
// full instructions when the model asks; the default) or inline (the full instructions are placed in the
// request up front, within a budget). `skills.onDemand` selects skills that always stay on demand.

export type SkillLoadMode = "on_demand" | "inline";

export interface SkillLoadingConfig {
  mode: SkillLoadMode;
  /** Skill names (bare or qualified, case-insensitive) that always load only when the model asks. */
  onDemand: string[];
}

export const DEFAULT_SKILL_LOADING: SkillLoadingConfig = { mode: "on_demand", onDemand: [] };

/** One skill's instructions in the request at most this many tokens (4 characters a token). */
export const INLINE_SKILL_MAX_TOKENS = 5_000;
/** All inline skills together. */
export const INLINE_SKILLS_MAX_TOKENS = 25_000;
export const MAX_ON_DEMAND_SELECTIONS = 200;

export function estimateSkillTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

export function normalizeSkillLoading(input: unknown): SkillLoadingConfig {
  const value = input && typeof input === "object" ? (input as Record<string, unknown>) : {};
  const mode: SkillLoadMode = value.mode === "inline" ? "inline" : "on_demand";
  const seen = new Set<string>();
  const onDemand: string[] = [];
  if (Array.isArray(value.onDemand)) {
    for (const entry of value.onDemand) {
      if (typeof entry !== "string") continue;
      const name = entry.trim();
      const key = name.toLowerCase();
      if (!name || name.length > 200 || seen.has(key)) continue;
      seen.add(key);
      onDemand.push(name);
      if (onDemand.length >= MAX_ON_DEMAND_SELECTIONS) break;
    }
  }
  return { mode, onDemand };
}

export interface SkillLoadingCandidate {
  name: string;
  qualifiedName?: string;
  path: string;
  /** Full size of the instructions file in bytes. */
  sizeBytes: number;
}

/** Whether a skill stays on demand under the config: always for a selected one, and for all in `on_demand` mode. */
export function isSkillOnDemand(skill: { name: string; qualifiedName?: string }, config: SkillLoadingConfig): boolean {
  if (config.mode === "on_demand") return true;
  const selected = new Set(config.onDemand.map((entry) => entry.toLowerCase()));
  return selected.has(skill.name.toLowerCase()) || (skill.qualifiedName !== undefined && selected.has(skill.qualifiedName.toLowerCase()));
}

/** Whether the skill is one the user selected for on-demand loading (for the saved-context report). */
export function isSkillSelectedOnDemand(skill: { name: string; qualifiedName?: string }, config: SkillLoadingConfig): boolean {
  const selected = new Set(config.onDemand.map((entry) => entry.toLowerCase()));
  return selected.has(skill.name.toLowerCase()) || (skill.qualifiedName !== undefined && selected.has(skill.qualifiedName.toLowerCase()));
}

export interface SkillLoadingPlan {
  /** Skills whose instructions go in the request, in the order given. */
  inline: Array<{ name: string; path: string; tokens: number; truncated: boolean }>;
  /** Selected skills that stay on demand, with the tokens their instructions would have cost inline. */
  selected: Array<{ name: string; path: string; tokens: number }>;
  /** Tokens of instructions kept out of the request (selected skills, plus inline skills that did not fit). */
  savedTokens: number;
  /** Inline skills named but cut for lack of budget. */
  overBudget: string[];
}

/**
 * Plans which skills go inline. `mode: on_demand` puts none inline. In `inline` mode every skill that is not
 * selected is inline until the total budget is used; a skill over the per-skill cap is cut (the cut is applied
 * where the text is built), a skill that no longer fits stays on demand and is listed in `overBudget`.
 */
export function planSkillLoading(candidates: readonly SkillLoadingCandidate[], config: SkillLoadingConfig): SkillLoadingPlan {
  const plan: SkillLoadingPlan = { inline: [], selected: [], savedTokens: 0, overBudget: [] };
  let used = 0;
  for (const skill of candidates) {
    const fullTokens = Math.ceil(Math.max(0, skill.sizeBytes) / 4);
    if (isSkillSelectedOnDemand(skill, config)) {
      plan.selected.push({ name: skill.name, path: skill.path, tokens: fullTokens });
      plan.savedTokens += fullTokens;
      continue;
    }
    if (config.mode !== "inline") continue;
    const tokens = Math.min(fullTokens, INLINE_SKILL_MAX_TOKENS);
    if (used + tokens > INLINE_SKILLS_MAX_TOKENS) {
      plan.overBudget.push(skill.name);
      plan.savedTokens += fullTokens;
      continue;
    }
    used += tokens;
    plan.inline.push({ name: skill.name, path: skill.path, tokens, truncated: fullTokens > INLINE_SKILL_MAX_TOKENS });
    plan.savedTokens += fullTokens - tokens;
  }
  return plan;
}

/** The request text for the inline skills: each body under a header, cut to the per-skill cap with a pointer. */
export function formatInlineSkills(bodies: ReadonlyArray<{ name: string; path: string; content: string }>): string {
  const parts = ["The following skills are already loaded; follow them when they apply. You do not need to call the Skill tool for them.", ""];
  for (const body of bodies) {
    const limit = INLINE_SKILL_MAX_TOKENS * 4;
    const text = body.content.length > limit
      ? `${body.content.slice(0, limit)}\n[Skill truncated to fit the budget; full file: ${body.path}]`
      : body.content;
    parts.push(`<skill name="${body.name}">`, text.trimEnd(), "</skill>", "");
  }
  return parts.join("\n").trimEnd();
}
