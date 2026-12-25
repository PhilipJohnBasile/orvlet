// Focus-ranked snapshot and delta frame coalescer for SessionDataLayer
// (specs/runtime-and-ui-performance.md §2).
import {
  coalesceConversationDeltas,
  type ConversationDelta,
  type ConversationSnapshot,
  type ConversationTopicFrame,
  type SessionPhase,
} from "@orvlet/shared/orvlet-protocol-v4";
import type { ConversationFrameDeliveryContext } from "./transport.js";

export type SessionFocusRank = "focused" | "visible-unfocused" | "background";

export const DEFAULT_VISIBLE_UNFOCUSED_COALESCE_MS = 50;
export const DEFAULT_BACKGROUND_COALESCE_MS = 250;

export interface FocusRankedSnapshotCoalescerOptions {
  visibleUnfocusedDelayMs?: number;
  backgroundDelayMs?: number;
  onDeliver: (frame: ConversationTopicFrame, context: ConversationFrameDeliveryContext) => void;
}

export interface FocusRankedCoalescerStats {
  acceptedFrames: number;
  deliveredFrames: number;
  coalescedFrames: number;
  immediateCriticalFlushes: number;
  focusPromotionFlushes: number;
  pendingTopics: number;
}

interface PendingTopicFrame {
  frame: ConversationTopicFrame;
  context: ConversationFrameDeliveryContext;
  timer: ReturnType<typeof setTimeout> | null;
}

const DEFAULT_CONTEXT: ConversationFrameDeliveryContext = {
  deliveryKind: "online",
};

function isTerminalSessionPhase(phase: SessionPhase | undefined): boolean {
  return phase === "completedSuccess" || phase === "completedInterrupted" || phase === "error";
}

function isCriticalSnapshot(snapshot: ConversationSnapshot): boolean {
  if (snapshot.pendingInteractions.length > 0) return true;
  if (snapshot.control.lastError !== null) return true;
  if (snapshot.interruption !== null) return true;
  if (isTerminalSessionPhase(snapshot.control.phase)) return true;
  return false;
}

function isCriticalDelta(delta: ConversationDelta): boolean {
  switch (delta.op) {
    case "row.removed":
      return true;
    case "state.updated": {
      const { patch } = delta;
      if (patch.pendingInteractions !== undefined) return true;
      if (patch.interruption !== undefined) return true;
      if (patch.control) {
        if (patch.control.lastError !== null) return true;
        if (isTerminalSessionPhase(patch.control.phase)) return true;
      }
      return false;
    }
    case "row.appended":
    case "row.upserted": {
      const { row } = delta;
      if (row.kind === "toolCall") {
        return (
          row.status === "error" ||
          row.status === "pendingApproval" ||
          row.toolName === "AskUserQuestionAsync"
        );
      }
      if (row.kind === "assistantText") {
        return row.state === "interrupted";
      }
      return false;
    }
    case "row.delta":
      return false;
  }
}

export function isCriticalConversationFrame(
  frame: ConversationTopicFrame,
  context: ConversationFrameDeliveryContext = DEFAULT_CONTEXT,
): boolean {
  if (context.deliveryKind === "initial" || context.deliveryKind === "recovery") {
    return true;
  }
  if (frame.payload.kind === "snapshot") {
    return isCriticalSnapshot(frame.payload.snapshot);
  }
  return frame.payload.deltas.some(isCriticalDelta);
}

function canMergeDeltaFrames(
  pending: ConversationTopicFrame,
  incoming: ConversationTopicFrame,
): boolean {
  return (
    pending.payload.kind === "deltas" &&
    incoming.payload.kind === "deltas" &&
    pending.subscriptionId === incoming.subscriptionId &&
    pending.topic === incoming.topic &&
    incoming.fromSeq === pending.toSeq
  );
}

