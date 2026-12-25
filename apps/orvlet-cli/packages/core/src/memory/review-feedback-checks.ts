// Recall-time check of review-feedback memories (row 1714; specs/review-feedback-memory.md): each
// memory bound to a symbol is recalled only while that symbol is unchanged in the project's files;
// otherwise it is suppressed from every view. Reads only the bound file of each such memory.

import { createHash } from "node:crypto";
import { join } from "node:path";
import type { FileSystemPort } from "@orvlet/contracts";
import { checkReviewBinding, type ReviewBindingCheck } from "@orvlet/shared/review-feedback-memory";

import type { MemoryRecord } from "./record.js";

export type ReviewFeedbackChecks = ReadonlyMap<string, ReviewBindingCheck>;

const sha256 = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");

export async function checkReviewFeedbackMemories(
  records: readonly MemoryRecord[],
  fileSystem: FileSystemPort,
  signal?: AbortSignal,
): Promise<ReviewFeedbackChecks> {
  const checks = new Map<string, ReviewBindingCheck>();
  const texts = new Map<string, Promise<string | undefined>>();
  for (const record of records) {
    const binding = record.reviewFeedback;
    if (!binding) continue;
    const path = join(binding.root, binding.path);
    let text = texts.get(path);
    if (!text) {
      text = fileSystem.readTextFile({ path }, signal ? { signal } : undefined).then(
        (read) => read.content,
        () => undefined,
      );
      texts.set(path, text);
    }
    checks.set(record.name, checkReviewBinding(await text, binding.symbol, sha256));
  }
  return checks;
}
