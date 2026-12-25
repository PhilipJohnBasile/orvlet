import type {
  ApprovalReviewerHardLimitCategory,
} from "@orvlet/shared/approval-reviewer";

export interface ApprovalReviewerRequestFacts {
  readonly toolName: string;
  readonly input: unknown;
  /** The permission service's risk level for the request. */
  readonly riskLevel: string;
  /** The task's workspace root; without it every path counts as outside the workspace. */
  readonly workspaceRoot?: string;
  /**
   * The project's additional folders (specs/multi-folder-projects.md). A path inside one of them
   * is inside the project like a path below the root; relative paths still resolve against the root.
   */
  readonly additionalWorkspaceRoots?: readonly string[];
  /** The user's home folder, used to expand `~`. */
  readonly homeDirectory?: string;
  readonly optionsPolicy?: string;
  /** The user's own hard-deny patterns for Auto mode (row 1819): `Tool` or `Tool(pattern)`. */
  readonly userHardDeny?: readonly string[];
}

export type ApprovalReviewerHardLimitResult =
  | { readonly limited: false }
  | {
      readonly limited: true;
      readonly category: ApprovalReviewerHardLimitCategory;
      /** Short diagnostic (never shown as the headline, never logged with secrets). */
      readonly detail: string;
    };

export const NOT_LIMITED: ApprovalReviewerHardLimitResult = Object.freeze({ limited: false });

export function limit(
  category: ApprovalReviewerHardLimitCategory,
  detail: string,
): ApprovalReviewerHardLimitResult {
  return { limited: true, category, detail };
}
