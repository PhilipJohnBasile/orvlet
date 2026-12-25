/**
 * Magic keywords (specs/magic-keywords.md): words in a message that adjust that one turn's model
 * and reasoning effort, or add a visible instruction to it (a behavior such as "orchestrate").
 * Pure functions shared by the settings page and the composer. Nothing here can express a
 * permission, mode, plan or tool change.
 */
import { z } from "zod";

export const MAGIC_KEYWORDS_MAX = 20;
export const MAGIC_KEYWORD_INSTRUCTION_MAX_CHARS = 1_000;
const WORD_PATTERN = /^[\p{L}\p{N}_-]{2,32}$/u;

const magicKeywordModelSchema = z
  .object({ providerId: z.string().trim().min(1).max(256), modelId: z.string().trim().min(1).max(256) })
  .strict();

export const magicKeywordSchema = z
  .object({
    id: z.string().trim().min(1).max(64),
    word: z.string().trim().regex(WORD_PATTERN, "A keyword is 2–32 letters, digits, - or _."),
    reasoningLevel: z.string().trim().min(1).max(32).optional(),
    model: magicKeywordModelSchema.optional(),
    /** Plain text added to the message, visibly, when the keyword is used (a behavior). */
    instruction: z.string().trim().min(1).max(MAGIC_KEYWORD_INSTRUCTION_MAX_CHARS).optional(),
  })
  .strict()
  .refine((entry) => entry.reasoningLevel !== undefined || entry.model !== undefined || entry.instruction !== undefined, {
    message: "A keyword needs a reasoning effort, a model or an instruction.",
  });
export type MagicKeyword = z.infer<typeof magicKeywordSchema>;

/**
 * Stored settings value: entries are read one by one, so a bad entry is dropped without
 * invalidating the others. Duplicate words (ignoring case) keep the first entry.
 */
export const magicKeywordsSettingSchema = z
  .array(z.unknown())
  .transform((entries) => normalizeMagicKeywords(entries));

export function normalizeMagicKeywords(entries: readonly unknown[]): MagicKeyword[] {
  const result: MagicKeyword[] = [];
  const seen = new Set<string>();
  for (const entry of entries) {
    const parsed = magicKeywordSchema.safeParse(entry);
    if (!parsed.success) continue;
    const key = parsed.data.word.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(parsed.data);
    if (result.length >= MAGIC_KEYWORDS_MAX) break;
  }
  return result;
}

/** A list the settings page may save: every entry valid and no duplicate words. */
export function validateMagicKeywords(entries: readonly unknown[]): { ok: true; keywords: MagicKeyword[] } | { ok: false; message: string } {
  if (entries.length > MAGIC_KEYWORDS_MAX) return { ok: false, message: `At most ${MAGIC_KEYWORDS_MAX} keywords.` };
  const seen = new Set<string>();
  const keywords: MagicKeyword[] = [];
  for (const entry of entries) {
    const parsed = magicKeywordSchema.safeParse(entry);
    if (!parsed.success) return { ok: false, message: parsed.error.issues[0]?.message ?? "Invalid keyword." };
    const key = parsed.data.word.toLowerCase();
    if (seen.has(key)) return { ok: false, message: `“${parsed.data.word}” is listed twice.` };
    seen.add(key);
    keywords.push(parsed.data);
  }
  return { ok: true, keywords };
}

