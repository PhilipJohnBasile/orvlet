// ApplyPatch against the reviewer's hard limits (specs/approval-reviewer.md,
// specs/patch-and-structural-edit-tools.md): every file a patch names is a write.
import type { ApprovalReviewerHardLimitResult } from "./hard-limits.js";
import { parsePatch, patchOperationPaths } from "../../tool/apply-patch/parse.js";

/**
 * The first limit any path of the patch hits (checked with the write-path classifier), an
 * "uninspectable" limit for a patch that does not parse, or undefined when nothing is limited.
 */
export function classifyPatchHardLimit(
  patch: unknown,
  classifyWritePath: (path: string) => ApprovalReviewerHardLimitResult | undefined,
): ApprovalReviewerHardLimitResult | undefined {
  const uninspectable = (detail: string): ApprovalReviewerHardLimitResult => ({ limited: true, category: "uninspectable", detail });
  if (typeof patch !== "string") return uninspectable("patch");
  let paths: string[];
  try {
    paths = patchOperationPaths(parsePatch(patch));
  } catch {
    return uninspectable("patch syntax");
  }
  if (paths.length === 0) return uninspectable("patch paths");
  for (const path of paths) {
    const limited = classifyWritePath(path);
    if (limited) return limited;
  }
  return undefined;
}
