// Element feedback (specs/element-feedback.md): which element comments a feedback task may include
// and the exact message it starts with. Pure; the comments and their resolution come from the
// workspace host (IReviewCommentService).
import {
  ELEMENT_FEEDBACK_TASK_HEADER,
  describeElementFeedbackItem,
  elementFeedbackIncludable,
  type ElementCommentResolution,
  type ElementResolutionState,
  type ReviewComment,
  type ReviewCommentAnchor,
} from "@orvlet/shared";

export type ElementComment = ReviewComment & { anchor: Extract<ReviewCommentAnchor, { kind: "element" }> };

export function isElementComment(comment: ReviewComment): comment is ElementComment {
  return comment.anchor.kind === "element";
}

export interface ElementFeedbackCandidate {
  comment: ElementComment;
  resolution: ElementCommentResolution | null;
  /** Current and moved comments may be included; changed and deleted ones must be re-anchored or resolved first. */
  includable: boolean;
}

/** The open element comments of one file with their resolution, in the order they were made. */
export function elementFeedbackCandidates(
  comments: readonly ReviewComment[],
  resolutions: readonly ElementCommentResolution[],
  path: string,
): ElementFeedbackCandidate[] {
  const byId = new Map(resolutions.map((resolution) => [resolution.id, resolution]));
  return comments
    .filter(isElementComment)
    .filter((comment) => comment.status === "open" && comment.anchor.path === path)
    .map((comment) => {
      const resolution = byId.get(comment.id) ?? null;
      return { comment, resolution, includable: resolution ? elementFeedbackIncludable(resolution.state) : false };
    });
}

/** The first message of a feedback task: the header, then one item per chosen comment. */
export function buildElementFeedbackTaskMessage(chosen: readonly ElementFeedbackCandidate[]): string {
  const items = chosen.map((candidate, index) =>
    describeElementFeedbackItem(index + 1, candidate.comment.anchor, candidate.comment.body, candidate.resolution ?? undefined),
  );
  return [ELEMENT_FEEDBACK_TASK_HEADER, ...items].join("\n\n");
}

/**
 * The check right before a task is created: every chosen comment must still resolve as current or
 * moved. Returns the ids that no longer do (nothing is created when any is returned).
 */
export function changedSinceReview(
  chosenIds: readonly string[],
  fresh: readonly ElementCommentResolution[],
): string[] {
  const byId = new Map(fresh.map((resolution) => [resolution.id, resolution]));
  return chosenIds.filter((id) => {
    const resolution = byId.get(id);
    return !resolution || !elementFeedbackIncludable(resolution.state);
  });
}

/** `/feedback <path>`: an absolute path, or one relative to the workspace (no `..` leaving it). */
export function resolveFeedbackPath(workspacePath: string, input: string): string | null {
  const raw = input.trim().replace(/^["']|["']$/gu, "");
  if (!raw) return null;
  const root = workspacePath.replace(/\/+$/u, "");
  const joined = raw.startsWith("/") ? raw : `${root}/${raw}`;
  const parts: string[] = [];
  for (const part of joined.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (parts.length === 0) return null;
      parts.pop();
    } else {
      parts.push(part);
    }
  }
  const normalized = `/${parts.join("/")}`;
  return normalized === root || normalized.startsWith(`${root}/`) ? normalized : null;
}

export const ELEMENT_STATE_LABELS: Record<ElementResolutionState, string> = {
  current: "Current",
  moved: "Moved",
  stale: "Changed since the comment",
  deleted: "Deleted",
};

/** A host error written for people, or the fallback. */
export function describeElementFeedbackError(error: unknown, fallback: string): string {
  const message = error instanceof Error ? error.message : "";
  return message && message.length < 300 && /^[A-Z]/u.test(message) ? message : fallback;
}