/** Removes inline code and fenced code blocks, keeping line structure. */
function stripCode(text: string): string {
  return text.replace(/```[\s\S]*?(?:```|$)/gu, " ").replace(/`[^`\n]*`/gu, " ");
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

/** Keywords that appear in the text as whole words (ignoring case and code), in settings order. */
export function findMagicKeywords(text: string, keywords: readonly MagicKeyword[]): MagicKeyword[] {
  if (keywords.length === 0 || !text) return [];
  const plain = stripCode(text);
  return keywords.filter((keyword) =>
    new RegExp(`(?<![\\p{L}\\p{N}_-])${escapeRegExp(keyword.word)}(?![\\p{L}\\p{N}_-])`, "iu").test(plain),
  );
}

/**
 * The keywords with their reasoning-effort effect removed (setting "Apply reasoning levels from keywords" off);
 * a keyword left with no model or instruction effect is dropped, so it matches nothing.
 */
export function withoutReasoningEffects(keywords: readonly MagicKeyword[]): MagicKeyword[] {
  return keywords.flatMap((keyword) => {
    const { reasoningLevel: _removed, ...rest } = keyword;
    return rest.model !== undefined || rest.instruction !== undefined ? [rest as MagicKeyword] : [];
  });
}

export interface MagicKeywordEffect {
  reasoningLevel?: { level: string; keywordId: string };
  model?: { providerId: string; modelId: string; keywordId: string };
}

/** Per field, the first matching keyword in settings order wins. */
export function combineMagicKeywordEffects(matches: readonly MagicKeyword[]): MagicKeywordEffect {
  const effect: MagicKeywordEffect = {};
  for (const match of matches) {
    if (!effect.reasoningLevel && match.reasoningLevel) {
      effect.reasoningLevel = { level: match.reasoningLevel, keywordId: match.id };
    }
    if (!effect.model && match.model) effect.model = { ...match.model, keywordId: match.id };
  }
  return effect;
}

/** What the composer knows about one configured model. */
export interface MagicKeywordModelInfo {
  providerId: string;
  modelId: string;
  enabled: boolean;
  reasoningLevels: readonly string[];
  defaultReasoningLevel?: string;
}

export interface MagicKeywordSelection {
  providerId: string;
  modelId: string;
  options?: { reasoningLevel?: string };
}

export type MagicKeywordSkip =
  | { field: "model"; keywordId: string; reason: "notConfigured" }
  | { field: "reasoningLevel"; keywordId: string; reason: "notOffered"; modelId: string };

/**
 * Applies the effect to a submission's model selection. Returns the new selection (or the same
 * object when nothing applies) and the parts that were skipped. Only the model and its reasoning
 * level can change; callers copy every other submission field unchanged.
 */
export function applyMagicKeywordEffect(
  selection: MagicKeywordSelection,
  effect: MagicKeywordEffect,
  models: readonly MagicKeywordModelInfo[],
): { selection: MagicKeywordSelection; applied: boolean; skipped: MagicKeywordSkip[] } {
  const skipped: MagicKeywordSkip[] = [];
  const find = (providerId: string, modelId: string) =>
    models.find((model) => model.providerId === providerId && model.modelId === modelId);
  let target = find(selection.providerId, selection.modelId);
  let providerId = selection.providerId;
  let modelId = selection.modelId;
  let level = selection.options?.reasoningLevel;
  let applied = false;
  if (effect.model) {
    const candidate = find(effect.model.providerId, effect.model.modelId);
    if (candidate?.enabled) {
      if (candidate.providerId !== providerId || candidate.modelId !== modelId) applied = true;
      target = candidate;
      providerId = candidate.providerId;
      modelId = candidate.modelId;
      // The new model's own level unless a keyword sets one it offers.
      if (!level || !candidate.reasoningLevels.includes(level)) {
        level = candidate.defaultReasoningLevel ?? candidate.reasoningLevels[0];
      }
    } else {
      skipped.push({ field: "model", keywordId: effect.model.keywordId, reason: "notConfigured" });
    }
  }
  if (effect.reasoningLevel) {
    if (target?.reasoningLevels.includes(effect.reasoningLevel.level)) {
      if (level !== effect.reasoningLevel.level) applied = true;
      level = effect.reasoningLevel.level;
    } else {
      skipped.push({
        field: "reasoningLevel",
        keywordId: effect.reasoningLevel.keywordId,
        reason: "notOffered",
        modelId,
      });
    }
  }
  if (!applied) return { selection, applied: false, skipped };
  return {
    selection: { providerId, modelId, ...(level ? { options: { reasoningLevel: level } } : {}) },
    applied: true,
    skipped,
  };
}

/**
 * The message as sent: the typed text, then one line per matching keyword with an instruction, in
 * settings order. The added lines are part of the visible message, so nothing is hidden.
 */
export function appendMagicKeywordInstructions(text: string, matches: readonly MagicKeyword[]): string {
  const lines = matches
    .filter((keyword) => keyword.instruction)
    .map((keyword) => `[${keyword.word}] ${keyword.instruction}`);
  if (lines.length === 0) return text;
  return `${text.replace(/\s+$/u, "")}\n\n${lines.join("\n")}`;
}

const REASONING_LABELS: Record<string, string> = {
  default: "Default reasoning",
  off: "No reasoning",
  minimal: "Minimal reasoning",
  low: "Low reasoning",
  medium: "Medium reasoning",
  high: "High reasoning",
  xhigh: "Extra high reasoning",
  max: "Maximum reasoning",
};

export function describeReasoningLevel(level: string): string {
  return REASONING_LABELS[level] ?? `Reasoning: ${level}`;
}

/** The suggested entries offered by "Add suggested keywords". */
export const SUGGESTED_MAGIC_KEYWORDS: ReadonlyArray<Omit<MagicKeyword, "id">> = [
  { word: "ultrathink", reasoningLevel: "high" },
  { word: "quick", reasoningLevel: "low" },
  {
    word: "orchestrate",
    instruction:
      "Split this work into independent parts and run them in parallel with subagents (use the CreateWorkflow tool when it is available, otherwise the Agent tool), then check and combine their results.",
  },
];
