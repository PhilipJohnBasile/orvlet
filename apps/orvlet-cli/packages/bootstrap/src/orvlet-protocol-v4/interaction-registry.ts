/* oxlint-disable eslint(max-lines) -- row 1967 adds the action-digest echo to a cohesive registry already at the line cap. */
// v4 interaction response registration (initialization, resolveInteraction).
//
// Background: conversation-product-protocol ...permissions/AskUserQuestion "the reverse request"—the CLI, via
// context.requestClient asks the client and awaits the legacy client RPC RESPONSE reply
// (resolveClientRequest receives it by server-N id). v4 does not use a client RPC response; instead, it sends a
// COMMAND toward `resolveInteraction` (first to arrive wins, late ones are noop).
//
// This registration combines the two response routes: interaction-broker starts the reverse request using the business requestId
// (= v4's interactionId), registers a deferred, and makes requestClient race against that deferred;
// the v4 Command ( handlers/interaction-background.ts) gets resolveInteraction and then looks up this table
// to resolve the matched deferred; on the broker side, Promise.race immediately uses the v4 reply as the receipt, aborting the fallback
// The reverse RPC.
//
// This table only handles "find a deferred by id and answer"; it does not understand the permission/userInput schema
// Difference—broker takes its own registered resolve closure (a known type); the answer is transparent.
// Note: this document is the original v4 infrastructure (letting the v4 legacy list ( broker/server) import this document).
// Legal (dependency direction only permits Old directory → v4 catalog).
import { ASK_USER_QUESTION_E2E_CLOCK_SCALE_ENV } from "@orvlet/shared";
import {
  approvalReviewerApprovalSchema,
  approvalReviewerDenialSchema,
  type ApprovalReviewerApproval,
  type ApprovalReviewerDenial,
  type ApprovalReviewerState,
} from "@orvlet/shared/approval-reviewer";
import { ReviewerSessionState } from "./reviewer-session-state.js";
import { answerWithActionDigest } from "./interaction-answer-digest.js";

export type V4InteractionAnswer = {
  optionId?: string;
  freeText?: string;
  // (elicitation returns, and shares command.ts resolveInteraction
  // answer and synchronize: action when the broker exactly hits it via accept/decline/cancel,
  // content directed at the old userInput response's content; multiple answers (Multiple Answers)/notes are not damaged).
  action?: "accept" | "decline" | "cancel";
  content?: Record<string, unknown>;
  /** Secret-provider references (`op://` / `cmd://`) submitted on `presentation: "secretRequest"` cards. */
  secretReferences?: Record<string, string>;
  /**
   * Set only by `resolveFullAccess` after the Full access grant committed. The broker still
   * resolves the pending tool call as a single allow, but reports "Full access granted" instead of
   * "Approved once". `resolve` strips it so a client answer can never claim it.
   */
  fullAccessGranted?: true;
  /**
   * Set only by `resolveByReviewer` (specs/approval-reviewer.md). The broker resolves the call as a
   * single allow labelled "Approved by reviewer"; `resolve` strips it so a client cannot claim it.
   */
  reviewerApproval?: ApprovalReviewerApproval;
  /** Issued only by denyByReviewer; never accepted from a client. */
  reviewerDenial?: ApprovalReviewerDenial;
};

const ASK_USER_QUESTION_HIDDEN_GRACE_MS = 60_000;
const ASK_USER_QUESTION_AUTO_RESOLUTION_MS = 300_000;
interface V4InteractionRegistryOptions {
  hiddenGraceMs?: number;
  autoResolutionMs?: number;
  now?: () => number;
}

export function resolveV4InteractionRegistryOptionsFromEnv(
  env: NodeJS.ProcessEnv,
): V4InteractionRegistryOptions | undefined {
  if (env.ORVLET_ENV !== "test") return undefined;
  const rawScale = env[ASK_USER_QUESTION_E2E_CLOCK_SCALE_ENV]?.trim();
  if (!rawScale) return undefined;
  const scale = Number(rawScale);
  if (!Number.isFinite(scale) || scale < 1 || scale > 1_000) {
    throw new Error(`${ASK_USER_QUESTION_E2E_CLOCK_SCALE_ENV} must be between 1 and 1000`);
  }
  return {
    hiddenGraceMs: Math.max(1, Math.round(ASK_USER_QUESTION_HIDDEN_GRACE_MS / scale)),
    autoResolutionMs: Math.max(1, Math.round(ASK_USER_QUESTION_AUTO_RESOLUTION_MS / scale)),
  };
}

