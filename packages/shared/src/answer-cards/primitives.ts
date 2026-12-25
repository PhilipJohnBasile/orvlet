import { z } from "zod";

// Shared by every native answer type (specs/intelligent-answers.md). Kept apart from the parser so
// component modules can reuse them without importing the parser that imports them.

export const answerId = z
  .string()
  .regex(/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/)
  .refine((value) => !["__proto__", "constructor", "prototype"].includes(value));
/** Line breaks (also U+2028/U+2029), tabs, other control characters and whitespace runs. */
const LABEL_BREAKS = /[\s\p{Cc}]+/gu;

/** The one-line form a card shows a label in: every break or run is one space, then trimmed. */
export function singleLineAnswerText(value: string): string {
  return value.replace(LABEL_BREAKS, " ").trim();
}

/**
 * Titles and labels render on one line, so they are normalized before the length check; a copied
 * result can then never hold a line (such as an extra `- [x]` task) that the card does not show.
 */
export const answerLabel = z.string().transform(singleLineAnswerText).pipe(z.string().min(1).max(120));
export const answerComponentBase = {
  id: answerId,
  title: answerLabel,
  summary: z.string().max(1_000).optional(),
};

// Follow-up drafts (specs/intelligent-answers.md, "Follow-up drafts from answer choices"). Form,
// whatif, checklist and quiz records may name the button and start the draft; they cannot send it.
export const ANSWER_FOLLOW_UP_LABEL_MAX_CHARS = 40;
export const ANSWER_FOLLOW_UP_PROMPT_MAX_CHARS = 500;
export const ANSWER_FOLLOW_UP_MAX_PLACEHOLDERS = 16;
/** `{fieldId}` in a follow-up prompt; the same shape as form template placeholders. */
export const ANSWER_FOLLOW_UP_PLACEHOLDER = /\{([a-zA-Z][a-zA-Z0-9_-]{0,63})\}/gu;

export const answerFollowUpSchema = z.strictObject({
  label: z.string().trim().min(1).max(ANSWER_FOLLOW_UP_LABEL_MAX_CHARS).optional(),
  prompt: z.string().trim().min(1).max(ANSWER_FOLLOW_UP_PROMPT_MAX_CHARS).optional(),
});
export type AnswerFollowUp = z.infer<typeof answerFollowUpSchema>;

/**
 * The first problem with a follow-up prompt, or null. `fields` names what `{fieldId}` may insert;
 * null allows no placeholder. A prompt never starts like a `/` command or `!` shell command and
 * carries no link syntax, so the draft it starts cannot run or reference anything when sent.
 */
export function answerFollowUpPromptIssue(
  prompt: string | undefined,
  fields: ReadonlySet<string> | null,
): string | null {
  if (prompt === undefined) return null;
  if (!/^[\p{L}\p{N}]/u.test(prompt)) return "A follow-up prompt starts with a letter or digit.";
  if (prompt.includes("://") || prompt.includes("](")) return "A follow-up prompt cannot contain links.";
  const names = [...prompt.matchAll(ANSWER_FOLLOW_UP_PLACEHOLDER)].map((match) => match[1]!);
  if (names.length === 0) return null;
  if (!fields) return "This card's follow-up prompt takes no placeholders.";
  if (names.length > ANSWER_FOLLOW_UP_MAX_PLACEHOLDERS)
    return "A follow-up prompt has at most 16 placeholders.";
  if (names.some((name) => !fields.has(name))) return "A follow-up placeholder names no field.";
  return null;
}

export type Expression = number | string | [string, ...Expression[]];
const binary = new Set(["add", "sub", "mul", "div", "pow", "min", "max", "eq", "ne", "lt", "le", "gt", "ge"]);
const unary = new Set(["abs", "sqrt", "sin", "cos", "log", "exp", "round", "floor", "ceil", "rand"]);
/** The index name inside a `sum` body: 1, 2, … count. */
export const ANSWER_SUM_INDEX = "k";
/** The most terms one `sum` adds. */
export const ANSWER_SUM_MAX_TERMS = 1_000;
/** Node evaluations one expression may spend (a `sum` repeats its body). */
export const ANSWER_EVALUATION_BUDGET = 200_000;

