import {
  ServiceChannels,
  type ElementCommentResolution,
  type ElementSnapshot,
  type ReviewComment,
  type ReviewCommentAnchor,
} from "@orvlet/shared";
import { createServiceDescriptor } from "../descriptors.js";

/**
 * Review comments kept with a task (specs/review-feedback.md) on the host that owns the workspace.
 * The renderer reaches it through the workspace's own services, like artifact versions, so a remote
 * workspace keeps its comments on the remote host.
 */
export interface ReviewCommentScope {
  taskId: string;
}

export interface IReviewCommentService {
  list(params: ReviewCommentScope): Promise<ReviewComment[]>;
  add(params: ReviewCommentScope & { anchor: ReviewCommentAnchor; body: string }): Promise<ReviewComment>;
  /** Changes the body and/or the status (resolve / reopen). */
  update(
    params: ReviewCommentScope & { id: string; body?: string; status?: ReviewComment["status"] },
  ): Promise<ReviewComment>;
  remove(params: ReviewCommentScope & { id: string }): Promise<void>;
  /** Records that these comments were sent; `deliveredTo` names the review chat that received them. */
  markSent(params: ReviewCommentScope & { ids: string[]; deliveredTo?: string }): Promise<ReviewComment[]>;
  /**
   * The agent of a review chat resolves comments (specs/review-feedback.md, "Review conversations"):
   * only comments whose `deliveredTo` is the asking session; every other id is refused with a reason.
   */
  resolveDelivered(
    params: ReviewCommentScope & { requesterSessionId: string; ids: string[] },
  ): Promise<{ resolved: string[]; refused: Array<{ id: string; reason: string }> }>;
  /**
   * The agent of a review chat replies to comments delivered to it (specs/element-feedback.md, "Agent reply"). A reply never
   * resolves its comment; other ids are refused with a reason. Rejects reply text over the limit.
   */
  replyDelivered(
    params: ReviewCommentScope & {
      requesterSessionId: string;
      replies: Array<{ id: string; text: string; askedQuestion: boolean }>;
    },
  ): Promise<{ replied: string[]; refused: Array<{ id: string; reason: string }> }>;
  /**
   * Element feedback (specs/element-feedback.md): the elements of one file inside the workspace,
   * as the file is now. Reads only; refuses files outside `workspacePath`.
   */
  elementSnapshot(params: { workspacePath: string; path: string }): Promise<ElementSnapshot>;
  /** Resolves every element comment of the task against the files as they are now. Writes nothing. */
  resolveElements(params: ReviewCommentScope & { workspacePath: string }): Promise<ElementCommentResolution[]>;
  /**
   * The reviewed rebase of one element comment: its anchor becomes the element as it is now. Refused
   * for a deleted element or one that cannot be located without guessing. A user action only.
   */
  reanchor(params: ReviewCommentScope & { workspacePath: string; id: string }): Promise<ReviewComment>;
}

export const IReviewCommentService = createServiceDescriptor<IReviewCommentService>(
  ServiceChannels.ReviewComments,
);