export type V4InteractionAutoResolution =
  | {
      state: "hiddenGrace" | "visibleCountdown";
      startedAt: number;
      visibleAt: number;
      deadlineAt: number;
    }
  | {
      state: "snoozed";
      startedAt: number;
      snoozedAt: number;
    };

export interface V4InteractionRegistrationOptions {
  sessionId: string;
  kind: "askUserQuestion" | "other";
  /** Row 1967: the digest every answer to this permission interaction echoes. */
  actionDigest?: string;
  fullAccess?: () => Promise<void>;
  /** Approval reviewer hooks of a permission request (specs/approval-reviewer.md). */
  reviewer?: { onPause: () => void };
  initialAutoResolution?: V4InteractionAutoResolution;
  onAutoResolutionUpdated?: (state: V4InteractionAutoResolution) => void | Promise<void>;
  /**
   * Answer admission (row 3105): a user answer this refuses is not delivered and the interaction
   * stays pending, so `resolveInteraction` reports `proto.interactionPending` and the user can retry.
   */
  accepts?: (answer: V4InteractionAnswer) => boolean;
}

interface RegisteredInteraction {
  /** broker The side of the turn: take v4 answer Shot to match schema The answer and resolve the reverse request. */
  resolve: (answer: V4InteractionAnswer) => void;
  options?: V4InteractionRegistrationOptions;
  autoResolution?: V4InteractionAutoResolution;
  /**
   * AskUserQuestion Registration time fixed. permanently placed after closing false, Re-opening will not return to the old problem.
   */
  fullAccessPending?: Promise<void>;
  autoResolutionEligible: boolean;
  visibleTimer?: ReturnType<typeof setTimeout>;
  deadlineTimer?: ReturnType<typeof setTimeout>;
  token: symbol;
}

export class V4InteractionRegistry {
  private readonly pending = new Map<string, RegisteredInteraction>();
  private readonly queuesBySession = new Map<string, string[]>();
  private readonly hiddenGraceMs: number;
  private readonly autoResolutionMs: number;
  private readonly now: () => number;
  private askUserQuestionAutoResolutionEnabled = true;
  /** Sessions whose approval reviewer the user paused (specs/approval-reviewer.md). */
  private readonly reviewerState = new ReviewerSessionState();
  private interactionPreferenceCommandApplied = false;

  constructor(options: V4InteractionRegistryOptions = {}) {
    this.hiddenGraceMs = options.hiddenGraceMs ?? ASK_USER_QUESTION_HIDDEN_GRACE_MS;
    this.autoResolutionMs = options.autoResolutionMs ?? ASK_USER_QUESTION_AUTO_RESOLUTION_MS;
    this.now = options.now ?? Date.now;
  }

  /**
   * broker Return to the reverse request (Return to the cancellation function) broker in finally Calling, no matter how v4 or
   * RPC-response It is clear, and it is clear, it is clear interactionId Registered by ( reannounce Repeated coverage
   * The old reverse — the old reverse request is made broker of race/abort removed, indicating the last time waiting.
   */
  register(
    interactionId: string,
    resolve: (answer: V4InteractionAnswer) => void,
    options?: V4InteractionRegistrationOptions,
  ): () => void {
    const previous = this.pending.get(interactionId);
    const token = Symbol(interactionId);
    if (previous) {
      this.clearTimers(previous);
    }
    const entry: RegisteredInteraction = {
      resolve,
      options,
      token,
      autoResolutionEligible:
        previous?.autoResolutionEligible ??
        (options?.kind === "askUserQuestion" ? this.askUserQuestionAutoResolutionEnabled : false),
      ...(previous?.autoResolution || options?.initialAutoResolution
        ? { autoResolution: previous?.autoResolution ?? options?.initialAutoResolution }
        : {}),
    };
    this.pending.set(interactionId, entry);
    if (options && !previous) {
      const queue = this.queuesBySession.get(options.sessionId) ?? [];
      queue.push(interactionId);
      this.queuesBySession.set(options.sessionId, queue);
    }
    if (options) {
      if (entry.autoResolution) {
        if (options.kind === "askUserQuestion" && !entry.autoResolutionEligible) {
          void this.convertToSnoozed(entry);
        } else {
          this.resumeAutoResolution(interactionId, entry);
        }
      } else {
        this.activateHead(options.sessionId);
      }
    }
    return () => {
      const current = this.pending.get(interactionId);
      if (!current || current.token !== token) return;
      this.remove(interactionId, current);
    };
  }

