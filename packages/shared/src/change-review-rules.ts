/**
 * Repository review rules (specs/change-review.md, "Repository review rules"; ledger row 1672): the
 * wire schema and the pure parser of review-rules sections in AGENTS.md files.
 */
import { z } from "zod";

export const CHANGE_REVIEW_MAX_RULES = 40;
export const CHANGE_REVIEW_RULE_MAX_LENGTH = 1_000;
export const CHANGE_REVIEW_RULE_ID_PATTERN = /^R[1-9]\d{0,2}$/u;

export const changeReviewRuleSchema = z
  .object({
    id: z.string().regex(CHANGE_REVIEW_RULE_ID_PATTERN),
    text: z.string().trim().min(1).max(CHANGE_REVIEW_RULE_MAX_LENGTH),
    /** The instruction file the rule came from, relative to the workspace root. */
    source: z.string().min(1).max(4_096),
  })
  .strict();
export type ChangeReviewRule = z.infer<typeof changeReviewRuleSchema>;

/**
 * The repository's review rules for one review. `applied`: the rules were given to the reviewer;
 * `none`: the folder is trusted but no instruction file has a review-rules section; `untrusted`:
 * the folder is not trusted, so no instruction file was read for rules; `unavailable`: the files
 * could not be read.
 */
export const changeReviewRulesStatusSchema = z.enum(["applied", "none", "untrusted", "unavailable"]);
export type ChangeReviewRulesStatus = z.infer<typeof changeReviewRulesStatusSchema>;

export const changeReviewRulesSchema = z
  .object({
    status: changeReviewRulesStatusSchema,
    rules: z.array(changeReviewRuleSchema).max(CHANGE_REVIEW_MAX_RULES),
    /** Instruction files that contributed at least one rule, outermost first. */
    sources: z.array(z.string().min(1).max(4_096)).max(32),
    /** Rules left out because of the count or length limits. */
    droppedCount: z.number().int().nonnegative(),
  })
  .strict();
export type ChangeReviewRules = z.infer<typeof changeReviewRulesSchema>;




/** A heading that opens a review-rules section: "Review rules", "Code review rules", "Review guidelines". */
const REVIEW_RULES_HEADING = /^(#{1,6})[ \t]+(?:code[ \t]+)?review[ \t]+(?:rules|guidelines)[ \t]*#*[ \t]*$/iu;
const HEADING = /^(#{1,6})[ \t]+\S/u;
const BULLET = /^[ \t]{0,3}(?:[-*+]|\d{1,3}[.)])[ \t]+(.*)$/u;
const FENCE = /^[ \t]{0,3}(?:```|~~~)/u;

/**
 * The rule texts of every review-rules section in one Markdown instruction file, in order. A
 * section runs from its heading to the next heading of the same or a higher level. List items are
 * rules (indented continuation lines join the item); a section without list items uses its
 * paragraphs. Code fences are skipped. Pure.
 */
export function parseReviewRulesSections(markdown: string): string[] {
  const lines = markdown.replace(/\r\n?/gu, "\n").split("\n");
  const rules: string[] = [];
  let sectionLevel = 0;
  let inFence = false;
  let items: string[] = [];
  let paragraphs: string[] = [];
  let current: string[] | null = null;
  let paragraph: string[] = [];
  const flushParagraph = () => {
    if (paragraph.length > 0) paragraphs.push(paragraph.join(" "));
    paragraph = [];
  };
  const flushSection = () => {
    flushParagraph();
    if (current) items.push(current.join(" "));
    current = null;
    rules.push(...(items.length > 0 ? items : paragraphs).map((text) => text.replace(/\s+/gu, " ").trim()).filter(Boolean));
    items = [];
    paragraphs = [];
  };
  for (const line of lines) {
    if (FENCE.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const opener = REVIEW_RULES_HEADING.exec(line.trim());
    const heading = HEADING.exec(line);
    if (heading) {
      const level = heading[1]!.length;
      if (sectionLevel > 0 && level <= sectionLevel) {
        flushSection();
        sectionLevel = 0;
      }
      if (opener) sectionLevel = opener[1]!.length;
      continue;
    }
    if (sectionLevel === 0) continue;
    const bullet = BULLET.exec(line);
    if (bullet) {
      flushParagraph();
      if (current) items.push(current.join(" "));
      current = [bullet[1]!.trim()];
      continue;
    }
    if (!line.trim()) {
      if (current) {
        items.push(current.join(" "));
        current = null;
      }
      flushParagraph();
      continue;
    }
    if (current && /^[ \t]+\S/u.test(line)) current.push(line.trim());
    else {
      if (current) {
        items.push(current.join(" "));
        current = null;
      }
      paragraph.push(line.trim());
    }
  }
  if (sectionLevel > 0) flushSection();
  return rules;
}

/**
 * Numbers the rules of several files (outermost first) R1, R2, … and applies the limits: at most
 * 40 rules of at most 1,000 characters each. A longer rule is left out and counted rather than cut,
 * so a rule never changes meaning by being shortened.
 */
export function collectChangeReviewRules(
  files: ReadonlyArray<{ source: string; markdown: string }>,
): Omit<ChangeReviewRules, "status"> {
  const rules: ChangeReviewRule[] = [];
  const sources: string[] = [];
  let droppedCount = 0;
  for (const file of files) {
    let contributed = false;
    for (const text of parseReviewRulesSections(file.markdown)) {
      if (text.length > CHANGE_REVIEW_RULE_MAX_LENGTH || rules.length >= CHANGE_REVIEW_MAX_RULES) {
        droppedCount += 1;
        continue;
      }
      rules.push({ id: `R${rules.length + 1}`, text, source: file.source });
      contributed = true;
    }
    if (contributed && sources.length < 32) sources.push(file.source);
  }
  return { rules, sources, droppedCount };
}

/** The finding's cited rule ids that name a rule of this review, without duplicates. */
export function knownChangeReviewRuleIds(
  ruleIds: readonly string[] | undefined,
  rules: readonly Pick<ChangeReviewRule, "id">[],
): string[] {
  if (!ruleIds || ruleIds.length === 0) return [];
  const known = new Set(rules.map((rule) => rule.id));
  const result: string[] = [];
  for (const raw of ruleIds) {
    const id = /^\d+$/u.test(raw.trim()) ? `R${raw.trim()}` : raw.trim().toUpperCase();
    if (known.has(id) && !result.includes(id)) result.push(id);
  }
  return result;
}