function mergeDeltaFrames(
  pending: ConversationTopicFrame,
  incoming: ConversationTopicFrame,
): ConversationTopicFrame {
  if (pending.payload.kind !== "deltas" || incoming.payload.kind !== "deltas") {
    return incoming;
  }
  return {
    ...incoming,
    fromSeq: pending.fromSeq,
    toSeq: incoming.toSeq,
    sentAt: incoming.sentAt,
    payload: {
      kind: "deltas",
      deltas: coalesceConversationDeltas([...pending.payload.deltas, ...incoming.payload.deltas]),
    },
  };
}

export class FocusRankedSnapshotCoalescer {
  private readonly visibleUnfocusedDelayMs: number;
  private readonly backgroundDelayMs: number;
  private readonly onDeliver: FocusRankedSnapshotCoalescerOptions["onDeliver"];
  private readonly topicRanks = new Map<string, SessionFocusRank>();
  private readonly pendingByTopic = new Map<string, PendingTopicFrame>();
  private windowVisible = true;
  private disposed = false;
  private acceptedFrames = 0;
  private deliveredFrames = 0;
  private coalescedFrames = 0;
  private immediateCriticalFlushes = 0;
  private focusPromotionFlushes = 0;

  constructor(options: FocusRankedSnapshotCoalescerOptions) {
    this.visibleUnfocusedDelayMs = Math.max(
      0,
      options.visibleUnfocusedDelayMs ?? DEFAULT_VISIBLE_UNFOCUSED_COALESCE_MS,
    );
    this.backgroundDelayMs = Math.max(
      0,
      options.backgroundDelayMs ?? DEFAULT_BACKGROUND_COALESCE_MS,
    );
    this.onDeliver = options.onDeliver;
  }

  getStats(): FocusRankedCoalescerStats {
    return {
      acceptedFrames: this.acceptedFrames,
      deliveredFrames: this.deliveredFrames,
      coalescedFrames: this.coalescedFrames,
      immediateCriticalFlushes: this.immediateCriticalFlushes,
      focusPromotionFlushes: this.focusPromotionFlushes,
      pendingTopics: this.pendingByTopic.size,
    };
  }

  getEffectiveRank(topic: string): SessionFocusRank {
    if (!this.windowVisible) {
      return "background";
    }
    return this.topicRanks.get(topic) ?? "focused";
  }

  setWindowVisible(visible: boolean): void {
    if (this.windowVisible === visible) return;
    this.windowVisible = visible;
    if (!visible) return;
    // Window became visible again: flush any pending frames for topics that are now focused.
    for (const topic of Array.from(this.pendingByTopic.keys())) {
      if (this.getEffectiveRank(topic) === "focused") {
        this.focusPromotionFlushes += 1;
        this.flushTopic(topic);
      }
    }
  }

  setTopicFocusRank(topic: string, rank: SessionFocusRank): void {
    const previousEffective = this.getEffectiveRank(topic);
    this.topicRanks.set(topic, rank);
    const nextEffective = this.getEffectiveRank(topic);
    if (nextEffective === "focused" && this.pendingByTopic.has(topic)) {
      this.focusPromotionFlushes += 1;
      this.flushTopic(topic);
      return;
    }
    if (
      previousEffective === "background" &&
      nextEffective === "visible-unfocused" &&
      this.pendingByTopic.has(topic)
    ) {
      this.rescheduleTimer(topic, this.delayForRank(nextEffective));
    }
  }

  removeTopic(topic: string, options: { flush?: boolean } = {}): void {
    if (options.flush) {
      this.flushTopic(topic);
    } else {
      const pending = this.pendingByTopic.get(topic);
      if (pending?.timer !== null && pending?.timer !== undefined) {
        clearTimeout(pending.timer);
      }
      this.pendingByTopic.delete(topic);
    }
    this.topicRanks.delete(topic);
  }