  /**
   * v4 resolveInteraction Order receipt: submitting response to waiting broker deferred.
   * Return to destiny — not answered (only answered)/has been cancelled/unknown id) the order is successfully accepted
   * (proto.alreadyResolved The word, many ends first to the beginning, late to the answer harmless.)
   */
  resolve(interactionId: string, answer: V4InteractionAnswer): boolean {
    const entry = this.pending.get(interactionId);
    if (!entry || entry.fullAccessPending) return false;
    if (entry.options?.accepts && !entry.options.accepts(answer)) return false;
    // Remove again resolve: resolve It may synchronize broker finally The cancellation, avoiding re-introduction to subsequent submission.
    this.remove(interactionId, entry);
    const clientAnswer = answerWithActionDigest({ ...answer }, entry.options?.actionDigest);
    delete clientAnswer.fullAccessGranted;
    delete clientAnswer.reviewerApproval;
    delete clientAnswer.reviewerDenial;
    entry.resolve(clientAnswer);
    return true;
  }

  /**
   * Approval reviewer path (specs/approval-reviewer.md): releases a still-pending permission request
   * of the same session exactly like a user's "Allow once", labelled as a reviewer approval. A user
   * answer, a Full access grant in progress or a settled request wins; the late verdict is a no-op.
   */
  resolveByReviewer(
    interactionId: string,
    sessionId: string,
    approval: ApprovalReviewerApproval,
    expectedReviewer?: V4InteractionRegistrationOptions["reviewer"],
  ): boolean {
    const parsed = approvalReviewerApprovalSchema.safeParse(approval);
    if (!parsed.success) return false;
    const entry = this.pending.get(interactionId);
    if (!entry || entry.fullAccessPending) return false;
    if (entry.options?.sessionId !== sessionId || entry.options.kind !== "other") return false;
    if (!entry.options.reviewer || this.reviewerState.isPaused(sessionId)) return false;
    if (expectedReviewer && entry.options.reviewer !== expectedReviewer) return false;
    this.remove(interactionId, entry);
    this.reviewerState.remember(interactionId, sessionId);
    entry.resolve(answerWithActionDigest({ optionId: "allowOnce", reviewerApproval: parsed.data }, entry.options.actionDigest));
    return true;
  }

  /** Refuse one registered action and bound repeated attempts, without granting any permission. */
  denyByReviewer(
    interactionId: string,
    sessionId: string,
    denial: ApprovalReviewerDenial,
    expectedReviewer?: V4InteractionRegistrationOptions["reviewer"],
  ): boolean {
    const parsed = approvalReviewerDenialSchema.safeParse(denial);
    if (!parsed.success) return false;
    const entry = this.pending.get(interactionId);
    if (!entry || entry.fullAccessPending) return false;
    if (entry.options?.sessionId !== sessionId || entry.options.kind !== "other") return false;
    if (!entry.options.reviewer || this.reviewerState.isPaused(sessionId)) return false;
    if (expectedReviewer && entry.options.reviewer !== expectedReviewer) return false;
    this.remove(interactionId, entry);
    this.reviewerState.remember(interactionId, sessionId);
    const paused = this.reviewerState.recordDenial(sessionId);
    if (paused) this.pauseReviewer(interactionId);
    entry.resolve({
      optionId: "deny",
      reviewerDenial: {
        risk: parsed.data.risk,
        reason: parsed.data.reason,
        ...(paused ? { paused: true } : {}),
      },
    });
    return true;
  }

  /**
   * Pauses the approval reviewer for the session that owns a pending permission request or a
   * recent reviewer approval. One-way for the life of this agent process.
   */
  pauseReviewer(interactionId: string): boolean {
    const entry = this.pending.get(interactionId);
    const sessionId =
      entry?.options?.kind === "other"
        ? entry.options.sessionId
        : this.reviewerState.sessionFor(interactionId);
    if (!sessionId) return false;
    this.reviewerState.pause(sessionId);
    for (const pending of this.pending.values()) {
      if (pending.options?.sessionId === sessionId) pending.options.reviewer?.onPause();
    }
    return true;
  }

