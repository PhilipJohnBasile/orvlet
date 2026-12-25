// Pinned comments on the design canvas (specs/design-mode.md, row 2889): numbering and status of the element comments of one
// prototype file. Pure; the comments live on the workspace host (specs/element-feedback.md).
import type { ElementCommentResolution, ReviewComment } from "@orvlet/shared";

export type DesignPinStatus = "open" | "sent" | "applied" | "gone";

export interface DesignPin {
  number: number;
  id: string;
  elementId: string;
  tag: string;
  note: string;
  status: DesignPinStatus;
  /** The agent replied with a question and the comment is still open (row 2889c). */
  needsYou: boolean;
  agentReply?: string;
}

/**
 * open: not sent to the agent yet. sent: sent and the file is unchanged. applied: the agent resolved the comment, or the element or the
 * prototype file changed after the send. gone: the element no longer exists. "Needs you" is separate (`needsYou`): the agent set a reply with a question on a comment that is still open.
 */
export function designPinStatus(
  comment: Pick<ReviewComment, "status" | "sentAt">,
  resolution: Pick<ElementCommentResolution, "state"> | undefined,
  fileChangedSinceComment = false,
): DesignPinStatus {
  if (comment.status === "resolved") return "applied";
  if (resolution?.state === "deleted") return "gone";
  if (comment.sentAt === undefined) return "open";
  // After the send, a changed element (its text) or a revised file (a style, a class) counts as the agent's revision.
  return resolution?.state === "stale" || fileChangedSinceComment ? "applied" : "sent";
}

/** The element comments of one file as numbered pins, in the order they were made. */
export function buildDesignPins(
  comments: readonly ReviewComment[],
  path: string,
  resolutions: ReadonlyMap<string, Pick<ElementCommentResolution, "state">>,
  currentFileSha256?: string,
): DesignPin[] {
  const pins: DesignPin[] = [];
  for (const comment of comments) {
    const anchor = comment.anchor;
    if (anchor.kind !== "element" || anchor.path !== path || anchor.target.type !== "markupElement") continue;
    pins.push({
      number: pins.length + 1,
      id: comment.id,
      elementId: anchor.target.elementId,
      tag: anchor.target.tag,
      note: comment.body,
      status: designPinStatus(comment, resolutions.get(comment.id), currentFileSha256 !== undefined && anchor.documentSha256 !== currentFileSha256),
      needsYou: comment.status === "open" && comment.agentReply?.askedQuestion === true,
      ...(comment.agentReply ? { agentReply: comment.agentReply.text } : {}),
    });
  }
  return pins;
}

/** Poll interval for pins awaiting the agent (row 2889d); a local Host read, not a network retry. */
export const DESIGN_PIN_POLL_MS = 4000;

/** True while a comment has been sent and is still unresolved, so the agent may change it on the Host. */
export function designPinsAwaitAgent(comments: readonly Pick<ReviewComment, "status" | "sentAt">[]): boolean {
  return comments.some((comment) => comment.status !== "resolved" && comment.sentAt !== undefined);
}
