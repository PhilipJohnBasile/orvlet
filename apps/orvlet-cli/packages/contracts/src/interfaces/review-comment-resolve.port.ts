// ReviewCommentResolve (specs/review-feedback.md). The protocol host implements this port per session by
// asking the owning Host, which resolves only comments delivered to the asking session.

export interface ReviewCommentResolvePortResponse {
  resolved: string[];
  replied?: string[];
  refused: Array<{ id: string; reason: string }>;
}

/** Thrown when the Host does not offer review comments, so the tool can say so instead of failing. */
export class ReviewCommentResolveUnavailableError extends Error {
  constructor(message = "Review comments are not available on this Orvlet host.") {
    super(message);
    this.name = "ReviewCommentResolveUnavailableError";
  }
}

export interface ReviewCommentResolvePort {
  resolve(input: {
    sessionId: string;
    reviewTaskId: string;
    ids: string[];
    replies?: Array<{ id: string; text: string; askedQuestion: boolean }>;
    abortSignal?: AbortSignal;
  }): Promise<ReviewCommentResolvePortResponse>;
}