  isReviewerPaused(sessionId: string): boolean {
    return this.reviewerState.isPaused(sessionId);
  }

  isReviewerRegistrationCurrent(interactionId: string, sessionId: string, reviewer: V4InteractionRegistrationOptions["reviewer"]): boolean {
    const options = this.pending.get(interactionId)?.options;
    return Boolean(reviewer && options?.sessionId === sessionId && options.reviewer === reviewer);
  }

  reviewerPauseState(sessionId: string): ApprovalReviewerState {
    return this.reviewerState.pauseState(sessionId);
  }

  /** Reaction with authorized side effects only to registered ones session Capacity is open; failure retains the request for re-examination. */
  async resolveFullAccess(interactionId: string, sessionId: string): Promise<boolean> {
    const entry = this.pending.get(interactionId);
    if (!entry) return false;
    if (entry.options?.sessionId !== sessionId || !entry.options.fullAccess) {
      throw new Error("Full access is not supported for this interaction");
    }
    if (entry.fullAccessPending) {
      await entry.fullAccessPending;
      return true;
    }
    const operation = entry.options.fullAccess();
    entry.fullAccessPending = operation;
    try {
      await operation;
      if (this.pending.get(interactionId) !== entry) return false;
      this.remove(interactionId, entry);
      // The grant already switched the task to Full access; the pending call itself is still
      // released as a single allow, but its resolution must say what the user chose.
      entry.resolve({ optionId: "allowOnce", fullAccessGranted: true });
      return true;
    } finally {
      delete entry.fullAccessPending;
    }
  }

  /** First effective operation permanent suspension AskUserQuestion Automatic end; repeat/Late to call noop. */
  async snoozeAutoResolution(interactionId: string): Promise<boolean> {
    const entry = this.pending.get(interactionId);
    // For a permission request the same command pauses the approval reviewer of its task.
    if (!entry || entry.options?.kind === "other") return this.pauseReviewer(interactionId);
    if (
      !entry?.options ||
      entry.options.kind !== "askUserQuestion" ||
      !entry.autoResolution ||
      entry.autoResolution.state === "snoozed"
    ) {
      return false;
    }
    await this.convertToSnoozed(entry);
    return true;
  }

  /**
   * Update the whole gate. Closing will synchronize to cancel all timer, and in ACK The waiting activity is continued snoozed;
   * Re-open only allows after new registration problem count.
   */
  async setAskUserQuestionAutoResolutionEnabled(enabled: boolean): Promise<number> {
    this.interactionPreferenceCommandApplied = true;
    return this.applyAskUserQuestionAutoResolutionEnabled(enabled);
  }

  /**
   * session Starting the hand is responsible only for the old Host Compatibility and the first runtime The initial value. obvious workspace Ordination once
   * Arrival, late start handheld cannot cover the later setup submission.
   */
  async initializeAskUserQuestionAutoResolutionEnabled(enabled: boolean): Promise<number> {
    if (this.interactionPreferenceCommandApplied) return 0;
    return this.applyAskUserQuestionAutoResolutionEnabled(enabled);
  }

  private async applyAskUserQuestionAutoResolutionEnabled(enabled: boolean): Promise<number> {
    this.askUserQuestionAutoResolutionEnabled = enabled;
    if (enabled) return 0;

    const persistence: Promise<void>[] = [];
    let snoozedInteractionCount = 0;
    for (const entry of this.pending.values()) {
      if (entry.options?.kind !== "askUserQuestion") continue;
      entry.autoResolutionEligible = false;
      if (entry.autoResolution && entry.autoResolution.state !== "snoozed") {
        snoozedInteractionCount += 1;
        persistence.push(this.convertToSnoozed(entry));
      }
    }
    await Promise.all(persistence);
    return snoozedInteractionCount;
  }

  has(interactionId: string): boolean {
    return this.pending.has(interactionId);
  }

  /** Resident Recycling: The session Is there still an interaction waiting for the user to respond (to activate will leave the response empty). */
  hasPendingForSession(sessionId: string): boolean {
    for (const entry of this.pending.values()) {
      if (entry.options?.sessionId === sessionId) return true;
    }
    return false;
  }