export function validateAnswerExpression(value: unknown, fields: Set<string>): value is Expression {
  let nodes = 0;
  const visit = (part: unknown, depth: number, inSum: boolean): boolean => {
    if (++nodes > 128 || depth > 12) return false;
    if (typeof part === "number") return Number.isFinite(part);
    if (typeof part === "string") return fields.has(part) || (inSum && part === ANSWER_SUM_INDEX);
    if (!Array.isArray(part) || typeof part[0] !== "string") return false;
    if (part[0] === "if")
      return part.length === 4 && part.slice(1).every((child) => visit(child, depth + 1, inSum));
    // [sum, count, body]: the body sees `k`; sums do not nest, so the work stays bounded. A field named
    // `k` would be shadowed by the index, so a sum is refused wherever such a field is in scope.
    if (part[0] === "sum")
      return !inSum && !fields.has(ANSWER_SUM_INDEX) && part.length === 3 && visit(part[1], depth + 1, false) && visit(part[2], depth + 1, true);
    const arity = binary.has(part[0]) ? 2 : unary.has(part[0]) ? 1 : -1;
    return part.length === arity + 1 && part.slice(1).every((child) => visit(child, depth + 1, inSum));
  };
  return visit(value, 0, false);
}

/**
 * A pseudo-random number in [0, 1) that depends only on the rounded seed (a 32-bit integer mix), so
 * the same inputs always give the same "random" sample and nothing else is read.
 */
export function answerSeededRandom(seed: number): number {
  let z = (((Math.round(seed) % 4_294_967_296) + 4_294_967_296) % 4_294_967_296) | 0;
  z = (z + 0x6d2b79f5) | 0;
  z = Math.imul(z ^ (z >>> 15), z | 1);
  z ^= z + Math.imul(z ^ (z >>> 7), z | 61);
  return ((z ^ (z >>> 14)) >>> 0) / 4_294_967_296;
}

/** Equal within a relative 1e-9, so 0.1 + 0.2 equals 0.3. */
function nearlyEqual(a: number, b: number): boolean {
  return Math.abs(a - b) <= 1e-9 * Math.max(1, Math.abs(a), Math.abs(b));
}

/** A shared allowance of node evaluations; a whole what-if run can pass one for all its rows. */
export interface AnswerEvaluationBudget {
  remaining: number;
}

/** Arithmetic is bounded data, never executable model-authored source. */
export function evaluateAnswerExpression(
  expression: unknown,
  values: Record<string, number>,
  budget: AnswerEvaluationBudget = { remaining: ANSWER_EVALUATION_BUDGET },
): number | null {
  if (!validateAnswerExpression(expression, new Set(Object.keys(values)))) return null;
  let index = NaN;
  const visit = (part: Expression): number => {
    if (--budget.remaining < 0) return NaN;
    if (typeof part === "number") return part;
    if (typeof part === "string") {
      if (part === ANSWER_SUM_INDEX && Number.isFinite(index)) return index;
      return Object.hasOwn(values, part) ? values[part]! : NaN;
    }
    if (part[0] === "if") {
      const condition = visit(part[1]!);
      if (!Number.isFinite(condition)) return NaN;
      return visit(condition !== 0 ? part[2]! : part[3]!);
    }
    if (part[0] === "sum") {
      const count = Math.round(visit(part[1]!));
      if (!Number.isFinite(count) || count < 0 || count > ANSWER_SUM_MAX_TERMS) return NaN;
      let total = 0;
      for (let term = 1; term <= count; term++) {
        index = term;
        const value = visit(part[2]!);
        if (!Number.isFinite(value)) {
          index = NaN;
          return NaN;
        }
        total += value;
      }
      index = NaN;
      return total;
    }
    const a = visit(part[1]!);
    const b = part.length === 3 ? visit(part[2]!) : NaN;
    if (!Number.isFinite(a) || (part.length === 3 && !Number.isFinite(b))) return NaN;
    switch (part[0]) {
      case "add":
        return a + b;
      case "sub":
        return a - b;
      case "mul":
        return a * b;
      case "div":
        return b === 0 ? NaN : a / b;
      case "pow":
        return Math.pow(a, b);
      case "min":
        return Math.min(a, b);
      case "max":
        return Math.max(a, b);
      case "eq":
        return nearlyEqual(a, b) ? 1 : 0;
      case "ne":
        return nearlyEqual(a, b) ? 0 : 1;
      case "lt":
        return a < b && !nearlyEqual(a, b) ? 1 : 0;
      case "le":
        return a < b || nearlyEqual(a, b) ? 1 : 0;
      case "gt":
        return a > b && !nearlyEqual(a, b) ? 1 : 0;
      case "ge":
        return a > b || nearlyEqual(a, b) ? 1 : 0;
      case "abs":
        return Math.abs(a);
      case "sqrt":
        return Math.sqrt(a);
      case "sin":
        return Math.sin(a);
      case "cos":
        return Math.cos(a);
      case "log":
        return Math.log(a);
      case "exp":
        return Math.exp(a);
      case "round":
        return Math.round(a);
      case "floor":
        return Math.floor(a);
      case "ceil":
        return Math.ceil(a);
      case "rand":
        return answerSeededRandom(a);
      default:
        return NaN;
    }
  };
  const result = visit(expression);
  return Number.isFinite(result) && budget.remaining >= 0 ? result : null;
}