  accept(
    frame: ConversationTopicFrame,
    context: ConversationFrameDeliveryContext = DEFAULT_CONTEXT,
  ): void {
    if (this.disposed) return;
    this.acceptedFrames += 1;

    const topic = frame.topic;
    const rank = this.getEffectiveRank(topic);
    const delayMs = this.delayForRank(rank);
    const critical = isCriticalConversationFrame(frame, context);

    if (delayMs === 0 || critical) {
      if (critical && delayMs > 0) {
        this.immediateCriticalFlushes += 1;
      }
      const pending = this.pendingByTopic.get(topic);
      if (pending) {
        if (canMergeDeltaFrames(pending.frame, frame)) {
          this.clearPendingEntry(topic);
          this.coalescedFrames += 1;
          this.deliver(mergeDeltaFrames(pending.frame, frame), context);
          return;
        }
        if (
          frame.payload.kind === "snapshot" &&
          pending.frame.subscriptionId === frame.subscriptionId
        ) {
          this.clearPendingEntry(topic);
          this.coalescedFrames += 1;
          this.deliver(frame, context);
          return;
        }
        this.flushTopic(topic);
      }
      this.deliver(frame, context);
      return;
    }

    const existing = this.pendingByTopic.get(topic);
    if (!existing) {
      this.bufferNewFrame(topic, frame, context, delayMs);
      return;
    }

    if (
      frame.payload.kind === "snapshot" &&
      existing.frame.subscriptionId === frame.subscriptionId
    ) {
      existing.frame = frame;
      existing.context = context;
      this.coalescedFrames += 1;
      return;
    }

    if (canMergeDeltaFrames(existing.frame, frame)) {
      existing.frame = mergeDeltaFrames(existing.frame, frame);
      existing.context = context;
      this.coalescedFrames += 1;
      return;
    }

    // Non-contiguous seq, subscription change, or snapshot followed by deltas: preserve strict
    // ordering by flushing the earlier pending frame before buffering the new one.
    this.flushTopic(topic);
    this.bufferNewFrame(topic, frame, context, delayMs);
  }

  flushTopic(topic: string): void {
    const pending = this.pendingByTopic.get(topic);
    if (!pending) return;
    this.clearPendingEntry(topic);
    this.deliver(pending.frame, pending.context);
  }

  flushAll(): void {
    for (const topic of Array.from(this.pendingByTopic.keys())) {
      this.flushTopic(topic);
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const pending of this.pendingByTopic.values()) {
      if (pending.timer !== null) {
        clearTimeout(pending.timer);
      }
    }
    this.pendingByTopic.clear();
    this.topicRanks.clear();
  }

  private delayForRank(rank: SessionFocusRank): number {
    switch (rank) {
      case "focused":
        return 0;
      case "visible-unfocused":
        return this.visibleUnfocusedDelayMs;
      case "background":
        return this.backgroundDelayMs;
    }
  }

  private bufferNewFrame(
    topic: string,
    frame: ConversationTopicFrame,
    context: ConversationFrameDeliveryContext,
    delayMs: number,
  ): void {
    const timer = setTimeout(() => {
      if (this.disposed) return;
      this.flushTopic(topic);
    }, delayMs);
    (timer as { unref?: () => void }).unref?.();
    this.pendingByTopic.set(topic, { frame, context, timer });
  }

  private rescheduleTimer(topic: string, delayMs: number): void {
    const pending = this.pendingByTopic.get(topic);
    if (!pending) return;
    if (pending.timer !== null) {
      clearTimeout(pending.timer);
      pending.timer = null;
    }
    if (delayMs === 0) {
      this.flushTopic(topic);
      return;
    }
    pending.timer = setTimeout(() => {
      if (this.disposed) return;
      this.flushTopic(topic);
    }, delayMs);
    (pending.timer as { unref?: () => void }).unref?.();
  }

  private clearPendingEntry(topic: string): void {
    const pending = this.pendingByTopic.get(topic);
    if (!pending) return;
    if (pending.timer !== null) {
      clearTimeout(pending.timer);
    }
    this.pendingByTopic.delete(topic);
  }

  private deliver(
    frame: ConversationTopicFrame,
    context: ConversationFrameDeliveryContext,
  ): void {
    this.deliveredFrames += 1;
    this.onDeliver(frame, context);
  }
}