  private activateHead(sessionId: string): void {
    const queue = this.queuesBySession.get(sessionId);
    const interactionId = queue?.[0];
    if (!interactionId) return;
    const entry = this.pending.get(interactionId);
    if (
      !entry?.options ||
      entry.options.kind !== "askUserQuestion" ||
      !entry.autoResolutionEligible ||
      entry.autoResolution
    ) {
      return;
    }
    const startedAt = this.now();
    const visibleAt = startedAt + this.hiddenGraceMs;
    const deadlineAt = startedAt + this.autoResolutionMs;
    entry.autoResolution = {
      state: "hiddenGrace",
      startedAt,
      visibleAt,
      deadlineAt,
    };
    this.notifyAutoResolution(entry);
    this.scheduleActiveAutoResolution(interactionId, entry);
  }

  private resumeAutoResolution(interactionId: string, entry: RegisteredInteraction): void {
    const sessionId = entry.options?.sessionId;
    if (!sessionId || this.queuesBySession.get(sessionId)?.[0] !== interactionId) {
      return;
    }
    const autoResolution = entry.autoResolution;
    if (!autoResolution) return;
    if (autoResolution.state === "snoozed") {
      this.notifyAutoResolution(entry);
      return;
    }
    const now = this.now();
    if (now >= autoResolution.deadlineAt) {
      queueMicrotask(() => {
        this.resolve(interactionId, {
          action: "accept",
          content: { answers: {} },
        });
      });
      return;
    }
    if (autoResolution.state === "hiddenGrace" && now >= autoResolution.visibleAt) {
      entry.autoResolution = {
        ...autoResolution,
        state: "visibleCountdown",
      };
    }
    this.notifyAutoResolution(entry);
    this.scheduleActiveAutoResolution(interactionId, entry);
  }

  private scheduleActiveAutoResolution(interactionId: string, entry: RegisteredInteraction): void {
    const autoResolution = entry.autoResolution;
    if (!autoResolution || autoResolution.state === "snoozed") return;
    const now = this.now();
    if (autoResolution.state === "hiddenGrace") {
      entry.visibleTimer = setTimeout(
        () => {
          const current = this.pending.get(interactionId);
          if (current !== entry || current.autoResolution?.state !== "hiddenGrace") {
            return;
          }
          current.autoResolution = {
            state: "visibleCountdown",
            startedAt: autoResolution.startedAt,
            visibleAt: autoResolution.visibleAt,
            deadlineAt: autoResolution.deadlineAt,
          };
          this.notifyAutoResolution(current);
        },
        Math.max(0, autoResolution.visibleAt - now),
      );
    }
    entry.deadlineTimer = setTimeout(
      () => {
        this.resolve(interactionId, {
          action: "accept",
          content: { answers: {} },
        });
      },
      Math.max(0, autoResolution.deadlineAt - now),
    );
  }

  private notifyAutoResolution(entry: RegisteredInteraction): void {
    if (!entry.autoResolution) return;
    void entry.options?.onAutoResolutionUpdated?.(entry.autoResolution);
  }

  private async convertToSnoozed(entry: RegisteredInteraction): Promise<void> {
    const autoResolution = entry.autoResolution;
    if (!autoResolution || autoResolution.state === "snoozed") return;
    this.clearTimers(entry);
    entry.autoResolution = {
      state: "snoozed",
      startedAt: autoResolution.startedAt,
      snoozedAt: this.now(),
    };
    await entry.options?.onAutoResolutionUpdated?.(entry.autoResolution);
  }

  private clearTimers(entry: RegisteredInteraction): void {
    if (entry.visibleTimer) clearTimeout(entry.visibleTimer);
    if (entry.deadlineTimer) clearTimeout(entry.deadlineTimer);
    delete entry.visibleTimer;
    delete entry.deadlineTimer;
  }

  private remove(interactionId: string, entry: RegisteredInteraction): void {
    this.pending.delete(interactionId);
    this.clearTimers(entry);
    const sessionId = entry.options?.sessionId;
    if (!sessionId) return;
    const queue = this.queuesBySession.get(sessionId);
    if (!queue) return;
    const index = queue.indexOf(interactionId);
    if (index >= 0) queue.splice(index, 1);
    if (queue.length === 0) {
      this.queuesBySession.delete(sessionId);
      return;
    }
    this.activateHead(sessionId);
  }
}
