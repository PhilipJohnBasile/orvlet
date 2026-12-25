// Reading order of a review (specs/review-and-diff.md, "Guide rail"): the schema of one step and the lenient
// normalizer of the reviewer's list. Pure: no file system or process access.
import { z } from "zod";
import { CHANGE_REVIEW_TITLE_MAX_LENGTH } from "./change-review-limits.js";
import { PLAN_STEP_REVIEW_MAX_READING_ORDER } from "./plan-step-review.js";

/** One step of the reviewer's reading order (specs/review-and-diff.md, "Guide rail"): a file and why to read it. */
export const changeReviewReadingStepSchema = z
  .object({ path: z.string().trim().min(1).max(4_096), why: z.string().trim().max(CHANGE_REVIEW_TITLE_MAX_LENGTH) })
  .strict();
export type ChangeReviewReadingStep = z.infer<typeof changeReviewReadingStepSchema>;

/** The valid steps of a reading order, first mention of a path wins, at most the plan-step cap. Pure. */
export function normalizeChangeReviewReadingOrder(candidate: unknown): ChangeReviewReadingStep[] {
  if (!Array.isArray(candidate)) return [];
  const seen = new Set<string>();
  const steps: ChangeReviewReadingStep[] = [];
  for (const item of candidate) {
    const parsed = changeReviewReadingStepSchema.safeParse(item);
    if (!parsed.success || seen.has(parsed.data.path) || steps.length >= PLAN_STEP_REVIEW_MAX_READING_ORDER) continue;
    seen.add(parsed.data.path);
    steps.push(parsed.data);
  }
  return steps;
}
