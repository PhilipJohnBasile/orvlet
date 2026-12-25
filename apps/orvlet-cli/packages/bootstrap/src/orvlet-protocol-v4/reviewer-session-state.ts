import { APPROVAL_REVIEWER_DENIAL_LIMIT, type ApprovalReviewerState } from "@orvlet/shared/approval-reviewer";

/** Registry-owned reviewer state. It carries no pending actions or permission grants. */
export class ReviewerSessionState {
  private readonly paused = new Set<string>();
  private readonly denials = new Map<string, number>();
  private readonly recent = new Map<string, string>();

  remember(interactionId: string, sessionId: string): void {
    this.recent.set(interactionId, sessionId);
    while (this.recent.size > 256) {
      const oldest = this.recent.keys().next().value;
      if (oldest === undefined) break;
      this.recent.delete(oldest);
    }
  }

  sessionFor(interactionId: string): string | undefined {
    return this.recent.get(interactionId);
  }

  recordDenial(sessionId: string): boolean {
    const count = (this.denials.get(sessionId) ?? 0) + 1;
    this.denials.set(sessionId, count);
    return count >= APPROVAL_REVIEWER_DENIAL_LIMIT;
  }

  pause(sessionId: string): void {
    this.paused.add(sessionId);
  }

  isPaused(sessionId: string): boolean {
    return this.paused.has(sessionId);
  }

  pauseState(sessionId: string): ApprovalReviewerState {
    return { status: "paused", ...((this.denials.get(sessionId) ?? 0) >= APPROVAL_REVIEWER_DENIAL_LIMIT ? { cause: "denial_limit" as const } : {}) };
  }
}
